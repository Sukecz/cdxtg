import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { config as loadDotenv } from "dotenv";
import type { ApprovalMode, ModelReasoningEffort, SandboxMode } from "@openai/codex-sdk";
import type { StreamMode } from "./streaming.js";

export interface AppConfig {
  telegramBotToken: string;
  allowedUserIds: ReadonlySet<number>;
  workspaces: readonly string[];
  model?: string;
  reasoningEffort?: ModelReasoningEffort;
  defaultMode: SafeSandboxMode;
  enableWrite: boolean;
  enableFullAccess: boolean;
  approvalPolicy: ApprovalMode;
  logLevel: LogLevel;
  streamMode: StreamMode;
  rateLimitMonitor: RateLimitMonitorConfig;
  envFile?: string;
}

export interface RateLimitMonitorConfig {
  intervalMs: number;
  resetDropPercent: number;
  telegramNotifications: boolean;
  telegramChatIds: readonly number[];
  mqtt?: MqttConfig;
}

export interface MqttConfig {
  url: string;
  topic: string;
  username?: string;
  password?: string;
  qos: 0 | 1 | 2;
  retain: boolean;
  homeAssistantDiscovery: boolean;
  homeAssistantDiscoveryPrefix: string;
  homeAssistantDeviceId: string;
  homeAssistantDeviceName: string;
}

export type SafeSandboxMode = Extract<SandboxMode, "read-only" | "workspace-write" | "danger-full-access">;
export type LogLevel = "debug" | "info" | "warn" | "error";
export const REASONING_EFFORTS: readonly ModelReasoningEffort[] = [
  "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
];

export function isReasoningEffort(value: unknown): value is ModelReasoningEffort {
  return REASONING_EFFORTS.some((effort) => effort === value);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  let envFile: string | undefined;
  if (env === process.env) {
    envFile = path.resolve(env.CDXTG_ENV_FILE?.trim() || "telegram.env");
    loadDotenv({ path: envFile, quiet: true });
    loadDotenv({ path: path.resolve(".env"), quiet: true, override: false });
  }

  const telegramBotToken = required(env, "TELEGRAM_BOT_TOKEN");
  const allowedUserIds = new Set(parseNumericList(env.TELEGRAM_ALLOWED_USER_IDS));
  const workspaces = parseWorkspaces(env.CODEX_WORKSPACES);
  const enableWrite = parseBoolean(env.CODEX_ENABLE_WRITE, false, "CODEX_ENABLE_WRITE");
  const enableFullAccess = parseBoolean(env.CODEX_ENABLE_FULL_ACCESS, false, "CODEX_ENABLE_FULL_ACCESS");
  const defaultMode = parseMode(env.CODEX_DEFAULT_MODE, enableWrite, enableFullAccess);
  const approvalPolicy = parseApprovalPolicy(env.CODEX_APPROVAL_POLICY);
  const logLevel = parseLogLevel(env.LOG_LEVEL);
  const model = optional(env.CODEX_MODEL);
  const reasoningEffort = parseReasoningEffort(env.CODEX_REASONING_EFFORT);
  const streamMode = parseStreamMode(env.TELEGRAM_STREAM_MODE);
  const rateLimitMonitor = parseRateLimitMonitorConfig(env, allowedUserIds);

  return {
    telegramBotToken,
    allowedUserIds,
    workspaces,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    defaultMode,
    enableWrite,
    enableFullAccess,
    approvalPolicy,
    logLevel,
    streamMode,
    rateLimitMonitor,
    ...(envFile ? { envFile } : {}),
  };
}

