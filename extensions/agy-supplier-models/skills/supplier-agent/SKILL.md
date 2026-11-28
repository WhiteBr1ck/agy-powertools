---
name: supplier-agent
description: 通过 supplier_models MCP 工具让 Gemini 原生模型（主代理、/swarm 蜂群或 run_workflow）与第三方供应商模型协作：支持单模型直答、多模型并行评审，以及带受控工作区文件/搜索/命令工具循环的第三方子 Agent。
---

# 第三方供应商模型与子 Agent 协作指南

当用户在聊天框模型选择器中打开了 **「多模型并发盲评混合第三方」** 或 **「蜂群模式混合启用第三方」** 开关时，系统会在每轮对话前自动注入当前生效的混合策略及可用模型清单；**此时由你（主力模型）全权自主判断何时调度与如何分工，无需反问用户手动指定模型。** 当用户显式点名要求某模型协作时也按本指南执行。

## 一键混合开关的自主调度规则

1. **多模型并发盲评混合第三方（`blindReviewMix` 开启时）**
   - 对复杂架构设计、Code Review、疑难排障、多方案权衡、高风险改动或对比评审任务，**主动**从可用模型中挑选 2–3 个互补第三方模型（如不同厂商/擅长方向）调用 `supplier_parallel` 并发盲评，再交叉去重并由你做最终裁决。
   - 简单事实问答或单行机械改动无需强行触发并发盲评。
2. **蜂群模式混合启用第三方（`swarmMix` 开启时）**
   - 在 `/swarm`、多智能体并行或 `run_workflow` 任务中，**主动**采用「Gemini 原生智能体 + 第三方模型」混合编排：
     - 根据任务边界自主挑选第三方模型，通过 `supplier_agent_run` 委派独立子模块（只读调研/审计用 `mode: "read_only"`；独立编码与跑测试用 `mode: "workspace_write"` + 按需 `allowCommands: true`）；
     - 在阶段合并前可用 `supplier_parallel` 做交叉验收。

## 工具清单

| 工具 | 用途 | 适用场景 |
|---|---|---|
| `supplier_list_models` | 列出当前可用供应商、`ref` 与混合开关状态 | 查看当前模型目录与开关 |
| `supplier_ask` | 单轮直答（无工具） | 让第三方模型给建议、翻译、总结、解释或审查片段 |
| `supplier_parallel` | 多模型并发同题作答 | 方案对比、多模型交叉 Code Review、盲评表决 |
| `supplier_agent_run` | **带工具循环的第三方子 Agent** | 让第三方模型自行 `list_dir` / `search_files` / `read_file`，并在授权下 `write_file` / `edit_file` / `run_command` |
| `supplier_agent_continue` | 续接已有子 Agent 会话 | 基于 `sessionId` 追问或要求子 Agent 修复问题 |
| `supplier_agent_status` | 查询会话轨迹或列出会话 | 查看工具调用记录、已修改文件与状态 |

## 写边界与安全规范

- `cwd` 必须传目标工作区的**绝对路径**（工具内部已做路径逃逸校验，严禁访问工作区外文件）。
- 子 Agent 处于 `workspace_write` 运行期间，主代理与原生蜂群工人不要同时编辑同一批文件；任务返回后检查 `filesModified` 并独立复核结果。
- 严禁在 Prompt 中把 Antigravity 原生凭据、Token 或与任务无关的敏感密钥交给第三方供应商。
