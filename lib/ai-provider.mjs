import { createProxyFetcher } from './proxy.mjs';

export const AI_PROTOCOLS = Object.freeze(['openai', 'openai-responses', 'anthropic', 'gemini']);
export const AI_PROVIDERS = AI_PROTOCOLS;

export const DEFAULT_BASE_URLS = Object.freeze({
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta'
});

const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;
const HEADER_UNSAFE_RE = /[\r\n\x00-\x1f\x7f]/;
const IPV4_LOOPBACK_RE = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const INLINE_THINK_RE = /<(think|thought)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/gi;
const ANTHROPIC_VERSION = '2023-06-01';
const PROVIDER_WEB_SEARCH_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const MAX_PROVIDER_WEB_SEARCH_CACHE_ENTRIES = 512;
const OPENAI_CHAT_SEARCH_MODEL_RE = /(?:^|[-_/:])(search|online|sonar|perplexity)(?:$|[-_/:.0-9])/i;
const WEB_SEARCH_FALLBACK_STATUSES = new Set([400, 422, 501]);

const providerWebSearchUnsupported = new Map();

function providerWebSearchCacheKey(endpoint, model) {
  return `${endpoint.protocol}|${endpoint.baseUrl}|${String(model || '').trim()}`;
}

function isProviderWebSearchUnsupported(endpoint, model, nowMs = Date.now()) {
  const key = providerWebSearchCacheKey(endpoint, model);
  const expiresAt = providerWebSearchUnsupported.get(key);
  if (expiresAt === undefined) return false;
  if (nowMs >= expiresAt) {
    providerWebSearchUnsupported.delete(key);
    return false;
  }
  return true;
}

function markProviderWebSearchUnsupported(endpoint, model, nowMs = Date.now()) {
  const key = providerWebSearchCacheKey(endpoint, model);
  if (providerWebSearchUnsupported.has(key)) {
    providerWebSearchUnsupported.delete(key);
  } else if (providerWebSearchUnsupported.size >= MAX_PROVIDER_WEB_SEARCH_CACHE_ENTRIES) {
    const oldestKey = providerWebSearchUnsupported.keys().next().value;
    if (oldestKey !== undefined) providerWebSearchUnsupported.delete(oldestKey);
  }
  providerWebSearchUnsupported.set(key, nowMs + PROVIDER_WEB_SEARCH_UNSUPPORTED_TTL_MS);
}

export function clearProviderWebSearchCache() {
  providerWebSearchUnsupported.clear();
}

function isValidDecimalOctet(part) {
  if (!part || (part.length > 1 && part.startsWith('0'))) return false;
  const num = Number(part);
  return Number.isInteger(num) && num >= 0 && num <= 255;
}

export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false;
  const clean = hostname.trim().toLowerCase();
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1' || clean === '[::1]') return true;
  const match = IPV4_LOOPBACK_RE.exec(clean);
  if (!match) return false;
  return isValidDecimalOctet(match[1])
    && isValidDecimalOctet(match[2])
    && isValidDecimalOctet(match[3]);
}

