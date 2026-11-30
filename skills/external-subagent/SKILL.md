---
name: external-subagent
description: Delegate local-codebase coding, refactoring, debugging, testing, or second-opinion review directly to the user's configured Direct-API model or Native OpenAI Codex engine via the zero-hook agy-powertools_external MCP server.
---

# External Subagent Delegation (Zero-Hook MCP)

Use this skill to delegate local-codebase subtasks or second-opinion reviews directly to the user's configured Direct-API custom provider model or Native OpenAI Codex engine (`子智能体 (Powertools)`) through `call_mcp_tool` on server `agy-powertools_external`. No PreInvocation hooks or wrapper subagents are required.

## 1. When to Delegate vs Keep on Parent Agent

- **Delegate to `agy-powertools_external`**:
  - Local codebase exploration, reading, searching, coding, refactoring, debugging, test execution, and independent code reviews.
  - Parallel independent slices across separate files or modules.
- **Keep on the parent agent**:
  - Browser automation, `search_web`, and third-party MCP servers or external SaaS integrations.
  - Direct-API external subagents use local workspace tools (`list_dir`, `glob_files`, `search_files`, `read_file`, `edit_file`, `write_file`, `run_command`), while Native Codex workers run inside Codex's own sandbox (`read-only` or `workspace-write`).

## 2. Available MCP Tools (`agy-powertools_external`)

Call these 4 tools directly with `call_mcp_tool`:

1. `external_list_workers`
   - Checks whether external subagents are enabled (`enabled: true/false`), inspects the user's configured default target and permission ceiling, reports local OpenAI Codex availability plus its dynamic `codex.models` catalog (with exact case-sensitive slugs and per-model `supportedReasoningEfforts`), lists Direct-API providers, and returns live `activeWorkers` and `recentWorkers` (with context window occupancy and output speed telemetry).
   - Optional argument: `forceCodexCatalog` (boolean, bypasses the 60s Codex catalog cache).
2. `external_ask`
   - Fast single-turn question, architecture check, or second-opinion request across Direct-API or Native Codex targets.
   - Arguments: `prompt` (required), plus optional `target`, `systemPrompt`, `reasoningEffort` (for Codex targets), `timeoutMs` (default `300000` ms).
3. `external_worker_run`
   - Full autonomous workspace subagent with live session persistence, diff tracking, and context window / tok/s telemetry.
   - Arguments: `prompt` (required), plus optional `target`, `sessionId` (to continue an existing Direct-API or Codex session with full history), `role`, `cwd` (pass the explicit target workspace on fresh runs; follow-ups inherit the saved workspace unless overridden), `permission`, `reasoningEffort` (for Codex targets), `maxSteps`, `timeoutMs`, `async` (boolean).
   - Direct-API `maxSteps` defaults to `0` (unlimited). Pass a positive integer to cap the number of steps. For both backends, `timeoutMs` defaults to `0` (no total deadline) in sync and async mode. Pass a positive integer in milliseconds to enforce a total budget.
   - Without a total deadline, Direct-API streaming still times out after 5 minutes waiting for the first byte or 3 minutes of inactivity (reset by each chunk or heartbeat). Workspace commands retain their individual timeouts, and workers can still be actively stopped.
   - **Important (MCP ~180s host timeout and parallel serialization)**: MCP clients commonly enforce a ~180s per-call hard timeout and serialize concurrent blocking calls to the same MCP server. For heavy/long-running tasks or multi-worker parallel fan-out, pass `async: true` so each launch returns immediately with `sessionId` and `runId` while workers execute truly in parallel in the background.
4. `external_worker_status`
   - Inspect live progress or wait (bounded up to `120000` ms per call) for one or more async workers launched via `external_worker_run({ async: true })`.
   - Arguments: `sessionId` (string) or `sessionIds` (string array for batch waiting), `waitMs` (0 for instant snapshot, up to 120000ms), `waitFor` (`"all"` or `"any"`, default `"all"`), `includeResult` (boolean, default `true`, returns full final `text`, `touchedFiles`, and telemetry once finished).

## 3. Target Formats and Exact Model Slugs

- **Direct-API target**: `<providerId>::<model>` across the 4 Direct-API protocols (`openai`, `openai-responses`, `anthropic`, `gemini`).
- **Native OpenAI Codex targets**:
  - `codex::default` uses the user's local Codex CLI/Desktop default model from `~/.codex/config.toml`.
  - `codex::<exact_slug>` targets a specific Codex model. Always preserve the **exact case-sensitive slug** returned by `external_list_workers` (for example `codex::cpa/gpt-6.2-astra` or `codex::cpa/GPT-6.2-Astra`); never lowercase or rewrite model IDs.
  - Pass `reasoningEffort` only with an effort value listed in that model's `supportedReasoningEfforts` (for example `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`). Omit it to use the user's configured `externalCodexEffort` or the model default.

## 4. Async Parallel Tasks, Batch Waiting, and Multi-Turn Follow-Ups

- **Always pass `cwd`**: Explicitly pass the user's target workspace directory as `cwd` on every fresh `external_worker_run` call.
- **Short single task**: call `external_worker_run({ prompt, cwd, role, permission })` synchronously (keep under ~2 minutes), or use `external_ask` for quick single-turn questions.
- **Heavy tasks or parallel multi-worker fan-out (Recommended)**:
  1. Launch each worker with `external_worker_run({ async: true, cwd, role, permission, prompt })` (each call returns immediately with `sessionId` and `runId`, avoiding host call serialization and ~180s timeouts).
  2. Wait and collect results in one call via `external_worker_status({ sessionIds: [id1, id2, id3], waitMs: 90000, waitFor: "all" })` (or `waitFor: "any"` to handle results as soon as each worker completes). If `timedOut: true`, report live progress to the user and call `external_worker_status` again until `done: true`.
- **Context budget**: Start with `external_worker_run({ cwd, prompt, contextWindow: "512k" })` to override the model default for this session. Omit the field (or use `0`) on a new session to use the model default. Resume with `external_worker_run({ sessionId, prompt })` to inherit the saved override, `external_worker_run({ sessionId, prompt, contextWindow: 0 })` to clear it, or pass a new budget to replace it. Values above a known model limit are rejected.
- **Follow-up on an existing session**: pass the returned `sessionId` back into `external_worker_run({ sessionId, prompt, async: true })` (or synchronous `async: false`) to continue that session automatically (Direct-API replays persisted messages; Native Codex runs `codex exec resume` on the stored thread ID).

## 5. Permission Ceiling and Disabled State

- External subagents run only when enabled in Powertools Settings (`externalSubagents: true`). When turned off, `external_ask` and `external_worker_run` return `{ ok: false, code: "disabled", error: "Powertools external subagents are disabled in Settings." }`.
- Permission tiers are strictly clamped downward to the user's configured `externalPermission` ceiling (`read-only`, `workspace-write`, `workspace-exec`). Native Codex maps `read-only` to `-s read-only` and `workspace-write`/`workspace-exec` to `-s workspace-write`, never bypassing approvals or sandboxing. Request only the minimum tier needed for the task.
