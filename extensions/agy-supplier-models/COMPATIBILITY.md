# Compatibility

Tested target for version 1.5.0. This file records observed behavior, not a guarantee for future Antigravity releases.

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
| 4-protocol SSE/JSON & error handling | UTF-8 split, BOM, CRLF, `<think>` split, HTTP 200 error, SSE error, Gemini array, empty guard | pass (unit/mock HTTP) |
| CDP injector & concurrency | Serialized throttled delta queue, concurrent `lastRequest` isolation, key redaction, `mixConfig` sync | pass (mock CDP) |
| SPA routing & DOM safety | `dispose()` restores native trigger, per-conversation state isolation, mid-stream route switch | pass (DOM sandbox) |
| Markdown & turn actions | CRLF code fences, inline code/`*` URL preservation, H1–H6, tables, `<hr>`, retry/delete/code copy | pass (DOM sandbox) |
| Hybrid mix switches + PreInvocation hook | `blindReviewMix` & `swarmMix` toggles, `mix-settings.json`, per-conversation hook dedup/deactivation | pass (unit + live `supplier_parallel`) |
| MCP server & tool-use subagent | `supplier_list_models/ask/parallel/agent_run/continue/status`, 4-protocol tools, `quorum`, `progress`, sandbox | pass (unit + stdio child) |
| Health probe & cooldown fallback | Chinese cooldown / Retry-After parsing, EWMA latency, same-family fallback, unified console endpoints | pass (unit + mock HTTP) |
| Live multi-model blind review | `supplier_parallel` across WorkBuddy (`glm-5.3`, `kimi-k3.1-pro` 503) & Baidu DuMate (`qwen3.8-max`) | pass (verified 200 + surfaced 503) |

## Protocol coverage

- `openai`: live-tested with the local WorkBuddy and Baidu DuMate gateways (`supplier_parallel`, `reasoning_effort`, `reasoning_content`); tool-use loop verified against mock HTTP server.
- `openai-responses`: parameter mapping, non-streaming reasoning, SSE deduplication, and multi-turn tool-use loop verified with unit & mock HTTP tests; not live-tested without external Responses credentials.
- `anthropic`: extended-thinking budget, SSE error events, non-streaming thinking, and multi-turn tool-use loop verified with unit & mock HTTP tests; not live-tested without external Anthropic credentials.
- `gemini`: `thinkingConfig.thinkingBudget`, JSON array responses, and multi-turn tool-use loop verified with unit & mock HTTP tests; not live-tested against external Gemini endpoint.

## Compatibility constraints

- The chat UI direct-connect relies on Antigravity's local CDP endpoint and these UI anchors:
  - `[data-testid="model-selector-trigger"]`
  - `[data-testid="model-selector-panel"]`
  - `[data-testid="agent-input-box"]`
  - `[data-testid="conversation-view"]`
- Supplier chat replies support text requests; composer image/file attachments show a notice and are not forwarded to supplier endpoints.
- Supplier chat replies are stored per conversation in page `localStorage` and are not written to Antigravity's server-side trajectory.
- Subagent workspace tools enforce `realpathSync` containment within `cwd`, command policy checks, sensitive environment scrubbing, and audit logging (`command-audit.jsonl`).

## Verification commands

```sh
npm --prefix extensions/agy-supplier-models run check
npm --prefix extensions/agy-supplier-models test
npm test
npm --prefix extensions/agy-supplier-models run package
```
