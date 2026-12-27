import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  composerMaxAttachments,
  composerOversizedThresholdBytes,
  composerPathToFileUri,
  findComposerDropTarget,
  installComposerOversizedDrop,
  isComposerExternalFileDrag,
  isComposerMediaFile,
  isComposerSidebarTarget,
  parseComposerUriList,
  partitionDroppedComposerFiles,
  partitionResolvedComposerEntries
} from '../lib/native-composer-drop.mjs';
import { installSidebarFolderDrop } from '../lib/native-sidebar-drop.mjs';
import { nativeSource } from '../lib/native-host.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const LIMIT = 20 * 1024 * 1024;

function makeTrappedFile({ name, size, mockPath, path, type = 'application/octet-stream' }) {
  const mustNotRead = () => {
    throw new Error(`Must not read oversized file bytes: ${name}`);
  };
  return {
    name,
    size,
    type,
    ...(mockPath !== undefined ? { mockPath } : {}),
    ...(path !== undefined ? { path } : {}),
    arrayBuffer: mustNotRead,
    text: mustNotRead,
    stream: mustNotRead,
    slice: mustNotRead,
    bytes: mustNotRead
  };
}

function makeMockEnv() {
  const docListeners = new Map();
  const winListeners = new Map();
  const dispatchedOnTarget = [];

  class MockDataTransfer {
    constructor() {
      this._files = [];
      this.types = [];
      this.items = {
        add: file => {
          this._files.push(file);
          if (!this.types.includes('Files')) this.types.push('Files');
        }
      };
    }
    get files() {
      return this._files;
    }
  }

  class MockDragEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.relatedTarget = init.relatedTarget ?? null;
      this.dataTransfer = init.dataTransfer ?? null;
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() {}
  }

  const sidebar = {
    closest: sel => sel.includes('Sidebar') ? sidebar : null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 260, height: 800, right: 260, bottom: 800 })
  };
  const sidebarAside = {
    closest: sel => sel.includes('aside') ? sidebarAside : null
  };
  const composerBox = {
    closest: sel => sel.includes('agent-input-box') ? composerBox : null,
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 280, top: 620, width: 700, height: 140, right: 980, bottom: 760 }),
    dispatchEvent(evt) {
      dispatchedOnTarget.push(evt);
      if (evt.type === 'drop' || evt.type === 'paste') {
        const target = evt.type === 'paste' ? composerInput : composerBox;
        for (const fn of [...(docListeners.get(evt.type) || [])]) void fn({ ...evt, target });
      }
      return true;
    }
  };
  const composerInput = {
    closest(sel) {
      if (sel === '[contenteditable="true"]') return composerInput;
      return sel.includes('Message input') || sel.includes('agent-input-box') ? composerBox : null;
    },
    dispatchEvent: evt => composerBox.dispatchEvent(evt)
  };
  const conversationView = {
    closest: sel => sel.includes('conversation-view') ? conversationView : null,
    querySelector: sel => sel.includes('agent-input-box') ? composerBox : null,
    getBoundingClientRect: () => ({ left: 260, top: 0, width: 800, height: 800 })
  };
  const landingMain = {
    closest: sel => sel === 'main' ? landingMain : null,
    querySelector: sel => sel.includes('agent-input-box') ? composerBox : null
  };
  const settingsMain = {
    closest: sel => sel === 'main' ? settingsMain : null,
    querySelector: () => null
  };
  const monacoEl = {
    closest: sel => sel.includes('.monaco-editor') ? monacoEl : null
  };
  const xtermEl = {
    closest: sel => sel.includes('.xterm') ? xtermEl : null
  };
  const dialogWithoutComposer = {
    closest: sel => sel.includes('[role="dialog"]') ? dialogWithoutComposer : null,
    querySelector: () => null
  };
  const fixedOverlayEl = {
    closest: () => null,
    dispatchEvent: evt => composerBox.dispatchEvent(evt)
  };

  const doc = {
    defaultView: {
      DragEvent: MockDragEvent,
      ClipboardEvent: class {
        constructor(type, init) { this.type = type; Object.assign(this, init); }
      },
      DataTransfer: MockDataTransfer,
      addEventListener(type, fn, opts) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
        opts?.signal?.addEventListener?.('abort', () => {
          const list = winListeners.get(type) || [];
          const i = list.indexOf(fn);
          if (i >= 0) list.splice(i, 1);
        }, { once: true });
      }
    },
    querySelector(sel) {
      if (sel.includes('Sidebar')) return sidebar;
      if (sel.includes('agent-input-box')) return composerBox;
      if (sel.includes('conversation-view')) return conversationView;
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      if (sel.includes('agent-input-box')) out.push(composerBox);
      if (sel.includes('conversation-view')) out.push(conversationView);
      return out;
    },
    addEventListener(type, fn, opts) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
      opts?.signal?.addEventListener?.('abort', () => {
        const list = docListeners.get(type) || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      }, { once: true });
    }
  };

  const fire = async (type, event) => {
    for (const fn of [...(docListeners.get(type) || [])]) await fn(event);
  };
  const fireWin = async (type, event) => {
    for (const fn of [...(winListeners.get(type) || [])]) await fn(event);
  };

  return {
    doc,
    docListeners,
    winListeners,
    dispatchedOnTarget,
    sidebar,
    sidebarAside,
    composerBox,
    composerInput,
    conversationView,
    landingMain,
    settingsMain,
    monacoEl,
    xtermEl,
    dialogWithoutComposer,
    fixedOverlayEl,
    fire,
    fireWin
  };
}

function makeTransferEvent(type, { target, files = [], items, types = ['Files'], clientX, clientY }) {
  let prevented = 0;
  let stopped = 0;
  const event = {
    type,
    target,
    ...(clientX !== undefined ? { clientX } : {}),
    ...(clientY !== undefined ? { clientY } : {}),
    [type === 'paste' ? 'clipboardData' : 'dataTransfer']: {
      types,
      files,
      ...(items ? { items } : {})
    },
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
      prevented++;
    },
    stopPropagation() {
      stopped++;
    },
    stopImmediatePropagation() {
      stopped++;
    },
    get preventedCount() { return prevented; },
    get stoppedCount() { return stopped; }
  };
  return event;
}

const makeDropEvent = options => makeTransferEvent('drop', options);
const makePasteEvent = options => makeTransferEvent('paste', options);

test('composerPathToFileUri handles Windows, UNC, POSIX, spaces, hashes, quotes, and Unicode while rejecting invalid paths', () => {
  assert.equal(composerOversizedThresholdBytes(), LIMIT);

  const winUri = composerPathToFileUri('C:\\Users\\Alice\\Videos\\big video #1 "cut" \'v2\' 中文.mp4');
  assert.equal(
    winUri,
    'file:///c%3A/Users/Alice/Videos/big%20video%20%231%20%22cut%22%20\'v2\'%20%E4%B8%AD%E6%96%87.mp4'
  );
  assert.equal(
    fileURLToPath(new URL(winUri), { windows: true }),
    'c:\\Users\\Alice\\Videos\\big video #1 "cut" \'v2\' 中文.mp4'
  );

  const uncUri = composerPathToFileUri('\\\\nas-01\\Media Share\\4K #2 中文.mkv');
  assert.equal(uncUri, 'file://nas-01/Media%20Share/4K%20%232%20%E4%B8%AD%E6%96%87.mkv');
  assert.equal(
    fileURLToPath(new URL(uncUri), { windows: true }),
    '\\\\nas-01\\Media Share\\4K #2 中文.mkv'
  );

  const posixUri = composerPathToFileUri('/Users/alice/Movies/clip #3 (100%) "raw" 中文.mov');
  assert.equal(
    posixUri,
    'file:///Users/alice/Movies/clip%20%233%20(100%25)%20%22raw%22%20%E4%B8%AD%E6%96%87.mov'
  );
  assert.equal(
    fileURLToPath(new URL(posixUri), { windows: false }),
    '/Users/alice/Movies/clip #3 (100%) "raw" 中文.mov'
  );

  assert.equal(
    composerPathToFileUri('file:///C:/Users/Alice/big%20file%20%231.bin'),
    'file:///c%3A/Users/Alice/big%20file%20%231.bin'
  );
  assert.equal(
    composerPathToFileUri('file://localhost/Users/alice/big.bin'),
    'file:///Users/alice/big.bin'
  );

  for (const invalid of ['', '   ', 'relative/big.bin', 'C:', 'C:\\', '/', 'D:file.bin', '\\\\.\\pipe\\x', '\\\\?\\C:\\big.bin', '//host', '/tmp/bad\u0000.bin']) {
    assert.equal(composerPathToFileUri(invalid), '', `expected empty URI for ${JSON.stringify(invalid)}`);
  }
});

