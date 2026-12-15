# Agy Powertools → Orca 插件移植方案

> 状态：分析完成，进入 P0 可行性验证
> 目标 Orca 版本：>= 1.4.310（本机 1.4.310）
> 原项目：<https://github.com/WhiteBr1ck/agy-powertools>（MIT）

## 1. 结论

1. **不能直接移植**。原插件是 Antigravity 的 CDP 注入器：通过 `--remote-debugging-port=0` 启动客户端，读取 `DevToolsActivePort`，用 `Page.addScriptToEvaluateOnNewDocument` / `Runtime.evaluate` 把 `native-host.mjs`、`native-ui.js`、`native-panels.js` 注入渲染进程，并依赖 Antigravity 的 React 组件名、protobuf schema、内部路由和 `modelQuotaApi`。Orca 插件是正式的 manifest + 沙箱 UI + 独立 Node worker 模型，没有可对接的注入层。
2. **业务逻辑可复用 60%~80%**：会话数据库解析、Token/缓存/成本聚合、额度曲线、外部子智能体、代理探测、AI 调用等纯逻辑可以迁移；UI、启动器、React 内部绑定、Antigravity 专属 API 必须重写或丢弃。
3. **推荐形态**：`trusted-worker` 插件 + 右侧 HTML 面板 + 状态栏 + 命令 + hooks + 可选 MCP server。
4. **差异化重点**：Orca 原生已有 “Stats & Usage”、状态栏用量、速率限制和账号管理。移植版应聚焦逐请求明细、缓存/TTFT/TPS、额度燃烧曲线、跨 Agent 统一视图、外部子智能体和守卫/遥测，而不是复刻“用量面板”。

## 2. 非目标

以下功能无法或不应移植，明确排除：

- 官方插件 API 不提供主聊天 DOM/CSS 注入；本方案通过独立 CDP 注入实现输入框流光、侧栏流光、紧凑排版、气泡着色与自定义 CSS（非官方，Orca 升级后可能失效）。3D 进度球、字体字重等尚未实现。
- 替换 Orca 的 React 组件、内部路由、右键菜单、拖拽建项目、粘贴转附件、Git 分支栏。
- 翻译 Orca 自身 UI 的 13 种语言（`languagePacks` 只服务插件自己的界面）。
- Antigravity 启动器、调试端口、冷启动重启、WSL/SSH 远端桥接。
- 插件自更新、启动器安装/卸载、社区伴生插件目录（Orca 插件系统接管）。
- Google 账号凭据保险库、Refresh Token 读写（安全与 ToS 风险）。
- 自动切号等高风险后台操作（可作为只读展示 + 手动命令，默认不启用）。

## 3. 原插件架构与复用度

| 层 | 代表文件 | 复用度 | 说明 |
| --- | --- | --- | --- |
| 数据解析 | `lib/database.mjs`、`lib/session-parser.mjs` | 高 80% | 解析 Antigravity conversation DB |
| 聚合/指标 | `lib/dashboard.mjs`、`lib/context.mjs`、`lib/cache.mjs`、`lib/pricing.mjs` | 高 85% | 请求、Token、缓存、成本、速度、模型分布 |
| 额度/账号 | `lib/quota.mjs`、`lib/accounts.mjs`、`lib/account-helpers.mjs` | 中低 30%~50% | 账号切换需改为只读/CLI |
| 外部子智能体 | `lib/external-agent.mjs`、`lib/external-wakeup.mjs`、`lib/codex-bridge.mjs`、`lib/claude-bridge.mjs`、`lib/ai-provider.mjs` | 高 70% | MCP 工具、后台 worker、Codex/Claude/直连 API |
| 代理 | `lib/proxy.mjs`、`lib/proxy-detect.mjs` | 中 60% | 用 `agent.launch.before` 注入环境变量 |
| 设置 | `lib/settings.mjs` | 中 50% | 改为 `contributes.settings` + worker storage |
| 注入层 | `lib/native-*.js`、`lib/native-host.mjs`、`lib/launcher.mjs`、`lib/relaunch-worker.mjs` | 极低 0%~10% | 不可移植 |
| 更新/伴生 | `lib/update-manager.mjs`、`lib/updates.mjs`、`lib/companion-mods.mjs` | 0% | Orca 自带 |
| 预览 | `lib/office-preview.mjs`、`lib/local-html-preview.mjs` | 中 40% | 可选 `customEditors` |
| AI 辅助 | `lib/translator.mjs`、`lib/prompt-enhancer.mjs`、`lib/intent-predictor.mjs`、`lib/conversation-title-translator.mjs` | 高 70% | 改为命令/面板，无 composer 注入 |

