import { mapTargetLang, shouldSkipTranslation } from './translator.mjs';

const PLACEHOLDER_TITLE_RE = /^(?:New Conversation|New chat|Untitled(?: Conversation)?|Loading|Thinking|Generating|新建会话|新建聊天|新对话|未命名(?:会话)?|新建會話|新對話|未命名(?:會話)?)\.{0,3}$/i;
const BARE_PATH_OR_URL_RE = /^(?:https?:\/\/\S+|(?:[.~/\\]|[A-Za-z]:[\\/])?[\w./\\-]+\.[A-Za-z0-9]{1,10}|[A-Za-z]:\\[^\r\n:*?"<>|]+|\/[^\s]+)$/i;
const DURATION_RE = /^(?:\d+\s*[dhms]\s*)+$/i;
const SHORT_ACRONYM_RE = /^[A-Z0-9_-]{2,8}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['「', '」'],
  ['『', '』']
];
const MAX_TITLE_SOURCE_CHARS = 300;
const MAX_TITLE_OUTPUT_CHARS = 200;
const MAX_HANDLED_IDS = 2000;
const MAX_RENAMES_PER_POLL = 4;

export function isConversationTitlePlaceholder(text) {
  const trimmed = String(text ?? '').trim();
  return !trimmed || PLACEHOLDER_TITLE_RE.test(trimmed);
}

export function shouldSkipConversationTitle(text, targetLang = 'zh-CN') {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > MAX_TITLE_SOURCE_CHARS) return true;
  if (isConversationTitlePlaceholder(trimmed)) return true;
  if (BARE_PATH_OR_URL_RE.test(trimmed) || DURATION_RE.test(trimmed) || SHORT_ACRONYM_RE.test(trimmed)) return true;

  const hanCount = (trimmed.match(/\p{Script=Han}/gu) || []).length;
  const kanaCount = (trimmed.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length;
  const hangulCount = (trimmed.match(/\p{Script=Hangul}/gu) || []).length;
  const cyrillicCount = (trimmed.match(/\p{Script=Cyrillic}/gu) || []).length;
  const latinCount = (trimmed.match(/\p{Script=Latin}/gu) || []).length;
  const totalLetters = hanCount + kanaCount + hangulCount + cyrillicCount + latinCount;
  if (totalLetters < 2) return true;

  const target = mapTargetLang(targetLang).lang;
  // Mixed-script titles that already carry target-script phrasing (e.g. "修复 GitHub Actions CI 失败")
  // must stay untouched rather than being re-translated.
  if (target === 'zh-CN' || target === 'zh-TW') {
    const kanaDominant = kanaCount > 0 && kanaCount / (hanCount + kanaCount) >= 0.1;
    const hangulDominant = hangulCount > 0 && hangulCount / (hanCount + hangulCount) >= 0.1;
    if (hanCount >= 2 && !kanaDominant && !hangulDominant) return true;
  } else if (target === 'ja') {
    if (kanaCount >= 2) return true;
  } else if (target === 'ko') {
    if (hangulCount >= 2) return true;
  } else if (target === 'ru') {
    if (cyrillicCount >= 3 && cyrillicCount / totalLetters >= 0.4) return true;
  }

  return shouldSkipTranslation(trimmed, target);
}

export function sanitizeTranslatedTitle(translated, original = '') {
  const orig = String(original ?? '').trim();
  let text = String(translated ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!text) return '';

  for (const [open, close] of QUOTE_PAIRS) {
    const origQuoted = orig.startsWith(open) && orig.endsWith(close);
    if (!origQuoted && text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim();
      break;
    }
  }

  if (text.length > MAX_TITLE_OUTPUT_CHARS) {
    text = text.slice(0, MAX_TITLE_OUTPUT_CHARS).trim();
  }
  if (!text || text === orig) return '';
  return text;
}

export function resolveConversationServiceConfig(env = process.env) {
  const rawAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddress || !csrfToken) return null;

  const candidate = /^http:\/\//i.test(rawAddress) ? rawAddress : `http://${rawAddress}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname && parsed.pathname !== '/') return null;
  if (parsed.search || parsed.hash) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return { baseUrl: parsed.origin, csrfToken };
}

function createTimedSignal(parentSignal, timeoutMs) {
  const ctrl = new AbortController();
  let timer = null;
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort(parentSignal.reason);
      return { signal: ctrl.signal, cleanup() {} };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(new Error('ConversationService request timed out')), timeoutMs);
    timer.unref?.();
  }
  return {
    signal: ctrl.signal,
    cleanup() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
}