test('partitionDroppedComposerFiles enforces strict > 20 MB threshold on media, converts non-media & count-overflow & directories, avoids reading bytes, and separates unresolvable paths', () => {
  assert.equal(composerMaxAttachments(), 5);
  assert.equal(isComposerMediaFile({ name: 'index.ts', type: 'video/mp2t' }), false);
  assert.equal(isComposerMediaFile({ name: 'helper.mts', type: 'video/mp2t' }), false);
  assert.equal(isComposerMediaFile({ name: 'clip.mp4', type: 'video/mp4' }), true);
  assert.equal(isComposerMediaFile({ name: 'voice.weba', type: '' }), true);

  const exactLimitMedia = makeTrappedFile({ name: 'exact-20mb.mp4', size: LIMIT, type: 'video/mp4', mockPath: '/tmp/exact-20mb.mp4' });
  const overByOne = makeTrappedFile({ name: 'over-20mb.bin', size: LIMIT + 1, mockPath: '/tmp/over 20mb #1.bin' });
  const duplicateOver = makeTrappedFile({ name: 'over-20mb-dup.bin', size: LIMIT + 100, mockPath: '/tmp/over 20mb #1.bin' });
  const fallbackPathFile = makeTrappedFile({ name: 'fallback.mp4', size: LIMIT + 5000, path: 'C:\\Media\\fallback.mp4' });
  const smallPdf = makeTrappedFile({ name: 'spec.pdf', size: 1024 * 1024, type: 'application/pdf', mockPath: '/tmp/spec.pdf' });
  const noPathBlob = makeTrappedFile({ name: 'blob.bin', size: LIMIT + 5000 });
  const bigDir = makeTrappedFile({ name: 'folder', size: LIMIT + 9999, mockPath: '/tmp/folder' });

  const result = partitionDroppedComposerFiles({
    files: [exactLimitMedia, overByOne, duplicateOver, fallbackPathFile, smallPdf, noPathBlob, bigDir],
    items: [
      { kind: 'string' },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) }
    ]
  }, {
    getPathForFile: f => f.mockPath || ''
  });

  assert.deepEqual(result.normalFiles, [exactLimitMedia, bigDir]);
  assert.deepEqual(result.unresolvedOversized, [noPathBlob]);
  assert.equal(result.oversizedRefs.length, 3);
  assert.equal(result.oversizedRefs[0].uri, 'file:///tmp/over%2020mb%20%231.bin');
  assert.equal(result.oversizedRefs[0].path, '/tmp/over 20mb #1.bin');
  assert.equal(result.oversizedRefs[0].oversized, true);
  assert.equal(result.oversizedRefs[0].reason, 'oversized');
  assert.equal(result.oversizedRefs[1].uri, 'file:///c%3A/Media/fallback.mp4');
  assert.equal(result.oversizedRefs[1].path, 'C:\\Media\\fallback.mp4');
  assert.equal(result.oversizedRefs[1].oversized, true);
  assert.equal(result.oversizedRefs[2].uri, 'file:///tmp/spec.pdf');
  assert.equal(result.oversizedRefs[2].oversized, false);
  assert.equal(result.oversizedRefs[2].reason, 'non-media');

  // When canInsertDirectory is true, directories convert into directory mentions
  const dirResult = partitionDroppedComposerFiles({
    files: [bigDir],
    items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) }]
  }, {
    getPathForFile: f => f.mockPath || '',
    canInsertDirectory: true
  });
  assert.deepEqual(dirResult.normalFiles, []);
  assert.equal(dirResult.oversizedRefs.length, 1);
  assert.equal(dirResult.oversizedRefs[0].isDirectory, true);
  assert.equal(dirResult.oversizedRefs[0].kind, 'directory');
  assert.equal(dirResult.oversizedRefs[0].reason, 'directory');
  assert.equal(dirResult.oversizedRefs[0].oversized, false);

  // When canReadLocalPaths is false (cloud workspace), small non-media stays inline while > threshold converts
  const cloudResult = partitionDroppedComposerFiles({
    files: [smallPdf, overByOne]
  }, {
    getPathForFile: f => f.mockPath || '',
    canReadLocalPaths: false
  });
  assert.deepEqual(cloudResult.normalFiles, [smallPdf]);
  assert.deepEqual(cloudResult.oversizedRefs.map(r => r.name), ['over-20mb.bin']);

  assert.equal(isComposerExternalFileDrag({ types: ['Files'] }, false), true);
  assert.equal(isComposerExternalFileDrag({ types: ['Files'] }, true), false);
  assert.equal(isComposerExternalFileDrag({ types: ['text/plain'], files: [] }, false), false);
});

test('installComposerOversizedDrop leaves <= 20 MB media drops untouched and intercepts single/multiple > 20 MB drops without reading bytes', async () => {
  const env = makeMockEnv();
  const inserted = [];
  const forwarded = [];
  const notifications = [];
  const controller = new AbortController();

  installComposerOversizedDrop(env.doc, {
    enabled: () => true,
    isSupported: () => true,
    getPathForFile: f => f.mockPath || '',
    insertReferences: async (entries, target) => { inserted.push({ entries, target }); },
    forwardNormalFiles: async (files, target) => { forwarded.push({ files, target }); return { ok: true, count: files.length }; },
    text: (_zh, en) => en,
    notify: payload => notifications.push(payload),
    signal: controller.signal
  });

  // 1. Normal media files (<= 20 MB, including exact 20 MB, <= 5 count) are NOT intercepted
  const normalEv = makeDropEvent({
    target: env.composerInput,
    files: [
      makeTrappedFile({ name: 'photo.png', size: 2 * 1024 * 1024, type: 'image/png', mockPath: '/tmp/photo.png' }),
      makeTrappedFile({ name: 'exact.mp4', size: LIMIT, type: 'video/mp4', mockPath: '/tmp/exact.mp4' })
    ]
  });
  await env.fire('drop', normalEv);
  assert.equal(normalEv.preventedCount, 0);
  assert.equal(normalEv.stoppedCount, 0);
  assert.equal(inserted.length, 0);
  assert.equal(forwarded.length, 0);
  assert.equal(notifications.length, 0);

  // 2. Single oversized file (> 20 MB) with spaces, hash, Unicode
  const singleEv = makeDropEvent({
    target: env.composerInput,
    files: [
      makeTrappedFile({
        name: 'demo #1 中文.mp4',
        size: LIMIT + 1024,
        mockPath: 'C:\\Users\\Alice\\Videos\\demo #1 中文.mp4'
      })
    ]
  });
  await env.fire('drop', singleEv);
  assert.equal(singleEv.preventedCount, 1);
  assert.equal(singleEv.stoppedCount, 1);
  assert.equal(forwarded.length, 0);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].target, env.composerBox);
  assert.equal(inserted[0].entries.length, 1);
  assert.equal(
    inserted[0].entries[0].uri,
    'file:///c%3A/Users/Alice/Videos/demo%20%231%20%E4%B8%AD%E6%96%87.mp4'
  );
  assert.deepEqual(notifications.at(-1), {
    title: 'Large file inserted as reference',
    message: 'demo #1 中文.mp4',
    tag: 'agy-composer-oversized-drop'
  });
  // Native drag overlay dismissal events fired without re-triggering interception
  assert.ok(env.dispatchedOnTarget.some(e => e.type === 'dragleave'));
  assert.ok(env.dispatchedOnTarget.some(e => e.type === 'drop' && e.dataTransfer?.files?.length === 0));

  // 3. Multiple oversized files (> 20 MB) across UNC and POSIX paths
  const multiEv = makeDropEvent({
    target: env.conversationView,
    files: [
      makeTrappedFile({ name: 'dataset.parquet', size: 45 * 1024 * 1024, mockPath: '/data/team/dataset.parquet' }),
      makeTrappedFile({ name: 'raw #2.mkv', size: 120 * 1024 * 1024, mockPath: '\\\\nas\\share\\raw #2.mkv' })
    ]
  });
  await env.fire('drop', multiEv);
  assert.equal(multiEv.preventedCount, 1);
  assert.equal(inserted.length, 2);
  assert.deepEqual(
    inserted[1].entries.map(e => e.uri),
    ['file:///data/team/dataset.parquet', 'file://nas/share/raw%20%232.mkv']
  );
  assert.deepEqual(notifications.at(-1), {
    title: 'Large files inserted as references',
    message: 'dataset.parquet, raw #2.mkv',
    tag: 'agy-composer-oversized-drop'
  });

  controller.abort();
});