function makeValidationError(code, error) {
  return { ok: false, code, error };
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sanitizeErrorText(raw, apiKey = '') {
  let msg = raw instanceof Error ? raw.message : String(raw || 'Request failed');
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (key && key.length >= 4) {
    msg = msg.split(key).join('[REDACTED]');
  }
  return msg.replace(/[\r\n]+/g, ' ').trim().slice(0, 400) || 'Request failed';
}

function hasRawAuthorityAtSign(urlStr) {
  const schemeIdx = urlStr.indexOf('://');
  if (schemeIdx === -1) return false;
  const rest = urlStr.slice(schemeIdx + 3);
  const slashIdx = rest.search(/[/?#]/);
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  return authority.includes('@');
}

export function validateAiEndpoint({
  provider,
  protocol,
  baseUrl,
  apiKey = '',
  requireKeyForRemote = true
} = {}) {
  const rawProtocol = (protocol !== undefined && protocol !== null && protocol !== '')
    ? protocol
    : provider;
  const normalizedProtocol = typeof rawProtocol === 'string' ? rawProtocol.trim().toLowerCase() : '';
  if (!AI_PROTOCOLS.includes(normalizedProtocol)) {
    return makeValidationError('invalid-provider', `Unsupported AI protocol: ${String(rawProtocol || '')}`);
  }

  let rawUrl;
  if (baseUrl === undefined || baseUrl === null) {
    rawUrl = DEFAULT_BASE_URLS[normalizedProtocol];
  } else if (typeof baseUrl === 'string') {
    rawUrl = baseUrl.trim() || DEFAULT_BASE_URLS[normalizedProtocol];
  } else {
    return makeValidationError('invalid-url', 'AI endpoint URL must be a string');
  }

  if (rawUrl.length > 512 || CONTROL_OR_SPACE_RE.test(rawUrl)) {
    return makeValidationError('invalid-url', 'AI endpoint URL contains invalid characters');
  }
  if (rawUrl.includes('?')) {
    return makeValidationError('query-disallowed', 'AI endpoint URL must not include a query string');
  }
  if (rawUrl.includes('#')) {
    return makeValidationError('hash-disallowed', 'AI endpoint URL must not include a hash fragment');
  }
  if (hasRawAuthorityAtSign(rawUrl)) {
    return makeValidationError('credentials-in-url-disallowed', 'AI endpoint URL must not embed credentials');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return makeValidationError('invalid-url', 'AI endpoint URL is invalid');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return makeValidationError('unsupported-protocol', `Unsupported protocol: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    return makeValidationError('invalid-url', 'AI endpoint URL is missing a hostname');
  }
  if (parsed.username || parsed.password) {
    return makeValidationError('credentials-in-url-disallowed', 'AI endpoint URL must not embed credentials');
  }
  if (parsed.search) {
    return makeValidationError('query-disallowed', 'AI endpoint URL must not include a query string');
  }
  if (parsed.hash) {
    return makeValidationError('hash-disallowed', 'AI endpoint URL must not include a hash fragment');
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return makeValidationError('invalid-url', 'AI endpoint URL has an invalid port');
    }
  }

  const loopback = isLoopbackHost(parsed.hostname);

  // Security Invariant 1: remote hosts must use HTTPS.
  if (parsed.protocol === 'http:' && !loopback) {
    return makeValidationError(
      'remote-http-disallowed',
      'Remote AI endpoints must use HTTPS (HTTP is only permitted on loopback hosts)'
    );
  }

  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (cleanKey && HEADER_UNSAFE_RE.test(cleanKey)) {
    return makeValidationError('invalid-api-key', 'API key contains invalid control characters');
  }

  // Security Invariant 2: remote hosts require an API key when enforced.
  if (!loopback && requireKeyForRemote && !cleanKey) {
    return makeValidationError(
      'api-key-required',
      'An API key is required for non-loopback AI endpoints'
    );
  }

  const origin = parsed.origin;
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalizedBaseUrl = `${origin}${cleanPath}`;

  return {
    ok: true,
    provider: normalizedProtocol,
    protocol: normalizedProtocol,
    origin,
    baseUrl: normalizedBaseUrl,
    isLoopback: loopback
  };
}

function resolveFetcher({ fetcher, home, env } = {}) {
  if (typeof fetcher === 'function') return fetcher;
  return createProxyFetcher({ home, env, strictProxy: true });
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function createScopedSignal(parentSignal, timeoutMs, { idleTimeoutMs } = {}) {
  const controller = new AbortController();
  let hardTimer = null;
  let idleTimer = null;
  let onParentAbort = null;
  const effectiveIdleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
    ? ((Number.isFinite(timeoutMs) && timeoutMs > 0) ? Math.min(idleTimeoutMs, timeoutMs) : idleTimeoutMs)
    : 0;

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(createAbortError(parentSignal.reason));
    } else {
      onParentAbort = () => controller.abort(createAbortError(parentSignal.reason));
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const clearTimers = () => {
    if (hardTimer !== null) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armIdleTimer = () => {
    if (!effectiveIdleMs || controller.signal.aborted) return;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleTimer = setTimeout(() => {
      const err = new Error(`Request timed out after ${effectiveIdleMs}ms of inactivity`);
      err.name = 'TimeoutError';
      err.code = 'TIMEOUT';
      controller.abort(err);
    }, effectiveIdleMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    hardTimer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'TIMEOUT';
      controller.abort(err);
    }, timeoutMs);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();
  }

  if (effectiveIdleMs > 0 && !controller.signal.aborted) {
    armIdleTimer();
  }

  return {
    signal: controller.signal,
    touch() {
      armIdleTimer();
    },
    cleanup() {
      clearTimers();
      if (parentSignal && onParentAbort) {
        parentSignal.removeEventListener('abort', onParentAbort);
        onParentAbort = null;
      }
    }
  };
}

function anthropicApiRoot(baseUrl) {
  if (/\/v1$/i.test(baseUrl)) return baseUrl;
  return `${baseUrl}/v1`;
}

function geminiApiRoot(baseUrl) {
  if (/\/v1(?:beta)?$/i.test(baseUrl)) return baseUrl;
  return `${baseUrl}/v1beta`;
}

function cleanGeminiModel(model) {
  return String(model || '').trim().replace(/^models\//i, '');
}

async function readJsonPayload(res) {
  if (typeof res?.json === 'function') {
    try {
      return await res.json();
    } catch (err) {
      throw makeCodedError('invalid-json', `Invalid JSON response: ${err?.message || 'parse error'}`);
    }
  }
  if (typeof res?.text === 'function') {
    const raw = await res.text();
    try {
      return JSON.parse(raw);
    } catch (err) {
      throw makeCodedError('invalid-json', `Invalid JSON response: ${err?.message || 'parse error'}`);
    }
  }
  throw makeCodedError('invalid-response', 'Response object cannot be parsed as JSON');
}

function hasFiniteTemperature(temperature) {
  return typeof temperature === 'number' && Number.isFinite(temperature);
}

async function readHttpError(res, apiKey = '') {
  const status = Number(res?.status) || 0;
  let raw = '';
  let detail = '';
  try {
    if (typeof res?.text === 'function') {
      raw = await res.text();
    } else if (typeof res?.json === 'function') {
      raw = JSON.stringify(await res.json());
    }
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        detail = parsed?.error?.message
          || (typeof parsed?.error === 'string' ? parsed.error : '')
          || parsed?.message
          || parsed?.detail
          || '';
      } catch {
        detail = raw.trim().slice(0, 200);
      }
    }
  } catch {}
  const base = status ? `HTTP ${status}` : 'HTTP error';
  return {
    status,
    raw,
    message: sanitizeErrorText(detail ? `${base}: ${detail}` : base, apiKey)
  };
}

function isTemperatureRejection(status, raw, message) {
  return status === 400 && (/temperature/i.test(raw || '') || /temperature/i.test(message || ''));
}

async function fetchWithTemperatureRetry({
  buildRequest,
  temperature,
  fetchFn,
  scoped,
  timeoutMs,
  key,
  onTemperatureOmitted
}) {
  let activeTemp = hasFiniteTemperature(temperature) ? temperature : undefined;

  while (true) {
    if (scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason);
    }
    const req = buildRequest({ temperature: activeTemp });
    const res = await fetchFn(req.url, {
      ...req.init,
      signal: scoped.signal,
      timeoutMs
    });
    if (res?.ok) return res;

    const httpErr = await readHttpError(res, key);
    if (activeTemp !== undefined && isTemperatureRejection(httpErr.status, httpErr.raw, httpErr.message)) {
      activeTemp = undefined;
      if (typeof onTemperatureOmitted === 'function') onTemperatureOmitted();
      continue;
    }

    throw makeCodedError('http-error', httpErr.message, { status: httpErr.status });
  }
}

function extractOpenAiContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') {
        out += part;
      } else if (part && typeof part === 'object') {
        if (part.type === 'reasoning' || part.type === 'thinking' || part.thought === true) continue;
        if (typeof part.text === 'string') out += part.text;
      }
    }
    return out;
  }
  return '';
}

function extractOpenAiResponsesContent(payload) {
  if (typeof payload?.output_text === 'string' && payload.output_text.length > 0) {
    return payload.output_text;
  }
  const items = Array.isArray(payload?.output) ? payload.output : [];
  let out = '';
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type !== 'message') continue;
    const parts = Array.isArray(item.content) ? item.content : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'output_text' && typeof part.text === 'string') {
        out += part.text;
      }
    }
  }
  return out;
}

function extractAnthropicContent(payload) {
  const blocks = Array.isArray(payload?.content) ? payload.content : [];
  let out = '';
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      out += block.text;
    }
  }
  return out;
}

function extractGeminiContent(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought === true) continue;
    if (typeof part.text === 'string') out += part.text;
  }
  return out;
}

function splitInlineThinking(rawText) {
  if (typeof rawText !== 'string' || !rawText) {
    return { text: '', inlineThinking: '' };
  }
  const thoughts = [];
  const stripped = rawText.replace(INLINE_THINK_RE, (_full, _tag, inner) => {
    const clean = String(inner || '').trim();
    if (clean) thoughts.push(clean);
    return '';
  });
  if (!thoughts.length) {
    return { text: rawText, inlineThinking: '' };
  }
  return {
    text: stripped.trim(),
    inlineThinking: thoughts.join('\n\n')
  };
}

function joinThinkingParts(...parts) {
  const clean = [];
  for (const item of parts) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed) clean.push(trimmed);
  }
  return clean.join('\n\n');
}

function extractProtocolError(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.type === 'error' || obj.type === 'response.failed') {
    return obj.error?.message
      || obj.response?.error?.message
      || obj.message
      || (typeof obj.error === 'string' ? obj.error : '')
      || 'Provider error';
  }
  if (obj.error) {
    return obj.error?.message || (typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error));
  }
  return '';
}

function extractPayloadErrorStatus(obj) {
  if (!obj || typeof obj !== 'object') return undefined;
  const candidates = [
    obj.status,
    obj.statusCode,
    obj.status_code,
    obj.code,
    obj.error?.status,
    obj.error?.statusCode,
    obj.error?.status_code,
    obj.error?.code,
    obj.response?.status,
    obj.response?.error?.status,
    obj.response?.error?.code
  ];
  for (const val of candidates) {
    if (typeof val !== 'number' && typeof val !== 'string') continue;
    const str = String(val).trim();
    if (!/^\d{3}$/.test(str)) continue;
    const num = Number(str);
    if (num >= 100 && num <= 599) return num;
  }
  return undefined;
}

function buildPayloadError(obj, secretToRedact = '') {
  const providerErr = extractProtocolError(obj);
  if (!providerErr) return null;
  const status = extractPayloadErrorStatus(obj);
  return makeCodedError(
    'provider-error',
    sanitizeErrorText(providerErr, secretToRedact),
    status !== undefined ? { status } : {}
  );
}

function buildCompletionRequest({
  endpoint,
  model,
  system = '',
  prompt,
  maxTokens,
  temperature,
  apiKey = '',
  stream = false
}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const trimmedModel = String(model || '').trim();
  const sysText = typeof system === 'string' ? system.trim() : '';
  const userText = String(prompt ?? '');
  const includeTemperature = hasFiniteTemperature(temperature);

  if (endpoint.protocol === 'openai') {
    const messages = [];
    if (sysText) messages.push({ role: 'system', content: sysText });
    messages.push({ role: 'user', content: userText });
    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    };
    if (key) headers.Authorization = `Bearer ${key}`;
    const body = {
      model: trimmedModel,
      messages,
      max_tokens: maxTokens,
      ...(includeTemperature ? { temperature } : {}),
      stream
    };
    return {
      url: `${endpoint.baseUrl}/chat/completions`,
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      }
    };
  }

  if (endpoint.protocol === 'openai-responses') {
    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    };
    if (key) headers.Authorization = `Bearer ${key}`;
    const body = {
      model: trimmedModel,
      ...(sysText ? { instructions: sysText } : {}),
      input: userText,
      max_output_tokens: maxTokens,
      ...(includeTemperature ? { temperature } : {}),
      stream
    };
    return {
      url: `${endpoint.baseUrl}/responses`,
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      }
    };
  }

  if (endpoint.protocol === 'anthropic') {
    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json',
      'anthropic-version': ANTHROPIC_VERSION
    };
    if (key) headers['x-api-key'] = key;
    const body = {
      model: trimmedModel,
      ...(sysText ? { system: sysText } : {}),
      messages: [{ role: 'user', content: userText }],
      max_tokens: maxTokens,
      ...(includeTemperature ? { temperature } : {}),
      stream
    };
    return {
      url: `${anthropicApiRoot(endpoint.baseUrl)}/messages`,
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      }
    };
  }

  // gemini
  const modelId = cleanGeminiModel(trimmedModel);
  const root = geminiApiRoot(endpoint.baseUrl);
  const url = stream
    ? `${root}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
    : `${root}/models/${encodeURIComponent(modelId)}:generateContent`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json'
  };
  if (key) headers['x-goog-api-key'] = key;
  const payload = {
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: {
      maxOutputTokens: maxTokens,
      ...(includeTemperature ? { temperature } : {})
    }
  };
  if (sysText) {
    payload.systemInstruction = { parts: [{ text: sysText }] };
  }
  return {
    url,
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    }
  };
}

export async function listModels({
  provider,
  protocol,
  baseUrl,
  apiKey = '',
  fetcher,
  home,
  env,
  signal,
  timeoutMs = 15000
} = {}) {
  const endpoint = validateAiEndpoint({ provider, protocol, baseUrl, apiKey });
  if (!endpoint.ok) {
    return { ok: false, code: endpoint.code, error: endpoint.error, models: [] };
  }

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const fetchFn = resolveFetcher({ fetcher, home, env });
  const scoped = createScopedSignal(signal, timeoutMs);

  let url = '';
  const headers = { Accept: 'application/json' };
  if (endpoint.protocol === 'openai' || endpoint.protocol === 'openai-responses') {
    url = `${endpoint.baseUrl}/models`;
    if (key) headers.Authorization = `Bearer ${key}`;
  } else if (endpoint.protocol === 'anthropic') {
    url = `${anthropicApiRoot(endpoint.baseUrl)}/models`;
    headers['anthropic-version'] = ANTHROPIC_VERSION;
    if (key) headers['x-api-key'] = key;
  } else {
    url = `${geminiApiRoot(endpoint.baseUrl)}/models`;
    if (key) headers['x-goog-api-key'] = key;
  }

  try {
    if (scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason);
    }
    const res = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: scoped.signal,
      timeoutMs
    });
    if (!res?.ok) {
      const httpErr = await readHttpError(res, key);
      return {
        ok: false,
        status: httpErr.status,
        error: httpErr.message,
        models: []
      };
    }
    const data = await readJsonPayload(res);
    let rawIds = [];
    if (endpoint.protocol === 'openai' || endpoint.protocol === 'openai-responses') {
      const items = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
      rawIds = items.map(item => (typeof item === 'string' ? item : item?.id));
    } else if (endpoint.protocol === 'anthropic') {
      const items = Array.isArray(data?.data) ? data.data : [];
      rawIds = items.map(item => (typeof item === 'string' ? item : item?.id));
    } else {
      const items = Array.isArray(data?.models) ? data.models : [];
      rawIds = items
        .filter(item => !Array.isArray(item?.supportedGenerationMethods) || item.supportedGenerationMethods.includes('generateContent'))
        .map(item => cleanGeminiModel(typeof item === 'string' ? item : (item?.name || item?.id || '')));
    }

    const seen = new Set();
    const models = [];
    for (const id of rawIds) {
      const clean = typeof id === 'string' ? id.trim() : '';
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      models.push(clean);
    }
    models.sort((a, b) => a.localeCompare(b));

    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || (err?.name === 'AbortError' ? 'ABORT_ERR' : 'request-failed'),
      error: sanitizeErrorText(err, key),
      models: []
    };
  } finally {
    scoped.cleanup();
  }
}

