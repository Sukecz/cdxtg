import { prepareAttachment, type Prompt } from "./attachments.js";
import { Bot, GrammyError, HttpError, InlineKeyboard, type Context } from "grammy";
import { createAllowedUserChecker, createBooleanSettingProvider, createWorkspaceProvider, isReasoningEffort, type AppConfig, type SafeSandboxMode } from "./config.js";
import { fullAccessKeyboard, modelKeyboard, parseResumeCallback, parseResumePageCallback, parseWorkspaceCallback, parseWorkspacePageCallback, reasoningKeyboard, resumeKeyboard, streamModeKeyboard, workspaceKeyboard } from "./bot-ui.js";
import { WorkspaceHistoryBusyError, listCodexThreads, listCodexWorkspaces, mergeWorkspaceLists, type CodexThreadSummary } from "./codex-state.js";
import { CodexSession, type QuestionPrompt, type SessionOptions } from "./codex-session.js";
import { formatModelSummary, formatNewSessionSummary, formatRateLimits, readCodexModelCatalog, readCodexRuntimeStatus, type CodexModel } from "./codex-status.js";
import { TelegramStreamPresenter } from "./telegram-stream.js";
import { errorMessage } from "./text.js";
import type { StreamMode } from "./streaming.js";
import pkg from "../package.json" with { type: "json" };

const HELP = `cdxtg commands:
/start – welcome and access status
/help – show this command reference
/id – show your Telegram user ID and chat ID
/new – choose a workspace and start a new Codex session
/resume – continue a recent local Codex session
/status – show the current session
/workspace – list allowed workspaces
/workspace 2 – switch to workspace number 2
/model – choose a model, then reasoning effort, for a new session
/reasoning – change only the reasoning effort for a new session
/stream – choose off, brief, or verbose streaming
/mode readonly – use read-only mode
/mode write – use write mode (requires local opt-in)
/mode full – use full host access (requires local opt-in and confirmation)
/stop – stop the running task
/version – show the cdxtg version

Send text, a photo or a document (up to 20 MiB). Use the caption to tell Codex what to do. During a task, send a reply or correction to steer the running task. Answer Codex questions with a button or a text message.`;