## 4. Orca 插件能力边界

### 可用

- 右侧栏面板：`contributes.panels`，`ui: "html"`（隔离网页，适合图表）或 `ui: "components"`（原生组件）。
- 命令/快捷键：`contributes.commands` + `keybindings`。
- 状态栏：`contributes.statusBarItems`（最多 8 个），worker 可 `statusBar.update`。
- 自定义编辑器：`contributes.customEditors`。
- 设置页：`contributes.settings`（最多 64 项）。
- 事件：`agent.status.changed`、`workspace.changed`、`workspace.created/removed`、`editor.typography.changed`。
- Hooks：`terminal.send`、`workspace.create.before/after`、`agent.launch.before`、`agent.prompt.before`、`agent.tool.before/after`、`editor.save.before`。
- MCP server：`contributes.mcpServers`（Orca >= 1.4.276）。
- 宿主 API：workspace/agent/terminal/automation/history/appearance 等。
- 存储/密钥：`storage:own`、`settings:own`、`secrets:own`。
- 通知/打开外部链接/另存为。

### 不可用

- 主聊天 UI 注入、宿主 CSS 覆盖、React 组件替换。
- 直接修改 Orca 数据库（只应只读）。
- 直接控制账号登录/切换（只能读 `orca account` 或用 CLI）。
- 插件 id 不能以 `orca-` 开头；publisher 由仓库 owner 推导。

## 5. 数据源（本机实测）

| 数据源 | 内容 |
| --- | --- |
| `%APPDATA%\orca\agent-session-domain.db` | `agent_session_records`（provider、model、workspace、lastTurn）、`journal_items`（逐轮 `contextUsage`） |
| `%APPDATA%\orca\agy-sessions\<hash>\conversations\*.db` | Antigravity 同构 conversation DB：`gen_metadata`、`steps`、`trajectory_metadata_blob` |
| `%APPDATA%\orca\orca-codex-usage.json` | Codex 用量桶 |
| `%APPDATA%\orca\orca-usage-readings.json` | 5h/周限额序列 |
| `%APPDATA%\orca\orca-stats.json` | 汇总统计 |
| `~/.claude/projects/**/*.jsonl`、`~/.codex/sessions/**` | Claude/Codex 原始会话 |

> `agy-sessions` 的 conversation DB 与 Antigravity 同构，原 `lib/database.mjs` 的 `gen_metadata` / `steps` / `trajectory_metadata_blob` 查询可直接复用。

## 6. 目标架构

### 6.1 插件 manifest

```json
{
  "manifestVersion": 2,
  "id": "agy-powertools",
  "name": "Agy Powertools",
  "version": "0.1.0",
  "execution": "trusted-worker",
  "pluginApi": 1,
  "main": "src/worker.ts",
  "engines": { "orca": ">=1.4.310" },
  "contributes": {
    "panels": [
      {
        "id": "dashboard",
        "title": "Powertools",
        "icon": "gauge",
        "entry": "panels/dashboard/index.html",
        "ui": "html"
      }
    ],
    "commands": [
      { "id": "dashboard.summary", "title": "Powertools: 显示用量摘要" }
    ],
    "statusBarItems": [
      { "id": "quota", "text": "Tok --", "icon": "gauge", "command": "dashboard.summary" }
    ],
    "settings": [
      {
        "key": "refreshSeconds",
        "title": "刷新间隔（秒）",
        "type": "integer",
        "default": 15,
        "minimum": 5,
        "maximum": 300
      },
      {
        "key": "language",
        "title": "语言",
        "type": "string",
        "default": "auto",
        "enum": ["auto", "zh-CN", "en"]
      },
      {
        "key": "currency",
        "title": "显示币种",
        "type": "string",
        "default": "USD",
        "enum": ["USD", "CNY"]
      },
      {
        "key": "usdToCny",
        "title": "USD → CNY 汇率",
        "type": "number",
        "default": 7.2,
        "minimum": 0.01,
        "maximum": 100
      }
    ]
  },
  "capabilities": [
    { "kind": "storage:own" },
    { "kind": "settings:own" }
  ]
}
```

### 6.2 目录结构