test('installComposerOversizedDrop handles mixed drops (media + oversized/non-media), synthetic fallback, and unresolvable paths', async () => {
  const env = makeMockEnv();
  const inserted = [];
  const forwarded = [];
  let forwardShouldSucceed = true;
  const controller = new AbortController();

  installComposerOversizedDrop(env.doc, {
    enabled: () => true,
    isSupported: () => true,
    getPathForFile: f => f.mockPath || '',
    insertReferences: async (entries, target) => { inserted.push({ entries, target }); },
    forwardNormalFiles: async (files, target) => {
      forwarded.push({ files, target });
      return forwardShouldSucceed ? { ok: true, count: files.length } : { ok: false, count: 0 };
    },
    text: (_zh, en) => en,
    signal: controller.signal
  });

  // 1. Mixed drop: 1 normal media file + 1 oversized file -> normal media forwarded, oversized inserted as ref
  const smallImg = makeTrappedFile({ name: 'chart.png', size: 512 * 1024, type: 'image/png', mockPath: '/tmp/chart.png' });
  const bigVideo = makeTrappedFile({ name: 'recording.mp4', size: 35 * 1024 * 1024, type: 'video/mp4', mockPath: '/tmp/recording.mp4' });
  const mixedEv = makeDropEvent({ target: env.composerInput, files: [smallImg, bigVideo] });
  await env.fire('drop', mixedEv);
  assert.equal(mixedEv.preventedCount, 1);
  assert.equal(mixedEv.stoppedCount, 1);
  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0].files, [smallImg]);
  assert.equal(inserted.length, 1);
  assert.deepEqual(inserted[0].entries.map(e => e.uri), ['file:///tmp/recording.mp4']);

  // 2. Unresolvable oversized file alone (no path) falls through untouched without swallowing
  const blobOnlyEv = makeDropEvent({
    target: env.composerInput,
    files: [makeTrappedFile({ name: 'blob.bin', size: 50 * 1024 * 1024 })]
  });
  await env.fire('drop', blobOnlyEv);
  assert.equal(blobOnlyEv.preventedCount, 0);
  assert.equal(blobOnlyEv.stoppedCount, 0);
  assert.equal(inserted.length, 1);
  assert.equal(forwarded.length, 1);

  // 3. Mixed drop when forwardNormalFiles returns { ok: false } -> falls back to guarded synthetic drop with only normal media files
  forwardShouldSucceed = false;
  env.dispatchedOnTarget.length = 0;
  const smallAudio = makeTrappedFile({ name: 'voice.mp3', size: 1024 * 1024, type: 'audio/mpeg', mockPath: '/tmp/voice.mp3' });
  const bigArchive = makeTrappedFile({ name: 'dump.tar.gz', size: 80 * 1024 * 1024, mockPath: '/tmp/dump.tar.gz' });
  const fallbackEv = makeDropEvent({ target: env.composerInput, files: [smallAudio, bigArchive] });
  await env.fire('drop', fallbackEv);
  assert.equal(fallbackEv.preventedCount, 1);
  const syntheticDrop = env.dispatchedOnTarget.find(e => e.type === 'drop');
  assert.ok(syntheticDrop, 'expected synthetic drop fallback for normal media files');
  assert.deepEqual(syntheticDrop.dataTransfer.files, [smallAudio]);
  assert.equal(inserted.length, 2);
  assert.deepEqual(inserted[1].entries.map(e => e.uri), ['file:///tmp/dump.tar.gz']);

  controller.abort();
});

test('composer paste converts copied files over 20 MB and non-media files to mentions while forwarding remaining media files', async () => {
  const env = makeMockEnv();
  const inserted = [];
  const batches = [];
  installComposerOversizedDrop(env.doc, {
    getPathForFile: file => file.mockPath,
    insertReferences: (entries, target) => { inserted.push({ entries, target }); },
    forwardNormalFiles: files => { batches.push(files); return { ok: true }; }
  });

  const big = makeTrappedFile({ name: '视频 #1.mp4', size: LIMIT + 1, mockPath: 'C:\\媒体\\视频 #1.mp4' });
  const other = makeTrappedFile({ name: 'archive.zip', size: LIMIT + 2, path: '/work/archive.zip' });
  const exactMedia = makeTrappedFile({ name: 'exact.png', size: LIMIT, type: 'image/png', mockPath: '/work/exact.png' });
  const screenshot = makeTrappedFile({ name: 'image.png', size: LIMIT + 10, type: 'image/png' });
  const target = env.composerInput;

  for (const files of [[exactMedia], [screenshot], []]) {
    const event = makePasteEvent({ target, files, types: files.length ? ['Files'] : ['text/plain'] });
    await env.fire('paste', event);
    assert.equal(event.defaultPrevented, false);
  }

  // A clipboard can expose only DataTransferItems. Collect all File objects before returning to the browser.
  const items = [big, screenshot, other, big, exactMedia].map(file => ({ kind: 'file', getAsFile: () => file }));
  const mixed = makePasteEvent({ target: { nodeType: 3, parentElement: target }, items, types: [] });
  const pending = env.fire('paste', mixed);
  assert.equal(mixed.defaultPrevented, true);
  items.splice(0);
  await pending;
  assert.deepEqual(batches, [[screenshot, exactMedia]]);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].target, target);
  assert.deepEqual(inserted[0].entries.map(entry => entry.uri), [
    'file:///c%3A/%E5%AA%92%E4%BD%93/%E8%A7%86%E9%A2%91%20%231.mp4', 'file:///work/archive.zip'
  ]);

  await env.fire('dragstart', {});
  const single = makePasteEvent({ target, files: [big] });
  await env.fire('paste', single);
  assert.equal(single.preventedCount, 1);
  assert.equal(single.stoppedCount, 1);
  assert.equal(inserted.length, 2);
  assert.equal(batches.length, 1);
  assert.deepEqual(env.dispatchedOnTarget, []);
  const internalDrop = makeDropEvent({ target, files: [big] });
  await env.fire('drop', internalDrop);
  assert.equal(internalDrop.defaultPrevented, false);
});

test('composer file paste stays scoped to the editable composer and can replay a filtered native paste', async () => {
  const env = makeMockEnv();
  const controller = new AbortController();
  const inserted = [];
  let available = true;
  installComposerOversizedDrop(env.doc, {
    canInsertReference: () => available,
    insertReferences: entries => { inserted.push(entries); },
    forwardNormalFiles: () => ({ ok: false, count: 0 }),
    signal: controller.signal
  });
  const big = makeTrappedFile({ name: 'big.bin', size: LIMIT + 1, path: '/tmp/big.bin' });
  const small = makeTrappedFile({ name: 'small.png', size: 10, path: '/tmp/small.png' });
  for (const target of [env.conversationView, env.landingMain, env.sidebar, env.monacoEl, env.xtermEl]) {
    const ev = makePasteEvent({ target, files: [big] });
    await env.fire('paste', ev);
    assert.equal(ev.defaultPrevented, false);
  }
  available = false;
  const unavailable = makePasteEvent({ target: env.composerInput, files: [big] });
  await env.fire('paste', unavailable);
  assert.equal(unavailable.defaultPrevented, false);
  assert.deepEqual(inserted, []);

  available = true;
  const mixed = makePasteEvent({ target: env.composerInput, files: [big, small] });
  await env.fire('paste', mixed);
  assert.equal(mixed.defaultPrevented, true);
  assert.deepEqual(env.dispatchedOnTarget.map(e => e.type), ['paste']);
  assert.deepEqual(env.dispatchedOnTarget[0].clipboardData.files, [small]);
  assert.deepEqual(inserted.map(entries => entries.map(e => e.uri)), [['file:///tmp/big.bin']]);

  controller.abort();
  assert.equal(env.docListeners.get('paste')?.length, 0);
});

test('composer file paste leaves diff comment editors alone even if they match a composer root selector', async () => {
  const env = makeMockEnv();
  const commentBox = {};
  const commentInput = {
    closest(sel) {
      if (sel.includes('[data-testid="comment-box"]')) return commentBox;
      if (sel === '[contenteditable="true"]') return commentInput;
      return sel.includes('agent-input-box') ? env.composerBox : null;
    }
  };
  const inserted = [];
  installComposerOversizedDrop(env.doc, { insertReferences: entries => inserted.push(entries) });
  const big = makeTrappedFile({ name: 'big.bin', size: LIMIT + 1, path: '/tmp/big.bin' });
  const event = makePasteEvent({ target: { nodeType: 3, parentElement: commentInput }, files: [big] });
  await env.fire('paste', event);

  assert.equal(event.preventedCount, 0);
  assert.equal(event.stoppedCount, 0);
  assert.deepEqual(inserted, []);
  assert.deepEqual(env.dispatchedOnTarget, []);
});

test('composer file paste reports forwarding failure if the editor detaches during upload', async () => {
  const env = makeMockEnv();
  const upload = Promise.withResolvers();
  const forwarded = [];
  const notifications = [];
  const big = makeTrappedFile({ name: 'big.bin', size: LIMIT + 1, path: '/tmp/big.bin' });
  const small = makeTrappedFile({ name: 'small.txt', size: 10 });
  const target = env.composerInput;
  target.isConnected = true;
  installComposerOversizedDrop(env.doc, {
    insertReferences() {},
    forwardNormalFiles(files, sourceEl) {
      forwarded.push({ files, sourceEl });
      return upload.promise;
    },
    notify: notification => notifications.push(notification)
  });

  const event = makePasteEvent({ target, files: [big, small] });
  const handled = env.fire('paste', event);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(forwarded, [{ files: [small], sourceEl: target }]);
  target.isConnected = false;
  upload.resolve({ ok: false, count: 0 });
  await handled;

  assert.deepEqual(env.dispatchedOnTarget, []);
  assert.deepEqual(notifications.filter(({ tag }) => tag.endsWith('-error')), [{
    title: 'Failed to attach file', message: 'small.txt', tag: 'agy-composer-oversized-paste-error'
  }]);
});

