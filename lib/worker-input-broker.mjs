// In-process broker for bidirectional external worker user-input requests (`needs_input`).
// Suspends a worker RPC request with a bounded timeout until parent agent or drawer UI replies.

import { normalizePendingInput } from './worker-state.mjs';

export const DEFAULT_INPUT_WAIT_TIMEOUT_MS = 300_000;

export function createWorkerInputBroker({ now = () => Date.now() } = {}) {
  const pending = new Map();

  function register(sessionId, rawRequest, { timeoutMs = DEFAULT_INPUT_WAIT_TIMEOUT_MS } = {}) {
    const sid = String(sessionId || '').trim();
    const normalized = normalizePendingInput(rawRequest, now());
    if (!sid || !normalized) {
      return Promise.resolve({ ok: false, code: 'invalid-input-request', answer: '' });
    }

    // Replace any stale pending request on the same session cleanly.
    const previous = pending.get(sid);
    if (previous) {
      previous.finish({ ok: false, code: 'superseded', answer: '' });
    }

    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      const finish = result => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (pending.get(sid)?.entry === entry) pending.delete(sid);
        resolve(result);
      };
      const entry = {
        sessionId: sid,
        pendingInput: normalized,
        finish
      };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          finish({ ok: false, code: 'input-timeout', answer: '' });
        }, timeoutMs);
      }
      pending.set(sid, { entry, finish });
    });
  }

  function resolveInput(sessionId, answer) {
    const sid = String(sessionId || '').trim();
    const record = pending.get(sid);
    if (!record) return { ok: false, code: 'no-pending-input' };
    const cleanAnswer = typeof answer === 'string' ? answer.trim() : String(answer ?? '');
    const requestId = record.entry.pendingInput.requestId;
    record.finish({ ok: true, requestId, answer: cleanAnswer });
    return { ok: true, requestId, answer: cleanAnswer };
  }

  function cancelInput(sessionId, reason = 'cancelled') {
    const sid = String(sessionId || '').trim();
    const record = pending.get(sid);
    if (!record) return false;
    record.finish({ ok: false, code: String(reason || 'cancelled'), answer: '' });
    return true;
  }

  function getPending(sessionId) {
    const sid = String(sessionId || '').trim();
    return pending.get(sid)?.entry?.pendingInput || null;
  }

  function clearAll(reason = 'shutdown') {
    for (const sid of [...pending.keys()]) {
      cancelInput(sid, reason);
    }
  }

  return {
    register,
    resolveInput,
    cancelInput,
    getPending,
    clearAll
  };
}
