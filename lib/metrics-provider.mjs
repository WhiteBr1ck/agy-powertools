// Renderer only. Providers are trusted, already-loaded plugins, not RPC endpoints.
export function createMetricsRegistry(notify, warn = message => console.warn(message)) {
  const providers = new Map();
  const cache = new Map();
  let closed = false, pending = null, resolving = false;
  const idPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
  const fields = ['inputTokens','outputTokens','cacheReadTokens','totalTokens','latestTps','tps','peakTps',
    'avgTtftMs','p50TtftMs','p90TtftMs','modelTimeMs','toolTimeMs','requestCount','turnCount','stepCount','toolCount','errorCount'];
  function requireValid(ok) { if (!ok) throw new TypeError('Invalid metrics provider v1 data'); }
  function count(n) { requireValid(Number.isSafeInteger(n) && n >= 0); return n; }
  function label(text) {
    requireValid(typeof text === 'string' && text.length <= 128 && text.trim() && !/[<>\x00-\x1f]/.test(text));
    return text.trim();
  }
  function context(raw) {
    const used = count(raw.usedTokens), max = raw.maxTokens == null ? null : count(raw.maxTokens);
    requireValid(max !== 0);
    const percent = n => max ? n * 100 / max : null;
    const cw = { usedTokens: used, maxTokens: max, reportedMaxTokens: max,
      usedPercent: max && used <= max ? Math.round(percent(used) * 10) / 10 : null,
      estimated: raw.estimated === true, categories: [] };
    for (const key of ['inputTokens','cacheReadTokens','outputTokens']) {
      if (raw[key] != null) cw[key] = count(raw[key]);
    }
    const rows = raw.categories ?? [];
    requireValid(Array.isArray(rows) && rows.length <= 64);
    const keys = new Set();
    let sum = 0, size = 0;
    function item(row) {
      const tokens = count(row.tokens);
      return { label: label(row.label), tokens, percent: percent(tokens), estimated: row.estimated === true };
    }
    for (const row of rows) {
      requireValid(typeof row.key === 'string' && idPattern.test(row.key) && !['free','other-unassigned'].includes(row.key) && !keys.has(row.key));
      keys.add(row.key);
      const children = row.children ?? [];
      requireValid(Array.isArray(children) && (size += children.length) <= 512);
      const group = { ...item(row), key: row.key, children: children.map(item) };
      requireValid(group.children.reduce((n, c) => n + c.tokens, 0) <= group.tokens);
      cw.categories.push(group);
      sum += group.tokens;
    }
    requireValid(sum <= used);
    if (sum < used) cw.categories.push({ key: 'other-unassigned', label: 'Unspecified', tokens: used - sum, percent: percent(used - sum) });
    if (max) {
      const free = Math.max(0, max - used);
      cw.categories.push({ key: 'free', label: '剩余空间', tokens: free, percent: percent(free) });
    }
    return cw;
  }
  function normalize(raw, cid, id) {
    requireValid(raw.conversationId === cid && (raw.contextWindow || raw.telemetry));
    const t = raw.telemetry ?? {};
    requireValid(typeof t === 'object' && !Array.isArray(t));
    const telemetry = { estimated: t.estimated === true, speedEstimated: t.speedEstimated === true };
    for (const key of fields) {
      const n = t[key];
      if (n == null) continue;
      if (/Tokens$|Count$/.test(key)) count(n);
      else requireValid(Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER);
      telemetry[key] = n;
    }
    // A partial sample must not turn unreported cache reads into misses.
    const covered = t.cacheSampleInputTokens == null ? null : count(t.cacheSampleInputTokens);
    telemetry.partialCoverage = t.partialCoverage === true;
    if (telemetry.cacheReadTokens != null && (covered != null || telemetry.inputTokens != null)) {
      const total = covered ?? (telemetry.inputTokens + telemetry.cacheReadTokens);
      requireValid(total >= telemetry.cacheReadTokens);
      if (total > 0) telemetry.cacheHitPercent = Math.round(telemetry.cacheReadTokens * 1000 / total) / 10;
    }
    return { conversationId: cid, metricsProvider: id, includeNativeSubagents: false, hasContext: raw.contextWindow != null, hasTelemetry: fields.some(key => telemetry[key] != null), modelName: raw.modelName == null ? id : label(raw.modelName),
      contextWindow: raw.contextWindow ? context(raw.contextWindow) : {}, telemetry };
  }
  function invalidate(cid, immediate) {
    if (closed) return;
    if (cid) cache.delete(cid); else cache.clear();
    if (pending !== null && !immediate) return;
    if (pending !== null) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; if (!closed) notify(); }, immediate ? 0 : 250);
  }
  function registerProvider({ id, apiVersion, getSnapshot }) {
    requireValid(!closed && typeof id === 'string' && idPattern.test(id) && apiVersion === 1 && typeof getSnapshot === 'function');
    if (providers.has(id)) throw new Error('Duplicate metrics provider ID');
    const entry = { getSnapshot };
    providers.set(id, entry);
    invalidate(null, true);
    return Object.freeze({
      invalidate(cid, { immediate = false } = {}) {
        if (providers.get(id) === entry) invalidate(cid, immediate);
      },
      dispose() {
        if (providers.get(id) !== entry) return;
        providers.delete(id);
        invalidate(null, true);
      }
    });
  }
  function resolve(cid) {
    if (!cid || closed || !providers.size || resolving) return null;
    if (cache.has(cid)) return cache.get(cid);
    let result = null;
    resolving = true;
    try {
      for (const [id, entry] of providers) {
        try {
          const raw = entry.getSnapshot({ conversationId: cid });
          if (raw == null) continue;
          if (typeof raw.then === 'function') { Promise.resolve(raw).catch(() => {}); throw new TypeError(); }
          const candidate = normalize(raw, cid, id);
          if (result) { warn('Conflicting metrics providers; using native metrics'); result = null; break; }
          result = candidate;
        } catch { warn(`Invalid metrics snapshot from ${id}`); }
      }
    } finally { resolving = false; }
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(cid, result);
    return result;
  }
  return { api: Object.freeze({ apiVersion: 1, registerProvider }), resolve,
    dispose() { closed = true; clearTimeout(pending); providers.clear(); cache.clear(); } };
}