test('installComposerOversizedDrop isolates sidebar, non-composer areas, disabled/SSH/internal states, and cleans up on AbortSignal', async () => {
  const env = makeMockEnv();
  const inserted = [];
  const sidebarCreated = [];
  let enabled = true;
  let supported = true;
  let canInsert = true;
  const controller = new AbortController();

  // Coexistence with installSidebarFolderDrop on the exact same document
  installSidebarFolderDrop(env.doc, {
    enabled: () => true,
    isSupported: () => true,
    pinProject: () => false,
    text: (_zh, en) => en,
    getPathForFile: f => f.mockPath || '',
    createProjects: async entries => {
      sidebarCreated.push(entries);
      return { created: [], existing: [], skippedFiles: entries.length, pinned: false };
    },
    signal: controller.signal
  });

  installComposerOversizedDrop(env.doc, {
    enabled: () => enabled,
    isSupported: () => supported,
    canInsertReference: () => canInsert,
    getPathForFile: f => f.mockPath || '',
    insertReferences: async entries => { inserted.push(entries); },
    text: (_zh, en) => en,
    signal: controller.signal
  });

  const bigFile = () => makeTrappedFile({ name: 'big.bin', size: 30 * 1024 * 1024, mockPath: '/tmp/big.bin' });

  // 1. Sidebar targets (Sidebar nav, aside, coordinates inside sidebar) are NOT intercepted by composer drop
  assert.equal(isComposerSidebarTarget(env.doc, env.sidebar, {}), true);
  assert.equal(isComposerSidebarTarget(env.doc, env.sidebarAside, {}), true);
  assert.equal(isComposerSidebarTarget(env.doc, env.fixedOverlayEl, { clientX: 100, clientY: 100 }), true);
  assert.equal(findComposerDropTarget(env.doc, env.sidebar, {}), null);
  assert.equal(findComposerDropTarget(env.doc, env.sidebarAside, {}), null);

  const sidebarDrop = makeDropEvent({ target: env.sidebar, files: [bigFile()], clientX: 120, clientY: 200 });
  await env.fire('drop', sidebarDrop);
  assert.equal(inserted.length, 0);
  assert.equal(sidebarCreated.length, 1);

  const asideDrop = makeDropEvent({ target: env.sidebarAside, files: [bigFile()] });
  await env.fire('drop', asideDrop);
  assert.equal(asideDrop.preventedCount, 0);
  assert.equal(inserted.length, 0);

  // 2. Non-composer surfaces (Monaco, terminal, non-composer dialog, settings main) are NOT intercepted
  for (const excludedTarget of [env.monacoEl, env.xtermEl, env.dialogWithoutComposer, env.settingsMain]) {
    const ev = makeDropEvent({ target: excludedTarget, files: [bigFile()] });
    await env.fire('drop', ev);
    assert.equal(ev.preventedCount, 0);
  }
  assert.equal(inserted.length, 0);

  // 3. Landing page main containing composer & fixed overlay over composer coordinates ARE accepted
  const landingEv = makeDropEvent({ target: env.landingMain, files: [bigFile()] });
  await env.fire('drop', landingEv);
  assert.equal(landingEv.preventedCount, 1);
  assert.equal(inserted.length, 1);

  const overlayEv = makeDropEvent({ target: env.fixedOverlayEl, files: [bigFile()], clientX: 400, clientY: 660 });
  await env.fire('drop', overlayEv);
  assert.equal(overlayEv.preventedCount, 1);
  assert.equal(inserted.length, 2);

  // 4. Disabled -> NOT intercepted
  enabled = false;
  const disabledEv = makeDropEvent({ target: env.composerInput, files: [bigFile()] });
  await env.fire('drop', disabledEv);
  assert.equal(disabledEv.preventedCount, 0);
  enabled = true;

  // 5. Unsupported (e.g. SSH remote window) -> NOT intercepted
  supported = false;
  const sshEv = makeDropEvent({ target: env.composerInput, files: [bigFile()] });
  await env.fire('drop', sshEv);
  assert.equal(sshEv.preventedCount, 0);
  supported = true;

  // 6. canInsertReference === false (native mention hook unavailable) -> fail-open
  canInsert = false;
  const noHookEv = makeDropEvent({ target: env.composerInput, files: [bigFile()] });
  await env.fire('drop', noHookEv);
  assert.equal(noHookEv.preventedCount, 0);
  canInsert = true;

  // 7. Internal dragstart suppresses interception until dragend/blur
  await env.fire('dragstart', {});
  const internalEv = makeDropEvent({ target: env.composerInput, files: [bigFile()] });
  await env.fire('drop', internalEv);
  assert.equal(internalEv.preventedCount, 0);
  await env.fireWin('blur', {});

  // 8. AbortSignal removes all listeners cleanly
  controller.abort();
  assert.equal(env.docListeners.get('drop')?.length, 0);
  assert.equal(env.docListeners.get('dragstart')?.length, 0);
  assert.equal(env.docListeners.get('dragend')?.length, 0);
  assert.equal(env.winListeners.get('blur')?.length, 0);
});

