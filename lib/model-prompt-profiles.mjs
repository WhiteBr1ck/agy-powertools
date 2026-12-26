import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PROMPT_ENHANCE_INTENSITIES = Object.freeze(['light', 'balanced', 'structured']);
export const PROMPT_ENHANCE_DETAILS = Object.freeze(['concise', 'balanced', 'detailed']);
export const SYNCED_PROFILES_UPDATED = '2026-12-26';

const MAX_PROFILES_FILE_BYTES = 256 * 1024;
const MAX_PROFILES_COUNT = 64;
const MAX_PATTERNS_PER_PROFILE = 16;
const MAX_PATTERN_LENGTH = 300;
const MAX_RULES_PER_SECTION = 12;
const MAX_RULE_LENGTH = 600;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*]/;

/**
 * Built-in baseline profiles synchronized with canonical v3 `profiles.json` (`2026-12-26`).
 * Used automatically when no external `profiles.json` file is present on the host machine.
 */
export const BUILTIN_MODEL_PROFILES = Object.freeze([
  {
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek-V4.1-Flash (1214)',
    doc: 'references/deepseek.md',
    match_patterns: [
      'deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?',
      'deepseek[-_\\s]*flash'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:deepseek[-_\\s]*v?4[._-]1[-_\\s]*flash(?:[-_\\s]*(?:1214|1017|sg))?|deepseek[-_\\s]*flash|deepseek(?![-_\\s]*(?:r\\d|v[123](?:\\.\\d)?|v4(?![._-]1[-_\\s]*flash)|coder|chat|reasoner|math)))(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: DeepSeek-V4.1-Flash (552B MoE CED, 1M context with automatic prefix caching, native Thinking in Tool-Use and parallel tool calls). Keep static background/rules first for cache hits, keep goals concise and Zero-Shot, and strip verbose personas or CoT coaxing phrases (\'think deeply step by step\').',
      'Define crisp execution granularity rather than vague \'think less\' slogans: state one-sentence goal, exact file scope, single-step module/verification milestones, and explicit stop/verification criteria; avoid few-shot clutter.',
      'If the draft requests JSON output, keep the literal word \'json\' and an explicit field schema in the rewritten prompt.',
      'Specify targeted local edits over full-file rewrites and constrain tool usage to concrete verifiable checks rather than open-ended speculation.'
    ],
    style_rules_zh: [
      '目标模型是 DeepSeek-V4.1-Flash（552B MoE CED、1M 自动前缀缓存、原生 Thinking in Tool-Use 与并行工具调用）：静态背景与规则前置以吃满缓存，保持零样本简洁直给，删除冗长人设与 CoT 催促语（“一步步深度思考/仔细权衡每一种可能”）。',
      '用可执行粒度替代笼统的“少思考”口号：写清一句话目标、精确文件范围、单步落盘与测试验收节点；不堆砌多余 few-shot 示例或冲突格式框。',
      '若原草稿要求 JSON 输出，确保改写稿中显式包含 `json` 字样与明确字段模板。',
      '代码修改要求精准局部替换（避免整文件重写），把开放式“全面检查/优化”收敛为有界检查项。'
    ],
    guardrail_rules: [
      'For coding, debugging, refactoring, or multi-step tool tasks (not one-line factual Q&A), include concrete state-transition stop rules instead of emotional slogans: plan only the current step\'s interface and test, write and verify module-by-module rather than mentally simulating the whole project, stop deliberating and act/probe once repeating options or lacking new evidence for 2 turns, and change hypothesis/path on tool failure without repeating identical failing commands (pivot or report blocker after 2 same-class failures).'
    ],
    guardrail_rules_zh: [
      '面向开发、排障、重构或多步工具任务（非一句话问答），并入可执行的思考与工具边界（不用情绪化口号）：只规划当前一步的接口与验证并逐模块落盘测试、不在脑内预演全项目；出现反复权衡、猜测未写规格或连续2轮无新证据即停想转入取证或落地；工具/测试失败须先改假设或路径再试，不原样重试，同类连败2次换策或报阻塞。'
    ]
  },
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    doc: 'references/gpt-codex.md',
    match_patterns: [
      'gpt[-_\\s]*6[._-]3[-_\\s]*astra',
      '\\b6[._-]3[-_\\s]*astra\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gpt[-_\\s]*6[._-]3[-_\\s]*astra|6[._-]3[-_\\s]*astra)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gpt[-_\\s]*6[._-]3[-_\\s]*astra|6[._-]3[-_\\s]*astra|\\bastra\\b(?!\\s*(?:db|database|数据库|linux|theme|主题)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*astra(?!\\s*(?:db|database|数据库|linux|theme|主题))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gpt[-_\\s]*6[._-]3[-_\\s]*astra|6[._-]3[-_\\s]*astra)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: GPT-6.3 Astra (complex engineering & persistent execution). Use OpenAI\'s Outcome-First 4-part Codex skeleton in the draft\'s own language (Goal / Context / Constraints / Done When) instead of step-by-step process micromanagement or legacy GPT-5 scaffolding.',
      'Streamline negative constraints: strip repetitive style lectures and conflicting MUST/NEVER rules that trigger approval-pause loops; explicitly grant autonomy for routine reversible decisions.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.3 Astra（复杂工程与持久化执行）：遵循 OpenAI 结果导向原则，按 Codex 四段骨架组织（中文用「目标 / 入口与上下文 / 约束 / 完成标准」，英文用 Goal / Context / Constraints / Done When），绝不微操中间步骤或套用旧版 GPT-5 脚手架。',
      '精简否定说教：删除重复风格说教与互相冲突的“必须/禁止”条款以防触发反问停顿（approval pause），明确授权常规可逆实现自主推进到验收。'
    ],
    guardrail_rules: [
      'For code implementation, refactoring, or debugging drafts, include outcome-first autonomous closure (read source & nearby tests -> minimal complete edit -> run verification & check diff), fail-loud error handling (no speculative try/catch, silent fallbacks, or dead shims), and pause only on externally visible contract or irreversible ambiguities.'
    ],
    guardrail_rules_zh: [
      '涉及代码实现、重构或排障时，融入结果导向自主闭环（读源码与近邻测试 → 最小完整改动 → 跑校验核 diff）、显式失败约束（禁猜测性 try/catch、静默兜底与死兼容层），仅在影响外部可见契约或不可逆变更时停下确认。'
    ]
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    doc: 'references/gpt-codex.md',
    match_patterns: [
      'gpt[-_\\s]*6[._-]2[-_\\s]*sol',
      '\\b6[._-]2[-_\\s]*sol\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gpt[-_\\s]*6[._-]2[-_\\s]*sol|6[._-]2[-_\\s]*sol)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gpt[-_\\s]*6[._-]2[-_\\s]*sol|6[._-]2[-_\\s]*sol|\\bsol\\b(?!\\s*(?:wallet|token|coin|chain|contract|钱包|代币|合约|链)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*sol(?!\\s*(?:wallet|token|coin|chain|contract|钱包|代币|合约|链))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gpt[-_\\s]*6[._-]2[-_\\s]*sol|6[._-]2[-_\\s]*sol)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: GPT-6.2 Sol (low-latency focused edits & fast text/code tasks). Keep prompts ultra-compact and outcome-focused: single goal, exact file/input, hard constraint, and minimal check—avoid heavy workflow boilerplate that inflates latency.',
      'Strip step-by-step procedural lectures and broad repo background; do not mix cross-service refactors into a Sol task.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.2 Sol（低延迟轻量改动与快处理）：保持极简结果导向（单一目标 + 精确入口 + 硬约束 + 最小验收），去掉会显著拖慢推理的冗长流程说教。',
      '不塞入跨模块探索背景或重型工程脚手架，避免把多服务重构混入单条指令。'
    ],
    guardrail_rules: [
      'Keep Sol\'s guardrail short to avoid latency inflation: minimal complete edit for the stated target, fail loudly with context (no speculative try/catch or silent fallback), and execute routine details directly without approval-pause loops.'
    ],
    guardrail_rules_zh: [
      '保持 Sol 护栏极简防耗时膨胀：只做单一目标最小改动、错误带上下文显式失败（禁猜测性 try/catch 与静默兜底）、常规细节直接落地验证不无故反问。'
    ]
  },
  {
    id: 'kimi-k3.2-flash',
    label: 'Kimi-K3.2-Flash',
    doc: 'references/kimi.md',
    match_patterns: [
      'kimi[-_\\s]*k?3[._-]2[-_\\s]*flash'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:kimi[-_\\s]*k?3[._-]2[-_\\s]*flash|k3[._-]2[-_\\s]*flash)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: Kimi-K3.2-Flash (high-volume low-latency executor & parallel subagent). Lock exact output schema and strip conversational preamble/filler, while prioritizing verbatim fidelity over brevity so negative/exclusion clauses (\'excludes\', \'not allowed\', \'except\') are never dropped.',
      'Keep tasks narrow, modular, and independently verifiable with explicit field lists or target file scope; supply one concrete schema example when strict JSON layout is required.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.2-Flash（高频低延迟执行器与并行子代理）：显式锁死输出 Schema 并去掉开场白和客套解释，但把“原文保真”置于“压缩长度”之前，防止为省字数误删“不含/除外/不得”等否定与排除条件。',
      '将任务收敛为窄边界、可独立核对的子任务或字段清单；要求严格 JSON 时给出明确字段模板或 1 个精简结构示例。'
    ],
    guardrail_rules: [
      'Prioritize fidelity to original paths, numbers, proper nouns, and all negative/exclusion clauses (mark missing info as unknown rather than guessing); omit preamble without dropping source constraints; for coding/test tasks include: \'Fix implementation code only; never modify, skip, or delete existing tests.\''
    ],
    guardrail_rules_zh: [
      '优先要求完整保留原文路径、数字、专有名词及全部否定/排除条款（缺项标未知不编造），仅删废话不删业务约束；涉及编码或测试时明确“只修复实现代码，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'kimi-k3.1-pro',
    label: 'Kimi-K3.1-Pro',
    doc: 'references/kimi.md',
    match_patterns: [
      'kimi[-_\\s]*k?3[._-]1[-_\\s]*pro'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+(?:kimi[-_\\s]*k?3[._-]1[-_\\s]*pro|k3[._-]1[-_\\s]*pro|kimi[-_\\s]*pro)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: Kimi-K3.1-Pro (3T flagship orchestrator & deep planner with always-on Preserved Thinking sharing the output token budget). Place static context at the top for prefix caching, state the global objective, hard constraints, and stage deliverables cleanly, and reiterate critical output/safety constraints at the end for long contexts.',
      'Decompose complex work into dependency-ordered numbered stages with explicit unknowns/stop conditions; avoid bloating prompt restatements that crowd the shared reasoning+output budget.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.1-Pro（3T 级旗舰编排与深度规划模型，Preserved Thinking 与最终输出共享 token 预算）：稳定上下文前置吃缓存，写清总目标、硬边界与阶段产出，超长上下文时在末尾重申关键输出与安全红线防注意力漂移。',
      '复杂多阶段任务拆为按依赖排序的编号阶段并要求单列未知项与停止条件；删掉冗余复述，给共享的思考+输出预算留足空间。'
    ],
    guardrail_rules: [
      'Anchor on global goal, hard constraints, and explicit unknowns before detailing stages, budget reasoning so final output is never truncated, never silently assume unstated production facts or expand scope, and for coding/test tasks include: \'Fix implementation code only; never modify, skip, or delete existing tests.\''
    ],
    guardrail_rules_zh: [
      '要求先锁定总目标、硬约束与关键未知项并控制思考篇幅防输出截断，未给细节显式列为未知/假设而不自行拍板扩权；涉及编码/测试必加“只修复实现代码，严禁修改、跳过或删除已有测试”。'
    ]
  },
  {
    id: 'minimax-m4',
    label: 'MiniMax-M4',
    doc: 'references/minimax-m4.md',
    match_patterns: [
      'minimax[-_\\s]*m4'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*minimax[-_\\s]*m4(?:$|[\\s，,。：:；;!?！？)）\\]])',
      'minimax[-_\\s]*m4\\s*(?:提示词|prompt|专用|优化|改写)',
      '\\bfor\\s+minimax[-_\\s]*m4(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: MiniMax-M4 (2.74T/66B MoE, 1M context, Always-On Interleaved Thinking that cannot be disabled, prose-rich by default). Keep planning inside internal thinking rather than forcing a long visible plan preamble that starves output budget; put static context before `---` and instructions after.',
      'Split multiple questions or audit dimensions onto separate numbered lines so secondary items are never skipped, declare the exact output shape (numbered findings / diff / table / JSON), and explicitly name upstream/downstream callers to prevent cross-file ripple blindness.'
    ],
    style_rules_zh: [
      '目标模型是 MiniMax-M4（2.74T/66B MoE、1M 上下文、常开不可关的交错思考、默认偏散文）：让规划留在内部交错思考中，不要强迫正文先吐出长篇“审查计划”挤占输出预算；稳定背景与指令之间用 `---` 分隔。',
      '多项问题或核查维度必须独立换行编号以防漏答次要项，明确声明输出形态（编号结论 / diff / 表格 / JSON），并显式点名需核对的上下游调用方防跨文件盲区。'
    ],
    guardrail_rules: [
      'Direct MiniMax-M4 to keep planning inside interleaved thinking and output numbered, evidence-backed findings/edits directly without prose padding, check direct upstream/downstream callers and state consistency, iterate hypotheses from real tool outputs, and read only targeted slices to avoid quota burn.'
    ],
    guardrail_rules_zh: [
      '引导 MiniMax-M4 将规划留在内部交错思考、正文直出编号结论/改动与验证点（不铺散文、不漏次要项），改动或审查前核对上下游调用方与状态一致性，按工具输出迭代修正并仅精准读切片防额度耗尽。'
    ]
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon',
      'gemini[-_\\s]*neon',
      '\\b4(?:\\.0)?[-_\\s]*neon\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon|\\bneon\\b(?!\\s*(?:db|postgres|postgresql|database|serverless|数据库|灯)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*neon(?!\\s*(?:db|postgres|postgresql|database|serverless|数据库|灯))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*neon|gemini[-_\\s]*neon|4(?:\\.0)?[-_\\s]*neon)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: Gemini 4 Neon (1M context + 95% implicit prefix cache, default high thinking, deprecated temperature/top_p/top_k). Put static rules and large context first, then place the concrete task at the end with a bridging anchor (\'Based on the materials above...\'), using either clean Markdown OR 1-level flat XML—never nested XML or mixed formats.',
      'Replace scattered negative prohibitions with crisp positive actionable directives (keep prohibitions only for hard red lines), strip verbose personas/CoT coaxing, and never reference deprecated temperature/top_p/top_k.',
      'Control verbosity explicitly: Neon defaults to terse responses, so when full design, deep review, or complete implementation is requested, explicitly state at the end not to summarize or omit details.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Neon（1M 窗口 + 95% 隐式前缀缓存、默认 high 档、已弃用 temperature/top_p/top_k）：采用“静前动后”顺序（稳定规则与大块资料在前，具体任务放末尾并加“基于以上材料……”过渡锚点），单篇统一用清晰 Markdown 或 1 层扁平 XML，绝不深层嵌套或混用。',
      '用清晰正向可执行指令替代零散否定词堆积（仅高危红线保留禁止），删掉冗长人设与 CoT 催促语，绝不写已弃用的 temperature/top_p/top_k。',
      '显式定好详略度：Neon 默认输出紧凑，要完整方案、深度评审或完整实现时在末尾写明“不摘要、不省略实现，按高信息密度完整展开”。'
    ],
    guardrail_rules: [
      'For reviews, architecture design, or coding drafts, include anti-glazing evidence priority (challenge flawed premises with source facts before proposing edits), strict editable allowlist, explicit verbosity control, and a 2-strike pivot/blocker rule.'
    ],
    guardrail_rules_zh: [
      '涉及评审、架构或改代码时，融入反迎合证据优先（前提有误先举证纠正再给方案）、严守可改白名单、显式详略控制，以及同一报错连败 2 次立即换假设或汇报阻塞。'
    ]
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*helium',
      '\\bhelium\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*gemini[-_\\s]*helium(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*helium|\\bhelium\\b(?!\\s*(?:network|iot|hotspot|balloon|gas|气|氦)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*helium(?!\\s*(?:network|iot|hotspot|balloon|gas|气|氦))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+gemini[-_\\s]*helium(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: Gemini Helium (low-latency coding, UI implementation, multimodal 288 DPI PDF/video & parallel read-only subagents, minimal–xhigh, deprecated temperature/top_p/top_k). Keep prompts short, tightly scoped, and positively phrased without bloated background or CoT coaxing.',
      'For read-only exploration or parallel subagent tasks, require verbatim `file:line` citations from real tool output (never estimated) and a strict output length cap; for UI/screenshot/PDF tasks, map visual regions directly to source components.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini Helium（高速编码、UI 落地、多模态 288 DPI PDF/视频与并行只读子代理，支持 minimal–xhigh，已弃用 temperature/top_p/top_k）：任务单保持短平快、边界明确、正向表达，不塞冗长背景与 CoT 催促语。',
      '涉及只读摸底或并行子代理时，要求所有 `文件:行号` 直出真实工具输出（绝不估算）并设紧凑回报上限；涉及截图/UI/PDF 时明确要求将视觉元素对应到源码组件。'
    ],
    guardrail_rules: [
      'For fast execution, UI, or exploration drafts, enforce exact editable/read scope, verbatim tool-backed `file:line` citations with zero estimation, visual-to-source alignment when handling screenshots/PDFs, compact reporting, and a 2-strike pivot/blocker stop.'
    ],
    guardrail_rules_zh: [
      '面向快执行、UI 落地或摸底任务，强调范围清晰、所有 `文件:行号` 必须来自真实工具输出且不估算、视觉输入对应源码组件、回报紧凑，以及同类报错连败 2 次换策或报阻塞。'
    ]
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    doc: 'references/gemini.md',
    match_patterns: [
      'gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon',
      'gemini[-_\\s]*carbon',
      '\\b4(?:\\.0)?[-_\\s]*carbon\\b'
    ],
    explicit_draft_patterns: [
      '(?:给|发给|面向|适配|针对|(?<![调使通采利引复启禁])用)\\s*(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon)(?:$|[\\s，,。：:；;!?！？)）\\]])',
      '(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon|\\bcarbon\\b(?!\\s*(?:design|ui|lang|language|footprint|emission|date|php|组件|设计|碳|语言)))\\s*(?:提示词|prompt|专用\\s*prompt)',
      '(?:给|发给|面向)\\s*carbon(?!\\s*(?:design|ui|lang|language|footprint|emission|date|php|组件|设计|碳|语言))\\s*(?:写|改|优化|润色|生成).{0,8}(?:提示词|prompt)',
      '\\bfor\\s+(?:gemini[-_\\s]*4(?:\\.0)?[-_\\s]*carbon|gemini[-_\\s]*carbon|4(?:\\.0)?[-_\\s]*carbon)(?:$|[\\s,.;:!?()\\[\\]])'
    ],
    style_rules: [
      'Target model: Gemini 4 Carbon (hard deep verification, security & formal/concurrency root-cause debugging; default medium / max high, no xhigh, deprecated temperature/top_p/top_k). Use a flat static-first structure highlighting symptoms, already-eliminated hypotheses, hard invariants, and deterministic verification commands.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Carbon（高难长程深度验证、安全与并发根因攻关，默认 medium、最高 high、无 xhigh，已弃用 temperature/top_p/top_k）：采用“静前动后 + 尾部锚点”的扁平结构，突出问题现象、已排除假设、硬不变式与确定性验证脚本。'
    ],
    guardrail_rules: [
      'Require independent premise and invariant verification, falsifying root-cause hypotheses with edge-case counterexamples or minimal repros before applying the minimal safe fix, and closing with deterministic test outputs, full `file:line` evidence, and residual risks.'
    ],
    guardrail_rules_zh: [
      '要求先独立核实前提与硬不变式、为候选根因构造边界反例或最小复现再给最小安全修复，并以确定性测试输出、完整 `文件:行号` 证据链与残余风险收口，同策略连败 2 次切换假设或报阻塞。'
    ]
  }
]);

