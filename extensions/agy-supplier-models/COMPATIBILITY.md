# Compatibility

Tested target for version 1.1.1. This file records observed behavior, not a guarantee for future Antigravity releases.

## Test matrix

| Item | Tested | Result |
| --- | --- | --- |
| OS | Windows 11, NT 10.0.26100 | pass |
| Antigravity | 2.35.2 | pass |
| Electron/Chromium | Chromium 152 (`Chrome/152.0.7977.167`) | pass |
| Node.js | 24.20.0 local; CI-compatible floor 22.13 | pass |
| Agy Powertools | 2.17.1 upstream repository | no shared-file changes; extension is isolated |
| Native model selector injection | 2 providers / 10 models | pass |
| Reasoning strength control | Default / low / medium / high / xhigh per model, persisted across conversations | pass |
| Reasoning parameter mapping | OpenAI, OpenAI Responses, Anthropic thinking budget, Gemini thinkingConfig | pass (unit) |
| Reasoning stream visibility | Live WorkBuddy response rendered a 290-character collapsible thinking block | pass |
| Existing conversation context | Mid-conversation switch read the full native trajectory, then summarized both prior requests correctly | pass |
| Existing conversation send | WorkBuddy OpenAI-compatible live request | pass |
| Markdown rendering | Live response produced heading, Python code block and unordered list in native column | pass |
| Stop generation | Live long-form request stopped before completion and rendered “已停止生成” | pass |
| Copy action | Completed replies expose the copy action; Markdown test turn rendered it | pass |
| New conversation title | Landing-page send created a titled conversation from the first prompt | pass |
| Native model fallback | Native Gemini request created a normal native conversation with zero supplier turns | pass |
| Native submenu switch | Selecting native “思考深度 → High” cleared supplier mode; one selection mark only, native chip restored | pass |
| New-chat landing send | auto-created real conversation + live supplier reply | pass |
| Empty conversation layout | native 768 px message column, right-aligned user bubble | pass |
| Native model mode | selecting a native model exits supplier mode; native sends unchanged | pass |
| Restart recovery | sidecar restarted from plugin configuration | pass |

## Protocol coverage

- `openai`: live-tested with the local WorkBuddy and Baidu DuMate gateways; `reasoning_effort` was accepted by WorkBuddy for `low`, `medium`, `high`, and `xhigh`, and `reasoning_content` was rendered in the chat UI.
- `openai-responses`: parameter mapping implemented and unit-tested; not live-tested in this environment.
- `anthropic`: extended-thinking budget mapping implemented and unit-tested; no Anthropic credential was available for a live test.
- `gemini`: `thinkingConfig.thinkingBudget` mapping implemented and unit-tested; no separate Gemini credential was used in this test run.

The untested protocol rows are implementation coverage, not passing live interoperability tests. A supplier can also silently ignore reasoning fields even though the HTTP request is accepted; the UI notes this limitation.

## Compatibility constraints

- The extension relies on Antigravity's local CDP endpoint and these UI anchors:
  - `[data-testid="model-selector-trigger"]`
  - `[data-testid="model-selector-panel"]`
  - `[data-testid="agent-input-box"]`
  - `[data-testid="conversation-view"]`
- Antigravity UI refactors can require selector updates. The injector fails visibly through the sidecar status page rather than modifying native model routing.
- Supplier replies support text requests. Composer image/file attachments are not forwarded to supplier endpoints.
- Supplier conversations and replies are stored per conversation in page localStorage and are not written to Antigravity's server-side trajectory.
- The plugin requires a debug port. The Windows launcher should use the proxy shortcut that passes `--remote-debugging-port=9222`; on other platforms the sidecar reads `DevToolsActivePort`.

## Verification commands

```sh
npm run check
npm test
npm run build:release
```

The repository test suite includes `tests/supplier-models.test.mjs`, which validates manifests, version alignment, sidecar isolation, and the provider catalog helpers.