test('native-client exposes canAttachMention and attachFilesToComposer and nativeSource bundles native-composer-drop cleanly', async () => {
  // 1. Verify native-client.js helpers work with MUa, Gy+Shd fallback, and box.attachFiles
  const attachedBatches = [];
  const fileMentions = [];
  const scopeMentions = [];
  let focused = 0;
  const editor = { focus() { focused++; } };
  const box = {
    lexicalRef: { current: editor },
    async attachFiles(files) { attachedBatches.push(files); },
    getInputCardElement: () => ({ scrollIntoView() {} })
  };
  const inputBoxEl = {
    '__reactFiber$ib': {
      tag: 10,
      memoizedProps: { value: { inputBoxRef: { current: box }, getLexicalEditor: () => editor } },
      return: null
    }
  };
  const ctx = vm.createContext({
    document: {
      activeElement: null,
      querySelector: sel => sel.includes('agent-input-box') ? inputBoxEl : null
    },
    MUa: (ed, uri) => fileMentions.push({ ed, uri }),
    Shd: (kind, uri) => ({ kind, uri }),
    Gy: (ed, item) => scopeMentions.push({ ed, item })
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), ctx);
  const adapter = ctx.__agyNativeAdapter;

  assert.equal(adapter.canAttachMention(inputBoxEl), true);
  assert.equal(adapter.canAttachDirectoryMention(inputBoxEl), true);
  assert.equal(adapter.composerAllowsLocalPaths(inputBoxEl), true);
  box.agentCanReadLocalPaths = () => false;
  assert.equal(adapter.composerAllowsLocalPaths(inputBoxEl), false);
  box.agentCanReadLocalPaths = () => true;
  assert.equal(adapter.composerAllowsLocalPaths(inputBoxEl), true);
  const f1 = { name: 'a.png', size: 100 };
  const f2 = { name: 'b.pdf', size: 200 };
  const batchRes = await adapter.attachFilesToComposer([f1, f2], inputBoxEl);
  assert.deepEqual({ ...batchRes }, { ok: true, count: 2 });
  assert.equal(attachedBatches.length, 1);
  assert.deepEqual(attachedBatches[0], [f1, f2]);

  await adapter.attachFileToComposer({
    mode: 'mention',
    kind: 'file',
    uri: 'file:///c%3A/Users/me/big%20video%20%231.mp4',
    name: 'big video #1.mp4',
    oversized: true
  }, inputBoxEl);
  assert.deepEqual(fileMentions, [{ ed: editor, uri: 'file:///c%3A/Users/me/big%20video%20%231.mp4' }]);
  assert.equal(focused, 2);

  // 2. Verify nativeSource() bundles native-composer-drop.mjs before native-ui.js with valid JS syntax (no collisions)
  const bundle = nativeSource('https://127.0.0.1:1234', []);
  assert.doesNotThrow(() => new vm.Script(bundle), 'nativeSource bundle must parse cleanly');
  const composerDropIdx = bundle.indexOf('function installComposerOversizedDrop(');
  const sidebarDropIdx = bundle.indexOf('function installSidebarFolderDrop(');
  const uiIdx = bundle.indexOf('installComposerOversizedDrop(document,');
  assert.ok(sidebarDropIdx > 0, 'native-sidebar-drop.mjs should be bundled');
  assert.ok(composerDropIdx > sidebarDropIdx, 'native-composer-drop.mjs should be bundled after sidebar drop');
  assert.ok(uiIdx > composerDropIdx, 'native-ui.js wiring should appear after native-composer-drop.mjs');

  // 3. Verify no forbidden middle dots or simplified-only glyphs after toZhTw and 9-language pack parity
  const src = readFileSync(new URL('../lib/native-composer-drop.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /[\u00b7\u2022\u2027\u30fb]/u);
  const simplifiedOnly = /[万与个为义于产仅从仓们价优会传体余侧关内写准减凑凭击划则刚创删务动区协单占却历压参发变号后听启周响唤围图圆场声处备头夹实审对导将尝尽层带帮并广库应开异强归当录径忆态总战执扩扬抢护报担拦择挂换据数断无旧时昵显暂机权条来栏树样档检汇没洁浅测浏滚满点热状独环现电监盘码确碍离积称稳筛签简类紧级线组细织终结给络绝统继续缓编缩网联脑范营补装观规视览触计订认让议记许设访证识诊试话询该详语误说请读调败账费资转轮软载较辅辑输边过运这进远违连迟适选遥邮采钟钥钮链销错键长闭问闲间阅队阶际险随隐静页顶项顺顿预频题额风馈驻验骤麦标彻]/;
  assert.equal(toZhTw(src).match(simplifiedOnly), null);

  for (const lang of SUPPORTED_LANGUAGES) {
    const pack = getLocalePack(lang);
    if (!pack) continue;
    for (const key of [
      'Large file inserted as reference',
      'Large files inserted as references',
      'Attachment limit reached; inserted as file references',
      'Failed to attach file',
      'Convert large and multiple local files to path references',
      'Enabled by default. On paste or drop into the composer, converts non-media files, media files over the size threshold, and files beyond the 5-attachment limit into path references.',
      'Large file threshold',
      'Local media files larger than this size are inserted as path references on paste or drop (default 20 MB).'
    ]) {
      const val = pack.entries[key] || pack.uiEntries[key];
      assert.ok(val?.trim(), `${lang} missing translation for ${key}`);
      assert.doesNotMatch(val, /[\u00b7\u2022\u2027\u30fb]/u, `${lang} translation for ${key} must not contain middle dots`);
    }
  }
});

test('native-ui wires installComposerOversizedDrop respecting options.enabled, SSH isolation, getPathForFile fallback, and dispose abort', async t => {
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  let capturedOpts = null;
  let installs = 0;
  const attachedMentions = [];
  const attachedBatches = [];
  const pasteListeners = [];
  const settings = { enabled: true };
  let changeSettings = null;

  const makeEl = () => ({
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    toggleAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    append() {},
    appendChild() {},
    remove() {},
    querySelector: () => null,
    querySelectorAll: () => []
  });
  const doc = {
    readyState: 'complete',
    title: 'Antigravity',
    head: makeEl(),
    body: makeEl(),
    documentElement: makeEl(),
    createElement: makeEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, listener) {
      if (type === 'paste') pasteListeners.push(listener);
    },
    removeEventListener() {}
  };
  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 },
    location: { pathname: '/c/conv-1', search: '', origin: 'https://127.0.0.1:1234' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    queueMicrotask,
    React: { createElement: () => null, useState: v => [v, () => {}], useEffect() {}, useRef: v => ({ current: v }) },
    ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
    HC() {},
    electronNative: { getPathForFile: f => f?.mockPath || '' },
    __agyInitialSettings: settings,
    __agyDefaultSettings: { enabled: true, language: 'en' },
    __agyLanguages: { en: 'English' },
    __agyNativeAdapter: {
      active: true,
      wrap: el => el,
      installPage: () => true,
      capabilities: () => ({}),
      onEditChange: () => () => {},
      onLoginSessionChange: () => () => {},
      subscribeStore: () => () => {},
      setEnabled() {},
      setContextLimit() {},
      setStageUpdates() {},
      setEfficientIO() {},
      setSidebarProjectLimit() {},
      ensureRequestHook() {},
      canAttachMention: () => true,
      canAttachDirectoryMention: () => true,
      composerAllowsLocalPaths: () => true,
      composerAttachments: () => [],
      attachFileToComposer: async (info, sourceEl) => { attachedMentions.push({ info, sourceEl }); return { ok: true }; },
      attachFilesToComposer: async (files, sourceEl) => { attachedBatches.push({ files, sourceEl }); return { ok: true, count: files.length }; }
    },
    __agyPanels: env => { changeSettings = env.change; return { Page: () => null, Sidebar: () => null, dispose() {} }; },
    __agyPowertoolsHost: raw => {
      const { id, method, settings: patch } = JSON.parse(raw);
      if (method === 'settings.set') Object.assign(settings, patch);
      queueMicrotask(() => ctx.__agyPowertoolsReceive?.(id, { ...settings }));
    },
    installComposerOversizedDrop: (_doc, opts) => { capturedOpts = opts; installs++; }
  });
  vm.runInContext(uiCode, ctx);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(installs, 1);
  assert.ok(capturedOpts);
  assert.equal(capturedOpts.enabled(), true);
  assert.equal(capturedOpts.isSupported(), true);
  assert.equal(capturedOpts.maxBytes(), 20 * 1024 * 1024);
  assert.equal(capturedOpts.maxAttachments, 5);
  assert.equal(capturedOpts.getAttachmentCount({}), 0);
  assert.equal(capturedOpts.canReadLocalPaths({}), true);
  assert.equal(capturedOpts.canInsertDirectory({}), true);
  assert.equal(capturedOpts.getPathForFile({ mockPath: 'C:\\big.mp4' }), 'C:\\big.mp4');
  assert.equal(capturedOpts.getPathForFile({ path: '/fallback/big.mp4' }), '/fallback/big.mp4');
  assert.equal(capturedOpts.canInsertReference({}), true);

  await capturedOpts.insertReferences([
    { uri: 'file:///c%3A/big.mp4', path: 'C:\\big.mp4', name: 'big.mp4', size: LIMIT + 1, oversized: true },
    { uri: 'file:///c%3A/docs', path: 'C:\\docs', name: 'docs', size: 0, isDirectory: true, kind: 'directory', oversized: false }
  ], 'composer-anchor');
  assert.equal(attachedMentions.length, 2);
  assert.equal(attachedMentions[0].info.mode, 'mention');
  assert.equal(attachedMentions[0].info.kind, 'file');
  assert.equal(attachedMentions[0].info.isDirectory, false);
  assert.equal(attachedMentions[0].info.oversized, true);
  assert.equal(attachedMentions[0].info.uri, 'file:///c%3A/big.mp4');
  assert.equal(attachedMentions[0].sourceEl, 'composer-anchor');
  assert.equal(attachedMentions[1].info.kind, 'directory');
  assert.equal(attachedMentions[1].info.isDirectory, true);
  assert.equal(attachedMentions[1].info.oversized, false);
  assert.equal(attachedMentions[1].info.uri, 'file:///c%3A/docs');

  await changeSettings({ composerFileRefMaxMB: 5 });
  assert.equal(capturedOpts.maxBytes(), 5 * 1024 * 1024);
  await changeSettings({ composerFileRef: false });
  assert.equal(capturedOpts.enabled(), false);
  await changeSettings({ composerFileRef: true, composerFileRefMaxMB: 20 });
  assert.equal(capturedOpts.enabled(), true);
  assert.equal(capturedOpts.maxBytes(), 20 * 1024 * 1024);

  await capturedOpts.forwardNormalFiles([{ name: 'small.png', size: 100 }], 'composer-anchor');
  assert.equal(attachedBatches.length, 1);
  assert.equal(attachedBatches[0].files[0].name, 'small.png');

  ctx.sshRemote = { kind: 'ssh' };
  assert.equal(capturedOpts.isSupported(), false);
  ctx.sshRemote = { kind: 'local' };
  assert.equal(capturedOpts.isSupported(), true);

  await changeSettings({ enabled: false });
  assert.equal(capturedOpts.enabled(), false);
  await changeSettings({ enabled: true });
  assert.equal(capturedOpts.enabled(), true);

  await t.test('standalone native-ui leaves paste to the host when the paste helper or mention adapter is absent', async () => {
    const { composerInput } = makeMockEnv();
    await changeSettings({ pasteCollapse: true });
    assert.equal(ctx.findComposerPasteTarget, undefined);
    assert.equal(pasteListeners.length, 1);
    const event = makePasteEvent({ target: composerInput, types: ['text/plain'] });
    event.clipboardData.getData = () => 'x'.repeat(2000);
    assert.doesNotThrow(() => pasteListeners[0](event));
    assert.equal(event.preventedCount, 0);
    assert.equal(event.stoppedCount, 0);

    const adapter = ctx.__agyNativeAdapter;
    const attach = adapter.attachFileToComposer;
    delete adapter.attachFileToComposer;
    assert.equal(capturedOpts.canInsertReference(composerInput), false);
    await assert.doesNotReject(async () => capturedOpts.insertReferences([{ uri: 'file:///tmp/big.bin' }], composerInput));
    adapter.attachFileToComposer = attach;
  });

  await t.test('mixed paste keeps every file in the original chat when its editor unmounts during an upload', async () => {
    const env = makeMockEnv();
    const upload = Promise.withResolvers();
    const attachments = [], mentions = [];
    function bindChat(element, chat) {
      const editor = { chat, focus() {} };
      const box = {
        lexicalRef: { current: editor },
        attachFiles(files) { attachments.push([chat, ...files.map(f => f.name)]); return upload.promise; }
      };
      element.__reactFiber$test = { tag: 10, memoizedProps: { value: {
        inputBoxRef: { current: box }, getLexicalEditor: () => editor
      } } };
      return element;
    }
    let current = bindChat(env.composerBox, 'A');
    const native = vm.createContext({
      document: { querySelector: () => current },
      MUa: (editor, uri) => mentions.push([editor.chat, uri])
    });
    vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), native);
    const adapter = native.__agyNativeAdapter;
    Object.assign(ctx.__agyNativeAdapter, {
      canAttachMention: adapter.canAttachMention,
      attachFileToComposer: adapter.attachFileToComposer,
      attachFilesToComposer: adapter.attachFilesToComposer
    });
    installComposerOversizedDrop(env.doc, capturedOpts);
    const event = makePasteEvent({ target: env.composerInput, files: [
      makeTrappedFile({ name: 'shot.png', size: 1200, type: 'image/png', path: '/work/shot.png' }),
      makeTrappedFile({ name: 'one.bin', size: LIMIT + 1, path: '/work/one.bin' }),
      makeTrappedFile({ name: 'two.bin', size: LIMIT + 2, path: '/work/two.bin' })
    ] });
    const handled = env.fire('paste', event);
    env.composerInput.isConnected = false;
    delete current.__reactFiber$test;
    current = bindChat({}, 'B');
    upload.resolve();
    await handled;

    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(attachments, [['A', 'shot.png']]);
    assert.deepEqual(mentions, [['A', 'file:///work/one.bin'], ['A', 'file:///work/two.bin']]);
  });

  assert.equal(capturedOpts.signal.aborted, false);
  ctx.__agyPowertools.dispose();
  assert.equal(capturedOpts.signal.aborted, true);
});

