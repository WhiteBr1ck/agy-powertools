---
name: external-subagent
description: Delegate local-codebase coding, refactoring, debugging, testing, or second-opinion review directly to the user's configured Direct-API model, Native OpenAI Codex, or Native CodeBuddy CLI engine via the zero-hook agy-powertools_external MCP server.
---

# External Subagent Delegation (Zero-Hook MCP)

Use this skill to delegate local-codebase subtasks or second-opinion reviews directly to the user's configured Direct-API custom provider model, Native OpenAI Codex, or Native CodeBuddy CLI engine (`子智能体 (Powertools)`) through `call_mcp_tool` on server `agy-powertools_external`. No PreInvocation hooks or wrapper subagents are required.

## 1. When to Delegate vs Keep on Parent Agent

- **Delegate to `agy-powertools_external`**:
  - Local codebase exploration, reading, searching, coding, refactoring, debugging, test execution, and independent code reviews.
  - Parallel independent slices across separate files or modules.
- **Keep on the parent agent**:
  - Browser automation, `search_web`, and third-party MCP servers or external SaaS integrations.
  - Direct-API external subagents use local workspace tools (`list_dir`, `glob_files`, `search_files`, `read_file`, `edit_file`, `write_file`, `run_command`), Native Codex workers run inside Codex's own sandbox (`read-only` or `workspace-write`), and Native CodeBuddy CLI workers run headless (`codebuddy -p --output-format stream-json --strict-mcp-config`) with strict 3-tier tool/permission enforcement (`read-only` / `workspace-write` / `workspace-exec`).

## 2. Available MCP Tools (`agy-powertools_external`)

Call these 3 tools directly with `call_mcp_tool`:

1. `external_list_workers`
   - Checks whether external subagents are enabled (`enabled: true/false`), inspects the user's configured default target and permission ceiling, reports local OpenAI Codex and CodeBuddy CLI availability plus their dynamic `codex.models` and `codebuddy.models` catalogs (with exact case-sensitive slugs and supported reasoning efforts), lists Direct-API providers, and returns live `activeWorkers` (marked with `stillRunning: true`) and `recentWorkers` (with context window occupancy and output speed telemetry).
   - Optional arguments: `forceCodexCatalog` (boolean, bypasses cache and refreshes both local Codex and CodeBuddy catalogs), `forceCodebuddyCatalog` (boolean, refreshes local CodeBuddy catalog).
2. `external_ask`
   - Fast single-turn question, architecture check, or second-opinion request across Direct-API, Native Codex, or Native CodeBuddy targets.
   - Arguments: `prompt` (required), plus optional `target`, `systemPrompt`, `reasoningEffort` (for Codex or CodeBuddy targets), `serviceTier` (for Codex targets), `images` (local image paths for Codex `--image`), `ephemeral` (boolean for Codex `--ephemeral` or CodeBuddy `--no-session-persistence`), `timeoutMs`.
3. `external_worker_run`
   - Full autonomous workspace subagent with background execution, live session persistence, diff tracking, and context window / tok/s telemetry.
   - Always pass `prompt` and the absolute project `cwd` when starting a worker or following up on a finished session. For `waitOnly: true`, pass the `sessionId` and omit `prompt` and `cwd`.
   - Optional arguments include `target`, `sessionId`, `role`, `permission`, `reasoningEffort` (for Codex or CodeBuddy targets), `serviceTier` (for Codex targets), `images` (local image paths for Codex `--image`), `ephemeral` (boolean for Codex `--ephemeral` or CodeBuddy `--no-session-persistence`, disables resume), `maxSteps` (max turns for Direct-API or `--max-turns` for CodeBuddy; unlimited when omitted for CLI backends), `timeoutMs` (total background execution time), `idleTimeoutMs`, `waitMs` (per-call wait), and `async` (boolean, uses `waitMs: 0` unless a positive `waitMs` is supplied).

## 3. Target Formats and Exact Model Slugs

- **Direct-API target**: `<providerId>::<model>` across the 4 Direct-API protocols (`openai`, `openai-responses`, `anthropic`, `gemini`).
- **Native OpenAI Codex targets**:
  - `codex::default` uses the user's local Codex CLI/Desktop default model from `~/.codex/config.toml`.
  - `codex::<exact_slug>` targets a specific Codex model. Always preserve the **exact case-sensitive slug** returned by `external_list_workers` (for example `codex::cpa/gpt-6.2-astra` or `codex::cpa/GPT-6.2-Astra`); never lowercase or rewrite model IDs.
  - Pass `reasoningEffort` only with an effort value listed in that model's `supportedReasoningEfforts` (for example `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`). Omit it to use the user's configured `externalCodexEffort` or the model default.
  - Pass `serviceTier` when overriding the Codex speed tier (for example `default`, `priority`, `fast`, `flex`, `ultrafast`). Omit it to use the user's configured `externalCodexServiceTier` or `~/.codex/config.toml`.
