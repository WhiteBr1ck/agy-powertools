import { aiAssistRequestOptions, completeText } from './ai-provider.mjs';
import { buildMinimalContextSummary } from './intent-predictor.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';

export const AUTO_EFFORT_TIMEOUT_MS = 4500;

const MAX_MESSAGE_CHARS = 1500;
const MAX_SUMMARY_CHARS = 800;
const REASONING_MODEL_RE = /(?:^|\/|\b)(?:o1|o3|o4|r1|deepseek-r1|deepseek-reasoner|qwq|gpt-5|claude-(?:3-7|4|opus-4|sonnet-4|haiku-4|5)|gemini-(?:2\.5|3|4))/i;

function normalizeAvailableEfforts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function buildEffortPrompt(availableEfforts) {
  const list = availableEfforts.join(', ');
  return [
    'You are a reasoning effort router for an AI coding & productivity assistant.',
    `Choose the single best reasoning effort level from: [${list}].`,
    'Criteria:',
    '- minimal / low: greetings, simple confirmations, quick factual lookups, listing files, running a single command, trivial 1-line edits.',
    '- medium: normal code edits, single-feature implementation, routine debugging, summarizing docs, standard Q&A.',
    '- high: multi-file refactoring, complex bug investigation, root-cause analysis, performance optimization, non-trivial design.',
    '- xhigh / max: deep architecture design, multi-option trade-offs, cross-module race/memory/heisenbug investigation.',
    'If the user message is short (e.g. "开始吧", "go ahead", "ok"), use the recent context summary to judge the ongoing task.',
    'Prefer keeping the current effort for borderline cases to avoid unnecessary cache churn, but freely upgrade for harder tasks and downgrade when the task is clearly simple.',
    `Reply with ONLY one word from [${list}]. No punctuation, no explanation.`
  ].join('\n');
}

export function parseEffortChoice(raw, availableEfforts) {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, ' ')
    .replace(/<(?:think|thought)>[\s\S]*$/gi, ' ')
    .trim()
    .toLowerCase();
  const efforts = normalizeAvailableEfforts(availableEfforts);
  if (!cleaned || !efforts.length) return '';

  const lines = cleaned.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lastLine = (lines[lines.length - 1] || '').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  if (lastLine && efforts.includes(lastLine)) {
    return lastLine;
  }

  const ordered = [...efforts].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`\\b(?:${ordered.map(e => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'gi');
  let lastMatch = '';
  let m;
  while ((m = pattern.exec(cleaned)) !== null) {
    lastMatch = m[0].toLowerCase();
  }
  return lastMatch;
}

export function createAutoEffortJudge({ complete = completeText } = {}) {
  async function judge({
    message = '',
    turns = [],
    availableEfforts = [],
    currentEffort = '',
    aiConfig = null,
    home = '',
    env = process.env,
    signal
  } = {}) {
    const startedAt = Date.now();
    const efforts = normalizeAvailableEfforts(availableEfforts);
    if (efforts.length < 2) {
      return { ok: false, effort: '', skipped: true, reason: 'insufficient-efforts', ms: Date.now() - startedAt };
    }
    if (!aiConfig || typeof aiConfig !== 'object') {
      return { ok: false, effort: '', skipped: true, reason: 'missing-ai-config', ms: Date.now() - startedAt };
    }

    const cleanMsg = redactSensitiveText(String(message || '')).trim().slice(0, MAX_MESSAGE_CHARS);
    if (!cleanMsg) {
      return { ok: false, effort: '', skipped: true, reason: 'empty-message', ms: Date.now() - startedAt };
    }

    const summary = buildMinimalContextSummary({
      turns: Array.isArray(turns) ? turns : [],
      maxChars: MAX_SUMMARY_CHARS,
      secret: typeof aiConfig.apiKey === 'string' ? aiConfig.apiKey.trim() : ''
    });
    const userPrompt = [
      summary ? `Recent context:\n${summary}` : '',
      currentEffort ? `Current effort: ${currentEffort}` : '',
      `New user message:\n${cleanMsg}`
    ].filter(Boolean).join('\n\n');

    try {
      const modelId = String(aiConfig.model || '').trim();
      const raw = await complete({
        provider: aiConfig.provider,
        protocol: aiConfig.protocol || aiConfig.provider,
        baseUrl: aiConfig.baseUrl,
        model: aiConfig.model,
        apiKey: aiConfig.apiKey,
        system: buildEffortPrompt(efforts),
        prompt: userPrompt,
        modelMeta: aiConfig.modelMeta,
        ...aiAssistRequestOptions(aiConfig, {
          maxTokens: REASONING_MODEL_RE.test(modelId) ? 512 : 128,
          temperature: 0,
          reasoningBudget: 256
        }),
        timeoutMs: AUTO_EFFORT_TIMEOUT_MS,
        home,
        env,
        signal
      });
      const picked = parseEffortChoice(raw, efforts);
      if (!picked) {
        return { ok: false, effort: '', error: `unrecognized-output: ${String(raw || '').slice(0, 40)}`, ms: Date.now() - startedAt };
      }
      return {
        ok: true,
        effort: picked,
        ms: Date.now() - startedAt,
        model: modelId
      };
    } catch (err) {
      return {
        ok: false,
        effort: '',
        error: err?.message || String(err),
        ms: Date.now() - startedAt
      };
    }
  }

  return { judge };
}
