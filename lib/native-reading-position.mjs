// A step index survives reflow and pagination. The pixel position also covers
// unindexed content such as the space between two turns.
function captureReadingPosition(viewport, isAtBottom) {
  if (!viewport.clientHeight || viewport.scrollHeight <= viewport.clientHeight) return undefined;
  if (isAtBottom(viewport)) return null;
  const { top, left, right } = viewport.getBoundingClientRect();
  const position = { stepIndex: null, offset: 0, scrollTop: Math.max(0, viewport.scrollTop) };
  // Hit testing usually finds the message in constant time during a wheel gesture.
  // Gaps between messages and sticky overlays need the geometry fallback.
  const hit = viewport.ownerDocument?.elementFromPoint((left + right) / 2, top + 1)?.closest('[data-step-index]');
  const steps = hit && viewport.contains(hit) ? [hit] : viewport.querySelectorAll('[data-step-index]');
  for (const step of steps) {
    const rect = step.getBoundingClientRect();
    if (rect.bottom <= top || rect.top >= top + viewport.clientHeight || rect.bottom <= rect.top) continue;
    const index = Number(step.getAttribute('data-step-index'));
    if (!Number.isSafeInteger(index) || index < 0) continue;
    position.stepIndex = index;
    position.offset = rect.top - top;
    break;
  }
  return position;
}

export function createReadingPositionController({
  getViewport, readPosition, writePosition, revealStep, stopAutoScroll,
  isAtBottom = el => el.scrollHeight - el.clientHeight - el.scrollTop <= 70
}) {
  let id = '', viewport = null, events, skipId = '', disposed = false;
  let known, pending, snapshot, saveTimer, restoreTimer;
  let startedAt, stableSince, requestedPage, loadingPage;

  function cancelRestore() {
    pending = null;
    clearTimeout(restoreTimer);
  }

  function flush() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!viewport || pending || known === undefined) return;
    // A React commit can replace or recycle the viewport before a delayed save.
    // In that case only the snapshot taken while it belonged to this id is valid.
    if (getViewport(id) === viewport) snapshot = captureReadingPosition(viewport, isAtBottom);
    if (snapshot === undefined || JSON.stringify(snapshot) === JSON.stringify(known)) return;
    if (writePosition(id, snapshot) !== false) known = snapshot;
  }

  function onScroll() {
    if (pending || known === undefined || getViewport(id) !== viewport) return;
    snapshot = captureReadingPosition(viewport, isAtBottom);
    if (!saveTimer) saveTimer = setTimeout(flush, 180);
  }

  function requestPage() {
    const bookmark = pending;
    const request = revealStep?.(viewport, bookmark.stepIndex);
    requestedPage = Boolean(request);
    if (!request?.then) return;
    loadingPage = true;
    const onSettled = () => {
      if (pending !== bookmark) return;
      loadingPage = false;
      startedAt = stableSince = Date.now();
      restore();
    };
    request.then(onSettled, onSettled);
  }

  function restore() {
    clearTimeout(restoreTimer);
    if (!pending || getViewport(id) !== viewport || !viewport.clientHeight) return;
    const now = Date.now();
    const expired = now - startedAt >= 6000;
    const step = pending.stepIndex === null ? null : viewport.querySelector(`[data-step-index="${pending.stepIndex}"]`);
    const rect = step?.getBoundingClientRect();
    const hasAnchor = rect && rect.bottom > rect.top;

    // Antigravity follows new content on the first render. Release its native
    // latch before paging or setting an offset, including on a short last page.
    stopAutoScroll?.(viewport);
    if (!hasAnchor && pending.stepIndex !== null && !requestedPage) requestPage();
    const canUsePixels = pending.stepIndex === null || (expired && !loadingPage);
    if (hasAnchor || (canUsePixels && viewport.scrollHeight > viewport.clientHeight)) {
      const target = hasAnchor
        ? viewport.scrollTop + rect.top - viewport.getBoundingClientRect().top - pending.offset
        : pending.scrollTop;
      const available = Math.max(0, Math.min(target, viewport.scrollHeight - viewport.clientHeight));
      if (Math.abs(available - viewport.scrollTop) > 1) {
        viewport.scrollTop = available;
        stableSince = now;
      }
      // Let initial layout settle without pinning the reader during interaction.
      if (expired || (Math.abs(target - available) <= 1 && now - stableSince >= 450)) {
        cancelRestore();
        return;
      }
    }
    // After the initial window the next native page completion or DOM mount
    // retries the original bookmark. An empty pane needs no permanent timer.
    if (!expired) restoreTimer = setTimeout(restore, 100);
  }

  function detach(save = true) {
    if (save) flush();
    else clearTimeout(saveTimer);
    cancelRestore();
    events?.abort();
    viewport = null;
    known = snapshot = undefined;
  }

  function sync(nextId) {
    if (disposed) return;
    const nextView = nextId ? getViewport(nextId) : null;
    if (nextId !== id || viewport !== nextView) {
      detach();
      id = nextId;
      viewport = nextView;
      if (viewport) {
        events = new AbortController();
        const opts = { passive: true, capture: true, signal: events.signal };
        viewport.addEventListener('scroll', event => { if (event.target === viewport) onScroll(); }, opts);
        const userInput = () => {
          if (known === undefined) skipId = id;
          cancelRestore();
        };
        for (const name of ['wheel', 'touchstart', 'pointerdown']) viewport.addEventListener(name, userInput, opts);
        viewport.addEventListener('keydown', event => {
          if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) userInput();
        }, opts);
      }
    }
    if (!viewport) return;
    if (known === undefined) {
      known = readPosition(id);
      if (known === undefined) return;
      pending = known;
      if (skipId === id) {
        pending = null;
        skipId = '';
      }
      startedAt = stableSince = Date.now();
      requestedPage = loadingPage = false;
    }
    if (pending) restore();
  }

  return {
    sync, flush,
    leave() { detach(); id = ''; },
    skip(targetId) {
      skipId = targetId;
      if (targetId === id && viewport && known !== undefined) {
        cancelRestore();
        skipId = '';
      }
    },
    dispose({ save = true } = {}) { detach(save); disposed = true; }
  };
}