- **Native CodeBuddy CLI targets**:
  - `codebuddy::default` uses the user's local CodeBuddy CLI default model (omitting `--model`).
  - `codebuddy::<exact_slug>` targets a specific CodeBuddy model returned by `external_list_workers` (for example `codebuddy::step-5`, `codebuddy::hy4flash-free`, `codebuddy::deepseek-v4.1-flash`, `codebuddy::glm-5.4`). Always preserve the exact slug.
  - Pass `reasoningEffort` (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to map to `--effort`, or omit to use `externalCodebuddyEffort` / model default.
  - CodeBuddy subagents always pass `--strict-mcp-config` so local external MCP servers are isolated and cannot trigger recursive loops.

## 4. Long-Running Tasks and Non-Aborting Background Wait

Antigravity enforces a hard 3-minute (`180s`) deadline per MCP tool call. To prevent long-running tasks from being killed mid-work:

- **Decoupled background execution**. `external_worker_run` runs the worker in the background with a total execution ceiling (`timeoutMs`, default `1800000` = 30 min, up to `3600000` = 60 min). Native CLI workers check stdout/stderr (and Codex rollout) activity with a 15-minute inactivity timeout. Use `idleTimeoutMs` to override it within the total timeout. Each MCP call waits up to `waitMs`, which defaults to `120000` and clamps positive values to `50..150000`. Use `waitMs: 0` to return immediately.
- **Fast tasks (< `waitMs`)**: complete and return `{ ok: true, status: "completed", text, touchedFiles, ... }` in a single tool call with zero extra round trips.
- **Long tasks (> `waitMs`)**: cleanly yield `{ ok: true, status: "running", stillRunning: true, sessionId, phase, step, durationMs, contextWindow, usage, touchedFiles, resumeCommand, message }` without aborting the running worker.
- **Continue waiting with `waitOnly: true`**: whenever a call returns `stillRunning: true`, call `external_worker_run({ sessionId, waitOnly: true })` to wait for the next slice or retrieve the final result. Add `waitMs: 0` to check status immediately.
- **Never re-send the prompt or treat `stillRunning: true` as a failure**: re-sending the prompt is unnecessary because the worker is still making progress in the background. You can also inspect live running workers anytime via `external_list_workers`, or explicitly stop a worker from the Powertools UI Stop button.

## 5. Parallel Tasks and Multi-Turn Follow-Ups

- **Fresh task**: call `external_worker_run({ prompt, cwd, role, permission })` (omit `target` to use the user's configured default target).
- **Parallel tasks**: launch each independent worker with `external_worker_run({ prompt, cwd, waitMs: 0 })`. You can use `async: true` in place of `waitMs: 0`. This lets workers run concurrently even when Antigravity dispatches MCP calls serially. Launch all workers first, then call `external_worker_run({ sessionId, waitOnly: true })` for each active session to collect its result.
- **Follow-up on a finished session**: call `external_worker_run({ sessionId, prompt, cwd })` with a new prompt and the absolute workspace path. Direct-API replays persisted messages; Native Codex runs `codex exec resume` on the stored thread ID; Native CodeBuddy runs `codebuddy --resume <sessionId>` on the stored session ID.

## 6. Permission Ceiling and Disabled State

- External subagents run only when enabled in Powertools Settings (`externalSubagents: true`). When turned off, `external_ask` and `external_worker_run` return `{ ok: false, code: "disabled", error: "Powertools external subagents are disabled in Settings." }`.
- Permission tiers are strictly clamped downward to the user's configured `externalPermission` ceiling (`read-only`, `workspace-write`, `workspace-exec`):
  - Native Codex maps `read-only` to `-s read-only` and `workspace-write`/`workspace-exec` to `-s workspace-write`.
  - Native CodeBuddy strictly maps `read-only` to `--permission-mode dontAsk --tools Read,Glob,Grep,LSP` (disallowing write/exec tools), `workspace-write` to `--permission-mode acceptEdits` (disallowing `Bash`/`PowerShell`), and `workspace-exec` to `--permission-mode bypassPermissions` (with `CODEBUDDY_IS_SANDBOX` stripped from child env). Request only the minimum tier needed for the task.