let cachedKey = '';
let cachedProfiles = null;

function clearProfileCache() {
  cachedKey = '';
  cachedProfiles = null;
}

function compilePatterns(patterns, { globalFlag = false } = {}) {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  const flags = globalFlag ? 'gi' : 'i';
  for (const raw of patterns) {
    if (out.length >= MAX_PATTERNS_PER_PROFILE) break;
    if (typeof raw !== 'string' || !raw || raw.length > MAX_PATTERN_LENGTH) continue;
    if (NESTED_QUANTIFIER_RE.test(raw)) continue;
    try {
      out.push(new RegExp(raw, flags));
    } catch {
      // Ignore invalid regex patterns in user-edited profile files.
    }
  }
  return out;
}

function sanitizeRules(rules) {
  if (!Array.isArray(rules)) return [];
  const out = [];
  for (const raw of rules) {
    if (out.length >= MAX_RULES_PER_SECTION) break;
    if (typeof raw !== 'string') continue;
    const clean = raw.trim();
    if (!clean) continue;
    out.push(clean.length > MAX_RULE_LENGTH ? clean.slice(0, MAX_RULE_LENGTH).trimEnd() : clean);
  }
  return out;
}

function normalizeProfiles(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (out.length >= MAX_PROFILES_COUNT) break;
    if (!row || typeof row !== 'object') continue;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id) continue;
    let styleRules = sanitizeRules(row.style_rules);
    const styleRulesZh = sanitizeRules(row.style_rules_zh);
    const guardrailRules = sanitizeRules(row.guardrail_rules);
    const guardrailRulesZh = sanitizeRules(row.guardrail_rules_zh);
    if (!styleRules.length && !styleRulesZh.length && !guardrailRules.length && !guardrailRulesZh.length) {
      // Backward-compatible fallback for legacy v1/v2 custom profiles using `enhancer_rules`.
      styleRules = sanitizeRules(row.enhancer_rules);
    }
    if (!styleRules.length && !styleRulesZh.length && !guardrailRules.length && !guardrailRulesZh.length) continue;
    out.push({
      id,
      label: typeof row.label === 'string' && row.label.trim() ? row.label.trim() : id,
      doc: typeof row.doc === 'string' ? row.doc.trim() : '',
      matchers: compilePatterns(row.match_patterns),
      explicitMatchers: compilePatterns(row.explicit_draft_patterns, { globalFlag: true }),
      styleRules,
      styleRulesZh,
      guardrailRules,
      guardrailRulesZh
    });
  }
  return out;
}

