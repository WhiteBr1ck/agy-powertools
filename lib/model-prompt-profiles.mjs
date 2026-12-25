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
      'Target model: DeepSeek-V4.1-Flash (1214/1017, 552B MoE CED, 1M context with Global KV cache). Keep goals direct, place static background before the concrete task to maximize prefix caching, and strip verbose personas or CoT coaxing phrases (\'think deeply step by step\', \'carefully weigh every possibility\').',
      'Prefer a clean Zero-Shot structure: one-sentence goal + exact file scope + clear sequential steps (when restructuring is allowed or the draft is multi-step) + explicit verification criteria; do not invent unnecessary few-shot examples or conflicting formatting templates.',
      'If the draft requests JSON output, keep the literal word \'json\' and an explicit field schema in the rewritten prompt.',
      'For code edits, prefer minimal local replacements over full-file rewrites and replace vague \'optimize/refactor everything\' wording with bounded targets.'
    ],
    style_rules_zh: [
      '目标模型是 DeepSeek-V4.1-Flash（含 1214/1017 迭代，552B MoE CED + 1M 全局压缩 KV 缓存）：保持目标直给，静态背景前置以吃满前缀缓存，删除冗长人设客套和“请一步步深度思考/仔细推敲”等 CoT 催促语。',
      '优先采用零样本（Zero-Shot）清晰结构：一句话最终目标 + 精确文件范围 + 顺序执行步骤（在允许重排或原草稿为多步任务时）+ 明确校验口径，不凭空编造多余 few-shot 示例或冲突格式框。',
      '若原草稿要求 JSON 输出，确保改写稿中显式包含 `json` 字样与明确字段模板。',
      '涉及改代码时明确要求最小局部替换（避免反复重写整文件），将“全面优化/顺手重构”等开放口令收敛为有界目标。'
    ],
    guardrail_rules: [
      'For multi-step coding, debugging, refactoring, or analysis drafts (not one-line factual Q&A), naturally append this empirically effective anti-overthinking pacing directive in the draft\'s language: English — \'Do not overthink, hesitate, wait idly, or spin in loops. Set clear targets and complete them sequentially. Check your work, fix anything that looks wrong, and measure against the rest of the project once complete.\' / Chinese — \'不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。\''
    ],
    guardrail_rules_zh: [
      '只要原草稿属于开发、排障、重构、分析或多步执行任务（非极简一句话事实问答），按草稿语言自然并入实测有效的执行节拍约束（中文用：“不要过度思考，不要哼哼唧唧、犹豫不决、干等、想太多，也不要反复打转。设定明确的目标，并按顺序逐一完成。检查工作成果，如果看起来不对，就修正它，然后等项目的其余部分完成后，再据此衡量。”；英文用对应简洁英文版）。'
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
      'Target model: GPT-6.3 Astra (complex engineering & persistent execution). When layout reorganization is allowed or the draft is complex, organize into the Codex 4-part skeleton in the draft\'s own language (Goal / Context / Constraints / Done When for English; 目标 / 入口与上下文 / 约束 / 完成标准 for Chinese—never mix bilingual headings). Never apply bloated legacy GPT-5 scaffolding or micromanage internal reasoning.',
      'Follow the streamlining principle: GPT-6.3 Astra understands repository conventions strongly, so remove repetitive style lectures and conflicting MUST/NEVER rules while preserving plan-first or staged-closure phrasing for complex cross-module refactors.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.3 Astra（复杂工程与持久化执行）：在允许结构重排或原草稿较复杂时，按 OpenAI Codex 四段骨架组织（中文草稿用「目标 / 入口与上下文 / 约束 / 完成标准」，英文草稿用 Goal / Context / Constraints / Done When，不中英混拼标题）；绝不套用旧版 GPT-5 冗长脚手架，也不微操内部推理步骤。',
      '遵循减负原则：去掉重复的编码格式说教和互相冲突的“必须/禁止”条款；复杂跨模块重构可保留先规划后落手与分阶段收口口径。'
    ],
    guardrail_rules: [
      'For code implementation, refactoring, or debugging drafts, include a concise anti-over-defensive guardrail (no speculative try/catch, silent fallbacks, dead compatibility shims, or impossible-state branches; errors fail loudly with context) and thorough verification closure (run existing relevant checks and inspect the final diff).',
      'If the draft involves undecided choices that affect externally visible behavior, add one short line: confirm externally visible behavioral ambiguities before editing.'
    ],
    guardrail_rules_zh: [
      '涉及代码实现、重构或排障时，自然补上反过度防御约束（禁止猜测性 try/catch、静默兜底、无用兼容层与不可能状态分支，错误带上下文显式失败）及彻底验证收口（跑相关检查并核对最终 diff）。',
      '若原草稿存在会影响对外可见行为的未决决策，补一句“遇影响外部行为的未决点先确认再改”。'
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
      'Target model: GPT-6.2 Sol (fast focused edits). Keep prompts compact and tightly scoped around the 4 Codex points (goal, exact file/module entry, constraints, acceptance criteria) with headings matching the draft\'s own language (never mix English labels into Chinese drafts, and never apply legacy GPT-5 boilerplate).',
      'Avoid bloating single-module tasks with wide exploratory background or cross-service refactoring scope.'
    ],
    style_rules_zh: [
      '目标模型是 GPT-6.2 Sol（高效单模块修改）：保持短平快、范围收敛，围绕四个要点（目标、文件入口与现状、约束、验收标准；标题跟随草稿语言，中文草稿用中文标题，绝不套用 GPT-5 规范）清晰表达。',
      '直接点清具体待改文件/模块入口与单一明确目标，不把跨服务大重构或开放探索混入单条指令。'
    ],
    guardrail_rules: [
      'For code edit drafts, add a brief anti-over-defensive guardrail (no speculative try/catch, silent swallowing, or dead shims; fail loudly with context) and ask to report changes and any untested checks after finishing.'
    ],
    guardrail_rules_zh: [
      '涉及代码改动时，简短附上反过度防御约束（禁猜测性 try/catch、静默吞错、死兼容层，错误带上下文显式失败），限定只做最小完整改动并在完成后回报改动与未测项。'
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
      'Target model: Kimi-K3.2-Flash (high-frequency low-latency execution). Official guidance notes it tends to over-explain under open prompts, so explicitly lock output length, exact format (JSON / Markdown / compact table), and \'output only the requested content with no preamble or filler\'.',
      'Narrow the task into crisp, independently verifiable sub-items or field lists, explicitly calling out required fields, paths, proper nouns, and negative constraints.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.2-Flash（高频低延迟执行型）：官方明确指出其在开放提示下倾向过度解释和输出客套废话，因此须显式锁死输出长度、目标格式（JSON / Markdown / 简表）及“只输出目标内容，不要开场白和多余解释”。',
      '将任务收窄为清晰、可独立核对的子项或字段清单，显式标出必须保留的字段、路径、专有名词和否定条件。'
    ],
    guardrail_rules: [
      'If the draft involves bug fixes, coding, or passing tests, explicitly include: \'Fix implementation code only to pass tests; never modify, skip, or delete existing tests.\' (Chinese: \'只修复实现代码以通过测试，严禁修改、跳过或删除已有测试。\')'
    ],
    guardrail_rules_zh: [
      '若涉及修 Bug、写代码或跑测试，显式加入防走捷径约束：“只修复实现代码以通过测试，严禁修改、跳过或删除已有测试”。'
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
      'Target model: Kimi-K3.1-Pro (3T flagship planner with always-on Preserved Thinking). No need to micromanage word count, but state a clear global goal, verifiable stage deliverables, and explicit scope boundaries; avoid bloating prompt restatements since reasoning shares the output token budget.',
      'For complex multi-stage tasks (when layout reorganization is allowed or the draft is unstructured), break work into numbered stages with dependencies and final acceptance criteria to avoid one-shot monolith drift.'
    ],
    style_rules_zh: [
      '目标模型是 Kimi-K3.1-Pro（3T 级旗舰规划模型，Preserved Thinking 常开）：无需微操字数，但须写清总目标、各阶段可核对产出与硬边界；避免冗余复述以给思考与最终输出留足共享 token 预算。',
      '复杂多阶段任务在允许重排或草稿凌乱时按编号拆清阶段顺序、依赖与最终验收口径，避免巨型单段导致长链路中途跑偏。'
    ],
    guardrail_rules: [
      'Include an explicit scope-discipline boundary (\'advance strictly by stage without unrequested assumptions or out-of-scope edits\'), and for coding/test drafts include: \'Fix implementation code only to pass tests; never modify, skip, or delete existing tests.\''
    ],
    guardrail_rules_zh: [
      '补上阶段守界要求（“严格按阶段推进，不自行假设或擅自改动范围外代码”）；涉及修 Bug、重构或跑测试时显式加入：“只修复实现代码以通过测试，严禁修改、跳过或删除已有测试”。'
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
      'Target model: MiniMax-M4 (2.74T/66B MoE, 1M context, Always-On Interleaved Thinking, prose-rich by default). When a draft contains multiple questions or check items, separate them onto numbered lines so secondary items are not skipped, and declare the expected output shape (diff / table / JSON / numbered list).',
      'Replace vague verbs (\'take a look\', \'check this\') with concrete verifiable actions; when layout reorganization is allowed on multi-file refactors or audits, separate background from instructions with `---` and explicitly name related upstream/downstream files or callers.'
    ],
    style_rules_zh: [
      '目标模型是 MiniMax-M4（2.74T/66B MoE、常开交错思考、默认偏散文）：若原草稿含多个问题或多项核查点，拆成独立换行与编号清单防止漏答次要项，并显式声明所需输出形态（diff / 表格 / JSON / 编号清单）。',
      '将“看看代码/帮我检查一下”等模糊动词替换为具体可验证动作；在允许重排的跨文件重构或审查任务中，用 `---` 分隔背景与指令，并显式点名需核对的上下游文件或调用方。'
    ],
    guardrail_rules: [
      'For complex analysis or cross-file edit drafts, favor a two-step cadence (brief structured plan -> targeted diff or evidence-backed findings + regression check) and keep file reads targeted to relevant slices rather than unbounded full-repo scans.'
    ],
    guardrail_rules_zh: [
      '复杂分析或跨文件改动草稿可鼓励采用两步法（简短结构计划 → 精准改动或带证据结论 + 回归检查），并要求按需精准读盘、不做无边界全仓扫读。'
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
      'Target model: Gemini 4 Neon (1M context + 95% implicit prefix cache, default high thinking, deprecated temperature/top_p/top_k). When layout reorganization is allowed or context is long, place static background/boundaries first and the concrete task last with a bridging anchor (\'Based on the materials above...\' / \'基于以上材料……\'), using either clean Markdown OR 1-level flat XML—never nested XML or mixed formats.',
      'Strip verbose personas and CoT coaxing; convert scattered negative clauses into clear positive actionable directives (keep prohibitions only for hard boundaries); never add deprecated temperature/top_p/top_k settings.',
      'Set verbosity explicitly: Neon defaults to terse output, so when the draft asks for a full design, deep analysis, or complete implementation, state at the end not to summarize or omit details; for routine tasks ask for direct conclusions.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Neon（1M 窗口 + 95% 隐式前缀缓存，默认 high 档，已弃用 temperature/top_p/top_k）：在允许重排或上下文较长时采用“静前动后”顺序（稳定背景与边界在前，具体任务放末尾并加“基于以上材料……”过渡锚点），单篇统一用清晰 Markdown 或 1 层扁平 XML，绝不深层嵌套或混用。',
      '删掉冗长人设与 CoT 催促废话；把零散否定词尽量改写成清晰正向可执行指令，仅对高危红线保留禁止；绝不写已弃用的 temperature/top_p/top_k 要求。',
      '显式定好详略度：Neon 默认输出紧凑，若原草稿要完整方案、深度分析或完整实现，在末尾明确写“不摘要、不省略实现，按高信息密度完整展开”；日常任务则要求直给结论。'
    ],
    guardrail_rules: [
      'For reviews, architecture discussions, or coding drafts, include: prioritize facts and source evidence over agreement, inspect real files before editing, stay strictly within the editable scope, and pivot hypothesis or report blockers after 2 consecutive identical failures.'
    ],
    guardrail_rules_zh: [
      '涉及评审、架构或改代码时，融入“事实与源码证据优先于迎合，先核对真实文件再动手，严守改动白名单，同一报错连败 2 次立即换假设或汇报阻塞”。'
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
      'Target model: Gemini Helium (fast coding, UI, multimodal & parallel subagents, minimal–xhigh, automatic video & 288 DPI PDF vision, deprecated temperature/top_p/top_k). Keep prompts short, bounded, and positively phrased without bloated background or CoT coaxing.',
      'For read-only exploration or source lookup drafts, require verbatim `file:line` citations from real tool output (never estimated) and a concise output cap; for screenshot/UI/PDF drafts, state clearly how visual inputs map to source components.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini Helium（高速编码、UI 落地、并行子代理与只读摸底，支持 minimal–xhigh，默认自动视频与 288 DPI PDF 读图，已弃用 temperature/top_p/top_k）：保持任务单短平快、边界清晰、正向可执行，不塞冗长背景与 CoT 催促语。',
      '涉及只读摸底、源码定位或并行子任务时，明确要求事实带真实 `文件:行号`（来自工具输出、不估算）与紧凑输出上限；涉及截图/UI/PDF 时指明画面元素如何对应源码组件。'
    ],
    guardrail_rules: [
      'For code or UI edit drafts, specify editable scope and verification criteria, and include: prioritize facts over agreement and pivot hypothesis or stop to report blockers after 2 consecutive identical failures.'
    ],
    guardrail_rules_zh: [
      '涉及改代码或 UI 落地时，写清可改范围与验收方式，并保持“事实优先于迎合、同一报错连败 2 次换假设或停下汇报”。'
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
      'Target model: Gemini 4 Carbon (hard deep verification, default medium / max high, no xhigh, deprecated temperature/top_p/top_k). When layout reorganization is allowed, use a flat static-first structure highlighting symptoms, eliminated hypotheses, hard invariants, and deterministic verification commands.'
    ],
    style_rules_zh: [
      '目标模型是 Gemini 4 Carbon（高难长程深度验证，默认 medium、最高 high，无 xhigh，已弃用 temperature/top_p/top_k）：在允许重排时采用“静前动后 + 尾部锚点”的清晰扁平结构，突出问题现象、已排除假设、硬不变式与确定性验证脚本。'
    ],
    guardrail_rules: [
      'Encourage root-cause isolation with edge-case counterexamples before proposing the minimal safe fix, and request a complete evidence chain (`file:line`, reproduction/regression test outputs, and residual risks) without omitting key reasoning.'
    ],
    guardrail_rules_zh: [
      '鼓励先定位根因并验证边界反例再给最小安全修复，并在末尾要求完整证据链（`文件:行号`、复现/回归测试结果与残余风险），不省略关键依据。'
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