export function createBot(config: AppConfig, createSession: (options: SessionOptions) => CodexSession = (options) => new CodexSession(options)): Bot & { stopActiveTurns(): void } {
  const bot = new Bot(config.telegramBotToken);
  const sessions = new Map<number, CodexSession>();
  const streamModes = new Map<number, StreamMode>();
  const modelPickers = new Map<number, {
    messageId: number;
    workspace: string;
    models: readonly CodexModel[];
    currentModel?: string;
  }>();
  const reasoningPickers = new Map<number, {
    messageId: number;
    workspace: string;
    model: CodexModel;
    changeModel: boolean;
  }>();
  const resumeLists = new Map<number, readonly CodexThreadSummary[]>();
  const isAllowedUser = createAllowedUserChecker(config.allowedUserIds, config.envFile);
  const getConfiguredWorkspaces = createWorkspaceProvider(config.workspaces, config.envFile);
  const getWorkspaces = async (): Promise<readonly string[]> => mergeWorkspaceLists(
    getConfiguredWorkspaces(),
    await listCodexWorkspaces(),
  );
  const isWriteEnabled = createBooleanSettingProvider("CODEX_ENABLE_WRITE", config.enableWrite, config.envFile);
  const isFullAccessEnabled = createBooleanSettingProvider("CODEX_ENABLE_FULL_ACCESS", config.enableFullAccess, config.envFile);
  const getStreamMode = (chatId: number): StreamMode => streamModes.get(chatId) ?? config.streamMode;

  const getSession = (chatId: number): CodexSession => {
    let session = sessions.get(chatId);
    if (!session) {
      session = createSession({
        workspace: getConfiguredWorkspaces()[0]!,
        mode: config.defaultMode,
        approvalPolicy: config.approvalPolicy,
        ...(config.model ? { model: config.model } : {}),
        ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      });
      sessions.set(chatId, session);
    }
    return session;
  };

  const authorized = (ctx: Context): boolean => {
    const userId = ctx.from?.id;
    return userId !== undefined && isAllowedUser(userId);
  };

  bot.use(async (ctx, next) => {
    if (ctx.message?.text?.startsWith("/id")) return next();
    if (!authorized(ctx)) {
      const id = ctx.from?.id ?? "unknown";
      await ctx.reply(`Access denied. Your Telegram user ID is ${id}. Add it locally to TELEGRAM_ALLOWED_USER_IDS.`);
      return;
    }
    try {
      await next();
    } catch (error) {
      if (!(error instanceof WorkspaceHistoryBusyError)) throw error;
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: error.message, show_alert: true });
      else await ctx.reply(error.message);
    }
  });

  bot.command("id", async (ctx) => {
    await ctx.reply(`Telegram user ID: ${ctx.from?.id ?? "unknown"}\nChat ID: ${ctx.chat.id}`);
  });

  bot.command("start", async (ctx) => {
    const session = getSession(ctx.chat.id);
    await ctx.reply(`cdxtg ${displayVersion()} is ready.\nWorkspace: ${session.info.workspace}\nMode: ${session.info.mode}\n\n${HELP}`);
  });

  bot.command("help", async (ctx) => ctx.reply(HELP));
  bot.command("version", async (ctx) => ctx.reply(`cdxtg ${displayVersion()}`));

  bot.command("new", async (ctx) => {
    const info = getSession(ctx.chat.id).info;
    const runtime = await readCodexRuntimeStatus({
      workspace: info.workspace,
      ...(info.model ? { model: info.model } : {}),
      ...(info.reasoningEffort ? { reasoningEffort: info.reasoningEffort } : {}),
    });
    await ctx.reply(`Model: ${formatModelSummary(runtime)}\n\nChoose a workspace for the new Codex session:`, {
      reply_markup: workspaceKeyboard(await getWorkspaces()),
    });
  });

  bot.command("resume", async (ctx) => {
    if (getSession(ctx.chat.id).busy) {
      await ctx.reply("Cannot resume another session while a task is running.");
      return;
    }
    const threads = listCodexThreads();
    if (threads.length === 0) {
      await ctx.reply("No resumable Codex sessions were found in local history.");
      return;
    }
    resumeLists.set(ctx.chat.id, threads);
    await ctx.reply("Choose a recent Codex session from any available workspace:", {
      reply_markup: resumeKeyboard(threads),
    });
  });

  bot.command("status", async (ctx) => {
    const info = getSession(ctx.chat.id).info;
    const runtime = await readCodexRuntimeStatus({
      workspace: info.workspace,
      ...(info.model ? { model: info.model } : {}),
      ...(info.reasoningEffort ? { reasoningEffort: info.reasoningEffort } : {}),
      includeRateLimits: true,
    });
    await ctx.reply([
      `Status: ${info.busy ? "working" : "ready"}`,
      `Model: ${formatModelSummary(runtime)}`,
      `Workspace: ${info.workspace}`,
      `Mode: ${info.mode}`,
      `Thread: ${info.threadId ?? "new – created with the first task"}`,
      ...(info.threadId ? [`Continue in Codex CLI: codex resume ${info.threadId}`] : []),
      "Browse Telegram sessions in Codex CLI: codex resume --include-non-interactive",
      `Streaming: ${getStreamMode(ctx.chat.id)}`,
      ...(runtime.rateLimits
        ? formatRateLimits(runtime.rateLimits)
        : ["Limits: unavailable"]),
    ].join("\n"));
  });

  bot.command(["model", "reasoning", "effort"], async (ctx) => {
    const chatId = ctx.chat.id;
    const session = getSession(chatId);
    const info = session.info;
    if (info.busy) {
      await ctx.reply("Cannot change the model or reasoning effort while a task is running.");
      return;
    }
    modelPickers.delete(chatId);
    reasoningPickers.delete(chatId);
    const catalog = await readCodexModelCatalog(info.workspace).catch(() => null);
    if (!catalog?.models.length) {
      await ctx.reply("The Codex model catalog is unavailable. Try /model again later.");
      return;
    }

    const { models, configModel, configReasoningEffort } = catalog;
    const currentModel = info.model ?? configModel ?? models.find((model) => model.isDefault)?.model;
    const choosingModel: boolean = ctx.hasCommand("model");
    if (choosingModel) {
      const message = await ctx.reply(`Current model: ${currentModel ?? "Codex default"}\n\nSelect a model for a new session:`, {
        reply_markup: modelKeyboard(models, currentModel),
      });
      modelPickers.set(chatId, { messageId: message.message_id, workspace: info.workspace, models, ...(currentModel ? { currentModel } : {}) });
      return;
    }

    const model = models.find((entry) => entry.model === currentModel || entry.id === currentModel);
    if (!model?.efforts.length) {
      await ctx.reply("No reasoning options are available for the current model. Use /model to choose another model.");
      return;
    }
    const effort = info.reasoningEffort ?? configReasoningEffort ?? model.defaultReasoningEffort;
    const message = await ctx.reply(`Reasoning effort: ${effort}\n\nSelect reasoning effort for a new session:`, {
      reply_markup: reasoningKeyboard(model.efforts, effort),
    });
    reasoningPickers.set(chatId, { messageId: message.message_id, workspace: info.workspace, model, changeModel: false });
  });

  bot.command("stream", async (ctx) => {
    const requested = ctx.match.trim().toLowerCase();
    if (requested === "off" || requested === "brief" || requested === "verbose") {
      streamModes.set(ctx.chat.id, requested);
      await ctx.reply(`Streaming mode: ${requested}`);
      return;
    }
    const current = getStreamMode(ctx.chat.id);
    await ctx.reply(`Streaming mode: ${current}\n\nSelect how Codex progress is shown:`, {
      reply_markup: streamModeKeyboard(current),
    });
  });

  bot.command("workspace", async (ctx) => {
    const raw = ctx.match.trim();
    const session = getSession(ctx.chat.id);
    const workspaces = await getWorkspaces();
    if (!raw) {
      await ctx.reply("Choose a workspace:", {
        reply_markup: workspaceKeyboard(workspaces),
      });
      return;
    }

    const index = Number(raw) - 1;
    const workspace = Number.isInteger(index) ? workspaces[index] : undefined;
    if (!workspace) {
      await ctx.reply("Invalid workspace number. Use /workspace to see the list.");
      return;
    }
    session.reset({ workspace });
    const info = session.info;
    const runtime = await readCodexRuntimeStatus({
      workspace: info.workspace,
      ...(info.model ? { model: info.model } : {}),
      ...(info.reasoningEffort ? { reasoningEffort: info.reasoningEffort } : {}),
    });
    await ctx.reply(formatNewSessionSummary(workspace, runtime));
  });

  bot.on("callback_query:data", async (ctx, next) => {
    if (ctx.callbackQuery.data === "workspace-page:noop") {
      await ctx.answerCallbackQuery();
      return;
    }
    const page = parseWorkspacePageCallback(ctx.callbackQuery.data);
    if (page !== null) {
      const workspaces = await getWorkspaces();
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({ reply_markup: workspaceKeyboard(workspaces, page) });
      return;
    }
    const index = parseWorkspaceCallback(ctx.callbackQuery.data);
    if (index === null) return next();
    if (!ctx.chat) {
      await ctx.answerCallbackQuery({ text: "This picker is not attached to a chat.", show_alert: true });
      return;
    }
    const workspace = (await getWorkspaces())[index];
    if (!workspace) {
      await ctx.answerCallbackQuery({ text: "This workspace is no longer available.", show_alert: true });
      return;
    }

    try {
      const session = getSession(ctx.chat.id);
      session.reset({ workspace });
      const info = session.info;
      const runtime = await readCodexRuntimeStatus({
        workspace: info.workspace,
        ...(info.model ? { model: info.model } : {}),
        ...(info.reasoningEffort ? { reasoningEffort: info.reasoningEffort } : {}),
      });
      await ctx.answerCallbackQuery({ text: "Workspace selected" });
      await ctx.editMessageText(formatNewSessionSummary(workspace, runtime));
    } catch (error) {
      await ctx.answerCallbackQuery({ text: errorMessage(error), show_alert: true });
    }
  });

  bot.command("mode", async (ctx) => {
    const requested = ctx.match.trim().toLowerCase();
    const mode: SafeSandboxMode | undefined = requested === "readonly" || requested === "read-only"
      ? "read-only"
      : requested === "write" || requested === "workspace-write"
        ? "workspace-write"
        : requested === "full" || requested === "danger-full-access"
          ? "danger-full-access"
        : undefined;

    if (!mode) {
      await ctx.reply("Usage: /mode readonly, /mode write, or /mode full");
      return;
    }
    if (mode === "workspace-write" && !isWriteEnabled()) {
      await ctx.reply("Write mode is disabled locally. The administrator must set CODEX_ENABLE_WRITE=true.");
      return;
    }
    if (mode === "danger-full-access") {
      if (!isFullAccessEnabled()) {
        await ctx.reply("Full Access is disabled locally. The administrator must set CODEX_ENABLE_FULL_ACCESS=true.");
        return;
      }
      await ctx.reply(
        "Full Access disables the Codex filesystem sandbox and can modify files anywhere the service user can access. Continue?",
        { reply_markup: fullAccessKeyboard() },
      );
      return;
    }
    getSession(ctx.chat.id).reset({ mode });
    await ctx.reply(`New mode: ${mode}. Started a new Codex session.`);
  });

  bot.callbackQuery("resume-page:noop", async (ctx) => {
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^resume-page:(\d+)$/, async (ctx) => {
    if (!ctx.chat) return;
    const threads = resumeLists.get(ctx.chat.id);
    const page = parseResumePageCallback(ctx.callbackQuery.data);
    if (!threads || page === null) {
      await ctx.answerCallbackQuery({ text: "This session list expired. Use /resume again.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: resumeKeyboard(threads, page) });
  });

  bot.callbackQuery(/^resume:(\d+)$/, async (ctx) => {
    if (!ctx.chat) return;
    const threads = resumeLists.get(ctx.chat.id);
    const index = parseResumeCallback(ctx.callbackQuery.data);
    const selected = index === null ? undefined : threads?.[index];
    if (!selected) {
      await ctx.answerCallbackQuery({ text: "This session list expired. Use /resume again.", show_alert: true });
      return;
    }
    const current = listCodexThreads().find((thread) => thread.id === selected.id && thread.workspace === selected.workspace);
    if (!current) {
      await ctx.answerCallbackQuery({ text: "This Codex session is no longer available.", show_alert: true });
      return;
    }
    try {
      getSession(ctx.chat.id).resume(current.id, current.workspace);
      resumeLists.delete(ctx.chat.id);
      await ctx.answerCallbackQuery({ text: "Session resumed" });
      await ctx.editMessageText([
        "Resumed Codex session.",
        `Title: ${current.title}`,
        `Workspace: ${current.workspace}`,
        "Send a message to continue.",
      ].join("\n"));
    } catch (error) {
      await ctx.answerCallbackQuery({ text: errorMessage(error), show_alert: true });
    }
  });

  bot.callbackQuery("mode:full:confirm", async (ctx) => {
    if (!isFullAccessEnabled()) {
      await ctx.answerCallbackQuery({ text: "Full Access is disabled locally.", show_alert: true });
      return;
    }
    if (!ctx.chat) {
      await ctx.answerCallbackQuery({ text: "This confirmation is not attached to a chat.", show_alert: true });
      return;
    }
    try {
      getSession(ctx.chat.id).reset({ mode: "danger-full-access" });
      await ctx.answerCallbackQuery({ text: "Full Access enabled" });
      await ctx.editMessageText("Mode: danger-full-access\nStarted a new Codex session.");
    } catch (error) {
      await ctx.answerCallbackQuery({ text: errorMessage(error), show_alert: true });
    }
  });

  bot.callbackQuery("mode:full:cancel", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Cancelled" });
    await ctx.editMessageText("Full Access was not enabled.");
  });

  bot.callbackQuery(/^(model-page|model):(\d+)$/, async (ctx) => {
    if (!ctx.chat) return;
    const chatId = ctx.chat.id;
    const session = getSession(chatId);
    const picker = modelPickers.get(chatId);
    if (!picker || picker.messageId !== ctx.callbackQuery.message?.message_id || picker.workspace !== session.info.workspace) {
      await ctx.answerCallbackQuery({ text: "This menu has expired. Open /model again.", show_alert: true });
      return;
    }

    const index = Number(ctx.match[2]);
    if (ctx.match[1] === "model-page") {
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({ reply_markup: modelKeyboard(picker.models, picker.currentModel, index) });
      return;
    }

    const model = picker.models[index];
    if (session.busy || !model?.efforts.length) {
      await ctx.answerCallbackQuery({
        text: session.busy ? "Stop the running task first." : "No reasoning options are available for this model.",
        show_alert: true,
      });
      return;
    }
    await ctx.answerCallbackQuery({ text: `Model selected: ${model.displayName}`.slice(0, 200) });
    await ctx.editMessageText(
      `Model: ${model.displayName} (${model.model})\n\nNow select reasoning effort:`,
      { reply_markup: reasoningKeyboard(model.efforts, model.defaultReasoningEffort) },
    );
    modelPickers.delete(chatId);
    reasoningPickers.set(chatId, { messageId: picker.messageId, workspace: picker.workspace, model, changeModel: true });
  });

  bot.callbackQuery("model-page:noop", async (ctx) => {
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^reasoning:([a-z]+)$/, async (ctx) => {
    if (!ctx.chat) return;
    const chatId = ctx.chat.id;
    const session = getSession(chatId);
    const picker = reasoningPickers.get(chatId);
    const effort = ctx.match[1];
    if (!picker || picker.messageId !== ctx.callbackQuery.message?.message_id || picker.workspace !== session.info.workspace
      || !isReasoningEffort(effort) || !picker.model.efforts.includes(effort)) {
      await ctx.answerCallbackQuery({ text: "This option has expired. Open /model or /reasoning again.", show_alert: true });
      return;
    }
    if (session.busy) {
      await ctx.answerCallbackQuery({ text: "Stop the running task first.", show_alert: true });
      return;
    }
    const { model, changeModel } = picker;
    session.reset({ ...(changeModel ? { model: model.model } : {}), reasoningEffort: effort });
    reasoningPickers.delete(chatId);
    await ctx.answerCallbackQuery({ text: `Reasoning set to ${effort}` });
    await ctx.editMessageText([
      ...(changeModel ? [`Model: ${model.displayName} (${model.model})`] : []),
      `Reasoning effort: ${effort}`,
      "Started a new Codex session.",
    ].join("\n"));
  });

  bot.callbackQuery(/^stream:(off|brief|verbose)$/, async (ctx) => {
    if (!ctx.chat) return;
    const mode = ctx.match[1] as StreamMode;
    streamModes.set(ctx.chat.id, mode);
    await ctx.answerCallbackQuery({ text: `Streaming set to ${mode}` });
    await ctx.editMessageText(`Streaming mode: ${mode}`);
  });

  bot.command("stop", async (ctx) => {
    const stopped = getSession(ctx.chat.id).stop();
    await ctx.reply(stopped ? "Stopping the running task…" : "No task is running in this chat.");
  });

  const choices = new Map<string, { chatId: number; userId: number; threadId: string | null; question: QuestionPrompt; created: number }>();
  const owners = new Map<number, number>();

  const showQuestion = async (ctx: Context, question: QuestionPrompt): Promise<void> => {
    if (!ctx.chat || !ctx.from) return;
    for (const [token, choice] of choices) {
      if (Date.now() - choice.created > 3_600_000 || choices.size >= 100) choices.delete(token);
    }
    choices.set(question.token, { chatId: ctx.chat.id, userId: ctx.from.id, threadId: getSession(ctx.chat.id).info.threadId, question, created: Date.now() });
    const keyboard = new InlineKeyboard();
    question.options.forEach((option, index) => {
      keyboard.text(`${index + 1}. ${option.label}`.slice(0, 60), `ask:${question.token}:${index}`).row();
    });
    const options = question.options.map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`).join("\n");
    await ctx.reply(`Codex question:\n${question.title}\n\n${options}\n\nChoose a button or send your own text answer.`.slice(0, 4000), { reply_markup: keyboard });
  };

  bot.callbackQuery(/^ask:([a-f0-9]{16}):(\d+)$/, async (ctx) => {
    const token = ctx.match[1]!;
    const choice = choices.get(token);
    const session = ctx.chat ? getSession(ctx.chat.id) : undefined;
    const option = choice?.question.options[Number(ctx.match[2])];
    if (!choice || !session || !option || choice.chatId !== ctx.chat?.id || choice.userId !== ctx.from.id
      || choice.threadId !== session.info.threadId || Date.now() - choice.created > 3_600_000
      || (choice.question.kind === "follow-up" && session.question)) {
      await ctx.answerCallbackQuery({ text: "This question has expired or belongs to another user.", show_alert: true });
      return;
    }
    try {
      if (choice.question.kind === "answer") session.answerQuestion(token, option.label);
      choices.delete(token);
      await ctx.answerCallbackQuery({ text: "Answer received" });
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
      if (choice.question.kind === "follow-up") handlePrompt(ctx, `${choice.question.title}\nAnswer: ${option.label}`);
    } catch (error) {
      await ctx.answerCallbackQuery({ text: errorMessage(error), show_alert: true });
    }
  });

  const handlePrompt = (ctx: Context, prompt: Prompt): unknown => {
    if (!ctx.chat || !ctx.from) return;
    const session = getSession(ctx.chat.id);
    if (session.busy) {
      try {
        if (session.question) {
          if (owners.get(ctx.chat.id) !== ctx.from.id) return ctx.reply("This question belongs to the user who started the task.");
          if (typeof prompt !== "string") return ctx.reply("Answer the question with text or a button first, then resend the attachment.");
          const token = session.question.token;
          session.answerQuestion(token, prompt);
          choices.delete(token);
          return ctx.reply("Answer received. Codex can continue.");
        }
        // Do not hold grammY's polling loop while waiting for a protocol acknowledgement.
        void session.followUp(prompt).then(
          () => ctx.reply("Follow-up delivered to Codex."),
          (error: unknown) => ctx.reply(errorMessage(error)),
        ).catch(() => console.error("Could not acknowledge Codex follow-up delivery."));
        return;
      } catch (error) {
        return ctx.reply(errorMessage(error));
      }
    }
    const presenter = new TelegramStreamPresenter(ctx, getStreamMode(ctx.chat.id));
    owners.set(ctx.chat.id, ctx.from.id);
    let runFinished = false;
    // Return to polling immediately; steering, questions, and /stop remain live.
    const run = session.run(prompt, (event) => presenter.onEvent(event), (question) => {
      void presenter.question(() => showQuestion(ctx, question)).catch(() => {
        if (!runFinished) session.stop();
        console.error("Could not display Codex question.");
      });
    });
    void run.finally(() => { runFinished = true; }).catch(() => undefined);

    void (async () => {
      const typing = setInterval(() => {
        void ctx.replyWithChatAction("typing").catch(() => undefined);
      }, 4_000);
      typing.unref();

      try {
        await ctx.replyWithChatAction("typing");
        const result = await run;
        await presenter.complete(result.text);
      } catch (error) {
        if (!runFinished) session.stop();
        const message = errorMessage(error);
        if (/abort/i.test(message)) await presenter.complete("The task was stopped.");
        else await presenter.fail(message.slice(0, 3500));
      } finally {
        clearInterval(typing);
      }
    })().catch((error) => console.error("Could not finish Codex task presentation", errorMessage(error)));
  };

  bot.on(["message:photo", "message:document"], (ctx) => {
    return handlePrompt(ctx, (signal) => prepareAttachment(ctx.api, config.telegramBotToken, ctx.message, signal)) as Promise<unknown> | undefined;
  });

  bot.on("message:text", (ctx) => {
    const prompt = ctx.message.text.trim();
    if (!prompt || prompt.startsWith("/")) return;
    return handlePrompt(ctx, prompt) as Promise<unknown> | undefined;
  });

  bot.catch(({ error, ctx }) => {
    if (error instanceof GrammyError) console.error("Telegram API error", error.description);
    else if (error instanceof HttpError) console.error("Telegram network error", error.message);
    else console.error(`Bot error for update ${ctx.update.update_id}`, error);
  });

  return Object.assign(bot, {
    stopActiveTurns(): void {
      for (const session of sessions.values()) session.stop();
    },
  });
}

function displayVersion(): string {
  return pkg.version.replace(/\.0$/, "");
}
