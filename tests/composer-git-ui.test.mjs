import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { resolveCurrentAccount } from '../lib/account-helpers.mjs';

const source = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

function flattenTree(node, out = []) {
  if (node == null || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) flattenTree(item, out);
    return out;
  }
  if (typeof node === 'object') {
    out.push(node);
    if (Array.isArray(node.children)) flattenTree(node.children, out);
  }
  return out;
}

function collectTestIds(node) {
  return flattenTree(node)
    .filter(item => item && typeof item === 'object' && item.props?.['data-testid'])
    .map(item => item.props['data-testid']);
}

function collectText(node) {
  return flattenTree(node).filter(item => typeof item === 'string').join(' ');
}

function createComposerHarness(initialSettings = {}) {
  const callbacks = new Map();
  const attrs = new Set();
  const makeEl = (tag = 'div') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      dataset: {},
      className: '',
      childNodes: [],
      parentElement: null,
      nextSibling: null,
      isConnected: false,
      append(...children) {
        for (const c of children) this.insertBefore(c, null);
      },
      insertBefore(child, before) {
        if (child.parentElement && Array.isArray(child.parentElement.childNodes)) {
          const prevIdx = child.parentElement.childNodes.indexOf(child);
          if (prevIdx !== -1) child.parentElement.childNodes.splice(prevIdx, 1);
        }
        const idx = before ? this.childNodes.indexOf(before) : -1;
        if (idx === -1) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
        child.parentElement = this;
        for (let i = 0; i < this.childNodes.length; i++) {
          this.childNodes[i].nextSibling = this.childNodes[i + 1] || null;
        }
        const connected = this.isConnected || this.tagName === 'HEAD' || this.tagName === 'BODY';
        const propagate = (node, val) => {
          node.isConnected = val;
          if (Array.isArray(node.childNodes)) for (const c of node.childNodes) propagate(c, val);
        };
        propagate(child, connected);
      },
      remove() {
        if (this.parentElement && Array.isArray(this.parentElement.childNodes)) {
          const idx = this.parentElement.childNodes.indexOf(this);
          if (idx !== -1) this.parentElement.childNodes.splice(idx, 1);
          for (let i = 0; i < this.parentElement.childNodes.length; i++) {
            this.parentElement.childNodes[i].nextSibling = this.parentElement.childNodes[i + 1] || null;
          }
        }
        this.parentElement = null;
        this.nextSibling = null;
        this.isConnected = false;
      },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      closest() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
    return el;
  };

  const head = makeEl('head'); head.isConnected = true;
  const body = makeEl('body'); body.isConnected = true;
  const renderedByKind = new Map();
  const unmountedMounts = [];
  const stateByConv = new Map();
  let stored = { enabled: true, composerGitBadge: true, language: 'en', ...initialSettings };
  let panelsEnv = null;

  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    head,
    body,
    documentElement: {
      toggleAttribute(name, force) { if (force === undefined ? !attrs.has(name) : force) attrs.add(name); else attrs.delete(name); },
      removeAttribute(name) { attrs.delete(name); },
      hasAttribute(name) { return attrs.has(name); }
    },
    createElement: tag => makeEl(tag),
    addEventListener(event, cb) {
      if (!callbacks.has(event)) callbacks.set(event, []);
      callbacks.get(event).push(cb);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    Fragment: Symbol('Fragment')
  };

  const context = vm.createContext({
    document,
    location: { pathname: '/c/conv-main' },
    AbortController,
    React,
    ReactDOM: {
      createRoot(mount) {
        return {
          render(tree) {
            const kind = mount.dataset?.agyPowertoolsRoot || '';
            const list = renderedByKind.get(kind) || [];
            const resolved = typeof tree.type === 'function' ? tree.type(tree.props || {}) : tree;
            const entry = { mount, tree, resolved };
            const existingIdx = list.findIndex(item => item.mount === mount);
            if (existingIdx >= 0) list[existingIdx] = entry;
            else list.push(entry);
            renderedByKind.set(kind, list);
          },
          unmount() {
            unmountedMounts.push(mount);
          }
        };
      }
    },
    getComputedStyle: () => ({ display: 'flex' }),
    HC: ({ children: _c, ...props }) => ({ type: 'HC', props }),
    IC: ({ children: _c, ...props }) => ({ type: 'IC', props }),
    JC: ({ children: _c, ...props }) => ({ type: 'JC', props }),
    Uy: ({ children: _c, ...props }) => ({ type: 'Uy', props }),
    Sy: ({ children: _c, ...props }) => ({ type: 'Sy', props }),
    __agyNativeAdapter: {
      wrap: el => el,
      composerCascadeId: el => el?.cid || ''
    },
    __agyPanels: env => { panelsEnv = env; return null; },
    __agyAccounts: { resolveCurrentAccount },
    __agyInitialSettings: stored,
    __agyPowertoolsHost: raw => {
      const req = JSON.parse(raw);
      if (req.method === 'settings.get') {
        queueMicrotask(() => context.__agyPowertoolsReceive(req.id, stored));
        return;
      }
      if (req.method === 'settings.set') {
        stored = { ...stored, ...req.settings };
        queueMicrotask(() => context.__agyPowertoolsReceive(req.id, stored));
        return;
      }
      if (req.method === 'state') {
        const base = stateByConv.get(req.conversationId) || { conversationId: req.conversationId, contextWindow: {}, telemetry: {}, turns: [], requests: [] };
        const reply = { ...base, settings: stored };
        queueMicrotask(() => context.__agyPowertoolsReceive(req.id, reply));
        return;
      }
      queueMicrotask(() => context.__agyPowertoolsReceive(req.id, {}));
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: (fn, ms) => (ms >= 10000 ? 1 : setTimeout(fn, ms)),
    clearTimeout
  });

  const makeCard = (cid, { sideQuestion = false } = {}) => {
    const card = makeEl('div');
    card.cid = cid;
    card.isConnected = true;
    const editorWrap = makeEl('div');
    card.append(editorWrap);
    const footerParent = makeEl('div');
    const model = makeEl('button');
    model.cid = cid;
    model.isConnected = true;
    model.textContent = 'Gemini 4 Neon';
    footerParent.append(model);
    card.append(footerParent);
    card.closest = sel => {
      if (sideQuestion && sel === '[data-testid="side-question-tab-conversation"]') return {};
      return null;
    };
    model.closest = sel => {
      if (sel === '.surface-composer-card') return card;
      if (sideQuestion && sel === '[data-testid="side-question-tab-conversation"]') return {};
      return null;
    };
    return { card, model, editorWrap };
  };

  return { context, document, renderedByKind, unmountedMounts, stateByConv, makeCard, callbacks, getPanelsEnv: () => panelsEnv, setStored: next => { stored = { ...stored, ...next }; } };
}