function parseRateLimitMonitorConfig(
  env: NodeJS.ProcessEnv,
  allowedUserIds: ReadonlySet<number>,
): RateLimitMonitorConfig {
  const intervalSeconds = parseNumber(env.CODEX_RATE_LIMIT_POLL_SECONDS, 0, "CODEX_RATE_LIMIT_POLL_SECONDS", 0);
  if (intervalSeconds > 0 && intervalSeconds < 30) {
    throw new Error("CODEX_RATE_LIMIT_POLL_SECONDS must be 0 or at least 30");
  }

  const configuredChatIds = parseChatIdList(env.TELEGRAM_RATE_LIMIT_CHAT_IDS);
  const telegramChatIds = configuredChatIds.length > 0 ? configuredChatIds : [...allowedUserIds];
  const mqttUrl = optional(env.MQTT_URL);
  const mqttTopic = optional(env.MQTT_TOPIC) ?? "cdxtg/codex/rate-limits";
  if (mqttUrl && !/^(mqtt|mqtts|ws|wss):\/\//i.test(mqttUrl)) {
    throw new Error("MQTT_URL must use mqtt://, mqtts://, ws://, or wss://");
  }
  if (mqttUrl) {
    const parsedMqttUrl = new URL(mqttUrl);
    if (parsedMqttUrl.username || parsedMqttUrl.password) {
      throw new Error("Keep MQTT credentials out of MQTT_URL; use MQTT_USERNAME and MQTT_PASSWORD");
    }
  }
  if (mqttUrl && /[+#]/.test(mqttTopic)) {
    throw new Error("MQTT_TOPIC must be a publish topic without wildcards");
  }
  const homeAssistantDiscoveryPrefix = optional(env.MQTT_HOME_ASSISTANT_DISCOVERY_PREFIX) ?? "homeassistant";
  if (/[+#]/.test(homeAssistantDiscoveryPrefix)) {
    throw new Error("MQTT_HOME_ASSISTANT_DISCOVERY_PREFIX must not contain wildcards");
  }
  const homeAssistantDeviceId = optional(env.MQTT_HOME_ASSISTANT_DEVICE_ID) ?? "cdxtg_codex";
  if (!/^[A-Za-z0-9_-]+$/.test(homeAssistantDeviceId)) {
    throw new Error("MQTT_HOME_ASSISTANT_DEVICE_ID may contain only letters, numbers, underscores, and hyphens");
  }

  return {
    intervalMs: intervalSeconds * 1_000,
    resetDropPercent: parseNumber(
      env.CODEX_RATE_LIMIT_RESET_DROP_PERCENT,
      5,
      "CODEX_RATE_LIMIT_RESET_DROP_PERCENT",
      0.1,
      100,
    ),
    telegramNotifications: parseBoolean(
      env.TELEGRAM_RATE_LIMIT_NOTIFICATIONS,
      true,
      "TELEGRAM_RATE_LIMIT_NOTIFICATIONS",
    ),
    telegramChatIds,
    ...(mqttUrl ? {
      mqtt: {
        url: mqttUrl,
        topic: mqttTopic,
        ...(optional(env.MQTT_USERNAME) ? { username: optional(env.MQTT_USERNAME)! } : {}),
        ...(optional(env.MQTT_PASSWORD) ? { password: optional(env.MQTT_PASSWORD)! } : {}),
        qos: parseMqttQos(env.MQTT_QOS),
        retain: parseBoolean(env.MQTT_RETAIN, true, "MQTT_RETAIN"),
        homeAssistantDiscovery: parseBoolean(
          env.MQTT_HOME_ASSISTANT_DISCOVERY,
          false,
          "MQTT_HOME_ASSISTANT_DISCOVERY",
        ),
        homeAssistantDiscoveryPrefix,
        homeAssistantDeviceId,
        homeAssistantDeviceName: optional(env.MQTT_HOME_ASSISTANT_DEVICE_NAME) ?? "Codex Usage",
      },
    } : {}),
  };
}

export function createAllowedUserChecker(
  initialIds: ReadonlySet<number>,
  envFile?: string,
  reportError: (message: string) => void = console.warn,
): (userId: number) => boolean {
  let allowedIds = new Set(initialIds);
  let lastModified = -1;

  const refresh = (): void => {
    if (!envFile) return;
    try {
      const modified = statSync(envFile).mtimeMs;
      if (modified === lastModified) return;
      const values = parseEnv(readFileSync(envFile, "utf8"));
      allowedIds = new Set(parseNumericList(values.TELEGRAM_ALLOWED_USER_IDS));
      lastModified = modified;
    } catch (error) {
      reportError(`Could not reload TELEGRAM_ALLOWED_USER_IDS: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (userId: number): boolean => {
    refresh();
    return allowedIds.has(userId);
  };
}

export function createWorkspaceProvider(
  initialWorkspaces: readonly string[],
  envFile?: string,
  reportError: (message: string) => void = console.warn,
): () => readonly string[] {
  let workspaces = [...initialWorkspaces];
  let lastModified = -1;

  return (): readonly string[] => {
    if (!envFile) return workspaces;
    try {
      const modified = statSync(envFile).mtimeMs;
      if (modified === lastModified) return workspaces;
      const values = parseEnv(readFileSync(envFile, "utf8"));
      if (values.CODEX_WORKSPACES?.trim()) {
        workspaces = parseWorkspaces(values.CODEX_WORKSPACES);
      }
      lastModified = modified;
    } catch (error) {
      reportError(`Could not reload CODEX_WORKSPACES: ${error instanceof Error ? error.message : String(error)}`);
    }
    return workspaces;
  };
}

export function createBooleanSettingProvider(
  name: "CODEX_ENABLE_WRITE" | "CODEX_ENABLE_FULL_ACCESS",
  initialValue: boolean,
  envFile?: string,
  reportError: (message: string) => void = console.warn,
): () => boolean {
  let value = initialValue;
  let lastModified = -1;

  return (): boolean => {
    if (!envFile) return value;
    try {
      const modified = statSync(envFile).mtimeMs;
      if (modified === lastModified) return value;
      const values = parseEnv(readFileSync(envFile, "utf8"));
      value = parseBoolean(values[name], initialValue, name);
      lastModified = modified;
    } catch (error) {
      reportError(`Could not reload ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return value;
  };
}

function parseEnv(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function parseNumericList(raw: string | undefined, name = "TELEGRAM_ALLOWED_USER_IDS"): number[] {
  if (!raw?.trim()) return [];

  return raw.split(",").map((entry) => {
    const value = Number(entry.trim());
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} contains an invalid ID: ${entry.trim()}`);
    }
    return value;
  });
}

export function parseChatIdList(raw: string | undefined): number[] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((entry) => {
    const value = Number(entry.trim());
    if (!Number.isSafeInteger(value) || value === 0) {
      throw new Error(`TELEGRAM_RATE_LIMIT_CHAT_IDS contains an invalid ID: ${entry.trim()}`);
    }
    return value;
  });
}

function parseNumber(
  raw: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const value = optional(raw);
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be a number from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function parseMqttQos(raw: string | undefined): 0 | 1 | 2 {
  const value = Number(optional(raw) ?? "0");
  if (value !== 0 && value !== 1 && value !== 2) {
    throw new Error("MQTT_QOS must be 0, 1, or 2");
  }
  return value;
}

export function parseWorkspaces(raw: string | undefined): string[] {
  const candidates = raw?.trim() ? raw.split(",") : [process.cwd()];
  const unique = new Set<string>();

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate.trim());
    if (!existsSync(resolved)) {
      throw new Error(`Configured workspace does not exist: ${resolved}`);
    }
    if (!statSync(resolved).isDirectory()) {
      throw new Error(`Configured workspace is not a directory: ${resolved}`);
    }
    unique.add(realpathSync(resolved));
  }

  if (unique.size === 0) throw new Error("CODEX_WORKSPACES must contain at least one path");
  return [...unique];
}

function parseMode(raw: string | undefined, enableWrite: boolean, enableFullAccess: boolean): SafeSandboxMode {
  const value = optional(raw) ?? "read-only";
  if (value !== "read-only" && value !== "workspace-write" && value !== "danger-full-access") {
    throw new Error("CODEX_DEFAULT_MODE must be read-only, workspace-write, or danger-full-access");
  }
  if (value === "workspace-write" && !enableWrite) {
    throw new Error("CODEX_DEFAULT_MODE=workspace-write requires CODEX_ENABLE_WRITE=true");
  }
  if (value === "danger-full-access" && !enableFullAccess) {
    throw new Error("CODEX_DEFAULT_MODE=danger-full-access requires CODEX_ENABLE_FULL_ACCESS=true");
  }
  return value;
}

function parseApprovalPolicy(raw: string | undefined): ApprovalMode {
  const value = optional(raw) ?? "never";
  if (!(["never", "on-request", "untrusted"] as const).includes(value as "never" | "on-request" | "untrusted")) {
    throw new Error("CODEX_APPROVAL_POLICY must be never, on-request, or untrusted. The legacy on-failure policy is no longer supported.");
  }
  return value as ApprovalMode;
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const value = optional(raw) ?? "info";
  if (!(["debug", "info", "warn", "error"] as const).includes(value as LogLevel)) {
    throw new Error("LOG_LEVEL must be debug, info, warn, or error");
  }
  return value as LogLevel;
}

function parseReasoningEffort(raw: string | undefined): ModelReasoningEffort | undefined {
  const value = optional(raw);
  if (!value) return undefined;
  if (!isReasoningEffort(value)) {
    throw new Error(`CODEX_REASONING_EFFORT must be one of: ${REASONING_EFFORTS.join(", ")}`);
  }
  return value;
}

function parseStreamMode(raw: string | undefined): StreamMode {
  const value = optional(raw)?.toLowerCase() ?? "brief";
  if (value !== "off" && value !== "brief" && value !== "verbose") {
    throw new Error("TELEGRAM_STREAM_MODE must be off, brief, or verbose");
  }
  return value;
}

function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  const value = optional(raw)?.toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be true or false`);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = optional(env[name]);
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}