export async function callConversationService({
  baseUrl,
  csrfToken,
  method,
  body = {},
  fetcher = globalThis.fetch,
  signal,
  timeoutMs = 8000
}) {
  if (typeof fetcher !== 'function') {
    throw new Error('fetch is unavailable');
  }
  const scoped = createTimedSignal(signal, timeoutMs);
  try {
    const res = await fetcher(`${baseUrl}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken
      },
      body: JSON.stringify(body),
      signal: scoped.signal
    });
    if (!res?.ok) {
      throw new Error(`ConversationService.${method} failed with HTTP ${Number(res?.status) || 0}`);
    }
    return await res.json();
  } finally {
    scoped.cleanup();
  }
}

export function createConversationTitleAutoRenamer({
  getSettings,
  translator,
  resolveModelConfig,
  env = process.env,
  fetcher = globalThis.fetch,
  pollIntervalMs = 4000,
  graceMs = 15000,
  maxRetries = 2,
  now = () => Date.now()
} = {}) {
  const startupAtMs = now();
  const handledIds = new Set();
  const inFlightIds = new Set();
  const failCounts = new Map();
  let timer = null;
  let stopped = false;
  let activePollPromise = null;
  let activeAbort = null;
  let lastConfigKey = '';

  const markHandled = id => {
    if (!id) return;
    handledIds.delete(id);
    handledIds.add(id);
    if (handledIds.size > MAX_HANDLED_IDS) {
      handledIds.delete(handledIds.keys().next().value);
    }
  };

  const isEnabled = s => Boolean(s && s.enabled !== false && s.betaSidebarTitleTranslate === true);

  const configKeyOf = s => [
    s?.language || '',
    s?.betaThinkingEngine === 'ai' ? 'ai' : 'free',
    s?.betaAiTranslateModel || s?.betaAiModel || ''
  ].join('|');

  const effectiveCutoffMs = s => {
    const sinceMs = Number(s?.betaSidebarTitleTranslateSince) || 0;
    const startupFloor = Math.max(0, startupAtMs - graceMs);
    return Math.max(sinceMs, startupFloor);
  };

  const stopTimerAndAbort = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
      activeAbort = null;
    }
    inFlightIds.clear();
  };

  function pollOnce() {
    if (stopped) return Promise.resolve({ ok: true, renamed: 0, skipped: 'stopped' });
    if (activePollPromise) return activePollPromise;
    const current = getSettings?.();
    if (!isEnabled(current)) return Promise.resolve({ ok: true, renamed: 0, skipped: 'disabled' });
    const svc = resolveConversationServiceConfig(env);
    if (!svc) return Promise.resolve({ ok: false, renamed: 0, skipped: 'no-service' });

    const engine = current.betaThinkingEngine === 'ai' ? 'ai' : 'free';
    let aiConfig = null;
    if (engine === 'ai') {
      const ref = String(current.betaAiTranslateModel || current.betaAiModel || '').trim();
      const resolved = typeof resolveModelConfig === 'function' ? resolveModelConfig(ref) : { ok: false };
      if (!resolved?.ok) {
        return Promise.resolve({ ok: false, renamed: 0, skipped: 'ai-unconfigured' });
      }
      aiConfig = {
        provider: resolved.protocol,
        baseUrl: resolved.baseUrl,
        model: resolved.model,
        apiKey: resolved.apiKey
      };
    }

    const ctrl = new AbortController();
    activeAbort = ctrl;
    const run = (async () => {
      let renamed = 0;

      try {
        const listRes = await callConversationService({
          ...svc,
          method: 'ListConversations',
          body: { pageSize: 20, includeArchived: false },
          fetcher,
          signal: ctrl.signal
        });
        if (stopped || ctrl.signal.aborted || !isEnabled(getSettings?.())) {
          return { ok: true, renamed, skipped: 'aborted' };
        }

        const conversations = Array.isArray(listRes?.conversations) ? listRes.conversations : [];
        const cutoff = effectiveCutoffMs(current);
        const targetLang = current.language || 'zh-CN';
        const candidates = [];

        for (const conv of conversations) {
          const id = typeof conv?.id === 'string' ? conv.id.trim() : '';
          if (!id || handledIds.has(id) || inFlightIds.has(id)) continue;
          if (conv?.metadata?.parentConversationId) {
            markHandled(id);
            continue;
          }
          const createTimeMs = Date.parse(String(conv?.metadata?.createTime || ''));
          if (!Number.isFinite(createTimeMs) || createTimeMs < cutoff) {
            markHandled(id);
            continue;
          }
          const origTitle = String(conv?.annotations?.title || '').trim();
          if (!origTitle || isConversationTitlePlaceholder(origTitle)) {
            // Wait for Antigravity to finish generating the initial title on a later poll.
            continue;
          }
          if (shouldSkipConversationTitle(origTitle, targetLang)) {
            markHandled(id);
            continue;
          }
          candidates.push({ id, origTitle });
          if (candidates.length >= MAX_RENAMES_PER_POLL) break;
        }

        for (const { id, origTitle } of candidates) {
          if (stopped || ctrl.signal.aborted || !isEnabled(getSettings?.())) break;
          inFlightIds.add(id);
          try {
            const translatedRes = await translator.translate({
              text: origTitle,
              targetLang,
              engine,
              aiConfig,
              stream: false,
              useCache: false,
              kind: 'title',
              signal: ctrl.signal
            });
            if (stopped || ctrl.signal.aborted || !isEnabled(getSettings?.())) break;

            if (translatedRes?.skipped) {
              markHandled(id);
              failCounts.delete(id);
              continue;
            }
            const finalTitle = sanitizeTranslatedTitle(translatedRes?.text, origTitle);
            if (!translatedRes?.ok || !finalTitle) {
              if (translatedRes?.ok && !finalTitle) {
                markHandled(id);
                failCounts.delete(id);
              } else {
                const count = (failCounts.get(id) || 0) + 1;
                if (count >= maxRetries) {
                  failCounts.delete(id);
                  markHandled(id);
                } else {
                  failCounts.set(id, count);
                }
              }
              continue;
            }

            // Re-read before writing so a concurrent manual rename by the user is never overwritten.
            const latest = await callConversationService({
              ...svc,
              method: 'GetConversation',
              body: { conversationId: id },
              fetcher,
              signal: ctrl.signal
            });
            if (stopped || ctrl.signal.aborted || !isEnabled(getSettings?.())) break;

            const currentTitle = String(latest?.annotations?.title || '').trim();
            if (currentTitle !== origTitle) {
              markHandled(id);
              failCounts.delete(id);
              continue;
            }

            await callConversationService({
              ...svc,
              method: 'UpdateConversation',
              body: {
                conversationId: id,
                annotations: { title: finalTitle }
              },
              fetcher,
              signal: ctrl.signal
            });
            markHandled(id);
            failCounts.delete(id);
            renamed += 1;
          } catch (err) {
            if (stopped || ctrl.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
              break;
            }
            const count = (failCounts.get(id) || 0) + 1;
            if (count >= maxRetries) {
              failCounts.delete(id);
              markHandled(id);
            } else {
              failCounts.set(id, count);
            }
          } finally {
            inFlightIds.delete(id);
          }
        }

        return { ok: true, renamed };
      } catch (err) {
        if (stopped || ctrl.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
          return { ok: true, renamed, skipped: 'aborted' };
        }
        return { ok: false, renamed, error: err?.message || 'poll-failed' };
      } finally {
        if (activeAbort === ctrl) activeAbort = null;
        inFlightIds.clear();
        if (activePollPromise === run) activePollPromise = null;
      }
    })();
    activePollPromise = run;
    return run;
  }

  function sync() {
    if (stopped) return;
    const current = getSettings?.();
    const cfgKey = configKeyOf(current);
    if (cfgKey !== lastConfigKey) {
      failCounts.clear();
      lastConfigKey = cfgKey;
    }

    if (isEnabled(current) && resolveConversationServiceConfig(env)) {
      const wasIdle = timer === null;
      if (wasIdle && pollIntervalMs > 0) {
        timer = setInterval(() => { void pollOnce(); }, pollIntervalMs);
        timer.unref?.();
      }
      if (wasIdle) {
        void pollOnce();
      }
    } else {
      stopTimerAndAbort();
    }
  }

  function stop() {
    stopped = true;
    stopTimerAndAbort();
  }

  return {
    sync,
    pollOnce,
    stop,
    isRunning: () => timer !== null && !stopped,
    handledCount: () => handledIds.size
  };
}
