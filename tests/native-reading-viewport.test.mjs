import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getReadingViewport, isReadingAtBottom, revealReadingStep, stopReadingAutoScroll
} from '../lib/native-reading-viewport.mjs';

test('selects the main conversation viewport in the presence of a subagent panel', () => {
  const panel = {closest: () => ({})};
  const main = {closest: () => view};
  const view = {getAttribute: () => 'a', querySelectorAll: () => [panel, main]};
  const doc = {querySelectorAll: () => [view]};
  assert.equal(getReadingViewport('a', doc), main);
  assert.equal(getReadingViewport('b', doc), null);
});

test('uses the committed native page after React reuses the transcript DOM', async t => {
  const viewport = {
    scrollTop: 800, scrollHeight: 1000, clientHeight: 200,
    closest: () => ({getAttribute: () => 'a'}), querySelector: () => ({})
  };
  const stop = t.mock.fn();
  const navigate = t.mock.fn(async () => {});
  const autoScrollRef = {current: {viewportRef: {current: viewport}, stopAutoScroll: stop}};
  const paginationRef = {current: {navigateTo: navigate}};
  const oldSlice = {conversationId: 'a', totalStepsLength: 100, stepsSlice: {startIndex: 80}};
  const currentSlice = {...oldSlice, stepsSlice: {startIndex: 10, endIndexExclusive: 50}};
  const props = {autoScrollRef, paginationRef, trajectorySlice: oldSlice};
  const currentRoot = {};
  const oldRoot = {stateNode: {current: currentRoot}, alternate: currentRoot};
  const wrapper = {
    memoizedProps: props, return: oldRoot,
    alternate: {memoizedProps: {...props, trajectorySlice: currentSlice}, return: currentRoot}
  };
  const originalAdapter = globalThis.__agyNativeAdapter;
  globalThis.__agyNativeAdapter = {fiber: () => ({return: wrapper})};
  t.after(() => {
    if (originalAdapter === undefined) delete globalThis.__agyNativeAdapter;
    else globalThis.__agyNativeAdapter = originalAdapter;
  });

  assert.equal(isReadingAtBottom(viewport), false);
  assert.equal(stopReadingAutoScroll(viewport), true);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(await revealReadingStep(viewport, 11), true);
  assert.deepEqual(navigate.mock.calls[0].arguments, [11]);
  assert.equal(revealReadingStep(viewport, 100), false);
  paginationRef.current.navigateTo = () => Promise.reject(new Error('unavailable'));
  assert.equal(await revealReadingStep(viewport, 1), false);

  oldRoot.stateNode.current = oldRoot;
  assert.equal(isReadingAtBottom(viewport), true);
  viewport.scrollTop = 700;
  assert.equal(isReadingAtBottom(viewport), false);
});