```text
orca-plugin/
  orca-plugin.json
  tsconfig.json
  .gitignore
  README.md
  src/
    protocol.ts        # 面板 <-> worker 请求类型
    worker.ts          # activate：RPC、状态栏、刷新定时器
    data/
      orca-db.ts       # 读取 agent-session-domain.db
      antigravity-db.ts# 读取 agy-sessions conversation DB
    metrics/
      aggregate.ts     # 请求/Token/缓存/成本聚合
      pricing.ts       # 已知模型单价与费用估算
    vendor/            # 从 agy-powertools 复制的 Antigravity DB 解析器（MIT）
  panels/
    dashboard/
      index.html       # HTML 面板
  test/
    worker.test.ts     # orca plugin test
```

### 6.3 数据流

```text
HTML 面板 --window.orca.plugin.request('dashboard.snapshot')--> worker
worker --node:sqlite 只读--> agent-session-domain.db / agy-sessions
worker --orca.panels.handle 返回 JSON--> 面板渲染
worker --statusBar.update--> Orca 状态栏
worker --hooks/events--> 增量遥测（P4）
```

## 7. 功能映射矩阵

| 原功能 | 结论 | 说明 |
| --- | --- | --- |
| 请求明细、Token、缓存命中、成本、TTFT/TPS | 复用+适配 | 复用 `dashboard.mjs`、`pricing.mjs`、`context.mjs` |
| 上下文拆解、窗口占用、压缩次数 | 复用+适配 | 读 `journal_items.contextUsage` |
| 5h/周限额、燃烧曲线、7 天节奏 | 重写 UI | 读 `orca-usage-readings.json` + CLI 额度 |
| 多账号切换、额度归属 | 降级 | 只读展示 + 手动 CLI，默认不自动切号 |
| 免 TUN 代理 | 适配 | `agent.launch.before` 注入代理环境变量 |
| 外部子智能体 | 复用+适配 | MCP server + worker runtime |
| 思维翻译/标题翻译/意图预测/提示词增强 | 适配 | 命令/面板，无 composer 注入 |
| 会话分支/原位编辑/导出 | 部分 | 导出 Markdown 可做；分支/编辑受 API 限制 |
| 13 语言 UI 翻译 | 不可移植 | 插件自身可做中英双语 |
| 紧凑排版/主题/动效 | 不可移植 | 无法改宿主样式 |
| Office/HTML 预览 | 可选 | `customEditors` |
| 多设备同步/WebDAV | 后置 | worker 可实现，非核心 |
| SSH/WSL | 不可移植 | Orca 原生支持 |
| 安装/更新/启动器 | 不可移植 | Orca 插件系统接管 |
| 安全监控/自动放行 | 适配 | hooks 守卫 |

## 8. 分阶段计划

| 阶段 | 内容 | 预估 |
| --- | --- | --- |
| P0 可行性验证 | worker 读 `agent-session-domain.db`、HTML 面板、状态栏、`orca plugin validate` | 1~2 天 |
| P1 遥测 MVP | 数据适配 + 聚合 + Dashboard（概览/请求/模型/工作区）+ 状态栏 + 设置 + 中英 i18n + CSV 导出 | 1~2 周（已完成） |
| P2 额度与账号 | 5h/周限额、燃烧曲线、账号只读面板、手动切换命令 | 1 周 |
| P3 外部子智能体 | 迁移 external-agent/codex/claude/ai-provider，MCP + 面板 + 唤醒 | 2~3 周 |
| P4 守卫/自动化 | tool 审计、terminal 守卫、通知、定时报表 | 1 周 |
| P5 可选预览/同步 | Office/HTML 编辑器、WebDAV、多设备汇总 | 2~4 周 |
| P6 发布 | `orca plugin test` / `validate` / `inspect`、文档、marketplace | 1 周 |

## 9. 风险

| 风险 | 缓解 |
| --- | --- |
| Orca DB schema 非公开、可能变化 | schema 探测 + 版本适配 + fixture 测试 |
| 139MB DB + WAL 读取性能 | 只读连接、`busy_timeout`、增量查询、worker 缓存 |
| worker 的 `node:sqlite` 可用性 | P0 实测；失败用 sql.js/WASM 或子进程 |
| MCP 贡献点命令/路径解析 | P0 最小 MCP 插件验证 |
| 与 Orca 原生用量功能重叠 | 差异化：逐请求、缓存/TTFT/TPS、跨 Agent、外部子智能体 |
| 插件 id/publisher 规则 | 不用 `orca-` 前缀，publisher 与仓库 owner 一致 |
| 安全与同意 | 最小 capabilities、只读、脱敏、无凭据、审计日志 |

## 10. 验收标准（P1）

