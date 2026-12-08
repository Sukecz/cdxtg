import { describe, expect, it } from "vitest";
import { formatModelSummary, formatNewSessionSummary, formatRateLimits, parseModels, resolveRuntimeStatus } from "../src/codex-status.js";

describe("Codex status", () => {
  it("resolves the effective configured model and reasoning effort", () => {
    const status = resolveRuntimeStatus({}, {
      configModel: "gpt-example",
      configReasoningEffort: "high",
      models: [{
        id: "gpt-example",
        model: "gpt-example",
        displayName: "Example",
        defaultReasoningEffort: "medium",
        efforts: ["medium", "high"],
        isDefault: false,
      }],
      rateLimits: null,
    });

    expect(formatModelSummary(status)).toBe("gpt-example · high");
  });

  it("uses visible App Server models and their supported reasoning efforts", () => {
    const models = parseModels([
      { id: "hidden", model: "hidden", hidden: true },
      {
        id: "new", model: "gpt-example", displayName: "Example", isDefault: true,
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [
          { reasoningEffort: "high" },
          { reasoningEffort: "ultra" },
          { reasoningEffort: "unsupported" },
        ],
      },
    ]);
    expect(models).toEqual([{
      id: "new", model: "gpt-example", displayName: "Example", isDefault: true,
      defaultReasoningEffort: "high", efforts: ["high", "ultra"],
    }]);
  });

  it("uses explicit session settings before Codex configuration", () => {
    const status = resolveRuntimeStatus({ model: "session-model", reasoningEffort: "low" }, {
      configModel: "configured-model",
      configReasoningEffort: "high",
      models: [],
      rateLimits: null,
    });

    expect(status.model).toBe("session-model");
    expect(status.reasoningEffort).toBe("low");
  });

  it("includes the effective model in a new-session confirmation", () => {
    expect(formatNewSessionSummary("/workspace", {
      model: "gpt-example",
      reasoningEffort: "medium",
    })).toBe([
      "Active workspace: /workspace",
      "Model: gpt-example · medium",
      "Started a new Codex session.",
    ].join("\n"));
  });

  it("falls back safely when app-server status is unavailable", () => {
    expect(resolveRuntimeStatus({})).toEqual({
      model: "Codex default",
      reasoningEffort: "model default",
      rateLimits: null,
      rateLimitsAvailable: false,
    });
  });

  it("formats arbitrary rate-limit windows compactly", () => {
    const lines = formatRateLimits({
      primary: { usedPercent: 11, windowDurationMins: 10_080, resetsAt: null },
      secondary: { usedPercent: 30.4, windowDurationMins: 300, resetsAt: null },
    });

    expect(lines).toEqual([
      "Weekly limit: 89% left",
      "5h limit: 70% left",
    ]);
  });
});
