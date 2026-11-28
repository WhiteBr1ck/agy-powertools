<div align="center">
  <img src="assets/logo.svg" width="72" height="72" alt="Agy Powertools Logo" />
  <h1>Agy Powertools</h1>
  <p><strong>Native enhancement plugin for Antigravity 2.0</strong></p>
  <p>Multilingual UI, context &amp; usage stats, compact layout, session branching &amp; editing, multi-account switching, no-TUN proxy, SSH &amp; WSL2 support</p>
  <!-- plugin-badges:start -->
  <p>
    <a href="https://github.com/WhiteBr1ck/agy-powertools/releases"><img src="https://img.shields.io/github/v/release/WhiteBr1ck/agy-powertools?label=Release&color=2563eb" height="20" alt="Release" /></a>
    <a href="https://github.com/WhiteBr1ck/agy-powertools/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/WhiteBr1ck/agy-powertools/ci.yml?label=CI" height="20" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/WhiteBr1ck/agy-powertools?label=License&color=16a34a" height="20" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Antigravity-2.35.0-0f172a" height="20" alt="Antigravity 2.35.0" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933" height="20" alt="Node.js >= 22.13" />
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20WSL2-475569" height="20" alt="Platform" />
  </p>
  <!-- plugin-badges:end -->
  <p><a href="README.md">简体中文</a> | <a href="docs/README_ZH_TW.md">繁體中文</a> | <strong>English</strong> | <a href="docs/README_FR.md">Français</a> | <a href="docs/README_JA.md">日本語</a> | <a href="docs/README_KO.md">한국어</a> | <a href="docs/README_DE.md">Deutsch</a> | <a href="docs/README_ES.md">Español</a> | <a href="docs/README_RU.md">Русский</a> | <a href="docs/README_VI.md">Tiếng Việt</a> | <a href="docs/README_PT_BR.md">Português (BR)</a></p>
  <p>
    <a href="#screenshots">Screenshots</a> |
    <a href="#features">Features</a> |
    <a href="#installation">Installation</a> |
    <a href="#configuration">Configuration</a> |
    <a href="#changelog">Changelog</a>
  </p>
</div>

<p align="center">
  <img src="docs/images/hero-workspace.png" alt="Agy Powertools workspace" width="100%" />
</p>

> Attaches to Antigravity 2.0 over the local debugging interface and reads local SQLite and JSONL session files in read-only mode. It does not patch client installation files or open external web pages.

---

## Screenshots

<table>
  <tr>
    <th width="50%">Context Window &amp; Speed Stats</th>
    <th width="50%">Overview Task Progress &amp; Quota</th>
  </tr>
  <tr>
    <td>
      <img src="docs/images/card-composer.png" alt="Context window and speed stats" width="100%" />
      <p>Check context usage, cache reuse, and generation speed next to the model selector, with an optional perimeter quota ring around the composer.</p>
    </td>
    <td>
      <img src="docs/images/card-overview-panel.png" alt="Overview task progress and quota" width="100%" />
      <p>Track live execution steps, per-step durations, and remaining model quotas in the right Overview panel; click section headers to collapse.</p>
    </td>
  </tr>
  <tr>
    <th>Usage Overview (Light)</th>
    <th>Usage Overview (Dark)</th>
  </tr>
  <tr>
    <td>
      <img src="docs/images/card-dashboard-light.png" alt="Usage overview in light theme" width="100%" />
      <p>Defaults to the current weekly quota cycle, displaying request counts, tokens, cache hit rate, estimated cost, a 53-week heatmap, and model health.</p>
    </td>
    <td>
      <img src="docs/images/card-dashboard-dark.png" alt="Usage overview in dark theme" width="100%" />
      <p>Follows the client light and dark themes, comparing token share, cost share, cache hit rate, and speed across models.</p>
    </td>
  </tr>
  <tr>
    <th>Requests &amp; Cache Anomalies</th>
    <th>Multi-Account &amp; Quota Manager (Off by default)</th>
  </tr>
  <tr>
    <td>
      <img src="docs/images/card-requests.png" alt="Request events and cache anomalies" width="100%" />
      <p>Filter requests by account, model, conversation, and status, and flag short-interval cache drops while ignoring cold starts and compactions.</p>
    </td>
    <td>
      <img src="docs/images/card-accounts.png" alt="Multi-account switching and quota management" width="100%" />
      <p>Store and switch multiple Google accounts locally via OS native keyrings, with 5-hour and weekly quota views in one place.</p>
    </td>
  </tr>
  <tr>
    <th>Language &amp; Display Settings</th>
    <th>No-TUN Proxy (Off by default)</th>
  </tr>
  <tr>
    <td>
      <img src="docs/images/card-settings.png" alt="Language and display settings" width="100%" />
      <p>Choose from nine interface languages, and toggle compact layout, user bubble tint, and quota halo window.</p>
    </td>
    <td>
      <img src="docs/images/card-proxy.png" alt="No-TUN application proxy settings" width="100%" />
      <p>Route only Antigravity through HTTP or SOCKS5 with built-in connectivity checks, Force HTTP/1.1, and in-app update verification.</p>
    </td>
  </tr>
</table>

---

## Features

- **Multilingual UI**: Localizes Powertools panels, common Antigravity menus, permission dialogs, settings, and Swarm iframes while leaving chat text and code blocks untouched.
- **Context and speed telemetry**: Adds a context usage ring (with cache reuse, compaction count, and Orchestrator planner/executor bars) and a speed dial (`tok/s`, TTFT, model vs. tool duration, and estimated session cost) next to the composer, including subagent stats.
- **Local usage and request dashboard**: Adds a `Powertools` sidebar page combining Desktop and `agy` CLI usage, with usage overview (53-week heatmap, token/cost donuts, model table), per-request log, short-interval cache anomaly flags, one-click error copy, quota estimates, and official API pricing refresh.
- **Compact layout and live stage updates**: Keeps your client font size while tightening line height and block spacing; reports short progress updates during multi-step tool runs and folds them into the top duration header once finished.
- **Session branching and inline editing**: Fork a new chat from any reply or conversation menu with full history preserved (including chats that used subagents), or edit a sent message in place using Antigravity's native composer.
- **Multi-account switching (off by default)**: Uses Windows Credential Manager, macOS Keychain, or Linux Secret Service to keep multiple Google accounts isolated without plaintext tokens; check 5-hour/weekly quotas and switch from the sidebar, with optional auto-switch on depletion.
- **No-TUN application proxy (off by default)**: Injects proxy flags and environment variables for Antigravity alone on relaunch, with HTTP CONNECT / SOCKS5 testing, cold-start prompts, and optional `GODEBUG=http2client=0` to reduce `EOF` disconnects.
- **SSH remote and WSL2 support**: Reads remote session, subagent, and dashboard metrics in desktop `SSH` windows over local OpenSSH without installing anything on the server; supports Windows Antigravity with built-in WSL2 backends across NAT and Mirrored networking, hybrid credential storage, and relaunch delegation.
- **File context menu and small utilities**: Right-click file links or Files tree entries to attach to chat, open, reveal in folder, copy the file, or copy its path (including LAN NAS / SMB paths on Windows); adds collapsible Overview Task Progress and Quota panels, titlebar unread counts, optional composer quota ring, and optional user bubble tint.

---

## Useless Features (But Cool)

