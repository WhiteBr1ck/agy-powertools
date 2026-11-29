# Compatibility

Tested target for version 1.6.1. This file records observed behavior, not a guarantee for future Antigravity releases.

## Test matrix

| Item | Tested | Result |
| --- | --- | --- |
| OS | Windows 11, NT 10.0.26100 | pass |
| Antigravity | 2.35.2 | pass |
| Electron/Chromium | Chromium 152 (`Chrome/152.0.7977.167`) | pass |
| Node.js | 24.20.0 local; CI-compatible floor 22.13 | pass |
| Agy Powertools | 2.17.1 upstream repository | no shared-file changes; extension is isolated |
| Native model selector injection | 2 providers / 10 models (`loadCatalog()` smoke check) | pass |
| Reasoning strength & single-open UX | Pre-select effort before model click, persisted across conversations | pass (DOM sandbox) |
| Reasoning parameter mapping | OpenAI, OpenAI Responses (`effort` + `summary: 'auto'`), Anthropic thinking budget, Gemini thinkingConfig | pass (unit) |
| 4-protocol SSE/JSON & streaming tool calls | `streamCompletion` + `streamTurnWithTools` (OpenAI, Responses, Anthropic, Gemini) | pass (unit/mock HTTP) |
| Web search & web fetch (proxy-aware) | `web_search` (Bing + Wikipedia fallback) & `web_fetch` (SSRF guard) live smoke + unit tests | pass |
| Chat-box direct tool loop & fallback | `chatToolsMode` (`off`/`web_readonly`/`full`), active workspace sync, graceful no-tool fallback | pass (mock CDP + DOM sandbox) |
| Conversation switch & empty-state layout | Reparenting into `.gap-y-3` / `[data-agy-supplier-thread]` inside `[data-testid="autoscroll-viewport"]` | pass (DOM sandbox) |
| Windows shell & workspace safety | `cmd.exe` `&&` chaining + `windowsVerbatimArguments`, `.gemini/antigravity/scratch` allowed, `plugin_data/config` blocked | pass |
| Hybrid mix switches + PreInvocation hook | `blindReviewMix` & `swarmMix` toggles, `mix-settings.json`, per-conversation hook dedup/deactivation | pass (unit + live `supplier_parallel`) |
| MCP server & tool-use subagent | `supplier_list_models/ask/parallel/agent_run/continue/status`, 4-protocol tools, `quorum`, `progress`, disk sessions | pass (unit + stdio child) |
| Health probe & cooldown fallback | Chinese cooldown / Retry-After parsing, EWMA latency, same-family fallback, unified console endpoints | pass (unit + mock HTTP) |

## Protocol coverage

- `openai`: live-tested with the local WorkBuddy and Baidu DuMate gateways (`supplier_parallel`, `tool_calls`, `reasoning_effort`, `reasoning_content`); multi-turn tool loop verified live & against mock HTTP server.
- `openai-responses`: parameter mapping, non-streaming reasoning, SSE deduplication, and streaming/non-streaming tool-use loop verified with unit & mock HTTP tests; not live-tested without external Responses credentials.
- `anthropic`: extended-thinking budget, SSE error events, non-streaming thinking, and streaming/non-streaming tool-use loop verified with unit & mock HTTP tests; not live-tested without external Anthropic credentials.
- `gemini`: `thinkingConfig.thinkingBudget`, JSON array responses, and streaming/non-streaming tool-use loop verified with unit & mock HTTP tests; not live-tested against external Gemini endpoint.

## Compatibility constraints

- The chat UI direct-connect relies on Antigravity's local CDP endpoint and these UI anchors:
  - `[data-testid="model-selector-trigger"]`
  - `[data-testid="model-selector-panel"]`
  - `[data-testid="agent-input-box"]`
  - `[data-testid="conversation-view"]`
  - `[data-testid="autoscroll-viewport"]`
- Supplier chat replies support text requests; composer image/file attachments show a notice and are not forwarded to supplier endpoints.
- Supplier chat replies are stored per conversation in page `localStorage` and are not written to Antigravity's server-side trajectory.
- Subagent & chat workspace tools enforce `realpathSync` containment within `cwd`, command policy checks, sensitive environment scrubbing, SSRF host blocking, and audit logging (`command-audit.jsonl`).

## Verification commands

```sh
npm --prefix extensions/agy-supplier-models run check
npm --prefix extensions/agy-supplier-models test
node --test tests/supplier-models.test.mjs
npm --prefix extensions/agy-supplier-models run package
```