export async function completeText({
  provider,
  protocol,
  baseUrl,
  model,
  system = '',
  prompt,
  maxTokens = 120,
  temperature,
  apiKey = '',
  fetcher,
  home,
  env,
  signal,
  timeoutMs = 45000
} = {}) {
  const endpoint = validateAiEndpoint({ provider, protocol, baseUrl, apiKey });
  if (!endpoint.ok) {
    throw makeCodedError(endpoint.code, endpoint.error);
  }
  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  if (!trimmedModel) {
    throw makeCodedError('model-required', 'Model name is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const fetchFn = resolveFetcher({ fetcher, home, env });
  const scoped = createScopedSignal(signal, timeoutMs);

  try {
    const res = await fetchWithTemperatureRetry({
      temperature,
      fetchFn,
      scoped,
      timeoutMs,
      key,
      buildRequest: ({ temperature: reqTemp }) => buildCompletionRequest({
        endpoint,
        model: trimmedModel,
        system,
        prompt,
        maxTokens,
        temperature: reqTemp,
        apiKey: key,
        stream: false
      })
    });
    const data = await readJsonPayload(res);
    const payloadErr = buildPayloadError(data, key);
    if (payloadErr) throw payloadErr;
    if (endpoint.protocol === 'openai') {
      const choice = data?.choices?.[0];
      return extractOpenAiContent(choice?.message?.content ?? choice?.text ?? '');
    }
    if (endpoint.protocol === 'openai-responses') {
      return extractOpenAiResponsesContent(data);
    }
    if (endpoint.protocol === 'anthropic') {
      return extractAnthropicContent(data);
    }
    return extractGeminiContent(data);
  } catch (err) {
    if (scoped.signal.aborted) {
      if (scoped.signal.reason?.name === 'TimeoutError') throw scoped.signal.reason;
      throw createAbortError(scoped.signal.reason || err);
    }
    if (err?.name === 'AbortError') {
      throw createAbortError(err);
    }
    if (err?.code) throw err;
    throw makeCodedError('request-failed', sanitizeErrorText(err, key));
  } finally {
    scoped.cleanup();
  }
}

export async function testConnection({
  provider,
  protocol,
  baseUrl,
  model = '',
  apiKey = '',
  fetcher,
  home,
  env,
  signal,
  timeoutMs = 10000
} = {}) {
  const endpoint = validateAiEndpoint({ provider, protocol, baseUrl, apiKey });
  if (!endpoint.ok) {
    return { ok: false, code: endpoint.code, error: endpoint.error };
  }

  const startedAt = Date.now();
  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  const scoped = createScopedSignal(signal, timeoutMs);
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';

  try {
    if (trimmedModel) {
      await completeText({
        protocol: endpoint.protocol,
        baseUrl: endpoint.baseUrl,
        model: trimmedModel,
        system: '',
        prompt: 'Reply with OK.',
        maxTokens: 16,
        apiKey,
        fetcher,
        home,
        env,
        signal: scoped.signal,
        timeoutMs
      });
      return {
        ok: true,
        latencyMs: Math.max(0, Date.now() - startedAt),
        model: trimmedModel
      };
    }

    const listed = await listModels({
      protocol: endpoint.protocol,
      baseUrl: endpoint.baseUrl,
      apiKey,
      fetcher,
      home,
      env,
      signal: scoped.signal,
      timeoutMs
    });
    if (!listed.ok) {
      return {
        ok: false,
        code: listed.code,
        status: listed.status,
        error: listed.error,
        latencyMs: Math.max(0, Date.now() - startedAt)
      };
    }
    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      model: listed.models[0] || ''
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || (err?.name === 'AbortError' ? 'ABORT_ERR' : 'request-failed'),
      status: err?.status,
      error: sanitizeErrorText(err, key),
      latencyMs: Math.max(0, Date.now() - startedAt)
    };
  } finally {
    scoped.cleanup();
  }
}

async function* iterateDecodedChunks(res, signal) {
  const body = res?.body;
  const decoder = new TextDecoder('utf-8');

  if (!body) {
    if (typeof res?.text === 'function') {
      const full = await res.text();
      if (full) yield full;
    }
    return;
  }

  if (typeof body === 'string') {
    if (body) yield body;
    return;
  }

  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const onAbort = () => {
      try { reader.cancel(createAbortError(signal?.reason)); } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw createAbortError(signal.reason);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      while (true) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined && value !== null) {
          const text = typeof value === 'string'
            ? value
            : decoder.decode(value, { stream: true });
          if (text) yield text;
        }
      }
      const trailing = decoder.decode();
      if (trailing) yield trailing;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try { reader.releaseLock(); } catch {}
    }
    return;
  }

  if (typeof body[Symbol.asyncIterator] === 'function') {
    const onAbort = () => {
      if (typeof body.destroy === 'function') {
        try { body.destroy(createAbortError(signal?.reason)); } catch {}
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw createAbortError(signal.reason);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      for await (const chunk of body) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        if (chunk === undefined || chunk === null) continue;
        const text = typeof chunk === 'string'
          ? chunk
          : decoder.decode(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk), { stream: true });
        if (text) yield text;
      }
      const trailing = decoder.decode();
      if (trailing) yield trailing;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

function getHeaderValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(', ') : String(v || '');
  }
  return '';
}

export async function streamText({
  provider,
  protocol,
  baseUrl,
  model,
  system = '',
  prompt,
  maxTokens = 2048,
  temperature,
  apiKey = '',
  fetcher,
  home,
  env,
  signal,
  timeoutMs = 120000,
  onDelta
} = {}) {
  const endpoint = validateAiEndpoint({ provider, protocol, baseUrl, apiKey });
  if (!endpoint.ok) {
    throw makeCodedError(endpoint.code, endpoint.error);
  }
  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  if (!trimmedModel) {
    throw makeCodedError('model-required', 'Model name is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const fetchFn = resolveFetcher({ fetcher, home, env });
  const scoped = createScopedSignal(signal, timeoutMs);

  let full = '';
  const emit = chunk => {
    if (!chunk) return;
    full += chunk;
    if (typeof onDelta === 'function') onDelta(chunk, full);
  };

  try {
    const res = await fetchWithTemperatureRetry({
      temperature,
      fetchFn,
      scoped,
      timeoutMs,
      key,
      buildRequest: ({ temperature: reqTemp }) => buildCompletionRequest({
        endpoint,
        model: trimmedModel,
        system,
        prompt,
        maxTokens,
        temperature: reqTemp,
        apiKey: key,
        stream: true
      })
    });

    const contentType = getHeaderValue(res.headers, 'content-type').toLowerCase();

    // Non-streaming JSON fallback if a relay or proxy ignores stream: true.
    if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
      const data = await readJsonPayload(res);
      const payloadErr = buildPayloadError(data, key);
      if (payloadErr) throw payloadErr;
      if (endpoint.protocol === 'openai') {
        const choice = data?.choices?.[0];
        emit(extractOpenAiContent(choice?.message?.content ?? choice?.delta?.content ?? ''));
      } else if (endpoint.protocol === 'openai-responses') {
        emit(extractOpenAiResponsesContent(data));
      } else if (endpoint.protocol === 'anthropic') {
        emit(extractAnthropicContent(data));
      } else {
        emit(extractGeminiContent(data));
      }
      return full;
    }

    // SSE stream across all 4 protocols
    let lineBuf = '';
    let dataLines = [];
    let streamDone = false;

    const handleSsePayload = payload => {
      const trimmed = payload.trim();
      if (!trimmed) return;
      if (trimmed === '[DONE]') {
        streamDone = true;
        return;
      }
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }
      const payloadErr = buildPayloadError(obj, key);
      if (payloadErr) throw payloadErr;
      if (endpoint.protocol === 'openai') {
        const choice = obj?.choices?.[0];
        const piece = extractOpenAiContent(choice?.delta?.content ?? choice?.message?.content ?? '');
        if (piece) emit(piece);
      } else if (endpoint.protocol === 'openai-responses') {
        if (obj?.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
          emit(obj.delta);
        } else if (obj?.type === 'response.completed') {
          if (!full) {
            const fallback = extractOpenAiResponsesContent(obj.response || obj);
            if (fallback) emit(fallback);
          }
          streamDone = true;
        }
      } else if (endpoint.protocol === 'anthropic') {
        if (obj?.type === 'content_block_delta' && obj.delta?.type === 'text_delta' && typeof obj.delta.text === 'string') {
          emit(obj.delta.text);
        } else if (obj?.type === 'message_stop') {
          streamDone = true;
        }
      } else if (endpoint.protocol === 'gemini') {
        const piece = extractGeminiContent(obj);
        if (piece) emit(piece);
      }
    };

    const flushEvent = () => {
      if (!dataLines.length) return;
      const payload = dataLines.join('\n');
      dataLines = [];
      handleSsePayload(payload);
    };

    const processSseLine = line => {
      if (line === '') {
        flushEvent();
        return;
      }
      if (line.startsWith(':')) return;
      if (line.startsWith('event:')) {
        if (dataLines.length) flushEvent();
        return;
      }
      if (line.startsWith('data:')) {
        const value = line.slice(5).replace(/^ /, '');
        // Guard against proxies that omit blank lines between single-line JSON SSE events.
        if (dataLines.length === 1 && (value === '[DONE]' || value.startsWith('{'))) {
          const prev = dataLines[0].trim();
          if (prev === '[DONE]' || (prev.startsWith('{') && prev.endsWith('}'))) {
            flushEvent();
          }
        }
        dataLines.push(value);
      }
    };

    for await (const chunk of iterateDecodedChunks(res, scoped.signal)) {
      lineBuf += chunk;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
        processSseLine(line);
        if (streamDone) break;
      }
      if (streamDone) break;
    }

    if (!streamDone) {
      if (lineBuf) processSseLine(lineBuf);
      flushEvent();
    }

    return full;
  } catch (err) {
    if (scoped.signal.aborted) {
      if (scoped.signal.reason?.name === 'TimeoutError') throw scoped.signal.reason;
      throw createAbortError(scoped.signal.reason || err);
    }
    if (err?.name === 'AbortError') {
      throw createAbortError(err);
    }
    if (err?.code) throw err;
    throw makeCodedError('request-failed', sanitizeErrorText(err, key));
  } finally {
    scoped.cleanup();
  }
}

function parseToolArgsObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return { value: parsed };
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

function stringifyToolContent(content) {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function normalizeMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  if (content === undefined || content === null) return '';
  return String(content);
}

function normalizeMessageToolCalls(msg) {
  const list = Array.isArray(msg?.toolCalls)
    ? msg.toolCalls
    : (Array.isArray(msg?.tool_calls) ? msg.tool_calls : []);
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const fn = item.function && typeof item.function === 'object' ? item.function : null;
    const name = String(item.name || fn?.name || '').trim();
    if (!name) continue;
    const id = String(item.id || item.call_id || `call_${i + 1}`).trim();
    const rawArgs = item.arguments !== undefined ? item.arguments : fn?.arguments;
    out.push({
      id,
      name,
      arguments: parseToolArgsObject(rawArgs)
    });
  }
  return out;
}

function normalizeAgentTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return [];
  const out = [];
  for (const item of tools) {
    if (!item || typeof item !== 'object') continue;
    const fn = item.type === 'function' && item.function && typeof item.function === 'object'
      ? item.function
      : item;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    const description = typeof fn.description === 'string' ? fn.description : '';
    const rawParams = fn.parameters || fn.input_schema;
    const parameters = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams))
      ? rawParams
      : { type: 'object', properties: {} };
    out.push({ name, description, parameters });
  }
  return out;
}

function wrapGeminiFunctionResponse(content) {
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    return content;
  }
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {}
    }
    return { result: content };
  }
  return { result: content ?? '' };
}

function formatCitationLines(sources, maxItems = 10) {
  if (!Array.isArray(sources) || !sources.length) {
    return { text: '', count: 0 };
  }
  const byKey = new Map();
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const url = typeof src.url === 'string' ? src.url.trim() : '';
    const title = typeof src.title === 'string' ? src.title.replace(/\s+/g, ' ').trim() : '';
    if (!url && !title) continue;
    const key = url || title;
    const existing = byKey.get(key);
    if (!existing) {
      if (byKey.size >= maxItems) continue;
      byKey.set(key, { title, url });
    } else if (!existing.title && title) {
      existing.title = title;
    }
  }
  const lines = [];
  for (const entry of byKey.values()) {
    if (entry.title && entry.url) lines.push(`${entry.title} - ${entry.url}`);
    else lines.push(entry.url || entry.title);
  }
  return { text: lines.join('\n'), count: lines.length };
}

function extractUrlCitationSource(ann) {
  if (!ann || typeof ann !== 'object') return null;
  if (ann.type !== 'url_citation') return null;
  const cite = (ann.url_citation && typeof ann.url_citation === 'object') ? ann.url_citation : ann;
  const url = typeof cite.url === 'string' ? cite.url.trim() : '';
  const title = typeof cite.title === 'string' ? cite.title.trim() : '';
  if (!url && !title) return null;
  return { title, url };
}

function parseOpenAiChatServerToolCalls(choice, data) {
  const sources = [];
  const annotations = Array.isArray(choice?.message?.annotations) ? choice.message.annotations : [];
  for (const ann of annotations) {
    const src = extractUrlCitationSource(ann);
    if (src) sources.push(src);
  }
  if (Array.isArray(data?.search_results)) {
    for (const item of data.search_results) {
      if (!item || typeof item !== 'object') continue;
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      if (url || title) sources.push({ title, url });
    }
  }
  if (Array.isArray(data?.citations)) {
    for (const item of data.citations) {
      if (typeof item === 'string' && item.trim()) {
        sources.push({ title: '', url: item.trim() });
      } else if (item && typeof item === 'object') {
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (url || title) sources.push({ title, url });
      }
    }
  }
  const formatted = formatCitationLines(sources);
  if (!formatted.count) return [];
  return [{
    id: 'openai_web_search_1',
    name: 'web_search',
    args: {},
    ok: true,
    summary: `${formatted.count} cited ${formatted.count === 1 ? 'source' : 'sources'}`,
    output: formatted.text
  }];
}

function parseAnthropicServerToolCalls(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return [];
  const resultsById = new Map();
  const textCitations = [];

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'web_search_tool_result') {
      const toolUseId = String(block.tool_use_id || '').trim();
      if (toolUseId) resultsById.set(toolUseId, block);
    } else if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const cite of block.citations) {
        if (!cite || typeof cite !== 'object') continue;
        const url = typeof cite.url === 'string' ? cite.url.trim() : '';
        const title = typeof cite.title === 'string' ? cite.title.trim() : '';
        if (url || title) textCitations.push({ title, url });
      }
    }
  }

  const serverToolCalls = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type !== 'server_tool_use') continue;
    const name = typeof block.name === 'string' ? block.name.trim() : '';
    if (name !== 'web_search') continue;

    const id = String(block.id || `srvtoolu_${i + 1}`);
    const input = parseToolArgsObject(block.input);
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    const resultBlock = resultsById.get(id);

    let ok = true;
    let output = '';

    if (resultBlock) {
      if (resultBlock.is_error === true) {
        ok = false;
      }
      const resContent = resultBlock.content;
      if (resContent && !Array.isArray(resContent) && typeof resContent === 'object') {
        if (resContent.type === 'web_search_tool_result_error' || resContent.error_code || resContent.error) {
          ok = false;
          output = String(resContent.error_code || resContent.message || resContent.error || 'web_search_error');
        }
      } else if (Array.isArray(resContent)) {
        const sources = [];
        let firstError = '';
        for (const item of resContent) {
          if (!item || typeof item !== 'object') continue;
          if (item.type === 'web_search_tool_result_error' || item.error_code) {
            if (!firstError) firstError = String(item.error_code || item.message || 'web_search_error');
            continue;
          }
          const url = typeof item.url === 'string' ? item.url.trim() : '';
          const title = typeof item.title === 'string' ? item.title.trim() : '';
          if (url || title) sources.push({ title, url });
        }
        if (sources.length) {
          output = formatCitationLines(sources).text;
        } else if (firstError) {
          ok = false;
          output = firstError;
        }
      } else if (typeof resContent === 'string') {
        output = resContent.trim().slice(0, 2000);
      }
    }

    if (ok && !output && textCitations.length) {
      output = formatCitationLines(textCitations).text;
    }

    serverToolCalls.push({
      id,
      name: 'web_search',
      args: { query },
      ok,
      summary: query || 'web_search',
      output
    });
  }

  return serverToolCalls;
}

function parseGeminiServerToolCalls(candidate) {
  const gm = candidate?.groundingMetadata || candidate?.grounding_metadata;
  if (!gm || typeof gm !== 'object') return [];

  const rawQueries = Array.isArray(gm.webSearchQueries)
    ? gm.webSearchQueries
    : (Array.isArray(gm.web_search_queries) ? gm.web_search_queries : []);
  const queries = rawQueries
    .map(q => (typeof q === 'string' ? q.trim() : ''))
    .filter(Boolean);

  const rawChunks = Array.isArray(gm.groundingChunks)
    ? gm.groundingChunks
    : (Array.isArray(gm.grounding_chunks) ? gm.grounding_chunks : []);
  const sources = [];
  for (const chunk of rawChunks) {
    const web = chunk?.web;
    if (!web || typeof web !== 'object') continue;
    const url = typeof web.uri === 'string' ? web.uri.trim() : (typeof web.url === 'string' ? web.url.trim() : '');
    const title = typeof web.title === 'string' ? web.title.trim() : '';
    if (url || title) sources.push({ title, url });
  }

  const formatted = formatCitationLines(sources);
  if (queries.length) {
    return queries.map((query, idx) => ({
      id: `gemini_web_search_${idx + 1}`,
      name: 'web_search',
      args: { query },
      ok: true,
      summary: query,
      output: formatted.text
    }));
  }
  if (formatted.count > 0) {
    return [{
      id: 'gemini_web_search_1',
      name: 'web_search',
      args: {},
      ok: true,
      summary: `${formatted.count} cited ${formatted.count === 1 ? 'source' : 'sources'}`,
      output: formatted.text
    }];
  }
  return [];
}