- `orca plugin validate ./orca-plugin` 通过。
- `orca plugin test ./orca-plugin` 全部通过。
- 面板可按时间范围 / Provider / 模型 / 工作区 / 搜索过滤，并展示概览、每日柱状图、分布和请求表。
- Antigravity conversation DB 与 Orca journal 合并时不重复计入 Antigravity 轮次。
- 状态栏显示 `Tok <tokens>` 并在刷新后更新。
- `导出 CSV` 能保存当前筛选结果（桌面）或复制到剪贴板（回退）。
- 中英双语可切换。
- 只读打开所有数据库，不修改任何 Orca 文件，不读取任何凭据/密钥文件。

## 11. 决策记录

- 插件 id：`agy-powertools`（不使用 `orca-` 前缀）。
- 执行档位：`trusted-worker`（需要 Node/SQLite/子进程/MCP/hooks）。
- 面板 UI：HTML 隔离 frame（图表能力优先），不引入 React 构建链。
- 数据访问：只读；不写入 Orca 数据库；不读取凭据。
- 数据源：Antigravity 优先用 `agy-sessions` conversation DB，缺失时回退到 Orca journal；其他 Provider 用 Orca journal。
- 费用：只对已知模型估算；未知模型显示 `—`，不猜价。
- P0/P1 只做数据读取 + 面板 + 状态栏 + 筛选/导出，不做外部子智能体/代理/账号切换。

## 12. P0/P1 完成记录（2026-12-15）

已新增 `orca-plugin/`：manifest v2、`trusted-worker`、HTML 面板、状态栏、命令、设置。

### P0

- 只读读取 `%APPDATA%\orca\agent-session-domain.db`，从 `journal_items.contextUsage` 聚合逐轮 Token。
- 会话 Provider/模型来自 `agent_session_records`；Antigravity 模型名从 `providerHandleChain[].handle.resumeCursor` 解析。
- 状态栏显示 `Tok <总 Token>`，按设置间隔刷新；命令 `dashboard.summary` 输出一行摘要。
- 面板包含概览卡片、Provider/模型分布、最近轮次表格。

### P1

- 新增 `src/data/antigravity-db.ts`，只读解析 `%APPDATA%\orca\agy-sessions\<account>\conversations\*.db`（`gen_metadata` / `steps`），提供逐请求 input / cache / output / 时长 / TTFT 数据。
- 新增 `src/metrics/aggregate.ts` 与 `pricing.ts`：时间范围 / Provider / 模型 / 工作区 / 搜索过滤，缓存命中率、平均 TPS、已知模型费用、每日序列。
- 面板新增筛选栏、每日 Token 柱状图、工作区分布、请求明细表、CSV 导出、中英双语、币种/汇率设置。
- 数据层按数据库 + WAL 文件戳缓存 10 秒，避免状态栏与面板重复扫描 139MB DB。
- 从 agy-powertools 复制 `database.mjs` / `protobuf.mjs` 到 `src/vendor/`（MIT，见 `NOTICE.md`）。

### 验证结果

- `orca plugin validate .\orca-plugin` → ok
- `orca plugin test .\orca-plugin` → 5 passed
- `orca plugin dev load .\orca-plugin --approve <fingerprint>` → running
- `orca plugin shot local.agy-powertools --panel dashboard` → 正常渲染，`errors: []`
- `orca plugin shot local.agy-powertools --status-bar` → 显示 `Tok 327.6M`，`errors: []`
- 当前数据快照：1,331 请求 / 49 会话 / 20,861 journal / 327.6M Token / 95.4% 缓存命中 / 65.5 tok/s / 已知模型费用 $103.35

常用命令：

```sh
orca plugin dev reload .\orca-plugin
orca plugin dev unload .\orca-plugin
orca plugin logs local.agy-powertools
```

后续：P2 接入 5h/周限额与燃烧曲线、账号只读面板；P3 迁移外部子智能体。

## 13. 界面增强（P1.5，2026-12-15）

按“1、2、3 都要做”落地为三层：

### 13.1 官方主题包

- 新增 `themes/powertools-graphite.json`（深色）、`themes/powertools-paper.json`（浅色），显示名为 `Powertools 石墨（深色）` / `Powertools 纸张（浅色）`。
- 新增 `terminal/powertools-graphite.json`、`terminal/powertools-paper.json` 终端配色。
- 在 `orca-plugin.json` 的 `contributes.themes` / `contributes.terminalThemes` 中注册。
- 用户在 设置 → 外观 → 主题 中选择；不需要重启，也不需要注入。

### 13.2 官方面板重做

