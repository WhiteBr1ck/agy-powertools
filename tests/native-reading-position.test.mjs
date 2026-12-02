import assert from 'node:assert/strict';
import test from 'node:test';
import { createReadingPositionController } from '../lib/native-reading-position.mjs';

// A fixed-height scroll port with rows of configurable height. Bounding boxes follow
// the current scrollTop, just as they do when messages above the anchor change size.
function transcript(firstStep = 0, count = 50) {
  const view = new EventTarget();
  view.clientHeight = 240;
  view.rows = [];
  view.getBoundingClientRect = () => ({ top: 10, bottom: 250 });
  view.querySelectorAll = () => view.rows;
  view.querySelector = selector => {
    const step = selector.match(/data-step-index=["']?(\d+)/)?.[1];
    return step === undefined ? view.rows[0] : view.rows.find(row => row.dataset.stepIndex === step) ?? null;
  };
  let top = 0;
  Object.defineProperty(view, 'scrollHeight', { get: () => view.rows.reduce((n, row) => n + row.height, 0) });
  Object.defineProperty(view, 'scrollTop', {
    get: () => top, set: n => { top = Math.max(0, Math.min(n, view.scrollHeight - view.clientHeight)); }
  });
  view.fill = (first, length) => {
    view.rows = Array.from({length}, (_, i) => {
      const index = String(first + i);
      return {
        height: 100,
        dataset: {stepIndex: index},
        getAttribute: name => name === 'data-step-index' ? index : null,
        getBoundingClientRect() {
          const top = 10 - view.scrollTop + view.rows.slice(0, i).reduce((n, row) => n + row.height, 0);
          return { top, bottom: top + this.height };
        }
      };
    });
  };
  view.fill(firstStep, count);
  view.scrollTop = view.scrollHeight;
  return view;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, message) {
  for (let i = 0; i < 75; i++) {
    if (check()) return;
    await tick();
  }
  assert.ok(check(), message);
}

function fixture(t, overrides = {}) {
  const records = new Map();
  const views = new Map();
  const reveals = [];
  const controller = createReadingPositionController({
    getViewport: id => views.get(id) ?? null,
    readPosition: id => records.get(id) ?? null,
    writePosition: (id, value) => { if (value) records.set(id, value); else records.delete(id); },
    revealStep: (_view, step) => { reveals.push(step); return true; },
    stopAutoScroll: () => true,
    isAtBottom: view => view.scrollHeight - view.clientHeight - view.scrollTop <= 2,
    ...overrides
  });
  t.after(() => controller.dispose());
  return { records, views, controller, reveals };
}

function userScroll(view, top) {
  view.dispatchEvent(new Event('wheel'));
  view.scrollTop = top;
  view.dispatchEvent(new Event('scroll'));
}

test('a fresh chat keeps the native position, and each chat resumes its own reading step after reflow', async t => {
  const { records, views, controller } = fixture(t);
  const first = transcript();
  views.set('one', first);
  controller.sync('one');
  assert.equal(first.scrollTop, 4760);
  userScroll(first, 938);
  await until(() => records.has('one'), 'first chat was saved');

  controller.leave();
  const second = transcript();
  views.set('two', second);
  controller.sync('two');
  assert.equal(second.scrollTop, 4760);
  userScroll(second, 2321);
  await until(() => records.has('two'), 'second chat was saved');

  controller.leave();
  const reopened = transcript();
  reopened.rows[2].height += 225;
  views.set('one', reopened);
  controller.sync('one');
  await until(() => reopened.scrollTop === 1163, 'same reading step and offset after reflow');
  controller.leave();
  second.scrollTop = second.scrollHeight;
  controller.sync('two');
  await until(() => second.scrollTop === 2321, 'other chat retains its own offset');
});

test('an unloaded historic step gets restored after pagination without overwriting the bookmark', async t => {
  const { records, views, controller, reveals } = fixture(t);
  const view = transcript(80, 20);
  records.set('history', {stepIndex: 12, offset: -35, scrollTop: 1235});
  controller.sync('history');
  views.set('history', view);
  controller.sync('history');
  await until(() => reveals.includes(12), 'missing step requested from the native paginator');
  view.dispatchEvent(new Event('scroll'));
  assert.equal(records.get('history')?.stepIndex, 12);
  view.fill(10, 30);
  view.scrollTop = view.scrollHeight;
  controller.sync('history');
  await until(() => view.scrollTop === 235, 'correct offset inside the newly loaded page');
});

test('scrolling to the bottom clears the bookmark so new messages remain in view', async t => {
  const { records, views, controller } = fixture(t);
  const view = transcript();
  views.set('chat', view);
  controller.sync('chat');
  userScroll(view, 635);
  await until(() => records.has('chat'), 'scrolling up saves a bookmark');
  userScroll(view, view.scrollHeight);
  await until(() => !records.has('chat'), 'returning to the bottom clears it');
  controller.leave();
  const longer = transcript(0, 80);
  views.set('chat', longer);
  controller.sync('chat');
  await tick();
  assert.equal(longer.scrollTop, 7760);
});

test('explicit navigation owns the destination while subsequent visits can restore normally', async t => {
  const { records, views, controller } = fixture(t);
  records.set('result', {stepIndex: 7, offset: -12, scrollTop: 712});
  views.set('source', transcript());
  controller.sync('source');
  controller.skip('result');
  controller.leave();
  // A late mount of the outgoing React tree may run before the new route commits.
  controller.sync('source');
  const view = transcript();
  views.set('result', view);
  controller.sync('result');
  view.scrollTop = 2700; // The search result navigates to a different turn.
  view.dispatchEvent(new Event('scroll'));
  controller.sync('result');
  await tick();
  assert.equal(view.scrollTop, 2700);
  userScroll(view, 2109);
  await until(() => records.get('result')?.scrollTop === 2109, 'fresh interactions are saved');
  controller.leave();
  view.scrollTop = view.scrollHeight;
  controller.sync('result');
  await until(() => view.scrollTop === 2109, 'normal reopening works again');
});

test('user input during pagination cancels an in-flight restore', async t => {
  const { records, views, controller, reveals } = fixture(t);
  records.set('slow', {stepIndex: 12, offset: -35, scrollTop: 1235});
  const view = transcript(80, 20);
  views.set('slow', view);
  controller.sync('slow');
  await until(() => reveals.includes(12), 'requested an older page');
  userScroll(view, 485);
  view.fill(10, 30);
  controller.sync('slow');
  await tick();
  assert.equal(view.scrollTop, 485);
});

test('a delayed save uses the outgoing snapshot after React reuses its viewport', async t => {
  const { records, views, controller } = fixture(t);
  const shared = transcript();
  views.set('one', shared);
  controller.sync('one');
  userScroll(shared, 421);
  userScroll(shared, 742);
  // React replaced the content before the throttled save or navigation callback.
  views.delete('one');
  views.set('two', shared);
  shared.scrollTop = shared.scrollHeight;
  controller.sync('two');
  assert.equal(records.get('one')?.scrollTop, 742);
  assert.equal(records.has('two'), false);
});

test('a short latest page can load a saved step even when its viewport has no scrollbar', async t => {
  const { records, views, controller, reveals } = fixture(t);
  records.set('short-page', {stepIndex: 12, offset: -35, scrollTop: 1235});
  const view = transcript(98, 2);
  views.set('short-page', view);
  controller.sync('short-page');
  await until(() => reveals.includes(12), 'non-overflowing latest page requested the older step');
  view.fill(10, 30);
  controller.sync('short-page');
  await until(() => view.scrollTop === 235, 'reading position restored after pagination');
});

test('a slow native page keeps the bookmark until its step has rendered', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let completePage;
  const page = new Promise(resolve => { completePage = resolve; });
  const { records, views, controller } = fixture(t, { revealStep: () => page });
  const view = transcript(80, 20);
  records.set('slow', { stepIndex: 12, offset: -35, scrollTop: 1235 });
  views.set('slow', view);
  controller.sync('slow');

  now += 7000;
  controller.sync('slow');
  assert.equal(view.scrollTop, view.scrollHeight - view.clientHeight);
  view.fill(10, 30);
  completePage(true);
  await page;
  assert.equal(view.scrollTop, 235);
});

test('manual scrolling takes precedence while waiting for native storage', t => {
  let ready = false;
  const { views, controller } = fixture(t, {
    readPosition: () => ready ? { stepIndex: 12, offset: -35, scrollTop: 1235 } : undefined
  });
  const view = transcript();
  views.set('chat', view);
  controller.sync('chat');
  userScroll(view, 410);
  ready = true;
  controller.sync('chat');
  assert.equal(view.scrollTop, 410);
});