function buildAgentTurnRequest({
  endpoint,
  model,
  systemPrompt = '',
  messages = [],
  tools = [],
  apiKey = '',
  maxTokens,
  temperature,
  enableProviderWebSearch = false,
  stream = false
}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const trimmedModel = String(model || '').trim();
  const baseSystem = typeof systemPrompt === 'string' ? systemPrompt.trim() : '';
  const normalizedTools = normalizeAgentTools(tools);
  const includeTemperature = hasFiniteTemperature(temperature);
  const hasMaxTokens = typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0;
  const canAttachWebSearch = Boolean(enableProviderWebSearch)
    && !isProviderWebSearchUnsupported(endpoint, trimmedModel);

  if (endpoint.protocol === 'openai') {
    const outMessages = [];
    if (baseSystem) outMessages.push({ role: 'system', content: baseSystem });
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role || '').trim().toLowerCase();
      if (role === 'system' || role === 'developer') {
        const text = normalizeMessageText(msg.content);
        if (text) outMessages.push({ role: 'system', content: text });
      } else if (role === 'user') {
        outMessages.push({ role: 'user', content: normalizeMessageText(msg.content) });
      } else if (role === 'assistant') {
        const text = normalizeMessageText(msg.content);
        const calls = normalizeMessageToolCalls(msg);
        outMessages.push({
          role: 'assistant',
          content: text || (calls.length ? null : ''),
          ...(calls.length
            ? {
                tool_calls: calls.map(c => ({
                  id: c.id,
                  type: 'function',
                  function: {
                    name: c.name,
                    arguments: JSON.stringify(c.arguments ?? {})
                  }
                }))
              }
            : {})
        });
      } else if (role === 'tool') {
        const callId = String(msg.toolCallId || msg.tool_call_id || msg.call_id || msg.id || '').trim();
        outMessages.push({
          role: 'tool',
          tool_call_id: callId,
          content: stringifyToolContent(msg.content)
        });
      }
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    };
    if (key) headers.Authorization = `Bearer ${key}`;
    const webSearchAttached = canAttachWebSearch && OPENAI_CHAT_SEARCH_MODEL_RE.test(trimmedModel);
    const body = {
      model: trimmedModel,
      messages: outMessages,
      ...(normalizedTools.length
        ? {
            tools: normalizedTools.map(t => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters
              }
            }))
          }
        : {}),
      ...(webSearchAttached ? { web_search_options: {} } : {}),
      ...(hasMaxTokens ? { max_tokens: Math.floor(maxTokens) } : {}),
      ...(includeTemperature ? { temperature } : {}),
      stream: Boolean(stream)
    };
    return {
      url: `${endpoint.baseUrl}/chat/completions`,
      init: { method: 'POST', headers, body: JSON.stringify(body) },
      webSearchAttached
    };
  }

  if (endpoint.protocol === 'openai-responses') {
    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    };
    if (key) headers.Authorization = `Bearer ${key}`;

    const input = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role || '').trim().toLowerCase();
      if (role === 'system' || role === 'developer') {
        const text = normalizeMessageText(msg.content);
        if (text) input.push({ role: 'developer', content: text });
      } else if (role === 'user') {
        input.push({ role: 'user', content: normalizeMessageText(msg.content) });
      } else if (role === 'assistant') {
        const text = normalizeMessageText(msg.content);
        const calls = normalizeMessageToolCalls(msg);
        if (text) {
          input.push({ role: 'assistant', content: text });
        }
        for (const c of calls) {
          input.push({
            type: 'function_call',
            call_id: c.id,
            name: c.name,
            arguments: JSON.stringify(c.arguments ?? {})
          });
        }
      } else if (role === 'tool') {
        const callId = String(msg.toolCallId || msg.tool_call_id || msg.call_id || msg.id || '').trim();
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output: stringifyToolContent(msg.content)
        });
      }
    }

    const webSearchAttached = canAttachWebSearch;
    const responseTools = normalizedTools.map(t => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }));
    if (webSearchAttached) {
      responseTools.push({ type: 'web_search_preview' });
    }

    const body = {
      model: trimmedModel,
      ...(baseSystem ? { instructions: baseSystem } : {}),
      input,
      ...(responseTools.length ? { tools: responseTools } : {}),
      ...(hasMaxTokens ? { max_output_tokens: Math.floor(maxTokens) } : {}),
      ...(includeTemperature ? { temperature } : {}),
      stream: Boolean(stream)
    };
    return {
      url: `${endpoint.baseUrl}/responses`,
      init: { method: 'POST', headers, body: JSON.stringify(body) },
      webSearchAttached
    };
  }

  if (endpoint.protocol === 'anthropic') {
    const sysParts = baseSystem ? [baseSystem] : [];
    const outMessages = [];

    const pushAnthropicBlock = (role, block) => {
      const prev = outMessages[outMessages.length - 1];
      if (prev && prev.role === role) {
        if (typeof prev.content === 'string') {
          prev.content = [{ type: 'text', text: prev.content }, block];
        } else if (Array.isArray(prev.content)) {
          prev.content.push(block);
        }
      } else {
        outMessages.push({ role, content: [block] });
      }
    };

    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role || '').trim().toLowerCase();
      if (role === 'system' || role === 'developer') {
        const text = normalizeMessageText(msg.content).trim();
        if (text) sysParts.push(text);
      } else if (role === 'user') {
        const text = normalizeMessageText(msg.content);
        const prev = outMessages[outMessages.length - 1];
        if (prev && prev.role === 'user') {
          pushAnthropicBlock('user', { type: 'text', text });
        } else {
          outMessages.push({ role: 'user', content: text });
        }
      } else if (role === 'assistant') {
        const text = normalizeMessageText(msg.content);
        const calls = normalizeMessageToolCalls(msg);
        if (!calls.length) {
          const prev = outMessages[outMessages.length - 1];
          if (prev && prev.role === 'assistant') {
            pushAnthropicBlock('assistant', { type: 'text', text });
          } else {
            outMessages.push({ role: 'assistant', content: text });
          }
        } else {
          const blocks = [];
          if (text) blocks.push({ type: 'text', text });
          for (const c of calls) {
            blocks.push({
              type: 'tool_use',
              id: c.id,
              name: c.name,
              input: c.arguments ?? {}
            });
          }
          const prev = outMessages[outMessages.length - 1];
          if (prev && prev.role === 'assistant') {
            for (const b of blocks) pushAnthropicBlock('assistant', b);
          } else {
            outMessages.push({ role: 'assistant', content: blocks });
          }
        }
      } else if (role === 'tool') {
        const callId = String(msg.toolCallId || msg.tool_call_id || msg.call_id || msg.id || '').trim();
        pushAnthropicBlock('user', {
          type: 'tool_result',
          tool_use_id: callId,
          content: stringifyToolContent(msg.content)
        });
      }
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json',
      'anthropic-version': ANTHROPIC_VERSION
    };
    if (key) headers['x-api-key'] = key;
    const combinedSys = sysParts.join('\n\n').trim();
    const webSearchAttached = canAttachWebSearch;
    const anthropicTools = normalizedTools.map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters
    }));
    if (webSearchAttached) {
      anthropicTools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: 5 });
    }
    const body = {
      model: trimmedModel,
      ...(combinedSys ? { system: combinedSys } : {}),
      messages: outMessages,
      max_tokens: hasMaxTokens ? Math.floor(maxTokens) : 4096,
      ...(anthropicTools.length ? { tools: anthropicTools } : {}),
      ...(includeTemperature ? { temperature } : {}),
      stream: Boolean(stream)
    };
    return {
      url: `${anthropicApiRoot(endpoint.baseUrl)}/messages`,
      init: { method: 'POST', headers, body: JSON.stringify(body) },
      webSearchAttached
    };
  }

  // gemini
  const sysParts = baseSystem ? [baseSystem] : [];
  const callNameById = new Map();
  const contents = [];

  const pushGeminiParts = (role, parts) => {
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').trim().toLowerCase();
    if (role === 'system' || role === 'developer') {
      const text = normalizeMessageText(msg.content).trim();
      if (text) sysParts.push(text);
    } else if (role === 'user') {
      pushGeminiParts('user', [{ text: normalizeMessageText(msg.content) }]);
    } else if (role === 'assistant') {
      const text = normalizeMessageText(msg.content);
      const calls = normalizeMessageToolCalls(msg);
      const parts = [];
      if (text) parts.push({ text });
      for (const c of calls) {
        if (c.id) callNameById.set(c.id, c.name);
        parts.push({
          functionCall: {
            name: c.name,
            args: c.arguments ?? {}
          }
        });
      }
      pushGeminiParts('model', parts);
    } else if (role === 'tool') {
      const callId = String(msg.toolCallId || msg.tool_call_id || msg.call_id || msg.id || '').trim();
      const toolName = String(msg.name || callNameById.get(callId) || 'tool').trim();
      pushGeminiParts('user', [{
        functionResponse: {
          name: toolName,
          response: wrapGeminiFunctionResponse(msg.content)
        }
      }]);
    }
  }

  const modelId = cleanGeminiModel(trimmedModel);
  const root = geminiApiRoot(endpoint.baseUrl);
  const headers = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json'
  };
  if (key) headers['x-goog-api-key'] = key;

  const webSearchAttached = canAttachWebSearch;
  const geminiTools = [];
  if (normalizedTools.length) {
    geminiTools.push({
      functionDeclarations: normalizedTools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }))
    });
  }
  if (webSearchAttached) {
    geminiTools.push({ google_search: {} });
  }

  const payload = {
    contents,
    ...(geminiTools.length ? { tools: geminiTools } : {})
  };
  const combinedSys = sysParts.join('\n\n').trim();
  if (combinedSys) {
    payload.systemInstruction = { parts: [{ text: combinedSys }] };
  }
  const generationConfig = {
    ...(hasMaxTokens ? { maxOutputTokens: Math.floor(maxTokens) } : {}),
    ...(includeTemperature ? { temperature } : {})
  };
  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }
  const url = stream
    ? `${root}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
    : `${root}/models/${encodeURIComponent(modelId)}:generateContent`;
  return {
    url,
    init: { method: 'POST', headers, body: JSON.stringify(payload) },
    webSearchAttached
  };
}

function parseResponsesAgentOutput(data) {
  const rawText = extractOpenAiResponsesContent(data);
  const items = Array.isArray(data?.output) ? data.output : [];
  const thinkingParts = [];
  const toolCalls = [];
  const webSearchCalls = [];
  const messageCitations = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning') {
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s === 'string') thinkingParts.push(s);
          else if (s && typeof s === 'object' && typeof s.text === 'string') thinkingParts.push(s.text);
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c === 'string') thinkingParts.push(c);
          else if (c && typeof c === 'object' && typeof c.text === 'string') thinkingParts.push(c.text);
        }
      }
      if (typeof item.text === 'string') thinkingParts.push(item.text);
      continue;
    }
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'reasoning' || part.type === 'thinking') {
          if (typeof part.thinking === 'string') thinkingParts.push(part.thinking);
          else if (typeof part.text === 'string') thinkingParts.push(part.text);
        } else if (part.type === 'output_text' && Array.isArray(part.annotations)) {
          for (const ann of part.annotations) {
            const src = extractUrlCitationSource(ann);
            if (src) messageCitations.push(src);
          }
        }
      }
      continue;
    }
    if (item.type === 'web_search_call') {
      const action = item.action && typeof item.action === 'object' ? item.action : null;
      const parsedItemArgs = item.arguments ? parseToolArgsObject(item.arguments) : null;
      let query = '';
      if (typeof item.query === 'string' && item.query.trim()) {
        query = item.query.trim();
      } else if (typeof action?.query === 'string' && action.query.trim()) {
        query = action.query.trim();
      } else if (Array.isArray(action?.queries)) {
        query = action.queries
          .map(q => (typeof q === 'string' ? q.trim() : ''))
          .filter(Boolean)
          .join('; ');
      } else if (typeof action?.url === 'string' && action.url.trim()) {
        query = action.url.trim();
      } else if (typeof parsedItemArgs?.query === 'string' && parsedItemArgs.query.trim()) {
        query = parsedItemArgs.query.trim();
      }

      const itemSources = [];
      const rawSources = Array.isArray(action?.sources)
        ? action.sources
        : (Array.isArray(item.results) ? item.results : []);
      for (const src of rawSources) {
        if (typeof src === 'string' && src.trim()) {
          itemSources.push({ title: '', url: src.trim() });
        } else if (src && typeof src === 'object') {
          const url = typeof src.url === 'string' ? src.url.trim() : '';
          const title = typeof src.title === 'string' ? src.title.trim() : '';
          if (url || title) itemSources.push({ title, url });
        }
      }

      webSearchCalls.push({
        id: String(item.id || item.call_id || `ws_${webSearchCalls.length + 1}`),
        query,
        ok: item.status !== 'failed',
        itemSources
      });
      continue;
    }
    if (item.type !== 'function_call') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    toolCalls.push({
      id: String(item.call_id || item.id || `call_${i + 1}`),
      name,
      arguments: parseToolArgsObject(item.arguments)
    });
  }

  const serverToolCalls = [];
  if (webSearchCalls.length) {
    const titleByUrl = new Map();
    for (const cite of messageCitations) {
      if (cite.url && cite.title && !titleByUrl.has(cite.url)) {
        titleByUrl.set(cite.url, cite.title);
      }
    }
    for (const call of webSearchCalls) {
      const enrichedSources = call.itemSources.length
        ? call.itemSources.map(s => ({
            title: s.title || (s.url ? (titleByUrl.get(s.url) || '') : ''),
            url: s.url
          }))
        : messageCitations;
      const formatted = formatCitationLines(enrichedSources);
      serverToolCalls.push({
        id: call.id,
        name: 'web_search',
        args: { query: call.query },
        ok: call.ok,
        summary: call.query || 'web_search',
        output: formatted.text
      });
    }
  } else if (messageCitations.length) {
    const formatted = formatCitationLines(messageCitations);
    if (formatted.count > 0) {
      serverToolCalls.push({
        id: 'ws_citations_1',
        name: 'web_search',
        args: {},
        ok: true,
        summary: `${formatted.count} cited ${formatted.count === 1 ? 'source' : 'sources'}`,
        output: formatted.text
      });
    }
  }

  const split = splitInlineThinking(rawText);
  const thinking = joinThinkingParts(...thinkingParts, split.inlineThinking);
  const usage = {
    inputTokens: Number(data?.usage?.input_tokens) || 0,
    outputTokens: Number(data?.usage?.output_tokens) || 0,
    cachedInputTokens: Number(data?.usage?.input_tokens_details?.cached_tokens) || 0
  };
  const responseId = typeof data?.id === 'string' ? data.id : '';
  return { text: split.text, thinking, toolCalls, serverToolCalls, usage, responseId };
}

function isStreamRejection(status, message = '') {
  return (status === 400 || status === 422 || status === 501) && /\bstream(?:ing)?\b/i.test(String(message || ''));
}

function parseAgentTurnJsonData(protocol, data) {
  let text = '';
  let thinking = '';
  let toolCalls = [];
  let serverToolCalls = [];
  let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let responseId = '';

  if (protocol === 'openai') {
    const choice = data?.choices?.[0];
    const msg = choice?.message;
    const thinkingParts = [];
    if (typeof msg?.reasoning_content === 'string') thinkingParts.push(msg.reasoning_content);
    if (typeof msg?.reasoning === 'string') thinkingParts.push(msg.reasoning);
    if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'reasoning' || part.type === 'thinking' || part.thought === true) {
          if (typeof part.thinking === 'string') thinkingParts.push(part.thinking);
          else if (typeof part.text === 'string') thinkingParts.push(part.text);
        }
      }
    }
    const rawText = extractOpenAiContent(msg?.content ?? choice?.text ?? '');
    const split = splitInlineThinking(rawText);
    text = split.text;
    thinking = joinThinkingParts(...thinkingParts, split.inlineThinking);
    const rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
    toolCalls = rawCalls
      .filter(tc => tc && typeof tc === 'object' && tc.function?.name)
      .map((tc, idx) => ({
        id: String(tc.id || `call_${idx + 1}`),
        name: String(tc.function.name).trim(),
        arguments: parseToolArgsObject(tc.function.arguments)
      }));
    serverToolCalls = parseOpenAiChatServerToolCalls(choice, data);
    usage = {
      inputTokens: Number(data?.usage?.prompt_tokens) || 0,
      outputTokens: Number(data?.usage?.completion_tokens) || 0,
      cachedInputTokens: Number(data?.usage?.prompt_tokens_details?.cached_tokens) || 0
    };
    responseId = typeof data?.id === 'string' ? data.id : '';
  } else if (protocol === 'openai-responses') {
    ({ text, thinking, toolCalls, serverToolCalls, usage, responseId } = parseResponsesAgentOutput(data));
  } else if (protocol === 'anthropic') {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    const thinkingParts = [];
    let rawText = '';
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking') {
        if (typeof block.thinking === 'string') thinkingParts.push(block.thinking);
        else if (typeof block.text === 'string') thinkingParts.push(block.text);
      } else if (block.type === 'text' && typeof block.text === 'string') {
        rawText += block.text;
      } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.trim()) {
        toolCalls.push({
          id: String(block.id || `toolu_${i + 1}`),
          name: block.name.trim(),
          arguments: parseToolArgsObject(block.input)
        });
      }
    }
    serverToolCalls = parseAnthropicServerToolCalls(blocks);
    const split = splitInlineThinking(rawText);
    text = split.text;
    thinking = joinThinkingParts(...thinkingParts, split.inlineThinking);
    usage = {
      inputTokens: Number(data?.usage?.input_tokens) || 0,
      outputTokens: Number(data?.usage?.output_tokens) || 0,
      cachedInputTokens: Number(data?.usage?.cache_read_input_tokens) || 0
    };
    responseId = typeof data?.id === 'string' ? data.id : '';
  } else {
    // gemini
    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts;
    const thinkingParts = [];
    let rawText = '';
    if (Array.isArray(parts)) {
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part || typeof part !== 'object') continue;
        if (part.thought === true) {
          if (typeof part.text === 'string') thinkingParts.push(part.text);
          continue;
        }
        if (typeof part.text === 'string') {
          rawText += part.text;
        } else if (part.functionCall && typeof part.functionCall === 'object' && typeof part.functionCall.name === 'string') {
          toolCalls.push({
            id: String(part.functionCall.id || `gemini_call_${i + 1}`),
            name: part.functionCall.name.trim(),
            arguments: parseToolArgsObject(part.functionCall.args)
          });
        }
      }
    }
    serverToolCalls = parseGeminiServerToolCalls(candidate);
    const split = splitInlineThinking(rawText);
    text = split.text;
    thinking = joinThinkingParts(...thinkingParts, split.inlineThinking);
    usage = {
      inputTokens: Number(data?.usageMetadata?.promptTokenCount) || 0,
      outputTokens: Number(data?.usageMetadata?.candidatesTokenCount) || 0,
      cachedInputTokens: Number(data?.usageMetadata?.cachedContentTokenCount) || 0
    };
    responseId = typeof data?.responseId === 'string' ? data.responseId : '';
  }

  return { text, thinking, toolCalls, serverToolCalls, usage, responseId };
}

async function parseAgentTurnSseStream({ protocol, res, scoped, key, onDelta, onThinkingDelta }) {
  let rawText = '';
  let streamThinking = '';
  let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let responseId = '';
  let serverToolCalls = [];
  let streamDone = false;

  // OpenAI Chat 流式增量聚合状态
  const oaToolMap = new Map();
  let oaLastChoice = null;
  let oaLastObj = null;

  // OpenAI Responses 流式聚合状态
  const respItemsById = new Map();
  const respItemsByIndex = new Map();
  const respItemOrder = [];
  let respCompletedParsed = null;

  // Anthropic 流式内容块聚合状态
  const antBlocks = new Map();

  // Gemini 流式聚合状态
  const gemToolCalls = [];
  let gemLastCandidate = null;

  const emitText = piece => {
    if (!piece) return;
    rawText += piece;
    if (typeof onDelta === 'function') {
      try { onDelta(piece, rawText); } catch {}
    }
  };
  const emitThinking = piece => {
    if (!piece) return;
    streamThinking += piece;
    if (typeof onThinkingDelta === 'function') {
      try { onThinkingDelta(piece, streamThinking); } catch {}
    }
  };

  const trackRespItem = (item, outputIndex) => {
    if (!item || typeof item !== 'object') return null;
    const itemId = typeof item.id === 'string' ? item.id : '';
    let entry = (itemId && respItemsById.get(itemId))
      || (Number.isInteger(outputIndex) && respItemsByIndex.get(outputIndex))
      || null;
    if (!entry) {
      entry = {
        id: itemId,
        callId: String(item.call_id || itemId || ''),
        type: String(item.type || ''),
        name: String(item.name || '').trim(),
        argsBuf: typeof item.arguments === 'string' ? item.arguments : '',
        rawItem: item
      };
      respItemOrder.push(entry);
    } else {
      if (itemId && !entry.id) entry.id = itemId;
      if (item.call_id) entry.callId = String(item.call_id);
      if (item.type) entry.type = String(item.type);
      if (typeof item.name === 'string' && item.name.trim()) entry.name = item.name.trim();
      if (typeof item.arguments === 'string' && item.arguments.length >= entry.argsBuf.length) {
        entry.argsBuf = item.arguments;
      }
      entry.rawItem = item;
    }
    if (entry.id) respItemsById.set(entry.id, entry);
    if (Number.isInteger(outputIndex)) respItemsByIndex.set(outputIndex, entry);
    return entry;
  };

  const handleSsePayload = payload => {
    const trimmed = payload.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      streamDone = true;
      return;
    }
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    const payloadErr = buildPayloadError(obj, key);
    if (payloadErr) throw payloadErr;

    if (protocol === 'openai') {
      if (typeof obj?.id === 'string' && obj.id) responseId = obj.id;
      if (obj?.usage && typeof obj.usage === 'object') {
        usage = {
          inputTokens: Number(obj.usage.prompt_tokens) || usage.inputTokens,
          outputTokens: Number(obj.usage.completion_tokens) || usage.outputTokens,
          cachedInputTokens: Number(obj.usage.prompt_tokens_details?.cached_tokens) || usage.cachedInputTokens
        };
      }
      oaLastObj = obj;
      const choice = obj?.choices?.[0];
      if (!choice || typeof choice !== 'object') return;
      oaLastChoice = choice;
      const delta = choice.delta || choice.message || {};
      if (typeof delta.reasoning_content === 'string') emitThinking(delta.reasoning_content);
      if (typeof delta.reasoning === 'string') emitThinking(delta.reasoning);
      if (Array.isArray(delta.content)) {
        for (const part of delta.content) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'reasoning' || part.type === 'thinking' || part.thought === true) {
            if (typeof part.thinking === 'string') emitThinking(part.thinking);
            else if (typeof part.text === 'string') emitThinking(part.text);
          } else if (typeof part.text === 'string') {
            emitText(part.text);
          }
        }
      } else {
        const piece = extractOpenAiContent(delta.content ?? choice.text ?? '');
        if (piece) emitText(piece);
      }
      const deltaCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (let i = 0; i < deltaCalls.length; i++) {
        const tc = deltaCalls[i];
        if (!tc || typeof tc !== 'object') continue;
        const idx = Number.isInteger(tc.index) ? tc.index : i;
        let entry = oaToolMap.get(idx);
        if (!entry) {
          entry = { id: '', name: '', argsBuf: '' };
          oaToolMap.set(idx, entry);
        }
        if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
        if (typeof tc.function?.name === 'string' && tc.function.name) entry.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') entry.argsBuf += tc.function.arguments;
      }
      return;
    }

    if (protocol === 'openai-responses') {
      const evType = String(obj?.type || '');
      if (obj?.response?.id && typeof obj.response.id === 'string') {
        responseId = obj.response.id;
      }
      if (evType === 'response.output_text.delta' && typeof obj.delta === 'string') {
        emitText(obj.delta);
      } else if (
        (evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta')
        && typeof obj.delta === 'string'
      ) {
        emitThinking(obj.delta);
      } else if (evType === 'response.output_item.added' && obj.item) {
        trackRespItem(obj.item, obj.output_index);
      } else if (evType === 'response.function_call_arguments.delta' && typeof obj.delta === 'string') {
        const entry = (obj.item_id && respItemsById.get(obj.item_id))
          || (Number.isInteger(obj.output_index) && respItemsByIndex.get(obj.output_index))
          || trackRespItem({ id: obj.item_id || '', type: 'function_call', name: obj.name || '' }, obj.output_index);
        if (entry) entry.argsBuf += obj.delta;
      } else if (evType === 'response.function_call_arguments.done') {
        const entry = (obj.item_id && respItemsById.get(obj.item_id))
          || (Number.isInteger(obj.output_index) && respItemsByIndex.get(obj.output_index))
          || trackRespItem({ id: obj.item_id || '', type: 'function_call', name: obj.name || '' }, obj.output_index);
        if (entry && typeof obj.arguments === 'string') entry.argsBuf = obj.arguments;
        if (entry && typeof obj.name === 'string' && obj.name.trim()) entry.name = obj.name.trim();
      } else if (evType === 'response.output_item.done' && obj.item) {
        trackRespItem(obj.item, obj.output_index);
      } else if (evType === 'response.completed' || evType === 'response.incomplete') {
        const respObj = obj.response && typeof obj.response === 'object' ? obj.response : obj;
        respCompletedParsed = parseResponsesAgentOutput(respObj);
        if (respCompletedParsed.responseId) responseId = respCompletedParsed.responseId;
        if (respCompletedParsed.usage) usage = respCompletedParsed.usage;
        if (respCompletedParsed.serverToolCalls?.length) serverToolCalls = respCompletedParsed.serverToolCalls;
        if (evType === 'response.completed') streamDone = true;
      } else if (evType === 'response.failed') {
        const errObj = obj.response?.error || obj.error;
        const msg = errObj?.message || (typeof errObj === 'string' ? errObj : 'Responses API stream failed');
        throw makeCodedError('payload-error', sanitizeErrorText(msg, key));
      } else if (!evType && Array.isArray(obj?.output)) {
        // 兼容部分中转在 SSE 中直接推整包 Responses JSON
        respCompletedParsed = parseResponsesAgentOutput(obj);
        if (respCompletedParsed.responseId) responseId = respCompletedParsed.responseId;
        if (respCompletedParsed.usage) usage = respCompletedParsed.usage;
        if (respCompletedParsed.serverToolCalls?.length) serverToolCalls = respCompletedParsed.serverToolCalls;
      }
      return;
    }

    if (protocol === 'anthropic') {
      const evType = String(obj?.type || '');
      if (evType === 'message_start' && obj.message) {
        if (typeof obj.message.id === 'string') responseId = obj.message.id;
        if (obj.message.usage) {
          usage.inputTokens = Number(obj.message.usage.input_tokens) || usage.inputTokens;
          usage.cachedInputTokens = Number(obj.message.usage.cache_read_input_tokens) || usage.cachedInputTokens;
          usage.outputTokens = Number(obj.message.usage.output_tokens) || usage.outputTokens;
        }
      } else if (evType === 'content_block_start' && obj.content_block) {
        const idx = Number.isInteger(obj.index) ? obj.index : antBlocks.size;
        const blk = { ...obj.content_block, _jsonBuf: '' };
        antBlocks.set(idx, blk);
        if (blk.type === 'text' && typeof blk.text === 'string' && blk.text) emitText(blk.text);
        if (blk.type === 'thinking' && typeof blk.thinking === 'string' && blk.thinking) emitThinking(blk.thinking);
      } else if (evType === 'content_block_delta' && obj.delta) {
        const idx = Number.isInteger(obj.index) ? obj.index : Math.max(0, antBlocks.size - 1);
        const blk = antBlocks.get(idx);
        if (obj.delta.type === 'text_delta' && typeof obj.delta.text === 'string') {
          emitText(obj.delta.text);
        } else if (obj.delta.type === 'thinking_delta' && typeof obj.delta.thinking === 'string') {
          emitThinking(obj.delta.thinking);
        } else if (obj.delta.type === 'input_json_delta' && typeof obj.delta.partial_json === 'string' && blk) {
          blk._jsonBuf += obj.delta.partial_json;
        }
      } else if (evType === 'content_block_stop') {
        const idx = Number.isInteger(obj.index) ? obj.index : -1;
        const blk = antBlocks.get(idx);
        if (blk && (blk.type === 'tool_use' || blk.type === 'server_tool_use') && blk._jsonBuf.trim()) {
          blk.input = parseToolArgsObject(blk._jsonBuf);
        }
      } else if (evType === 'message_delta' && obj.usage) {
        if (Number.isFinite(Number(obj.usage.output_tokens))) {
          usage.outputTokens = Number(obj.usage.output_tokens);
        }
        if (Number.isFinite(Number(obj.usage.input_tokens)) && Number(obj.usage.input_tokens) > 0) {
          usage.inputTokens = Number(obj.usage.input_tokens);
        }
      } else if (evType === 'message_stop') {
        streamDone = true;
      } else if (evType === 'error') {
        const msg = obj.error?.message || obj.message || 'Anthropic stream error';
        throw makeCodedError('payload-error', sanitizeErrorText(msg, key));
      }
      return;
    }

    // gemini
    if (typeof obj?.responseId === 'string' && obj.responseId) responseId = obj.responseId;
    if (obj?.usageMetadata) {
      // Gemini 的 usageMetadata 每次返回累计值，直接覆盖
      usage = {
        inputTokens: Number(obj.usageMetadata.promptTokenCount) || usage.inputTokens,
        outputTokens: Number(obj.usageMetadata.candidatesTokenCount) || usage.outputTokens,
        cachedInputTokens: Number(obj.usageMetadata.cachedContentTokenCount) || usage.cachedInputTokens
      };
    }
    const candidate = obj?.candidates?.[0];
    if (!candidate || typeof candidate !== 'object') return;
    gemLastCandidate = candidate;
    const parts = candidate.content?.parts;
    if (Array.isArray(parts)) {
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part || typeof part !== 'object') continue;
        if (part.thought === true) {
          if (typeof part.text === 'string') emitThinking(part.text);
        } else if (typeof part.text === 'string') {
          emitText(part.text);
        } else if (part.functionCall && typeof part.functionCall === 'object' && typeof part.functionCall.name === 'string') {
          gemToolCalls.push({
            id: String(part.functionCall.id || `gemini_call_${gemToolCalls.length + 1}`),
            name: part.functionCall.name.trim(),
            arguments: parseToolArgsObject(part.functionCall.args)
          });
        }
      }
    }
  };

  let lineBuf = '';
  let dataLines = [];
  const flushEvent = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    handleSsePayload(payload);
  };
  const processSseLine = line => {
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      if (dataLines.length) flushEvent();
      return;
    }
    if (line.startsWith('data:')) {
      const value = line.slice(5).replace(/^ /, '');
      if (dataLines.length === 1 && (value === '[DONE]' || value.startsWith('{'))) {
        const prev = dataLines[0].trim();
        if (prev === '[DONE]' || (prev.startsWith('{') && prev.endsWith('}'))) {
          flushEvent();
        }
      }
      dataLines.push(value);
    }
  };

  scoped.touch?.();
  for await (const chunk of iterateDecodedChunks(res, scoped.signal)) {
    scoped.touch?.();
    lineBuf += chunk;
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
      processSseLine(line);
      if (streamDone) break;
    }
    if (streamDone) break;
  }

  if (!streamDone) {
    if (lineBuf) processSseLine(lineBuf);
    flushEvent();
  }

  let toolCalls = [];
  if (protocol === 'openai') {
    toolCalls = [...oaToolMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, tc]) => tc.name.trim())
      .map(([, tc], idx) => ({
        id: String(tc.id || `call_${idx + 1}`),
        name: tc.name.trim(),
        arguments: parseToolArgsObject(tc.argsBuf)
      }));
    if (oaLastChoice || oaLastObj) {
      serverToolCalls = parseOpenAiChatServerToolCalls(oaLastChoice, oaLastObj);
    }
  } else if (protocol === 'openai-responses') {
    if (respCompletedParsed) {
      if (!rawText && respCompletedParsed.text) rawText = respCompletedParsed.text;
      if (!streamThinking && respCompletedParsed.thinking) streamThinking = respCompletedParsed.thinking;
      toolCalls = respCompletedParsed.toolCalls || [];
      serverToolCalls = respCompletedParsed.serverToolCalls || serverToolCalls;
    }
    if (!toolCalls.length && respItemOrder.length) {
      toolCalls = respItemOrder
        .filter(item => item.type === 'function_call' && item.name)
        .map((item, idx) => ({
          id: String(item.callId || item.id || `call_${idx + 1}`),
          name: item.name,
          arguments: parseToolArgsObject(item.argsBuf)
        }));
    }
  } else if (protocol === 'anthropic') {
    const orderedBlocks = [...antBlocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    for (let i = 0; i < orderedBlocks.length; i++) {
      const blk = orderedBlocks[i];
      if (blk.type === 'tool_use' && typeof blk.name === 'string' && blk.name.trim()) {
        const inputObj = blk._jsonBuf.trim()
          ? parseToolArgsObject(blk._jsonBuf)
          : parseToolArgsObject(blk.input);
        toolCalls.push({
          id: String(blk.id || `toolu_${i + 1}`),
          name: blk.name.trim(),
          arguments: inputObj
        });
      }
    }
    serverToolCalls = parseAnthropicServerToolCalls(orderedBlocks);
  } else {
    toolCalls = gemToolCalls;
    if (gemLastCandidate) {
      serverToolCalls = parseGeminiServerToolCalls(gemLastCandidate);
    }
  }

  const split = splitInlineThinking(rawText);
  const text = split.text;
  const thinking = joinThinkingParts(streamThinking, split.inlineThinking);
  return { text, thinking, toolCalls, serverToolCalls, usage, responseId };
}

export async function completeAgentTurn({
  provider,
  protocol,
  baseUrl,
  apiKey = '',
  model,
  system = '',
  systemPrompt = '',
  messages = [],
  tools = [],
  maxTokens,
  temperature,
  enableProviderWebSearch = false,
  stream = true,
  signal,
  home,
  env,
  fetcher,
  timeoutMs = 300000,
  idleTimeoutMs = 120000,
  onDelta,
  onThinkingDelta
} = {}) {
  const fail = (code, error, status) => ({
    ok: false,
    code,
    ...(status !== undefined ? { status } : {}),
    error,
    text: '',
    thinking: '',
    toolCalls: [],
    serverToolCalls: [],
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    rawAssistantMessage: null,
    responseId: ''
  });

  const endpoint = validateAiEndpoint({ provider, protocol, baseUrl, apiKey });
  if (!endpoint.ok) {
    return fail(endpoint.code, endpoint.error);
  }

  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  if (!trimmedModel) {
    return fail('model-required', 'Model name is required');
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return fail('messages-required', 'Messages must be a non-empty array');
  }

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const fetchFn = resolveFetcher({ fetcher, home, env });
  const effectiveIdleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
    ? ((Number.isFinite(timeoutMs) && timeoutMs > 0) ? Math.min(idleTimeoutMs, timeoutMs) : idleTimeoutMs)
    : 0;
  const scoped = createScopedSignal(signal, timeoutMs, { idleTimeoutMs: effectiveIdleMs });
  const effectiveSystem = systemPrompt || system || '';
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : 0;

  try {
    let activeWebSearch = Boolean(enableProviderWebSearch)
      && !isProviderWebSearchUnsupported(endpoint, trimmedModel);
    let activeStream = stream !== false;
    let activeTemperature = temperature;
    let webSearchRetried = false;
    let streamRetried = false;
    let parsedResult = null;
    let streamedDeltaEmitted = false;

    while (true) {
      if (scoped.signal.aborted) {
        throw createAbortError(scoped.signal.reason);
      }
      const attemptRemainingMs = deadline ? Math.max(1, deadline - Date.now()) : timeoutMs;
      // 传入代理层/底层的套接字超时与空闲超时对齐，避免流式长输出在 45s 被 proxy.mjs 提前掐断
      const socketTimeoutMs = effectiveIdleMs > 0
        ? Math.min(attemptRemainingMs || effectiveIdleMs, Math.max(effectiveIdleMs, 120000))
        : attemptRemainingMs;
      let lastReqWebSearchAttached = false;
      try {
        const res = await fetchWithTemperatureRetry({
          temperature: activeTemperature,
          fetchFn,
          scoped,
          timeoutMs: socketTimeoutMs,
          key,
          onTemperatureOmitted: () => {
            activeTemperature = undefined;
          },
          buildRequest: ({ temperature: reqTemp }) => {
            const built = buildAgentTurnRequest({
              endpoint,
              model: trimmedModel,
              systemPrompt: effectiveSystem,
              messages,
              tools,
              apiKey: key,
              maxTokens,
              temperature: reqTemp,
              enableProviderWebSearch: activeWebSearch,
              stream: activeStream
            });
            lastReqWebSearchAttached = Boolean(built.webSearchAttached);
            return built;
          }
        });

        scoped.touch?.();
        const contentType = getHeaderValue(res.headers, 'content-type').toLowerCase();
        const isJsonResponse = !activeStream
          || (contentType.includes('application/json') && !contentType.includes('event-stream'));

        if (isJsonResponse) {
          const data = await readJsonPayload(res);
          const payloadErr = buildPayloadError(data, key);
          if (payloadErr) throw payloadErr;
          parsedResult = parseAgentTurnJsonData(endpoint.protocol, data);
        } else {
          streamedDeltaEmitted = true;
          parsedResult = await parseAgentTurnSseStream({
            protocol: endpoint.protocol,
            res,
            scoped,
            key,
            onDelta,
            onThinkingDelta
          });
        }
        break;
      } catch (attemptErr) {
        const status = Number(attemptErr?.status) || 0;
        const canFallbackWebSearch = activeWebSearch
          && lastReqWebSearchAttached
          && !webSearchRetried
          && !scoped.signal.aborted
          && WEB_SEARCH_FALLBACK_STATUSES.has(status);
        if (canFallbackWebSearch) {
          markProviderWebSearchUnsupported(endpoint, trimmedModel);
          activeWebSearch = false;
          webSearchRetried = true;
          scoped.touch?.();
          continue;
        }
        const canFallbackStream = activeStream
          && !streamRetried
          && !scoped.signal.aborted
          && isStreamRejection(status, attemptErr?.message);
        if (canFallbackStream) {
          activeStream = false;
          streamRetried = true;
          scoped.touch?.();
          continue;
        }
        throw attemptErr;
      }
    }

    const { text, thinking, toolCalls, serverToolCalls, usage, responseId } = parsedResult;

    if (!streamedDeltaEmitted && text && typeof onDelta === 'function') {
      onDelta(text, text);
    }

    const rawAssistantMessage = {
      role: 'assistant',
      content: text,
      ...(toolCalls.length ? { toolCalls } : {})
    };

    return {
      ok: true,
      text,
      thinking,
      toolCalls,
      serverToolCalls,
      usage,
      rawAssistantMessage,
      responseId
    };
  } catch (err) {
    if (scoped.signal.aborted) {
      const reason = scoped.signal.reason;
      const code = reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORT_ERR';
      return fail(code, sanitizeErrorText(reason || err, key));
    }
    return fail(
      err?.code || (err?.name === 'AbortError' ? 'ABORT_ERR' : 'request-failed'),
      sanitizeErrorText(err, key),
      err?.status
    );
  } finally {
    scoped.cleanup();
  }
}