<p align="center">
  <img src="docs/images/card-border-beam.webp" alt="Working composer border beam preview" width="100%" />
</p>

- **Working composer border beam (off by default)**: Inspired by [border-beam-ios](https://github.com/ismnoiet/border-beam-ios), powered by a lightweight rounded-rectangle SDF WebGL shader. Glides a smooth comet and soft inner glow at constant speed around the composer while the agent is working, then fades out to zero idle CPU/GPU cost once the turn finishes. Cross-fades seamlessly with the Composer Quota Halo when both are enabled, and includes 6 palettes (`Gemini`, `Aurora`, `Colorful`, `Neon`, `Accent`, `Quota`) plus a live **Try preview** button in Settings.

---

## Installation

> Requirements: Antigravity installed and started at least once. Uses local Node.js `>= 22.13` or falls back to Antigravity's bundled `agy-node`. No `npm install` or admin privileges needed.

### Option 1: Let an Agent install it (recommended)

Send this prompt to Antigravity or another local coding agent:

> Please install Agy Powertools from https://github.com/WhiteBr1ck/agy-powertools . Read README_EN.md and docs/INSTALL_AGENT.md first, and run the unified installer provided by the project using local Node.js or Antigravity's bundled runtime. Keep all other plugins, account settings, and chat history intact, and do not force-close the running client. Verify the installed version afterward and remind me if a client restart is needed.

See [Agent installation guide](docs/INSTALL_AGENT.md) for details.

### Option 2: Command line

Download and extract the latest ZIP from [Releases](https://github.com/WhiteBr1ck/agy-powertools/releases) (or clone this repository), then run:

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux / WSL2
sh ./install.sh
```

Reinstalling keeps your saved settings and does not force-close Antigravity. Restart Antigravity once you finish your current task; **Powertools** will appear in the left sidebar. On macOS, no duplicate `.app` launcher is created: opening the original `Antigravity.app` automatically relaunches once with the debug flag when needed (with built-in loop protection, and a toggle in Settings or Plugins -> Powertools to switch to manual restart anytime).

### Updates and uninstall

- **In-app updates**: Go to **Powertools -> Settings -> About -> Check for updates** and click **Install update**. Packages are SHA-256 verified and roll back automatically if startup fails.
- **Uninstall**: Run `powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1` (Windows) or `sh ./uninstall.sh` (macOS / Linux / WSL2). Append `--keep-settings` to keep your preferences. Native chat history, accounts, and other plugins are untouched.

---

## Configuration

Every setting applies live in **Powertools -> Settings** and saves automatically (**Restore defaults** is at the bottom).

<details>
<summary><strong>Expand all settings, environment variables, and paths</strong></summary>

### Interface & display

| Setting | Default | Description |
| --- | --- | --- |
| Enable Powertools | On | Master switch; pauses all UI enhancements while keeping saved settings |
| Language | `简体中文` | Choose one of nine interface languages |
| Local font and weight | Client defaults | Search by localized or family name and select to apply. Weight can be set independently. Reset restores both defaults. The built-in terminal uses its client font |
| Compact layout | On | Tightens line height (`1.4`), block spacing, and tool rows while keeping client font size |
| Tint user message bubbles | Off | Adds a tint and border to user messages (Accent, 5 presets, custom color, and 10%-100% blend slider) |
| Always show conversation outline | On | Keeps the turn navigation rail visible in multi-turn chats |
| Keep Overview open when switching chats | On | Preserves the right Overview panel open state across conversations |
| Conversations per project | `Default (6)` | Controls visible chats per project in the sidebar (`Default (6)`, `1-10`, or `Show all`) |
| Drop folders onto the sidebar | On | Create or open projects by dropping local folders onto the sidebar in a local window |
| Pin dropped projects | Off | Pin projects created or opened by dropping folders |
| Sidebar running border beam | Off | Draws an SVG comet that follows the rounded perimeter of running sidebar chats (follows composer palette by default or picks its own, optional hide native four-dot spinner and Live preview; amber alert on waiting) |
| Sidebar running conversations group | Off | Pins a collapsible Running section at the top of the sidebar showing all active chats, projects, active subagents, and waiting-for-confirmation alerts; hides when idle |
| Taskbar unread badge | On | Shows `(N)` unread count in the window and taskbar title when background chats finish |

### Telemetry & progress

| Setting | Default | Description |
| --- | --- | --- |
| Default Overview range | `Current weekly quota` | Choose weekly quota cycle, Today, 24h, Yesterday, This week, This month, 30d, or All time |
| Context ring | On | Shows context usage ring, cache reuse breakdown, and Orchestrator per-model bars |
| Speed & statistics | On | Shows the speed dial and opens session telemetry and estimated cost |
| Task progress | On | Collapsible Overview section with checklist progress, live phase, and step durations |
| Show quota in Overview | Off | Collapsible Overview section showing 5-hour and weekly remaining quotas |
| Titlebar quick overview | Off | Adds a top-right titlebar Powertools trigger to open the full 6-tab popover over your current chat |
| Composer quota halo | Off | Draws remaining quota clockwise around the composer card (emerald, amber, or red) |
| Quota halo window | `Auto (lower)` | Choose `Auto (lower)`, `Weekly limit`, or `5-hour limit` when the halo is enabled |
| Working composer border beam | Off | Animates a smooth border beam around the composer while working (zero idle cost), transitions cleanly with the quota halo, with 6 palettes and Live preview |
| Subagent context & telemetry | On | Shows per-subagent model, context usage, tokens, cache hit rate, speed, and cost |
| Turn duration / Expand tools | On | Shows total duration on finished turns and expands tool details on click |
| Turn footer telemetry | Off | Displays per-turn model, cache hit rate, input/output tokens and estimated cost in finished reply footers with full breakdown on hover |

### Enhancements, Accounts, Proxy & Experimental Context

| Setting | Default | Description |
| --- | --- | --- |
| Stage updates | On | Reports brief progress updates during tool runs and folds them on completion |
| Parallel search & read | Off | Guides the agent to batch file searches and reads in one turn |
| Full-text search in native picker | On | Extends the native conversation search modal to search message bodies, code blocks, and commands, jumping straight to the matched turn |
| Branching / Message edit / File menu | On | Native session branching, inline message editing, and local/NAS/Files tree context menu (with dynamic Open With apps and `#L:C` jump) |
| Recognize pasted SSH commands | On | Extracts `user@host:port` when pasting `ssh -p PORT user@host` into Create New Project -> SSH Host (discards appended passwords) |
| Enable multi-account switching | Off | Opt-in with risk notice; sidebar switcher, list/card views, 5H/weekly toggle, and auto-switch |
| Application proxy (no TUN) | Off | Protocol/host/port fields, connectivity checks, cold-start prompt, and Force HTTP/1.1 |
| Multi-device usage sync | Off | Merge usage stats across devices via a shared folder (`syncDir`) or SSH (`syncSshHosts`, with 1-click detected hosts) without syncing chat text; includes Overview device filter, Usage by device donut chart, Copy Agent setup prompt, `scripts/sync.mjs`, and [SYNC_AGENT.md](docs/SYNC_AGENT.md) |
| Context target (Experimental) | `Default` | Choose `Default`, `256K`, `500K`, or `1M` (`Default` leaves native settings unchanged) |

### Environment variables & paths

| Name / Path | Description |
| --- | --- |
| `ANTIGRAVITY_USER_DATA_DIR` | Custom Antigravity user-data directory for isolated profiles |
| `ANTIGRAVITY_CLI_DATA_DIR` | Custom `agy` CLI data directory (defaults to `~/.gemini/antigravity-cli`) |
| `AGY_POWERTOOLS_SYNC_DIR` | Default shared folder path for multi-device usage sync |
| `AGY_POWERTOOLS_DEVICE_NAME` | Default device alias shown in multi-device usage filters |
| `ANTIGRAVITY_CDP_PORT_FILE` | Explicit path to `DevToolsActivePort` (also honors `AGY_BROWSER_ACTIVE_PORT_FILE`) |
| `~/.gemini/config/plugins/agy-powertools/` | Installed plugin files and runtime scripts |
| `~/.gemini/antigravity/plugin_data/agy-powertools/` | Saved settings, account metadata, quota samples, and pricing cache |

</details>

---

## Changelog

### v2.17.1
- **Unified concentric dual-ring composer quota indicator for simultaneous 5-hour and weekly limits (closes #136, incorporating PR #137 concept, thanks `@CryingCamel`)**: Adds `5h + Weekly` under **Settings -> Stats & Chat -> Quota window**, merging both limits into one unified button with a `17x17` Apple-style concentric dual-ring SVG (outer ring = 5h, inner ring = weekly, independently colored rings and `94% / 77%` labels opening one unified Account Quota popover; degrades cleanly to a single ring for single-bucket models and honors muted, icon-only, and narrow responsive modes).
- **Preserve nested subagent expand toggles on single-line Overview rows with hover full-title tooltips (closes #132, referencing PR #134, thanks `@PIGzyj233`)**: Keeps Overview subagent rows compact and single-line (`32px`), mounts a React-safe inline expand proxy button for nested parent rows (with `expand_more` fallback and live child-count observation), and attaches Powertools theme-adaptive hover tooltips to subagent titles to reveal full untruncated names.
- **Continuous speed sliders for Working Composer Beam and Sidebar Running Beam (closes #127)**: Adds `0.25x - 2.0x` continuous speed sliders (default `1.0x`, step `0.05x`, portable across settings export/import) under **Motion & Sidebar** with live smooth WebGL phase adjustment and synchronized Settings preview.
- **Fix in-app updater infinite retry deadlock when a newer release supersedes the 12h cache (closes #124)**: Returns structured `VERSION_CHANGED` metadata while immediately refreshing `update-check.json` on the backend; About, the floating reminder banner, and the Aux Pane automatically sync to the newest version and offer a **Check again** button on install failure.
- **Fix macOS direct launcher no-op and cold-start auto-relaunch logout (closes #126, closes #128, incorporating PR #129, thanks `@statertly-pixel`)**:
  - Filters Electron Helper binaries out of `RECORDED_NODE` and self-heals previously generated `.app` wrappers on upgrade (#126 / PR #129);
  - Adds a cold-start settle grace (`missingPortPolls >= 2`) before macOS auto-relaunch, gracefully terminates the main process first and drains the entire `.app/Contents/` tree (including `Contents/Frameworks/` Helpers and `language_server`), drops `-n` from `/usr/bin/open`, and scrubs residual env vars in `cleanGuiEnv`.
- **Persistent incremental DB event cache and faster dashboard/quota RPCs (incorporating and hardening PR #122, thanks `@lnb-git`)**: Persists `.db/-wal` stamped event entries in `db-events-cache.json` and avoids unnecessary forced full SQLite rescans in `dashboard` and `quota.observe`, hardened with filename regex validation, hydrated event schema validation + normalization, and immediate disk flush on explicit `force: true`.
- **Add Brazilian Portuguese (`pt-BR`) localization for 11 supported languages (incorporating and completing PR #123, thanks `@weesrnp`)**: Brings `pt-BR` to 100% `v2.17.1` parity across all 724 `uiEntries`, wires `pt-BR` into `lib/translator.mjs`, rebuilds `lib/calendar-vendor.js` with `ptBR`, adds [docs/README_PT_BR.md](docs/README_PT_BR.md), and adds `Português (BR)` across all 11 README switcher bars.

### v2.17.0
- **New "Advanced" Settings tab (6th category; all experimental AI features opt-in and off by default with zero-byte lazy loading)**:
  - **Thinking translation (Beta)**: Ships with zero-login **Google Translate** (`translateHtml` + `gtx` + Microsoft Edge fallback over the plugin proxy channel) out of the box, plus optional custom AI streaming translation. Strictly scoped to Thinking collapsible blocks while preserving fenced/inline code, URLs, and identifiers via placeholder masking; supports Translated-only or Bilingual display, automatic viewport-lazy or manual trigger, flush-left per-block Original/Translated toggling, full-block cache backfill after streaming for instant zero-reload re-opening, and automatic cleanup of the `0600` 7-day local cache when disabled.
  - **Composer intent prediction (Beta)**: Generates next-prompt suggestions when a reply finishes and the main composer is empty, plus on-demand generation when explicitly clicking or keyboard-focusing the empty composer of an unpredicted idle thread (zero API calls while browsing sidebar history). After a `160ms` grace delay, gently cycles playful 10-language loading prompts inline before fading into muted gray ghost text with a subtle `Tab` hint (accepting inserts without sending; deleting back to empty immediately restores the cached turn suggestion from memory; typing, pasting, IME composition, or `Esc` dismisses and aborts in-flight requests; zero disk persistence).
  - **Multi-protocol Custom Providers and unified Model selection**: Upgrades [proxy.mjs](lib/proxy.mjs) for POST, JSON, and SSE streaming; manages multiple named providers in a dedicated `0600` local `ai-providers.json` file (isolated from settings export/import). The Add/Edit Provider dialog reuses Pricing's segmented control for **OpenAI-compatible**, **OpenAI Responses**, **Anthropic-compatible**, and **Gemini-compatible** protocols, with an eye visibility toggle for API keys, one-click model fetching with searchable multi-select, and connectivity testing, paired with unified dropdown model selectors below for default, translation, and prediction tasks.
- **Quiet composer indicators and MD3 Expressive wavy quota popover (closes #115, closes #116)**:
  - Adds **Composer indicator style** (`Semantic` / `Muted gray`) and **Icon only** mode (hiding inline numbers for a minimal Codex-style footer across main and subagent composers), plus a **Monochrome** tone option for the Composer Quota Halo.
  - Adds an opt-in **Composer quota indicator** (off by default) with an independent **Quota window** selector (`Auto (lower)` / `5-hour limit` / `Weekly limit`) tracking the active model's pool, opening a redesigned `268px` compact Account Quota popover with **Material 3 Expressive wavy progress bars** (sinusoidal active track, 4px gap, straight inactive track, end stop dot) and clear group typography hierarchy.
- **Pin Overview panel in narrow windows (closes #114)**: Adds **Pin Overview in narrow windows** (off by default) under the renamed **Motion & Sidebar** tab along with a monochrome inline push-pin toggle in the Overview header (outline when unpinned, solid fill when pinned), promoting narrow-window layout to stay docked while respecting manual collapse.
- **Settings and Quick Popover polish**:
  - Persists the last visited tab and Settings category across Quick Popover close/reopen and conversation switches;
  - Renames the second Settings tab to **Motion & Sidebar** and standardizes uneven text pill groups (translation engine/display/trigger, indicator style, halo tone, sidebar beam style) into clean uniform dropdown selectors;
  - Full 10-language localization across all new UI controls and playful loading prompts with comprehensive test coverage.

### v2.16.14
- **Fix Windows account-switch regression reporting `process-list-unavailable` and skipping credential restore (closes #120)**: Rewrites `listWindowsCredentialWriters()` in [relaunch-worker.mjs](scripts/relaunch-worker.mjs) to avoid slow unbounded `tasklist /FI USERNAME` timeouts by running fast unfiltered `tasklist /FO CSV /NH` first, skipping non-matching `PID 0` (`System Idle Process`), and narrowing per matched `IMAGENAME + USERNAME` with localized zero-match support only when writers are present.
- **Fix WSL2 proxy relaunch failures and `not-applied` mismatch loops (closes #113)**: Always copies `relaunch-worker.mjs` to Windows `%TEMP%` with matching `cwd` (avoiding 9P UNC stalls past the 6s ACK timeout), forwards and allowlists `--wsl-distro=<distro>`, and propagates/cleans up proxy variables, `AGY_POWERTOOLS_PROXY_SPEC`, and `GODEBUG` via unidirectional `WSLENV` `/u` entries for WSL2 jobs.
- **Prefer `node:sqlite`-capable Node 22.5+ runtimes on SSH remote hosts (incorporating PR #117, thanks `@dubhe`)**: Updates [ssh-remote.mjs](lib/ssh-remote.mjs) to probe `nvm`, `fnm`, `mise`, `asdf`, `volta`, and `~/.antigravity-hub-server/bin/agy-node` for the highest `node:sqlite`-capable Node runtime with anchored version-segment filtering and `set -e` safety.

### v2.16.13
- **Switch CNY currency conversion to silent automatic live exchange rates (hardcoded `6.7` fallback, zero rate UI)**: Adds `createExchangeRateStore` in [pricing.mjs](lib/pricing.mjs) fetching free public USD-to-CNY rates via `createProxyFetcher()` (`open.er-api.com` with `api.frankfurter.app` fallback, 24h local cache, silent `6.7` fallback when offline) and removes the manual rate input and Pricing note from the UI.
- **Fix missing per-turn footer telemetry and `...` branch button on Antigravity 2.35.2 (closes #111)**: Introduces a clean `findResponseActionRow()` helper that walks single-turn ancestors past `[data-turn-content]` / `worked-for-collapsible`, unwraps single-button tooltip wrappers, and falls back across attributes, icon ligatures, linked tooltips, and React fiber metadata while restoring `responseDoneCache` caching.
- **Preserve Quick Popover width using available left space on narrower windows (closes #110, incorporating PR #109, thanks `@qimengdunjia`)**: Replaces fixed `64vw` shrinking with measured `--pt-qp-max-w` space to keep the wide two-column layout across `960px–1468px` viewports and cleans up on close, disable, and dispose.
- **Add Vietnamese (`vi`) localization and `docs/README_VI.md` (incorporating PR #112, thanks `@nhattuan612`)**: Expands Powertools to 10 supported languages with full `uiEntries` parity, `Worked for` / `Đã xử lý` regex alignment, and `Tiếng Việt` links across all 10 READMEs.

### v2.16.12
- **Redesigned categorized Settings UI with cross-category live search**: Reorganizes Settings into 5 top segmented categories (General, Beams & Sidebar, Stats & Chat, Accounts & Proxy, System) paired with a live cross-category search box; nests 4 subordinate toggles (hide four-dot spinner, quota halo window, click timing for tools, auto-pin dropped projects) inside their parent drawers, removes 3 duplicate page-level view rows while preserving persistence, consolidates Export / Import / Reset into one clean row, streamlines descriptions, and keeps About visible at the bottom.
- **Add Inner pulse and Outer pulse styles for Sidebar running border beam**: Features a razor-thin 1px animated rim with 3 coprime asynchronous drifting/breathing light pools, continuous hue flow for multicolor palettes, compact clip-free outer glow, fixed preview stage size with zero shift, full 9-language localization, and light/dark contrast tuning while keeping Bottom sweep as default.
- **Add hybrid macOS one-step direct launch (closes #87, closes #101, incorporating PR #105, thanks `@puyialeng233-spec`)**: Ships shared live-config launcher [launch-macos.mjs](scripts/launch-macos.mjs) plus macOS-only Settings controls (Create / Reveal in Finder / Delete launcher app and Copy launch command) managing an opt-in `LSUIElement` `~/Applications/Antigravity (Powertools).app` with automatic `.icns` sync and `lsregister -f/-u` cleanup.
- **Add Token unit toggle, lightweight CNY currency display, and hour-level duration formatting**:
  - Adds **Token unit** (`K / M / B` international with `>= 1B` carry, or Chinese `万 / 亿` and Traditional Chinese `萬 / 億`) across Overview, Requests, Context Window, Session Stats, Subagents, and Turn Footer;
  - Adds **Display currency** (`USD $` / `CNY ¥`) with zero external network dependencies, built-in `7.2` reference rate, and optional custom rate override across all cost views and Pricing;
  - Carries durations `>= 1h` to hours/minutes/seconds (`21h 53m 18s` / `21小时53分18秒`) in Session Stats and Subagent telemetry, and `h:mm:ss` in Overview Progress clocks.
- **UI polish and interaction fixes**: Fixes Context Ring auto-popping the first subagent tooltip on open (requires `:focus-visible` keyboard focus) and scopes subagent tooltips strictly to the subagent name; removes redundant tooltips on Overview Progress orb/headline; removes the unused Cache window row from Session Stats; replaces the broken `stop` ligature on Stop preview buttons with a crisp inline SVG icon.
- **Backend reliability and security hardening (selectively incorporating PR #102, PR #103, PR #105, PR #106, thanks `@puyialeng233-spec`)**:
  - Explicitly sets `NODE_USE_ENV_PROXY: "0"` in `sidecar.json` and update workers to neutralize inherited host proxy flags;
  - Matches `language_server_windows_*.exe` and `agy.exe` with fail-closed `tasklist` validation, preserves custom `ANTIGRAVITY_USER_DATA_DIR`, enforces fail-closed credential email checks and `.NET JavaScriptSerializer` parsing, and adds strict multi-account quota attribution guards and concurrent-switch locks;
  - Adds `submitting` phase, monotonic `requestId`, and `lastUpdateActionAt` in `sidecar-ui.mjs` to eliminate update poll races;
  - Pins `realpathSync.native` root paths across update lifecycles (`TOCTOU` defense) and guards all cleanup/unlock paths with `assertOwnedPath` in [lifecycle.mjs](lib/lifecycle.mjs) and [update-manager.mjs](lib/update-manager.mjs).

<details>
<summary>View earlier releases (v2.13.7 - v2.16.11)</summary>

### v2.16.11
- **Fix sidecar crash under SOCKS5 proxies and harden proxy relaunch reliability (#93, #64)**: Drops `NODE_USE_ENV_PROXY` (which crashes Node `fetch` on SOCKS5/SOCKS5H), migrates [pricing.mjs](lib/pricing.mjs) to `createProxyFetcher()`, raises Windows relaunch ACK timeout to 6s while clearing `lastRelaunchAt` on failure, enables auto-relaunch on unmanaged external proxy config changes, makes `configureLaunchers()` non-blocking, and preserves the 24h relaunch-blocked cooldown across 4s debug-port polls.
- **Fix multi-account chimera credential corruption and macOS keyring prefix decoding (#97, #95)**: Adds `refreshHash` extraction and collision guards, terminates current-user `language_server.exe` before post-exit dynamic credential restore and `credential-user-scope` cleanup (never stranding the IDE closed on elevated processes or transient restore errors), adds `fromLsAddress` verification with `switchMismatch` self-heal feedback, and unwraps the macOS `go-keyring-base64:` prefix across JS and Win32 C#.
- **Support Windows `.gemini` NTFS junctions and fix stuck Aux Pane install banner (#96, #100)**: Allows root-level symlinks/junctions in `assertOwnedPath` while keeping strict inner-symlink rejection, adds `EXDEV` cross-volume copy fallback, surfaces `update.install` error messages in About, and resets the Aux Pane install banner when update state transitions from `installing` back to `idle`.
- **Fix uneven custom font weights and body `font-variation-settings` drift**: Introduces a monotonic `--agy-fw-*` weight scale in [native-ui.js](lib/native-ui.js) overriding host Tailwind `--font-weight-*` variables and resetting `font-variation-settings: normal` on `body`, and routes panel and sidebar monitor styles through `--agy-fw-*` (zero change when custom font weight is off).
- **Fix Node 24 Windows heap-corruption crash when scanning binary `.lnk` shortcuts**: Replaces `utf16le.toLowerCase()` in [launcher.mjs](lib/launcher.mjs) with a zero-allocation raw byte scanner (`containsFoldedBytes`) covering ASCII and even/odd UTF-16LE offsets.
- **Raise `custom-i18n.json` entry limit and incorporate three community PRs (#94, PR #98, PR #86, PR #83; thanks `@mutezebra`, `@Nazumeki`, `@Hi-Jiajun`)**:
  - Raises `custom-i18n.json` per-entry limit from 400 to 2000 characters (#94).
  - Supports trailing `:line[:col]` navigation on `file://` URLs across local and SSH Remote windows, handling `#` in paths, literal POSIX `:digit` filenames, and invalid `:0` indices (PR #98).
  - Adopts 12px flush Settings layout without duplicate dividers, 6-stop symmetric sidebar running beam with tuned light-mode plume and live `quota` tone sync (PR #86).
  - Selectively incorporates 400 nine-language static UI strings with `controlOnlyLabels` title protection, Traditional Chinese table fixes, and scope-aware Overview theme tooltip promotion (PR #83).

### v2.16.10
- **Fix tunneled HTTPS proxy requests bypassing proxy on update checks (PR #92, closes #90, thanks `@qimengdunjia`)**: Uses a dedicated `https.Agent({ keepAlive: false })` overriding `createConnection` for the tunneled TLS socket instead of `agent: false`, keeps mid-body `AbortSignal` cancellation active until response close, prevents direct fallback on non-HTTPS redirects, and aligns `update.check` / `update.autoCheck` / `update.install` RPC timeouts to 18s.
- **Fix Windows IME candidate window flicker during long tool-calling runs (#89)**: Trims `composerRingSig` strictly to closed-button visible fields (gated by active toggles) while updating `ContextDetails` and `SessionStatsDetails` to read live state on render so open popovers remain fresh without re-rendering the composer footer on every tool step.
- **Add personal settings export and import (#88)**: Adds Export / Import settings JSON controls beside Restore defaults in Settings, exporting only portable preference keys while stripping proxy URL credentials and excluding local `enabled` / `multiAccount` / `autoSwitchAccount` toggles and all account secrets/caches; safely handles future unknown keys, missing cross-OS local fonts, multi-language error messages, and concurrent locale pack loading.

### v2.16.9
- **Replace Windows PowerShell/`.lnk` relauncher with static Node.js worker to eliminate corporate AV/EDR false positives**:
  - Ships SHA-256-verified static `scripts/relaunch-worker.mjs` and visible `scripts/relaunch-antigravity.cmd`, completely removing PowerShell, dynamic `.ps1`/`.lnk` dropping, `WScript.Shell`, `-WindowStyle Hidden`, `-ExecutionPolicy Bypass`, nested PowerShell, WMI, and self-deleting scripts from Windows and WSL2 relaunches, while strictly validating `relaunch-job.json` (target basename, 60s TTL, arg/env allowlists, path containment). Closes existing instances via a single batched `taskkill.exe` call plus built-in `process.kill`, syncs `app_storage.json` atomically in Node, and launches `Antigravity.exe` detached with `NUL` stdio so Windows Terminal never lingers.
  - Adds a pure-Node `.lnk` byte pre-filter to `configureLaunchers()` / `restoreLaunchers()` so already-patched or unrelated shortcuts spawn zero PowerShell processes, and strips unused `-ExecutionPolicy Bypass` / redundant `-WindowStyle Hidden` flags from `-Command` calls.
  - Adds verified ready-ACK checks (`verifyRelaunchStarted`) and fail-closed `manualRestartRequired` fallback across sidecar, accounts, and proxy UI, fixing stuck `switchingInProgress` state and Aux Pane poll overwrites when security software blocks automatic relaunch.
- **Fix inflated peak speed (`peakTps`) caused by buffered tool-call flushes and short-stream bias**:
  - Reclassifies extreme short-tail buffered flushes (`streamingMs < 1500ms`, stream fraction `< 6%`, `outputTokens >= 500`) to whole-request speed across live telemetry, requests table, and existing 90-day usage archives without wiping history.
  - Introduces shared `robustPeakTps` for Overview models and per-model-grouped session/subagent stats, preferring sustained streams (`>= 3s`, `>= 100` tokens) with Tukey upper-fence outlier rejection while preserving genuinely fast Flash streams (`wholeTps >= 0.5 * tps`).

### v2.16.8
- **Convert oversized (> 20 MB) composer file drops into native file references (#46)**: Keeps Antigravity's native 20 MB attachment limit untouched for normal files; intercepts local files over 20 MB without reading their bytes and inserts each absolute path as a native clickable file reference mention (supporting Windows drives, UNC/NAS, POSIX, spaces, `#`, and Unicode paths). Preserves normal attachments during mixed drops and isolates sidebar drops and SSH remote windows.
- **Scope sidebar display menu translations to menu contexts across all nine languages (incorporating PR #82, thanks `@statertly-pixel`)**: Restricts `Project`, `Sort Conversations`, `Sort Projects`, `Auto Pin`, `Archived Only`, `Subtitles`, and `Decorations` (for both text nodes and `title`/`placeholder` attributes) to menu/listbox/label contexts so matching conversation or project titles remain untouched.

### v2.16.7
- **Nine-language native localization (incorporating French PR #80, thanks `@oxibys`)**:
  - Adds French (`Français`), Japanese (`日本語`), Korean (`한국어`), German (`Deutsch`), Spanish (`Español`), and Russian (`Русский`) alongside Simplified Chinese, Traditional Chinese, and English across Powertools panels, Antigravity native UI, Swarm iframes, sidecar aux pane, date-range calendar, and launcher prompts.
  - Uses modular on-demand locale packs (`lib/locales/`): only the active language pack is injected at boot and language changes fetch via `i18n.pack` RPC on demand, with OS locale auto-detection, per-language `custom-i18n.json` overrides, and full localized READMEs across all nine languages.
- **Complete sidebar Display Options menu localization (#79)**: Translates `Sort Conversations`, `Sort Projects`, `Auto Pin`, `Archived Only`, `Subtitles`, `Decorations`, and menu-scoped `Project` without altering actual project names or code blocks.
- **Fix lingering Windows Terminal window and linked client exit after Windows 11 relaunch (#61 follow-up, thanks `@poneisme`)**: Launches `Antigravity.exe` through a windowless CUI `-LaunchOnly` self-hop (`CreateNoWindow = $true`) invoking `Start-Process` (`ShellExecuteEx`, `bInheritHandles = FALSE`, with `<NUL >NUL 2>&1` cmd fallback), completely severing Windows Terminal ConPTY handle inheritance and `AttachConsole` attachment while remaining free of `-EncodedCommand`, DCOM, VBS, and `conhost --headless`.

### v2.16.6
- **Fix unclickable sidebar conversation rows when running beam is enabled**: Removed the child `position: relative` override that collapsed Antigravity's `position: absolute; inset: 0` row link, restoring full row and hover-button clickability.
- **Polish sidebar bottom beam layering and edge fade**: Raised the `pointer-events: none` beam layer above the hover action bar (`z-index: 20`) to eliminate hard rectangular clipping behind hover icons, and added left/right edge fade masks (`.agy-sb-fade`) for smooth entry and exit.

### v2.16.5
- **Fix weekly quota and usage statistics accuracy (#63)**:
  - `lib/quota.mjs`: Prevents zeroed or regressed scans from overwriting valid checkpoints and preserves measured progress across local history regressions.
  - `lib/dashboard.mjs`: Matches each request against its own quota pool's weekly window bounds (Gemini / Claude / Argon) instead of sharing one earliest start timestamp across pools.
  - `lib/analytics.mjs`: Persists an atomic per-profile usage archive (90-day retention, up to 20,000 requests) so weekly totals do not drop when old `.db` files are pruned.
- **UI cleanup and Settings translations**:
  - Removed redundant hover tooltips on the composer context ring, subagent ring, and speed stats triggers (preserving `aria-label`) so tooltips do not overlap open popovers.
  - Streamlined the Overview Cost card and Model statistics Cost header: removed verbose hover tooltips, the pricing-basis subtitle, and the dotted header underline, keeping only total cost and average cost per request.
  - Added 5 missing Antigravity 2.35.2 Settings translations (`Search shortcuts...`, `Settings for conversations outside of projects`, `Hide breakdown`, `Notification settings`, `Automatic check for updates`) with Traditional Chinese support and placeholder restoration.
- **Community PRs & refinements**:
  - **Local font family and weight selector (PR #78, thanks `@awei84`)**: Single-row native selectors for font family and weight, extracting localized Chinese font names via OpenType `name` tables and built-in aliases with bilingual search; displays only weights available for the selected family (disabled when unavailable), excluding icon fonts and xterm terminals.
  - **Sidebar running bottom beam and pinned Running group (PR #76, thanks `@whitzard0421`)**: Both opt-in (off by default); pure CSS bottom-edge left-to-right soft glow and 1px illuminated edge (zero WebGL, honors `prefers-reduced-motion`) with native sidebar typography for the Running group.
  - **Drag folders onto sidebar to create projects (PR #73, thanks `@niuanhua-ydy`)**: Drops local folders onto the sidebar to create projects with directory/symlink validation and SSH remote window isolation.
  - **Per-turn footer telemetry (PR #65, thanks `@wwwsideexiecom-boop`)**: Opt-in (off by default); displays model, cache hit rate, input/output tokens, and estimated per-turn cost inline and in hover details.

### v2.16.4
- **Fix Windows relaunch console session inheritance (#61)**: Launches `Antigravity.exe` via `ProcessStartInfo` (`UseShellExecute = $false`, `CreateNoWindow = $true`) inside the relaunch script so the new instance does not inherit the PowerShell console session.
- **Fix oversized macOS OAuth credential writes without leaking secrets into argv (#75)**: When `/usr/bin/security -i` hex commands approach the 4096-byte line buffer limit, writes through `/usr/bin/osascript -l JavaScript` over `stdin` using `Security.framework` (`SecItemUpdate` / `SecItemAdd` with `/usr/bin/security` ACL), keeping credentials out of `argv` for all payload sizes.
- **Reduce long-conversation polling parse and transfer overhead (#62)**: Caches parsed session snapshots in the sidecar by file stamps (including `task.md`), full execution state, pricing rates, and settings; returns `{ unchanged: true, stateRev }` when `knownRev` matches, while advancing running phase timers locally in the renderer from `phaseStartedAtMs`.
- **Fix macOS cold-start auto-relaunch cooldown and concurrent race (#64)**: Clears relaunch cooldown timestamps once debug port or proxy is ready, adds startup proxy retries, and coordinates cold-start proxy probing with missing-debug-port checks so concurrent paths schedule at most one relaunch.
- **Fix inline edit shortcuts and draft recovery (#70)**: Respects host `sendWithModEnter` preference (allowing plain Enter newlines when mod-enter send is active while supporting `Cmd/Ctrl+Enter` submit), clarifies the edit banner, and restores the pre-edit draft and attachments if another window starts the conversation.
- **Prevent fallback outline flash on conversation switch (#74)**: Adds a 220 ms grace window for native `conversation-navigator` to mount before rendering `.pt-outline`.
- **Add custom localization overrides, 2.35 slash-command translations, and OS locale defaults (#68, #69)**: Loads additive overrides from `plugin_data/agy-powertools/custom-i18n.json`, translates 10 new 2.35 slash commands, initializes default language from the OS locale (BCP-47 and POSIX underscore locales), and resets settings via backend `settings.reset`.
- **Community PRs**:
  - **SSH remote early-boot recovery (PR #67, closes #66, thanks `@qimengdunjia`)**: Tolerates unavailable `service()` during early SSH boot and re-applies options when settings update.
  - **Antigravity CLI telemetry merge and Argon quota pool (PR #71, thanks `@zhangyu-ch`)**: Merges `~/.gemini/antigravity-cli/conversations/*.db` into usage analytics, self-heals pre-upgrade quota checkpoints, and separates the `argon` quota pool.
  - **Sticky management page header and filter bar (PR #72, thanks `@niuanhua-ydy`)**: Adds sticky positioning and scroll dividers for the Powertools management header and filter bars.

### v2.16.3
- **Fix Windows non-TUN proxy relaunch antivirus blocks (#53)**: Removed `-EncodedCommand`, `ShellWindows` DCOM, `CreateProcessW`, and `.vbs`; creates a temporary `.lnk` inside plugin data via a plain `-File` script and launches it via `explorer.exe` (cleaning up `.lnk`, `.ack`, and `.ps1` afterward), avoiding Windows Defender AMSI and Huorong blocks; verifies `--proxy-server=` on the relaunched process when proxy mode is enabled.
- **Fix repeated Terms of Service dialog after switching accounts (#59)**: Tracks per-account onboarding acceptance and `isGcpTos` from `app_storage.json`, and atomically syncs `agy.onboarding.lastLoginUsername` and `agy.onboarding.lastLoginIsGcpTos` after Antigravity exits and before relaunching (first-time newly added accounts still show the native prompt once).
- **Add automatic update checks, reminders, and optional idle hot-update (#45)**: Adds "Automatically check for updates" (on by default; checks every 12 hours and when Antigravity upgrades) and "Auto-install updates when idle" (off by default; same-major updates when all conversations are idle) under About; displays a clickable "New" badge on the Powertools sidebar item (follows client accent color and jumps straight to Settings -> About), a status dot on the titlebar trigger, and a native-styled bottom-right reminder card.
- **Complete native Skills and Customizations localization (#60)**: Added untranslated Antigravity 2.35.1 UI strings for Skills, Customizations, Marketplace, and MCP management views, along with Traditional Chinese (`zh-TW`) mappings.

### v2.16.2
- **Fix long-conversation periodic stutter and Windows IME flicker (#51)**: Replaced object-reference checks with value signatures for composer ring and state polling, switched completed turn caching to O(1) index/value checks, added scroll deferral, and backed off idle state polling to 6s.
- **Fix initial restored conversation inline edit (#58)**: Intercepts `Enter` and Send clicks in capture phase on the inline edit host to revert, restore the composer, and resend directly.
- **Exclude code and diff views from localization (#55)**: Excluded Monaco editors, diff viewers, code blocks, and monospace containers from UI translation.
- **Fix SSH remote window account display (#57)**: Isolates SSH remote windows from the local multi-account store, keeps the native Settings button visible, skips local sync/auto-switch, and prefers live capabilities email on local windows.
- **Copyable Google OAuth link when adding an account (#56)**: Displays the raw OAuth login URL with Copy and Cancel controls while sign-in is active.
- **Cold-relaunch and auto-switch hardening (PR #52, thanks `@Hi-Jiajun`)**: Escalates lingering POSIX relaunch processes to `SIGKILL`, resolves Linux symlinks, preserves user system proxy env when plugin proxy is off, resets `switchingInProgress` when `relaunching` is false, and preserves `depletedGroupKey` across deferrals.

### v2.16.1
- **Non-TUN proxy cold-start auto-relaunch**: Detects configured but inactive proxy on sidecar boot and relaunches once when the local proxy port is reachable (with cooldown and circuit breaker), plus a manual relaunch button in the sidecar pane.
- **Fix SSH Overview default filter showing zero (#49)**: Disables local account filtering on SSH remote dashboards and falls back to all accounts when no attributed rows exist.
- **Copy final answer only (#50)**: Intercepts the response toolbar Copy button to filter intermediate stage updates and tool summaries while keeping native copy feedback.
- **Post-`/compact` context usage estimate (#48)**: Estimates post-compaction usage immediately from completed `CHECKPOINT` steps until exact provider usage arrives on the next request.
- **Auto-switch safeguards (PR #42, thanks `@Hi-Jiajun`)**: Adds model compatibility validation, cross-tab running-turn detection, an interactive countdown banner, and active weekly-timer priority ranking.

### v2.16.0
- **Progress 3D particle orb and UI updates**: Updated task progress to a 128-particle monochrome 3D orb; streamlined Pricing into Standard list vs API promo modes (PR #39); removed the 32-item subagent telemetry cap (PR #41); replaced raw title tooltips with theme-adaptive popovers (PR #43); added chat image right-click actions (#40).
- **Smaller update bundle and proxy downloads**: Excluded `docs/images/` from release bundles (~540 KB); added HTTP/SOCKS5 proxy support for update checks and downloads (#44); cleared stale "Updated" state after upgrading (#47).

### v2.15.5
- **macOS single-app launch with automatic cold-start relaunch**:
  - No longer creates a duplicate `~/Applications/Antigravity (Powertools).app` wrapper (automatically cleans up legacy wrappers on upgrade) so you simply open the original `/Applications/Antigravity.app`.
  - Automatically relaunches once with `--remote-debugging-port=0` on cold start when the debug port is absent (drops `osascript` to avoid macOS Automation permission prompts, guarded by per-session tracking, a 120s cooldown, and a 2-attempt circuit breaker).
  - Adds an opt-out **Auto-relaunch on cold start (macOS)** toggle in both **Powertools -> Settings** (macOS only) and the native **Plugins -> Powertools** side pane alongside the manual **Restart to Enable** button.

### v2.15.4
- **Fix long-conversation touch-scroll lag and Windows IME toolbar flicker (#37)**: Added dirty checks for `<html>` style properties, render-signature skipping for unchanged historical turns, WeakMap caching for completed responses and flex anchors, `[contenteditable]` / `[data-markdown-root]` observer filtering, touch-drag and IME composition mount deferral, and throttled pruning in `native-i18n.js`.
- **Fix streaming speed calculation (#36)**: Excludes TTFT for genuine streamed responses (`streamingMs >= 500ms` and `outputTokens >= 20`) while keeping whole-request fallback for short buffered tails, and adds a full hover breakdown (decode speed, end-to-end throughput, TTFT, streaming duration) in the Requests table.
- **Faster Overview loading with shimmer skeletons**: Decoupled local dashboard loading from slow remote quota RPCs and added equal-height shimmer skeletons for Overview and EventTable on initial load instead of flashing placeholder zeros.
- **Titlebar quick overview multiline status tooltip and dismissible first-time alert (#38, thanks `@Hi-Jiajun`)**: Explains active low-quota or pending-proxy alerts in a multiline hover tooltip and a dismissible callout with Got it / Don't remind (restorable in Settings).
- **Paste SSH connection commands (#33, thanks `@wangbingnan136`)**: Extracts `user@host:port` when pasting `ssh -p PORT user@host` into the native SSH Host input while discarding any appended password, toggled under Conversation enhancements.

### v2.15.3
- **Fix Windows "Open containing folder" falling back to Documents on paths with spaces**: Pass `/select,"<path>"` with `windowsVerbatimArguments: true` for all non-root Windows reveal calls (fixing both "Open containing folder" and "Open with > File Explorer", plus direct open for drive roots) without affecting macOS or Linux.

### v2.15.2
- **Working composer border beam (off by default; inspired by [border-beam-ios](https://github.com/ismnoiet/border-beam-ios))**:
  - Uses a lightweight rounded-rectangle SDF WebGL shader parameterized by perimeter arc length so the comet and soft inner glow glide at constant linear speed around any composer aspect ratio, fading out cleanly to zero idle CPU/GPU cost (with `prefers-reduced-motion` and SVG fallback support).
  - Seamlessly cross-fades with the Composer Quota Halo when both are enabled: the quota ring fades out completely while the working beam runs, then returns smoothly once the turn finishes.
  - Enable in **Powertools -> Settings -> Telemetry & progress** to choose from 6 curated palettes (`Gemini`, `Aurora`, `Colorful`, `Neon`, `Accent`, `Quota`) and toggle **Try preview** to test palettes live on any chat composer.

### v2.15.1
- **Titlebar quick overview popover (off by default; thanks `@Hi-Jiajun` for the concept and titlebar mount in #32)**: Enable **Titlebar quick overview** in **Powertools -> Settings -> Telemetry & progress** to add a `28x28` trigger next to top-right titlebar actions (with low-quota / pending-proxy indicator dot) that opens all 6 full panels right over your current conversation.
- **Streamlined single-row About card**: Combines project link, version pill, and a single morphing update button (check, inline spinner, up-to-date state with zero layout shift, and one-click install stages) into one compact card.

### v2.15.0
- **Full-text transcript search integrated directly into the native search modal (thanks `@wangbingnan136` for the search engine foundation in #24)**: Typing in the native Conversations picker now displays local and SSH message body, code block, and terminal command matches right inside the modal with scope pills, one-click copy, and direct turn jump (zero visual change when empty).
- **Dynamic "Open with >" submenu in the file context menu (with `#L:C` line jump)**: Auto-detects installed editors, IDEs, and terminals on Windows, macOS, and Linux without extra settings; fixes Windows percent-encoded drive colons (`file:///d%3A/...`) and hardens Windows `.cmd` spawning against shell metacharacters.
- **Multi-account quota refresh reliability and display accuracy (#28, thanks `@Hi-Jiajun`)**: Added request sequencing and `.db/-wal` incremental caching to prevent UI stalls and stale overwrites, unified active account live quota views, filtered untouched `100%` placeholder countdowns, and marked expired inactive estimates with `≈` alongside weekly risk cues.
- **UI polish and fixes**:
  - Added a `10%-100%` blend strength slider (up to solid fill with automatic text contrast) for user message bubble tinting (#27).
  - Fixed Overview Quota `5h 100%` wrapping on macOS (#25), merged native `Worked for` headers with Powertools turn durations to prevent duplicate rows (#29), and refined Chinese Side Question terminology.

### v2.14.3
- **Antigravity 2.35.0 compatibility**: Updated native popover content (`JC`) binding detection for Antigravity 2.35.0 while keeping backward compatibility with 2.34.0, restoring all native panels and popovers.
- **Expanded 2.35.0 localization**: Added translations for sentence-cased settings labels, updated descriptions, and menu actions (`Load older messages`, `Delete Permanently`, `Return to Inbox`).

### v2.14.2
- **Fixed multi-account in-place "Add account" reverting to the previous account after ~50 minutes and clobbering backup credentials (#22, #23, thanks `@Hi-Jiajun` for the investigation and PR)**:
  - Added cross-platform `id_token_email` ownership verification across Linux, macOS, Windows, and WSL2 credential vaults so mismatched credentials never overwrite another account's vault slot or pollute quota records (with graceful fallback for opaque non-JSON tokens).
  - Added `accounts.completeAdd` after in-place sign-in to set the `pendingSwitch` guard and trigger a clean relaunch when the account changes or tokens rotate (clearing stale `language_server` `TokenSource` instances, degrading cleanly to `manualRestartRequired` when relaunch is unavailable, and skipping relaunch on cancelled sign-ins).

### v2.14.1
- **Fixed Overview Task Progress showing Complete while subagents or background tasks are running**: Keeps yielded main turns active when child subagents or non-daemon background tasks (`notFullyIdle`) are still running, adds dedicated `Subagent running` and `Waiting for background tasks` phases (without flagging long-running daemon servers), matches `SYSTEM_MESSAGE` wakeup turns inside the active turn, and aligns unread badge and auto-switch checks.
- **Expanded Swarm panel localization**: Added missing empty-pane guidance, Hive legends, dynamic member/post/frame counts, task completion states, GIF export progress, and dynamic tooltip translations while preserving the `Swarm` entry label and post bodies.

### v2.14.0
- **Windows Antigravity + WSL2 backend support (#21, thanks `@Hopeless` for the design and testing)**:
  - Detects WSL2 and resolves Windows `%APPDATA%\Antigravity\DevToolsActivePort`; connects directly in Mirrored mode and falls back to a Windows `node.exe` / `agy-node.exe` TCP-over-stdio bridge in default NAT mode.
  - Adds `vault.probe()` with explicit error reporting; pairs atomic `0600` WSL2 token/scope files with isolated Windows Credential Manager backup slots (`agy-powertools:wsl:<distro>:account:<id>`).
  - Delegates `.lnk` maintenance and `Antigravity.exe` relaunch to Windows `powershell.exe` from WSL2, falls back to `manualRestartRequired` if relaunch fails after switching, and cleans up dead-PID runtime JSON files on startup.

### v2.13.9
- **Windows LAN NAS / SMB share support for file context menu**: Validates literal IPs or resolves hostnames via `dns.lookup` before touching SMB, allowing access only when every resolved IP is non-global (LAN IPs, NetBIOS names, split-DNS internal domains, Tailscale/VPN private IPs, `*.localhost`, and `wsl$`) while continuing to block public hosts; fixes quoting for UNC paths with spaces in `explorer.exe /select`.

### v2.13.8
- Mounted the composer quota halo directly on `.surface-composer-card` so it no longer outlines project/branch bars on New Chat.
- Added `Quota halo window` selector (`Auto (lower)`, `Weekly limit`, or `5-hour limit`).
- Fixed Markdown formatting in `Settings -> About -> Release notes`.

### v2.13.7
- Added opt-in Overview quota display and composer quota halo (#18), and made Overview `Task progress` and `Quota` collapsible.
- Added incremental checkpoint calibration for multi-device weekly quota estimates (#19).
- Removed Windows hidden PowerShell taskbar flashing calls to prevent AV false positives, and disabled the unused legacy `hooks.json` hook (#20).
- Added translations for sidebar project menus, permission approval dialogs, `Thought for Xs`, and `Step X of Y`.

</details>

<details>
<summary>View earlier releases (v2.10.0 - v2.13.6)</summary>

- **v2.13.6**: Streamlined Overview Task Progress with integrated live phase header, connected timeline, per-step durations, live timer, and Orchestrator tooltip translation.
- **v2.13.5**: Added opt-in User Message Bubble Tint, tightened Requests table columns, fixed `#` paths in `file://` links, and expanded 2.34.0 translations.
- **v2.13.4**: Defaulted Overview to Current weekly quota (#12), added OpenSSH remote window telemetry (#14), per-account quota isolation and filtering (#9, #11), attach files/images from context menu, Swarm iframe localization (#10), and split-pane/edit/polling fixes (#15).
- **v2.13.3**: Full-history branching for conversations with subagents, macOS native launcher icon and Dock guide (#7, #8), and 2.34.0 menu translations.
- **v2.13.2**: Cache hit rate metrics and short-interval cache anomaly detection (#6), Traditional Chinese (`zh-TW`), Orchestrator updates, and dynamic Claude pricing parsing.
- **v2.13.1**: Subagent context & telemetry, live execution phases in Task Progress, Today Overview range, and Aux Pane fallback updater.
- **v2.13.0**: Antigravity 2.34.0 compatibility, opt-in multi-account switching, opt-in no-TUN application proxy, inline edit suspension, and packaged README badge fix (#5).
- **v2.12.0 - v2.12.10**: In-app verified updater, component caching, inline message editing, taskbar unread badges, split context/speed popovers, file context menu (#2), sidebar project limits, and stability fixes (#1, #3, #4).
- **v2.10.0 - v2.11.0**: Antigravity 2.32.x support, paired token/cost donuts, and master switch.

</details>

---

## License & Links

- **License**: [MIT License](LICENSE) (custom date-range calendar adapted from HextaUI using `react-day-picker` and `date-fns`; see [lib/vendor/NOTICE.txt](lib/vendor/NOTICE.txt))
- **Issues**: [GitHub Issues](https://github.com/WhiteBr1ck/agy-powertools/issues) (please include OS, Antigravity version, and plugin version)
- **Community**: [LINUX DO](https://linux.do/)
