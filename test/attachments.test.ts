import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Update } from "grammy/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBot } from "../src/bot.js";
import { CodexSession } from "../src/codex-session.js";
import { loadConfig } from "../src/config.js";
import { FakeAppServer } from "./helpers/app-server.js";

const photo = [{ file_id: "large", width: 100, height: 100 }, { file_id: "small", width: 10, height: 10 }];
const document = { file_id: "doc", file_name: "../../bad $(command).csv" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

async function setup() {
  const server = new FakeAppServer();
  const bot = createBot(loadConfig({ TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_ALLOWED_USER_IDS: "123", CODEX_WORKSPACES: process.cwd() }),
    (options) => new CodexSession(options, () => server));
  const sent: string[] = [];
  const files: string[] = [];
  bot.api.config.use((async (_previous, method, payload) => {
    if (method === "getMe") return { ok: true, result: { id: 1, is_bot: true, first_name: "Test", username: "test_bot" } };
    if (method === "getFile") {
      files.push((payload as { file_id: string }).file_id);
      return { ok: true, result: { file_path: "photos/file_1.png" } };
    }
    if ("text" in payload) sent.push(String(payload.text));
    return { ok: true, result: { message_id: 1, chat: { id: 123, type: "private" }, date: 0 } };
  }) as Parameters<typeof bot.api.config.use>[0]);
  await bot.init();
  const download = vi.fn(async () => new Response(png));
  vi.stubGlobal("fetch", download);
  let id = 0;
  const send = (content: object, user = 123) => bot.handleUpdate({ update_id: ++id, message: {
    message_id: id, date: 0, chat: { id: 123, type: "private" }, from: { id: user, is_bot: false, first_name: "Test" }, ...content,
  } } as Update);
  const input = async (method: string) => {
    await vi.waitFor(() => expect(server.request).toHaveBeenCalledWith(method, expect.anything()));
    return (server.request.mock.calls.find(([name]) => name === method)![1] as { input: { type: string; text: string; path: string }[] }).input;
  };
  return { server, files, download, send, sent, input };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("Telegram attachments", () => {
  it("uses the largest photo, keeps the caption and steers with image documents", async () => {
    const { send, files, server, input } = await setup();
    await send({ photo, caption: "Read this" });
    await send({ document });
    const first = await input("turn/start");
    const next = await input("turn/steer");
    expect(files).toEqual(["large", "doc"]);
    expect(first[0]?.text).toBe("Read this");
    expect(next[0]?.text).toContain("context of our conversation");
    expect(server.request).toHaveBeenCalledWith("turn/steer", expect.objectContaining({ threadId: "thread-1", expectedTurnId: "turn-1" }));
    for (const items of [first, next]) {
      expect(items[1]?.type).toBe("localImage");
      expect(readFileSync(items[1]!.path)).toEqual(png);
    }
    server.complete();
    await vi.waitFor(() => expect([first, next].every((items) => !existsSync(dirname(items[1]!.path)))).toBe(true));
  });

  it("isolates documents, ignores supplied paths and removes files after /stop", async () => {
    const { send, download, input } = await setup();
    download.mockResolvedValueOnce(new Response("a,b"));
    await send({ document, caption: "Check data" });
    const items = await input("turn/start");
    expect(items).toHaveLength(1);
    const path = JSON.parse(items[0]!.text.split("): ").at(-1)!) as string;
    expect(basename(path)).toBe("attachment.csv");
    expect(statSync(dirname(path)).mode & 0o077).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("a,b");
    await send({ text: "/stop", entities: [{ type: "bot_command", offset: 0, length: 5 }] });
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
  });

  it("rejects unauthorized and oversized uploads before getFile", async () => {
    const { send, files, sent, server } = await setup();
    await send({ photo }, 999);
    await send({ document: { ...document, file_size: 21 * 1024 * 1024 } });
    await vi.waitFor(() => expect(sent.join(" ")).toContain("too large"));
    expect(files).toEqual([]);
    expect(server.request).not.toHaveBeenCalled();
  });

  it("enforces the size limit even without Telegram size metadata", async () => {
    const { send, download, sent, server } = await setup();
    const chunk = new Uint8Array(1024 * 1024);
    download.mockResolvedValueOnce(new Response(new ReadableStream({
      pull(controller) { controller.enqueue(chunk); },
    })));
    await send({ document });
    await vi.waitFor(() => expect(sent.join(" ")).toContain("too large"));
    expect(server.request).not.toHaveBeenCalled();
  });

  it("keeps a native question open and skips the download", async () => {
    const { send, files, server, input, sent } = await setup();
    await send({ text: "Start" });
    await input("turn/start");
    const answer = server.ask();
    await send({ photo, caption: "A" });
    expect(sent.join(" ")).toContain("resend the attachment");
    expect(files).toEqual([]);
    await send({ text: "B" });
    await expect(answer).resolves.toEqual({ answers: { q1: { answers: ["B"] } } });
    server.complete();
  });

  it("hides download URLs and never sends the caption alone on failure", async () => {
    const { send, download, sent, server } = await setup();
    download.mockRejectedValueOnce(new Error("bot/test-token"));
    await send({ photo, caption: "Change this" });
    await vi.waitFor(() => expect(sent.join(" ")).toContain("Could not download"));
    expect(sent.join(" ")).not.toContain("test-token");
    expect(server.request).not.toHaveBeenCalled();
  });

  it("keeps polling and cancels downloads on /stop", async () => {
    const { send, download, sent, server } = await setup();
    vi.stubGlobal("fetch", download.mockImplementation((_url?: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error())))));
    await send({ photo });
    await vi.waitFor(() => expect(download).toHaveBeenCalled());
    await send({ text: "/stop", entities: [{ type: "bot_command", offset: 0, length: 5 }] });
    await vi.waitFor(() => expect(sent).toContain("The task was stopped."));
    expect(server.request).not.toHaveBeenCalled();
  });
});
