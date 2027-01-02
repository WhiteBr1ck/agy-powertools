// Renderer-local v1: no messages or model data cross this boundary. Only the
// handle that started the latest turn in a conversation can finish it.
export function createActivityRegistry(notify) {
  const providers = new Map(), active = new Map();
  let closed = false;
  function publish(conversationId, outcome) {
    try { notify({ conversationId, outcome }); } catch { /* optional consumer */ }
  }
  function registerProvider({ id, apiVersion }) {
    if (closed || apiVersion !== 1 || typeof id !== 'string' || !/^[\w.:-]{1,128}$/.test(id)) throw new TypeError('Invalid activity provider');
    providers.get(id)?.dispose();
    const handle = {
      start(cid, turnId) {
        if (providers.get(id) !== handle || ![cid, turnId].every(v => typeof v === 'string' && v.trim() && v.length <= 512)) return false;
        if (active.get(cid)?.owner === handle && active.get(cid).turnId === turnId) return false;
        active.set(cid, { owner: handle, turnId });
        publish(cid, 'started');
        return true;
      },
      finish(cid, turnId, outcome) {
        const current = active.get(cid);
        if (current?.owner !== handle || current.turnId !== turnId) return false;
        active.delete(cid);
        publish(cid, ['completed', 'error'].includes(outcome) ? outcome : 'canceled');
        return true;
      },
      dispose() {
        if (providers.get(id) !== handle) return;
        providers.delete(id);
        for (const [cid, turn] of active) if (turn.owner === handle) handle.finish(cid, turn.turnId, 'canceled');
      }
    };
    providers.set(id, handle);
    return Object.freeze(handle);
  }
  return {
    api: Object.freeze({ apiVersion: 1, registerProvider }),
    running: cid => active.has(cid),
    dispose() { closed = true; providers.clear(); active.clear(); }
  };
}
