# Changelog

## 1.7 — 2027-01-01

- Fixed missing projects in `/new` and `/workspace` when Codex temporarily locks its history database. The bot retries automatically and asks you to try again if the lock persists.

## 1.6 — 2026-12-25

- Telegram now posts progress updates and final replies at the bottom of the chat, so replies stay in order after questions and follow-ups.
- Use `/stream brief` for completed comments and partial answers, `verbose` for additional tool and plan updates, or `off` to hide progress messages.
- Send an image without a caption to continue the current task. Codex uses the conversation for context and asks for clarification when needed. Other documents without captions still get a brief description.
- Updated the Codex SDK and bundled runtime to 0.180.0.

## 1.5 — 2026-12-20

- send Telegram photos, screenshots, and documents up to 20 MiB with an optional caption, including during an active task.
- send JPEG, PNG, and WebP directly to Codex as image input. Other documents are available to Codex tools by temporary path.
- remove temporary attachment copies when the task ends or is stopped. Use `/stop` to cancel an active download.
- update the official Codex SDK and bundled runtime to 0.179.0.

## 1.4 — 2026-12-08

- updated the official Codex SDK and bundled runtime to 0.174.0, restoring GPT-6.2 Sol compatibility with ChatGPT sign-in;
- refreshed the visible model catalog through Codex App Server whenever the model or reasoning picker opens;
- offered model-specific reasoning efforts, including `ultra` where supported, and expired stale picker buttons.

## 1.3 — 2026-10-22

- replaced native Telegram draft previews with one editable message to avoid blocking the send button during active tasks;
- moved task execution to the official App Server protocol with in-turn steering and controlled cancellation;
- added native Codex questions with inline choices, free-text answers, and stale-question checks;
- preserved saved-thread continuation and verified sandbox and approval settings before starting work;
- clarified the CLI picker command for finding Telegram sessions without copying thread IDs;
- updated the official Codex SDK and bundled runtime to 0.163.0 for current model compatibility;
- limited Telegram rate-limit reset notifications to the full weekly window while retaining shorter windows in status and MQTT output.

## 1.2 — 2026-07-21

- added a paginated `/resume` picker for recent sessions across all local Codex workspaces;
- allowed sessions created by cdxtg, Codex CLI, and other local Codex clients to be continued through the official SDK;
- ignored archived or stale sessions and missing workspaces while preserving the chat's current safety mode.

## 1.1 — 2026-07-21

- added configurable background Codex rate-limit reset notifications and optional MQTT snapshot publishing;
- added Home Assistant MQTT discovery with friendly sensors for the limit windows actually returned by Codex;
- improved guided configuration and added a secret-safe `npm run config:check` summary;
- added automatic Git-history secret scanning to CI and hardened local environment-file handling.

All notable changes to this project are documented in this file.

## 1.0 — 2026-07-15

- added compact effective model and reasoning-effort information to `/new`, `/status`, and new-session confirmations;
- added Codex account rate-limit windows to `/status`, including remaining capacity and reset times;
- resolved runtime status through the official Codex app-server protocol bundled with the SDK;
- kept status commands portable across platforms and resilient when a Codex version or authentication method does not expose runtime details.

## 0.3 — 2026-07-13

- chained model and reasoning-effort selection for a smoother new-session flow;
- corrected the recommended systemd service so Codex sandbox modes determine filesystem access;
- restored normal service-account access to setgid tools such as `crontab` in confirmed Full Access mode;
- added regression coverage for systemd restrictions that would override write or Full Access modes.

## 0.2 — 2026-07-12

- native Telegram `sendMessageDraft` streaming for private chats;
- edit-in-place fallback for groups and unsupported draft clients;
- selectable `off`, `brief`, and `verbose` streaming modes;
- throttled agent text, command, file, web, MCP tool, and plan progress;
- bounded verbose tool-output previews without raw reasoning exposure;
- persistent chunked final responses after ephemeral previews.

## 0.1 — 2026-07-12

- first functional Telegram-to-Codex bridge;
- Telegram user allowlisting and automatic workspace discovery from Codex history;
- per-chat Codex sessions through the official TypeScript SDK;
- `read-only` and opt-in `workspace-write` modes;
- commands for status, workspace selection, mode changes, new sessions, and task cancellation;
- inline workspace selection for new sessions and optional confirmed Full Access;
- model and reasoning-effort selection with status reporting;
- systemd templates, tests, GitHub CI, and installation documentation.