test('ComposerGitBar mounts above native card content for main and split-pane composers, excludes side-question, and updates on branch change', async () => {
  const h = createComposerHarness();
  const main = h.makeCard('conv-main');
  const split = h.makeCard('conv-split');
  const btw = h.makeCard('conv-btw', { sideQuestion: true });

  h.stateByConv.set('conv-main', {
    conversationId: 'conv-main',
    contextWindow: {},
    telemetry: {},
    turns: [],
    requests: [],
    workspace: {
      name: 'composer-worktree-branch',
      path: 'C:/wt/composer-worktree-branch',
      gitSig: 'sig-1',
      git: {
        available: true,
        missing: false,
        isWorktree: true,
        worktreeName: 'composer-worktree-branch',
        repoName: 'agy-powertools',
        folderName: 'composer-worktree-branch',
        branch: 'feat/composer-worktree-branch',
        recordedBranch: 'feat/composer-worktree-branch',
        detached: false,
        headSha: '',
        operation: '',
        path: 'C:/wt/composer-worktree-branch'
      },
      folders: [{ name: 'composer-worktree-branch', path: 'C:/wt/composer-worktree-branch' }]
    }
  });

  h.stateByConv.set('conv-split', {
    conversationId: 'conv-split',
    contextWindow: {},
    telemetry: {},
    turns: [],
    requests: [],
    workspace: {
      name: 'agy-powertools',
      path: 'F:/gh-fork/agy-powertools',
      gitSig: 'sig-split-1',
      git: {
        available: true,
        missing: false,
        isWorktree: false,
        worktreeName: '',
        repoName: 'agy-powertools',
        folderName: 'agy-powertools',
        branch: 'main',
        recordedBranch: 'main',
        detached: false,
        headSha: '',
        operation: '',
        path: 'F:/gh-fork/agy-powertools'
      },
      folders: [{ name: 'agy-powertools', path: 'F:/gh-fork/agy-powertools' }]
    }
  });

  h.stateByConv.set('conv-btw', {
    conversationId: 'conv-btw',
    contextWindow: {},
    telemetry: {},
    turns: [],
    requests: [],
    workspace: {
      gitSig: 'sig-btw',
      git: { available: true, isWorktree: true, worktreeName: 'wt', branch: 'b', path: 'C:/wt' }
    }
  });

  h.document.querySelectorAll = sel => sel === '[data-testid="model-selector-trigger"]' ? [main.model, split.model, btw.model] : [];

  vm.runInContext(source, h.context);
  await new Promise(r => setTimeout(r, 40));

  const gitEntries = h.renderedByKind.get('composer-git') || [];
  assert.equal(gitEntries.length, 2, 'only main and split composers mount composer-git (side-question excluded)');

  const mainEntry = gitEntries.find(e => e.mount.parentElement === main.card);
  const splitEntry = gitEntries.find(e => e.mount.parentElement === split.card);
  assert.ok(mainEntry && splitEntry);

  // Inserted as first child before editorWrap in both cards
  assert.equal(main.card.childNodes[0], mainEntry.mount);
  assert.equal(main.card.childNodes[1], main.editorWrap);
  assert.equal(split.card.childNodes[0], splitEntry.mount);

  const mainText = collectText(mainEntry.resolved);
  assert.ok(mainText.includes('composer-worktree-branch'));
  assert.ok(mainText.includes('feat/composer-worktree-branch'));
  assert.ok(collectTestIds(mainEntry.resolved).includes('agy-composer-git-bar'));

  const splitText = collectText(splitEntry.resolved);
  assert.ok(splitText.includes('agy-powertools'));
  assert.ok(splitText.includes('main'));

  // Same worktree & branch name always renders both segments with divider and title tooltips
  h.stateByConv.set('conv-main', {
    ...h.stateByConv.get('conv-main'),
    workspace: {
      ...h.stateByConv.get('conv-main').workspace,
      gitSig: 'sig-2',
      git: {
        ...h.stateByConv.get('conv-main').workspace.git,
        branch: 'composer-worktree-branch',
        operation: 'rebase'
      }
    }
  });
  h.callbacks.get('visibilitychange')?.forEach(fn => fn());
  await new Promise(r => setTimeout(r, 220));

  const updatedMain = (h.renderedByKind.get('composer-git') || []).find(e => e.mount.parentElement === main.card);
  const updatedText = collectText(updatedMain.resolved);
  assert.equal(updatedText.split('composer-worktree-branch').length - 1, 2);
  const updatedNodes = flattenTree(updatedMain.resolved).filter(n => n && typeof n === 'object');
  assert.ok(updatedNodes.some(n => n.props?.className === 'agy-composer-git-sep'));
  const nameNodes = updatedNodes.filter(n => n.props?.className === 'agy-composer-git-name');
  assert.equal(nameNodes.length, 2);
  assert.ok(nameNodes.every(n => n.props?.title === 'composer-worktree-branch'));
  assert.ok(updatedText.includes('rebase'));

  // Disabling setting unmounts composer-git bars
  h.setStored({ composerGitBadge: false });
  h.callbacks.get('visibilitychange')?.forEach(fn => fn());
  await new Promise(r => setTimeout(r, 220));
  assert.ok(h.unmountedMounts.includes(mainEntry.mount));

  h.context.__agyPowertools.dispose();
});

