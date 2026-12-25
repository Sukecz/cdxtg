import type { Context } from "grammy";
import type { ThreadEvent } from "@openai/codex-sdk";
import { splitTelegramText } from "./text.js";
import { applyStreamEvent, createStreamState, renderStreamPreview, type StreamMode } from "./streaming.js";

export class TelegramStreamPresenter {
  private readonly state = createStreamState();
  private readonly seen = new Set<string>();
  private pending: string[] = [];
  private timer: NodeJS.Timeout | undefined;
  private nextStatus = 0;
  private closed = false;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: Context,
    private readonly mode: StreamMode,
  ) {}

  onEvent(event: ThreadEvent): void {
    if (this.closed || this.mode === "off" || !("item" in event)) return;
    const item = event.item;
    if (item.type === "agent_message") {
      if (event.type !== "item.completed" || !item.text.trim() || this.seen.has(item.id)) return;
      this.seen.add(item.id);
      this.pending.push(item.text.trim());
    } else {
      if (this.mode !== "verbose" || item.type === "reasoning") return;
      if (event.type !== "item.completed" && item.type !== "todo_list") return;
      if (Date.now() < this.nextStatus) return;
      this.nextStatus = Date.now() + 15_000;
      this.state.verboseTail = "";
      applyStreamEvent(this.state, event);
      this.pending.push(renderStreamPreview(this.state, this.mode));
    }
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 1_200);
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.length) return;
    const text = this.pending.join("\n\n");
    this.pending = [];
    this.inFlight = this.inFlight.then(() => this.send(text)).catch(() => undefined);
  }

  async question(show: () => Promise<void>): Promise<void> {
    this.flush();
    const delivery = this.inFlight.then(show);
    this.inFlight = delivery.catch(() => undefined);
    await delivery;
  }

  private async send(text: string): Promise<void> {
    for (const chunk of splitTelegramText(text)) await this.ctx.reply(chunk);
  }

  async complete(finalText: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.flush();
    await this.inFlight;
    await this.send(finalText);
  }

  async fail(message: string): Promise<void> {
    await this.complete(`Codex could not complete the task: ${message}`);
  }
}
