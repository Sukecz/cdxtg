import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { TelegramStreamPresenter } from "../src/telegram-stream.js";

afterEach(() => { vi.useRealTimers(); });

describe("TelegramStreamPresenter", () => {
  it.each(["brief", "verbose", "off"] as const)("appends stable replies in %s mode", async (mode) => {
    vi.useFakeTimers();
    const reply = vi.fn().mockResolvedValue({});
    const presenter = new TelegramStreamPresenter({ reply } as unknown as Context, mode);
    const item = { id: "a", type: "agent_message" as const, text: "Progress" };
    presenter.onEvent({ type: "item.updated", item });
    await vi.advanceTimersByTimeAsync(1500);
    expect(reply).not.toHaveBeenCalled();
    presenter.onEvent({ type: "item.completed", item });
    presenter.onEvent({ type: "item.completed", item });
    await vi.advanceTimersByTimeAsync(1500);
    presenter.onEvent({ type: "item.completed", item: { ...item, id: "b", text: "More" } });
    await presenter.complete("Done");
    expect(reply.mock.calls.flat()).toEqual(mode === "off" ? ["Done"] : ["Progress", "More", "Done"]);
  });

  it("still sends the final answer when progress delivery fails", async () => {
    const reply = vi.fn().mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValue({});
    const presenter = new TelegramStreamPresenter({ reply } as unknown as Context, "brief");
    presenter.onEvent({ type: "item.completed", item: { id: "a", type: "agent_message", text: "Progress" } });
    await presenter.complete("Done");
    expect(reply).toHaveBeenLastCalledWith("Done");
  });
});
