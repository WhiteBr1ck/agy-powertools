const MODEL_PROMPT_PROFILES = Object.freeze([
  {
    id: 'deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    pattern: /\bdeepseek[-_\s]*v?4[._-]1[-_\s]*flash(?:[-_\s]*(?:1214|1017|sg))?\b/i,
    rules: [
      'Put stable background and rules before the task; prefer a concise zero-shot prompt with exact file scope, minimal local edits, and explicit verification.',
      'Remove verbose personas and step-by-step thinking coaching; keep JSON or schema requirements explicit when present.'
    ]
  },
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    pattern: /\b(?:gpt[-_\s]*)?6[._-]3[-_\s]*astra\b/i,
    rules: [
      'Use an outcome-first structure: goal, context, constraints, and done-when criteria.',
      'Remove repetitive negative lectures and allow routine reversible implementation decisions without approval pauses.'
    ]
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    pattern: /\b(?:gpt[-_\s]*)?6[._-]2[-_\s]*sol\b/i,
    rules: [
      'Keep the prompt compact around one goal, exact input, hard constraints, and a minimal verification step.',
      'Drop broad background, procedural lectures, and cross-service scope unless the draft explicitly requires them.'
    ]
  },
  {
    id: 'kimi-k3.2-flash',
    label: 'Kimi K3.2 Flash',
    pattern: /\bkimi[-_\s]*k?3[._-]2[-_\s]*flash\b/i,
    rules: [
      'Specify the exact output shape and remove conversational preamble; split work into narrow, independently verifiable items.',
      'Preserve all proper nouns, paths, numbers, and negative or exclusion clauses; never trade source fidelity for brevity.'
    ]
  },
  {
    id: 'kimi-k3.1-pro',
    label: 'Kimi K3.1 Pro',
    pattern: /\bkimi[-_\s]*k?3[._-]1[-_\s]*pro\b/i,
    rules: [
      'Place stable context first, then state the global objective, hard constraints, and dependency-ordered deliverables.',
      'Call out unknowns and stop conditions; for long prompts, repeat critical output or safety constraints at the end.'
    ]
  },
  {
    id: 'minimax-m4',
    label: 'MiniMax M4',
    pattern: /\bminimax[-_\s]*m4\b/i,
    rules: [
      'Put static context before the directive and keep planning out of the visible answer unless explicitly requested.',
      'List multiple questions or audit dimensions on separate numbered lines and state the exact output shape.'
    ]
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    pattern: /\bgemini[-_\s]*(?:4(?:[._-]0)?[-_\s]*)?neon\b/i,
    rules: [
      'Place static rules and source material first, then put the concrete task last with a short “Based on the above” bridge.',
      'Use either clean Markdown or flat one-level XML, avoid nested or mixed formats, and state the requested depth explicitly.'
    ]
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    pattern: /\bgemini[-_\s]*helium\b/i,
    rules: [
      'Keep the prompt short, positive, tightly scoped, and free of bloated background.',
      'Require file:line citations from real tool output and a compact output limit for read-only exploration.'
    ]
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    pattern: /\bgemini[-_\s]*(?:4(?:[._-]0)?[-_\s]*)?carbon\b/i,
    rules: [
      'Use a flat static-first structure stating symptoms, ruled-out hypotheses, hard invariants, and deterministic checks.',
      'Ask for a minimal root-cause fix backed by reproduction or regression evidence and a short residual-risk list.'
    ]
  }
]);

export function matchModelPromptProfile(targetModel) {
  if (typeof targetModel !== 'string') return null;
  const normalized = targetModel.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 240) return null;
  return MODEL_PROMPT_PROFILES.find(profile => profile.pattern.test(normalized)) || null;
}

export function buildModelAdaptationPrompt(targetModel) {
  const profile = matchModelPromptProfile(targetModel);
  if (!profile) return '';
  return [
    `Target-model adaptation (${profile.label}):`,
    ...profile.rules.map(rule => `- ${rule}`)
  ].join('\n');
}