for (const [type, makeEvent] of [['drop', makeDropEvent], ['paste', makePasteEvent]]) {
  test(`composer ${type} routes non-media, oversized, and media files once and keeps replay bound to its original conversation`, async () => {
    const env = makeMockEnv();
    const upload = Promise.withResolvers();
    const target = env.composerInput;
    const sourceTarget = type === 'drop' ? env.composerBox : target;
    const smallMedia = makeTrappedFile({ name: 'photo.png', size: 100, type: 'image/png', path: '/tmp/photo.png' });
    const archive = makeTrappedFile({ name: 'data.zip', size: LIMIT + 1, path: '/tmp/data.zip' });
    const video = makeTrappedFile({ name: 'clip.mp4', size: LIMIT + 1, type: 'video/mp4', path: '/tmp/clip.mp4' });
    const pdf = makeTrappedFile({ name: 'spec.pdf', size: 500_000, type: 'application/pdf', path: '/tmp/spec.pdf' });
    const calls = [];
    let allowLocal = true;
    let conversation = 'original';
    let forwardResult = { ok: true };
    installComposerOversizedDrop(env.doc, {
      canReadLocalPaths: source => source === sourceTarget && allowLocal,
      canReplayFiles: () => { const original = conversation; return () => original === conversation; },
      forwardNormalFiles(files, source) { calls.push(['native', files.map(f => f.name), source]); return forwardResult; },
      insertReferences(entries, source) { calls.push(['reference', entries.map(f => f.name), source]); }
    });

    // Small media alone stays native
    const unhandled = makeEvent({ target, files: [smallMedia] });
    await env.fire(type, unhandled);
    assert.equal(unhandled.defaultPrevented, false);
    assert.deepEqual(calls, []);

    // Mixed: small media forwarded, non-media (small PDF + >20MB zip) and oversized video inserted as references
    const mixed = makeEvent({ target, files: [smallMedia, pdf, archive, video] });
    await env.fire(type, mixed);
    assert.equal(mixed.defaultPrevented, true);
    assert.deepEqual(calls.splice(0), [
      ['native', ['photo.png'], sourceTarget],
      ['reference', ['spec.pdf', 'data.zip', 'clip.mp4'], sourceTarget]
    ]);

    // Cloud workspace (canReadLocalPaths=false): small PDF stays native; replay stays bound to original conversation
    allowLocal = false;
    forwardResult = upload.promise;
    const dispatchedBefore = env.dispatchedOnTarget.length;
    const handled = env.fire(type, makeEvent({ target, files: [smallMedia, pdf, archive, video] }));
    assert.deepEqual(calls, [
      ['native', ['photo.png', 'spec.pdf'], sourceTarget],
      ['reference', ['data.zip', 'clip.mp4'], sourceTarget]
    ]);
    conversation = 'next';
    upload.resolve({ ok: false });
    await handled;
    assert.equal(env.dispatchedOnTarget.length, dispatchedBefore);
  });

  test(`composer ${type} converts non-media files (PDF, Office, zip, text, code, log), oversized files (including custom threshold), count-overflow media, and directories to path references`, async () => {
    const env = makeMockEnv();
    const forwarded = [];
    const referenced = [];
    const notices = [];
    let existingCount = 0;
    let maxBytes = LIMIT;
    installComposerOversizedDrop(env.doc, {
      maxBytes: () => maxBytes,
      maxAttachments: 5,
      getAttachmentCount: () => existingCount,
      canReadLocalPaths: () => true,
      canInsertDirectory: () => true,
      forwardNormalFiles(files) { forwarded.push(files.map(f => f.name)); return { ok: true }; },
      insertReferences(entries) {
        referenced.push(entries.map(e => ({ name: e.name, uri: e.uri, kind: e.kind, oversized: e.oversized, reason: e.reason })));
      },
      text: (_zh, en) => en,
      notify(payload) { notices.push(payload); }
    });

    // 1. All non-media local files (text, log, TypeScript with video/mp2t, PDF, Office, zip) convert silently when <= threshold
    const nonMediaEvent = makeEvent({
      target: env.composerInput,
      files: [
        makeTrappedFile({ name: 'test-50kb.txt', type: 'text/plain', size: 50_300, path: '/Users/alice/test-50kb.txt' }),
        makeTrappedFile({ name: 'test-1500kb.log', type: '', size: 1_560_000, path: '/Users/alice/test-1500kb.log' }),
        makeTrappedFile({ name: 'index.ts', type: 'video/mp2t', size: 12_000, path: '/Users/alice/index.ts' }),
        makeTrappedFile({ name: 'report.pdf', type: 'application/pdf', size: 2_000_000, path: '/Users/alice/report.pdf' }),
        makeTrappedFile({ name: 'deck.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 104_300, path: '/Users/alice/deck.docx' }),
        makeTrappedFile({ name: 'bundle.zip', type: 'application/zip', size: 4_000_000, path: '/Users/alice/bundle.zip' })
      ]
    });
    await env.fire(type, nonMediaEvent);
    assert.equal(nonMediaEvent.defaultPrevented, true);
    assert.deepEqual(forwarded, []);
    assert.deepEqual(referenced.splice(0), [[
      { name: 'test-50kb.txt', uri: 'file:///Users/alice/test-50kb.txt', kind: 'file', oversized: false, reason: 'non-media' },
      { name: 'test-1500kb.log', uri: 'file:///Users/alice/test-1500kb.log', kind: 'file', oversized: false, reason: 'non-media' },
      { name: 'index.ts', uri: 'file:///Users/alice/index.ts', kind: 'file', oversized: false, reason: 'non-media' },
      { name: 'report.pdf', uri: 'file:///Users/alice/report.pdf', kind: 'file', oversized: false, reason: 'non-media' },
      { name: 'deck.docx', uri: 'file:///Users/alice/deck.docx', kind: 'file', oversized: false, reason: 'non-media' },
      { name: 'bundle.zip', uri: 'file:///Users/alice/bundle.zip', kind: 'file', oversized: false, reason: 'non-media' }
    ]]);
    assert.equal(notices.length, 0);

    // 2. Oversized non-media files (> 20 MB PDF/Office/zip) convert with oversized=true and toast on both paste and drop
    const oversizedNonMedia = makeEvent({
      target: env.composerInput,
      files: [
        makeTrappedFile({ name: 'manual.pdf', type: 'application/pdf', size: 30 * 1024 * 1024, path: '/Users/alice/manual.pdf' }),
        makeTrappedFile({ name: 'backup.zip', type: 'application/zip', size: 45 * 1024 * 1024, path: '/Users/alice/backup.zip' })
      ]
    });
    await env.fire(type, oversizedNonMedia);
    assert.equal(oversizedNonMedia.defaultPrevented, true);
    assert.deepEqual(referenced.splice(0), [[
      { name: 'manual.pdf', uri: 'file:///Users/alice/manual.pdf', kind: 'file', oversized: true, reason: 'oversized' },
      { name: 'backup.zip', uri: 'file:///Users/alice/backup.zip', kind: 'file', oversized: true, reason: 'oversized' }
    ]]);
    assert.deepEqual(notices.splice(0), [{
      title: 'Large files inserted as references',
      message: 'manual.pdf, backup.zip',
      tag: `agy-composer-oversized-${type}`
    }]);

    // 3. Up to 5 media files <= threshold stay inline (not intercepted)
    const fiveMedia = Array.from({ length: 5 }, (_, idx) =>
      makeTrappedFile({ name: `img-${idx + 1}.png`, type: 'image/png', size: 500_000, path: `/Users/alice/img-${idx + 1}.png` })
    );
    const fiveEv = makeEvent({ target: env.composerInput, files: fiveMedia });
    await env.fire(type, fiveEv);
    assert.equal(fiveEv.defaultPrevented, false);
    assert.deepEqual(forwarded, []);
    assert.deepEqual(referenced, []);

    // 4. 7 media files (> 5 attachment limit) all convert to path references in order with truncated summary toast
    const sevenMedia = Array.from({ length: 7 }, (_, idx) =>
      makeTrappedFile({ name: `pic-${idx + 1}.png`, type: 'image/png', size: 500_000, path: `/Users/alice/pic-${idx + 1}.png` })
    );
    const sevenEv = makeEvent({ target: env.composerInput, files: sevenMedia });
    await env.fire(type, sevenEv);
    assert.equal(sevenEv.defaultPrevented, true);
    assert.deepEqual(forwarded, []);
    assert.deepEqual(referenced.splice(0)[0].map(e => [e.name, e.reason, e.oversized]), [
      ['pic-1.png', 'count-limit', false],
      ['pic-2.png', 'count-limit', false],
      ['pic-3.png', 'count-limit', false],
      ['pic-4.png', 'count-limit', false],
      ['pic-5.png', 'count-limit', false],
      ['pic-6.png', 'count-limit', false],
      ['pic-7.png', 'count-limit', false]
    ]);
    assert.deepEqual(notices.splice(0), [{
      title: 'Attachment limit reached; inserted as file references',
      message: 'pic-1.png, pic-2.png, pic-3.png, pic-4.png, pic-5.png, pic-6.png (+1)',
      tag: `agy-composer-count-limit-${type}`
    }]);

    // 5. Existing attachments count toward the 5-attachment limit: 4 existing + 1 fits; 4 existing + 2 converts both; 5 existing + 1 converts
    existingCount = 4;
    const fitsEv = makeEvent({ target: env.composerInput, files: [fiveMedia[0]] });
    await env.fire(type, fitsEv);
    assert.equal(fitsEv.defaultPrevented, false);

    const overflowWithExisting = makeEvent({ target: env.composerInput, files: [fiveMedia[0], fiveMedia[1]] });
    await env.fire(type, overflowWithExisting);
    assert.equal(overflowWithExisting.defaultPrevented, true);
    assert.deepEqual(referenced.splice(0)[0].map(e => [e.name, e.reason]), [
      ['img-1.png', 'count-limit'],
      ['img-2.png', 'count-limit']
    ]);
    assert.equal(notices.splice(0)[0].tag, `agy-composer-count-limit-${type}`);

    existingCount = 5;
    const fullExisting = makeEvent({ target: env.composerInput, files: [fiveMedia[0]] });
    await env.fire(type, fullExisting);
    assert.equal(fullExisting.defaultPrevented, true);
    assert.deepEqual(referenced.splice(0)[0].map(e => [e.name, e.reason]), [['img-1.png', 'count-limit']]);
    notices.splice(0);
    existingCount = 0;

    // 6. Mixed batch: non-media files do not consume media slots; 4 PDFs + 3 PNGs forwards 3 PNGs and references 4 PDFs
    const mixedFit = makeEvent({
      target: env.composerInput,
      files: [
        makeTrappedFile({ name: 'a.pdf', type: 'application/pdf', size: 100_000, path: '/Users/alice/a.pdf' }),
        makeTrappedFile({ name: 'b.pdf', type: 'application/pdf', size: 100_000, path: '/Users/alice/b.pdf' }),
        makeTrappedFile({ name: 'c.pdf', type: 'application/pdf', size: 100_000, path: '/Users/alice/c.pdf' }),
        makeTrappedFile({ name: 'd.pdf', type: 'application/pdf', size: 100_000, path: '/Users/alice/d.pdf' }),
        fiveMedia[0], fiveMedia[1], fiveMedia[2]
      ]
    });
    await env.fire(type, mixedFit);
    assert.equal(mixedFit.defaultPrevented, true);
    assert.deepEqual(forwarded.splice(0), [['img-1.png', 'img-2.png', 'img-3.png']]);
    assert.deepEqual(referenced.splice(0)[0].map(e => e.name), ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf']);
    assert.equal(notices.length, 0);

    // 7. Mixed local + non-local media exceeding limit converts local images and keeps non-local blobs forwarded
    const blob1 = makeTrappedFile({ name: 'clip-1.png', type: 'image/png', size: 100_000 });
    const blob2 = makeTrappedFile({ name: 'clip-2.png', type: 'image/png', size: 100_000 });
    const mixedBlobs = makeEvent({
      target: env.composerInput,
      files: [blob1, fiveMedia[0], fiveMedia[1], fiveMedia[2], fiveMedia[3], blob2]
    });
    await env.fire(type, mixedBlobs);
    assert.equal(mixedBlobs.defaultPrevented, true);
    assert.deepEqual(forwarded.splice(0), [['clip-1.png', 'clip-2.png']]);
    assert.deepEqual(referenced.splice(0)[0].map(e => [e.name, e.reason]), [
      ['img-1.png', 'count-limit'],
      ['img-2.png', 'count-limit'],
      ['img-3.png', 'count-limit'],
      ['img-4.png', 'count-limit']
    ]);
    notices.splice(0);

    // 8. Custom configurable threshold (5 MB) immediately converts a 6 MB image while leaving a 4 MB image inline
    maxBytes = 5 * 1024 * 1024;
    const fourMbImg = makeTrappedFile({ name: 'ok.png', type: 'image/png', size: 4 * 1024 * 1024, path: '/Users/alice/ok.png' });
    const sixMbImg = makeTrappedFile({ name: 'huge.png', type: 'image/png', size: 6 * 1024 * 1024, path: '/Users/alice/huge.png' });
    const customEv = makeEvent({ target: env.composerInput, files: [fourMbImg, sixMbImg] });
    await env.fire(type, customEv);
    assert.equal(customEv.defaultPrevented, true);
    assert.deepEqual(forwarded.splice(0), [['ok.png']]);
    assert.deepEqual(referenced.splice(0), [[
      { name: 'huge.png', uri: 'file:///Users/alice/huge.png', kind: 'file', oversized: true, reason: 'oversized' }
    ]]);
    assert.deepEqual(notices.splice(0), [{
      title: 'Large file inserted as reference',
      message: 'huge.png',
      tag: `agy-composer-oversized-${type}`
    }]);
    maxBytes = LIMIT;

    // 9. Mixed directory + image inserts directory mention and forwards image cleanly
    const dirFile = makeTrappedFile({ name: 'src', type: '', size: 0, path: '/Users/alice/src' });
    const dirEvent = makeEvent({
      target: env.composerInput,
      files: [dirFile, fiveMedia[0]],
      items: [
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) },
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) }
      ]
    });
    await env.fire(type, dirEvent);
    assert.equal(dirEvent.defaultPrevented, true);
    assert.deepEqual(forwarded.splice(0), [['img-1.png']]);
    assert.deepEqual(referenced.splice(0), [[
      { name: 'src', uri: 'file:///Users/alice/src', kind: 'directory', oversized: false, reason: 'directory' }
    ]]);
    assert.equal(notices.length, 0);
  });
}