test('ComposerGitBar defaults to disabled, mounts when enabled, and unmounts when disabled', async () => {
  const h = createComposerHarness({ composerGitBadge: false });
  const main = h.makeCard('conv-main');

  const fullWorkspace = {
    name: 'composer-worktree-branch',
    path: 'C:/wt/composer-worktree-branch',
    gitSig: 'sig-toggle-1',
    git: {
      available: true,
      missing: false,
      isWorktree: true,
      worktreeName: 'composer-worktree-branch',
      repoName: 'agy-powertools',
      folderName: 'composer-worktree-branch',
      branch: 'feat/composer-worktree-branch',
      recordedBranch: 'feat/composer-worktree-branch',
      detached: false,
      headSha: '',
      operation: '',
      path: 'C:/wt/composer-worktree-branch'
    },
    folders: [{ name: 'composer-worktree-branch', path: 'C:/wt/composer-worktree-branch' }]
  };
  h.stateByConv.set('conv-main', {
    conversationId: 'conv-main',
    contextWindow: {},
    telemetry: {},
    turns: [],
    requests: [],
    workspace: { name: fullWorkspace.name, path: fullWorkspace.path }
  });

  h.document.querySelectorAll = sel => sel === '[data-testid="model-selector-trigger"]' ? [main.model] : [];

  vm.runInContext(source, h.context);
  await new Promise(r => setTimeout(r, 40));

  assert.equal((h.renderedByKind.get('composer-git') || []).length, 0);

  h.stateByConv.set('conv-main', {
    ...h.stateByConv.get('conv-main'),
    workspace: fullWorkspace
  });
  await h.getPanelsEnv().change({ composerGitBadge: true });
  await new Promise(r => setTimeout(r, 40));

  const mounted = h.renderedByKind.get('composer-git') || [];
  assert.equal(mounted.length, 1);
  assert.ok(collectTestIds(mounted[0].resolved).includes('agy-composer-git-bar'));

  await h.getPanelsEnv().change({ composerGitBadge: false });
  await new Promise(r => setTimeout(r, 40));
  assert.ok(h.unmountedMounts.includes(mounted[0].mount));

  h.context.__agyPowertools.dispose();
});