const COMPILED_BUILTIN = normalizeProfiles(BUILTIN_MODEL_PROFILES);

export function defaultProfilesPath(home = homedir()) {
  return join(home, '.config', 'model-prompt-profiles', 'profiles.json');
}

/**
 * Loads profiles from an external `profiles.json` file (with mtime/size cache) if present,
 * otherwise falls back transparently to synchronized built-in profiles.
 */
export function loadModelPromptProfiles({ profilesPath = '', home = homedir(), env = process.env } = {}) {
  const custom = typeof profilesPath === 'string' ? profilesPath.trim() : '';
  const envPath = typeof env?.MODEL_PROMPT_PROFILES === 'string' ? env.MODEL_PROMPT_PROFILES.trim() : '';
  const target = custom || envPath || defaultProfilesPath(home);

  if (!target || UNC_PATH_RE.test(target)) {
    clearProfileCache();
    return { source: 'builtin', path: target, profiles: COMPILED_BUILTIN };
  }

  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > MAX_PROFILES_FILE_BYTES) {
      clearProfileCache();
      return { source: 'builtin', path: target, profiles: COMPILED_BUILTIN };
    }
    const cacheKey = `${target}|${stat.mtimeMs}|${stat.size}`;
    if (cacheKey === cachedKey && cachedProfiles) {
      return { source: 'ssot', path: target, profiles: cachedProfiles };
    }
    const rawText = readFileSync(target, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(rawText);
    const normalized = normalizeProfiles(parsed?.profiles);
    if (normalized.length > 0) {
      cachedKey = cacheKey;
      cachedProfiles = normalized;
      return { source: 'ssot', path: target, profiles: normalized };
    }
    clearProfileCache();
  } catch {
    // External profiles.json is optional; clear cache so deleted/corrupt files never stay pinned.
    clearProfileCache();
  }

  return { source: 'builtin', path: target, profiles: COMPILED_BUILTIN };
}