- 只保留一个 `Powertools` 面板，顶部两个页签：
  - `用量`：请求、Token、缓存、费用、分布、最近请求与 CSV 导出。
  - `界面`：四组可调项：
    - 输入框流光：**输入框有内容时**沿边框旋转，清空或发送后停止；6 配色、0.25x–2x 速度、1–4px 粗细。
    - 侧栏流光：底部扫光 / 内发光脉冲 / 外发光脉冲 3 种样式、6 配色；作用在运行中的标签页与当前活动工作区卡片（`data-worktree-card-active`）上，等待琥珀色。
    - 紧凑排版：字号 12–18px、行高 1.2–1.8、消息间距 0–12px、段落间距 0–0.6em。
    - 用户气泡：7 预设 + 自定义颜色、0–100% 不透明度、描边开关。
  - 另含自定义 CSS、注入器状态与启动命令。
- 移除独立的 `Powertools UI` 面板，避免右侧栏出现两个插件入口。
- 状态栏 `Token` 显示总 Token，`界面` 显示注入器连接状态；`ui.get` / `ui.set` / `ui.toggleCompact` 由 worker 处理并写入 `%APPDATA%\orca\agy-powertools\ui-config.json`。

### 13.3 主界面注入（非官方 CDP）

- 新增 `tools/ui-inject.mjs`：读取 `DevToolsActivePort`，连接 Orca 主渲染页，注入 `tools/powertools-ui.css` + 自定义 CSS。
- 支持 `--watch` / `--once` / `--remove` / `--status` / `--launch` / `--restart`。
- 通过 `Page.addScriptToEvaluateOnNewDocument` + `localStorage` 在重载后恢复；`--remove` 清空 localStorage 并删除样式。
- 选择器基于 Orca 1.4.310 源码：`data-native-chat-transcript-column`、`data-native-chat-message-author="user"`、`data-native-chat-working="true"`、`data-worktree-card-surface`、`data-status-glyph-ink="working"`。
- 只在 `127.0.0.1` 调试端口上工作，不发送任何网络数据。

### 验证

- `orca plugin validate .\orca-plugin` → ok（1 个面板、2 个命令、2 个主题、2 个终端主题、2 个状态栏项）。
- `orca plugin test .\orca-plugin` → 5 passed。
- 通过补丁快捷方式重启后，注入器状态应为 `connected: true`、`targets: 1`；正常启动的 Orca 没有调试端口，状态会是 `connected: false`、`error: fetch failed`，四个效果都不会出现。
- 实时 DOM 验证：
  - `data-powertools-*` 属性存在，`data-powertools-compact="on"`。
  - 用户气泡 `border-radius: 14px` / `max-width: 88%` / 蓝色渐变与描边。
  - 输入框卡片 `contain: layout style`、`conic-gradient` + `pt-spin` + 外发光。
  - 运行中标签页 `box-shadow` 蓝色描边 + `pt-pulse`。
  - 转录列 `gap: 6px`，`--chat-prose-line-height: 1.35`。
- `--remove` 后样式与属性全部移除。
- 面板只有一个 `Powertools`，页签 `用量` / `界面` 均为中文；`界面` 页显示 `注入器已连接`。

### 启动方式（重要）

主界面注入要求 Orca 每次都以 `--remote-debugging-port=0` 启动；正常双击启动的 Orca 没有调试端口，四个效果都不会出现，但 **Orca 不会因此退出**。已做：

- 备份并修改 **桌面 `Orca.lnk`** 和开始菜单 `Orca.lnk`，追加 `--remote-debugging-port=0`；备份为 `Orca.lnk.powertools-backup`。
- 已删除所有 `Orca (Powertools)` 快捷方式和启动项；登录不再自动启动 Orca，之后只用普通 Orca 图标。
- 注入器改为 **插件 worker 内部线程**：不打开独立终端、不自动重启 Orca。worker 只连接已有调试端口；没有端口时面板显示“未连接”，Orca 保持运行。
- 本机任务栏没有 Orca 固定项；以后重新固定时固定普通 `Orca`（已带参数）。

### 风险

- 非官方注入依赖 Orca 的 renderer 属性；Orca 升级后可能失效，只需更新 `tools/powertools-ui.css`。
- 手动 `--restart` 会关闭 Orca 与所有运行中的 Agent；仅在用户明确准备好时执行。worker 线程不会自动调用它。
- 调试端口仅绑定 localhost；不要把端口暴露到局域网。
- Orca 自动更新可能重写快捷方式；更新后如效果消失，重新给桌面/开始菜单 `Orca.lnk` 追加调试端口。

