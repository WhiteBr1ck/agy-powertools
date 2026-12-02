const readingViewSelector = '[data-testid="conversation-view"][data-cascade-id]';
const readingViewportSelector = '[data-testid="autoscroll-viewport"]';

export function getReadingViewport(id, doc = globalThis.document) {
  if (!id) return null;
  for (const view of doc?.querySelectorAll?.(readingViewSelector) || []) {
    if (view.getAttribute('data-cascade-id') !== id) continue;
    for (const viewport of view.querySelectorAll(readingViewportSelector)) {
      // Side questions and subagent panels can contain their own AutoScroll.
      if (viewport.closest('[data-cascade-id]') === view) return viewport;
    }
  }
  return null;
}

function readingTranscriptProps(viewport) {
  const id = viewport.closest(readingViewSelector)?.getAttribute('data-cascade-id');
  const content = viewport.querySelector('[data-step-list], [data-step-index], [data-testid="user-input-step"], [data-testid="agent-response"]');
  if (!content || !id) return null;
  // The native transcript wrapper owns both refs even when its navigator is hidden.
  for (let node = globalThis.__agyNativeAdapter?.fiber?.(content); node; node = node.return) {
    if (node.memoizedProps?.autoScrollRef?.current?.viewportRef?.current !== viewport) continue;
    // React can keep a DOM node's original Fiber after a page update. Its
    // alternate then holds the slice currently displayed in this viewport.
    let root = node;
    while (root.return) root = root.return;
    const current = node.alternate && root.alternate && root.stateNode?.current === root.alternate ? node.alternate : node;
    const props = current.memoizedProps;
    if (props?.trajectorySlice?.conversationId === id && props.autoScrollRef?.current?.viewportRef?.current === viewport) return props;
  }
  return null;
}

export function isReadingAtBottom(viewport) {
  if (viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 70) return false;
  // The bottom of an older native page is still in the middle of the conversation.
  const slice = readingTranscriptProps(viewport)?.trajectorySlice;
  const end = slice?.stepsSlice?.endIndexExclusive;
  return end === undefined || end >= slice.totalStepsLength;
}

export function stopReadingAutoScroll(viewport) {
  const controller = readingTranscriptProps(viewport)?.autoScrollRef.current;
  if (typeof controller?.stopAutoScroll !== 'function') return false;
  controller.stopAutoScroll();
  return true;
}

export function revealReadingStep(viewport, index) {
  if (!Number.isSafeInteger(index) || index < 0) return false;
  const props = readingTranscriptProps(viewport);
  const pagination = props?.paginationRef?.current;
  if (typeof pagination?.navigateTo !== 'function' || index >= props.trajectorySlice.totalStepsLength) return false;
  try {
    return Promise.resolve(pagination.navigateTo(index)).then(() => true, () => false);
  } catch {
    return false;
  }
}