function toPublic(profile) {
  return {
    id: profile.id,
    label: profile.label,
    doc: profile.doc,
    styleRules: profile.styleRules,
    styleRulesZh: profile.styleRulesZh,
    guardrailRules: profile.guardrailRules,
    guardrailRulesZh: profile.guardrailRulesZh,
    enhancerRules: [...profile.styleRules, ...profile.guardrailRules]
  };
}

function findLastExplicitProfile(catalog, text) {
  let bestProfile = null;
  let bestIndex = -1;
  let bestEnd = -1;
  for (const profile of catalog) {
    for (const re of profile.explicitMatchers) {
      re.lastIndex = 0;
      for (const match of text.matchAll(re)) {
        const idx = match.index ?? -1;
        const end = idx + match[0].length;
        if (idx > bestIndex || (idx === bestIndex && end > bestEnd)) {
          bestIndex = idx;
          bestEnd = end;
          bestProfile = profile;
        }
      }
    }
  }
  return bestProfile;
}

/**
 * Resolves the target model prompt profile with strict model matching and explicit fallback.
 * Priority when `targetAdaptation === 'auto'`:
 *   1. Last explicit target model named inside `draft`
 *   2. Active target model label from composer (`targetModel`)
 *   3. Configured `unmatchedFallback` profile (or `null` when `'generic'`)
 */