test('folder paste and drop resolve directories via statPaths, native clipboard fallback, text/uri-list, inode/directory, and Wb schema fallback', async () => {
  // 1. parseComposerUriList keeps only file:// URIs and strips comments/duplicates
  assert.deepEqual(parseComposerUriList('# comment\nhttps://example.com/a\nfile:///Users/alice/docs\nfile:///Users/alice/docs\nfile:///Users/alice/my%20folder'), [
    { uri: 'file:///Users/alice/docs', path: 'file:///Users/alice/docs', name: 'docs' },
    { uri: 'file:///Users/alice/my%20folder', path: 'file:///Users/alice/my%20folder', name: 'my folder' }
  ]);

  // 2. Folder pasted with webkitGetAsEntry() === null upgrades via resolveLocalEntries (composer.statPaths) to directory mention
  const env = makeMockEnv();
  const referenced = [];
  const forwarded = [];
  const fallbackTexts = [];
  const statCalls = [];
  let clipboardMock = [];
  let clipboardReads = 0;

  installComposerOversizedDrop(env.doc, {
    canReadLocalPaths: () => true,
    canInsertDirectory: () => true,
    resolveLocalEntries: async paths => {
      statCalls.push(paths);
      return paths.map(p => ({
        path: p,
        uri: composerPathToFileUri(p),
        name: p.split('/').pop(),
        size: 0,
        isDirectory: p.endsWith('/docs') || p.endsWith('/lib'),
        exists: true
      }));
    },
    readClipboardFiles: async () => {
      clipboardReads++;
      return clipboardMock;
    },
    fallbackInsertText: (target, value) => fallbackTexts.push({ target, value }),
    forwardNormalFiles: files => { forwarded.push(files.map(f => f.name)); return { ok: true }; },
    insertReferences: entries => referenced.push(entries.map(e => ({ name: e.name, uri: e.uri, kind: e.kind, isDirectory: e.isDirectory, reason: e.reason })))
  });

  // 2a. Finder folder paste where clipboardData.files has a File with empty type and webkitGetAsEntry() returns null
  const pasteFolder = makePasteEvent({
    target: env.composerInput,
    files: [makeTrappedFile({ name: 'docs', type: '', size: 64, path: '/Users/alice/docs' })],
    items: [{ kind: 'file', getAsFile: () => makeTrappedFile({ name: 'docs', type: '', size: 64, path: '/Users/alice/docs' }), webkitGetAsEntry: () => null }]
  });
  await env.fire('paste', pasteFolder);
  assert.equal(pasteFolder.defaultPrevented, true);
  assert.deepEqual(statCalls.splice(0), [['/Users/alice/docs']]);
  assert.deepEqual(referenced.splice(0), [[
    { name: 'docs', uri: 'file:///Users/alice/docs', kind: 'directory', isDirectory: true, reason: 'directory' }
  ]]);

  // 2b. Finder folder paste where Chromium omits folder from clipboardData.files (files=[], types=['Files','text/plain'])
  clipboardMock = [
    { path: '/Users/alice/lib', uri: 'file:///Users/alice/lib', name: 'lib', size: 0, isDirectory: true, exists: true }
  ];
  const emptyFilesFolderPaste = makePasteEvent({
    target: env.composerInput,
    files: [],
    types: ['Files', 'text/plain']
  });
  emptyFilesFolderPaste.clipboardData.getData = mime => mime === 'text/plain' ? 'lib' : '';
  await env.fire('paste', emptyFilesFolderPaste);
  assert.equal(emptyFilesFolderPaste.defaultPrevented, true);
  assert.equal(clipboardReads, 1);
  assert.deepEqual(referenced.splice(0), [[
    { name: 'lib', uri: 'file:///Users/alice/lib', kind: 'directory', isDirectory: true, reason: 'directory' }
  ]]);

  // 2c. Finder folder paste where Chromium exposes only a pathless folder icon PNG + folder name text
  const iconPng = makeTrappedFile({ name: 'image.png', type: 'image/png', size: 4096 });
  const iconOnlyFolderPaste = makePasteEvent({
    target: env.composerInput,
    files: [iconPng],
    types: ['Files', 'text/plain']
  });
  iconOnlyFolderPaste.clipboardData.getData = mime => mime === 'text/plain' ? 'lib' : '';
  await env.fire('paste', iconOnlyFolderPaste);
  assert.equal(iconOnlyFolderPaste.defaultPrevented, true);
  assert.equal(clipboardReads, 2);
  assert.deepEqual(forwarded, []);
  assert.deepEqual(referenced.splice(0), [[
    { name: 'lib', uri: 'file:///Users/alice/lib', kind: 'directory', isDirectory: true, reason: 'directory' }
  ]]);

  // 2d. Real screenshot (pathless image.png with EMPTY plainText) MUST NOT probe OS clipboard
  const screenshotPaste = makePasteEvent({
    target: env.composerInput,
    files: [iconPng],
    types: ['Files']
  });
  screenshotPaste.clipboardData.getData = () => '';
  await env.fire('paste', screenshotPaste);
  assert.equal(screenshotPaste.defaultPrevented, false);
  assert.equal(clipboardReads, 2);

  // 2e. Mixed Finder copy (folder + image) where Chromium dropped the folder from clipboardData.files while plainText lists both
  const localShot = makeTrappedFile({ name: 'shot.png', type: 'image/png', size: 200_000, path: '/Users/alice/shot.png' });
  clipboardMock = [
    { path: '/Users/alice/lib', uri: 'file:///Users/alice/lib', name: 'lib', size: 0, isDirectory: true, exists: true },
    { path: '/Users/alice/shot.png', uri: 'file:///Users/alice/shot.png', name: 'shot.png', size: 200_000, isDirectory: false, exists: true }
  ];
  const partialMixedPaste = makePasteEvent({
    target: env.composerInput,
    files: [localShot],
    types: ['Files', 'text/plain']
  });
  partialMixedPaste.clipboardData.getData = mime => mime === 'text/plain' ? 'lib\nshot.png' : '';
  await env.fire('paste', partialMixedPaste);
  assert.equal(partialMixedPaste.defaultPrevented, true);
  assert.equal(clipboardReads, 3);
  assert.deepEqual(forwarded.splice(0), [['shot.png']]);
  assert.deepEqual(referenced.splice(0), [[
    { name: 'lib', uri: 'file:///Users/alice/lib', kind: 'directory', isDirectory: true, reason: 'directory' }
  ]]);

  // 2f. When OS clipboard fallback finds 0 files, replay original plainText or files safely
  clipboardMock = [];
  const falseAlarmText = makePasteEvent({
    target: env.composerInput,
    files: [],
    types: ['Files', 'text/plain']
  });
  falseAlarmText.clipboardData.getData = mime => mime === 'text/plain' ? 'kept text' : '';
  await env.fire('paste', falseAlarmText);
  assert.equal(falseAlarmText.defaultPrevented, true);
  assert.deepEqual(fallbackTexts.splice(0), [{ target: env.composerInput, value: 'kept text' }]);

  const falseAlarmImg = makePasteEvent({
    target: env.composerInput,
    files: [iconPng],
    types: ['Files', 'text/plain']
  });
  falseAlarmImg.clipboardData.getData = mime => mime === 'text/plain' ? 'alt text' : '';
  await env.fire('paste', falseAlarmImg);
  assert.equal(falseAlarmImg.defaultPrevented, true);
  assert.deepEqual(forwarded.splice(0), [['image.png']]);

  // 2g. Drop with text/uri-list folder (files empty) resolves via statPaths into directory mention
  const uriListDrop = makeDropEvent({
    target: env.composerInput,
    files: [],
    types: ['Files', 'text/uri-list']
  });
  uriListDrop.dataTransfer.getData = mime => mime === 'text/uri-list' ? 'file:///Users/alice/docs\n' : '';
  await env.fire('drop', uriListDrop);
  assert.equal(uriListDrop.defaultPrevented, true);
  assert.deepEqual(referenced.splice(0), [[
    { name: 'docs', uri: 'file:///Users/alice/docs', kind: 'directory', isDirectory: true, reason: 'directory' }
  ]]);

  // 2h. inode/directory MIME is synchronously detected as directory without waiting on statPaths
  const inodeDir = makeTrappedFile({ name: 'folder', type: 'inode/directory', size: 4096, path: '/Users/alice/folder' });
  const inodePaste = makePasteEvent({ target: env.composerInput, files: [inodeDir] });
  await env.fire('paste', inodePaste);
  assert.equal(inodePaste.defaultPrevented, true);
  assert.deepEqual(referenced.splice(0), [[
    { name: 'folder', uri: 'file:///Users/alice/folder', kind: 'directory', isDirectory: true, reason: 'directory' }
  ]]);

  // 3. partitionResolvedComposerEntries handles count-limit + directories cleanly
  const resolvedMix = partitionResolvedComposerEntries([
    { path: '/Users/alice/dirA', isDirectory: true },
    { path: '/Users/alice/a.png', size: 500, isDirectory: false }
  ], { canInsertDirectory: true });
  assert.deepEqual(resolvedMix.oversizedRefs.map(r => [r.name, r.kind]), [['dirA', 'directory'], ['a.png', 'file']]);

  // 4. native-client supports directory mentions via Wb(I.ContextScopeItemSchema) even when optional Shd is absent
  const scopeMentions = [];
  const editor = { focus() {} };
  const inputBoxEl = {
    '__reactFiber$ib': {
      tag: 10,
      memoizedProps: { value: { inputBoxRef: { current: { lexicalRef: { current: editor } } }, getLexicalEditor: () => editor } },
      return: null
    }
  };
  const fallbackCtx = vm.createContext({
    document: { activeElement: null, querySelector: () => inputBoxEl },
    Gy: (ed, item) => scopeMentions.push({ ed, item }),
    I: { ContextScopeItemSchema: { typeName: 'ContextScopeItem' } },
    Wb: (schema, value) => ({ schema, value })
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), fallbackCtx);
  assert.equal(fallbackCtx.__agyNativeAdapter.canAttachDirectoryMention(inputBoxEl), true);
  await fallbackCtx.__agyNativeAdapter.attachFileToComposer({
    mode: 'mention',
    kind: 'directory',
    isDirectory: true,
    uri: 'file:///Users/alice/docs',
    name: 'docs'
  }, inputBoxEl);
  assert.equal(scopeMentions.length, 1);
  assert.equal(scopeMentions[0].ed, editor);
  assert.deepEqual(JSON.parse(JSON.stringify(scopeMentions[0].item)), {
    schema: { typeName: 'ContextScopeItem' },
    value: { scopeItem: { case: 'directory', value: { absoluteUri: 'file:///Users/alice/docs' } } }
  });
});