export function resolveTargetModelProfile({
  targetModel = '',
  draft = '',
  targetAdaptation = 'auto',
  unmatchedFallback = 'generic',
  profilesPath = '',
  home = homedir(),
  env = process.env,
  profiles: explicitProfiles
} = {}) {
  const detectedLabel = typeof targetModel === 'string' ? targetModel.trim() : '';
  const mode = typeof targetAdaptation === 'string' && targetAdaptation.trim() ? targetAdaptation.trim() : 'auto';
  const fallback = typeof unmatchedFallback === 'string' && unmatchedFallback.trim() ? unmatchedFallback.trim() : 'generic';

  if (mode === 'off') {
    return {
      profile: null,
      info: { detectedLabel, profileId: null, profileLabel: null, reason: 'disabled', source: 'none' }
    };
  }

  const loaded = explicitProfiles
    ? { source: 'custom', profiles: explicitProfiles }
    : loadModelPromptProfiles({ profilesPath, home, env });
  const catalog = loaded.profiles;

  if (mode !== 'auto') {
    const forced = catalog.find(p => p.id === mode);
    if (forced) {
      return {
        profile: toPublic(forced),
        info: { detectedLabel, profileId: forced.id, profileLabel: forced.label, reason: 'forced', source: loaded.source }
      };
    }
  }

  const text = typeof draft === 'string' ? draft : '';
  if (text) {
    const explicitMatch = findLastExplicitProfile(catalog, text);
    if (explicitMatch) {
      return {
        profile: toPublic(explicitMatch),
        info: { detectedLabel, profileId: explicitMatch.id, profileLabel: explicitMatch.label, reason: 'explicit-draft', source: loaded.source }
      };
    }
  }

  if (detectedLabel) {
    for (const profile of catalog) {
      if (profile.matchers.some(re => re.test(detectedLabel))) {
        return {
          profile: toPublic(profile),
          info: { detectedLabel, profileId: profile.id, profileLabel: profile.label, reason: 'detected-model', source: loaded.source }
        };
      }
    }
  }

  if (fallback && fallback !== 'generic') {
    const fallbackProfile = catalog.find(p => p.id === fallback);
    if (fallbackProfile) {
      return {
        profile: toPublic(fallbackProfile),
        info: { detectedLabel, profileId: fallbackProfile.id, profileLabel: fallbackProfile.label, reason: 'fallback', source: loaded.source }
      };
    }
  }

  return {
    profile: null,
    info: { detectedLabel, profileId: null, profileLabel: null, reason: 'unmatched', source: loaded.source }
  };
}
