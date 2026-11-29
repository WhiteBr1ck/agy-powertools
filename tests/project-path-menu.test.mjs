import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fileUriToDisplayPath,
  extractProjectFolderPath,
  installProjectPathMenu
} from '../lib/native-project-path-menu.mjs';

test('fileUriToDisplayPath formats macOS/Linux, Windows, UNC, and SSH URIs accurately', () => {
  assert.equal(fileUriToDisplayPath('file:///Users/alice/my%20repo', { platform: 'darwin' }), '/Users/alice/my repo');
  assert.equal(fileUriToDisplayPath('file:///Users/alice/%E9%A1%B9%E7%9B%AE', { platform: 'darwin' }), '/Users/alice/项目');
  assert.equal(fileUriToDisplayPath('file:///c%3A/Users/alice/repo', { platform: 'win32' }), 'C:\\Users\\alice\\repo');
  assert.equal(fileUriToDisplayPath('file:///c%3A/Users/alice/repo', { platform: 'win32', isRemoteSsh: true }), 'C:/Users/alice/repo');
  assert.equal(fileUriToDisplayPath('file://fileserver/share/app', { platform: 'win32' }), '\\\\fileserver\\share\\app');
  assert.equal(fileUriToDisplayPath('/home/dev/project', { platform: 'linux' }), '/home/dev/project');
});

test('extractProjectFolderPath reads gitFolder, folderUri, and fallback fields', () => {
  const gitProj = {
    project: {
      id: 'p-1',
      name: 'ydlims-xmhy',
      projectResources: {
        resources: [
          { type: { case: 'gitFolder', value: { folderUri: 'file:///Users/dev/ydlims-xmhy', defaultBranch: 'main' } } }
        ]
      }
    }
  };
  assert.deepEqual(extractProjectFolderPath(gitProj, { platform: 'darwin' }), {
    uri: 'file:///Users/dev/ydlims-xmhy',
    path: '/Users/dev/ydlims-xmhy'
  });

  const plainProj = {
    project: {
      id: 'p-2',
      name: 'docs',
      projectResources: {
        resources: [{ type: { case: 'folderUri', value: 'file:///Users/dev/docs%20folder' } }]
      }
    }
  };
  assert.equal(extractProjectFolderPath(plainProj, { platform: 'darwin' })?.path, '/Users/dev/docs folder');
  assert.equal(extractProjectFolderPath({ project: { id: 'p-empty', name: 'Scratch' } }), null);
});

class FakeNode {
  constructor(tag = 'div', text = '') {
    this.nodeType = tag === '#text' ? 3 : 1;
    this.tagName = tag.toUpperCase();
    this.nodeValue = tag === '#text' ? text : null;
    this.attrs = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.className = '';
  }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
  }
  get textContent() {
    if (this.nodeType === 3) return this.nodeValue || '';
    return this.children.map(c => c.textContent).join('');
  }
  set textContent(val) {
    this.children = [new FakeNode('#text', String(val))];
    this.children[0].parentNode = this;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  insertBefore(newChild, refChild) {
    newChild.parentNode = this;
    const idx = refChild ? this.children.indexOf(refChild) : -1;
    if (idx >= 0) this.children.splice(idx, 0, newChild);
    else this.children.push(newChild);
    return newChild;
  }
  insertAdjacentElement(pos, el) {
    if (pos === 'afterend' && this.parentNode) {
      this.parentNode.insertBefore(el, this.nextSibling);
    }
    return el;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    const fns = this.listeners.get(event.type) || [];
    for (const fn of fns) fn(event);
    return true;
  }
  matches(selector) {
    return selector.split(',').map(s => s.trim()).some(part => {
      if (part === 'button') return this.tagName === 'BUTTON';
      if (part === 'svg') return this.tagName === 'SVG';
      if (part.startsWith('.')) return this.className.split(/\s+/).includes(part.slice(1));
      const attrMatch = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(part);
      if (attrMatch) {
        const [, attr, val] = attrMatch;
        if (!this.attrs.has(attr)) return false;
        return val === undefined ? true : this.attrs.get(attr) === val;
      }
      return false;
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.nodeType === 1 && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = node => {
      for (const child of node.children) {
        if (child.nodeType === 1) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  cloneNode(deep = false) {
    const copy = new FakeNode(this.nodeType === 3 ? '#text' : this.tagName.toLowerCase(), this.nodeValue || '');
    copy.className = this.className;
    for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v);
    if (deep) {
      for (const child of this.children) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }
}

test('installProjectPathMenu injects Copy Project Path into project menu, copies folder path, and ignores non-project menus', async () => {
  const docListeners = new Map();
  const body = new FakeNode('body');
  const doc = {
    body,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of docListeners.get(event.type) || []) fn(event);
      return true;
    },
    querySelectorAll: sel => body.querySelectorAll(sel),
    createElementNS: (_ns, tag) => new FakeNode(tag)
  };

  // Sidebar project header + ⋮ trigger
  const headerContainer = new FakeNode('div');
  headerContainer.setAttribute('data-testid', 'project-header-container');
  const headerBtn = new FakeNode('button');
  headerBtn.setAttribute('data-testid', 'project-header');
  headerBtn.setAttribute('data-project-label', 'ydlims-xmhy');
  const moreBtn = new FakeNode('button');
  headerContainer.appendChild(headerBtn);
  headerContainer.appendChild(moreBtn);
  body.appendChild(headerContainer);

  const copied = [];
  const notices = [];
  const controller = new AbortController();
  const handle = installProjectPathMenu(doc, {
    enabled: () => true,
    getProjects: () => [
      {
        project: {
          id: 'proj-42',
          name: 'ydlims-xmhy',
          projectResources: {
            resources: [{ type: { case: 'gitFolder', value: { folderUri: 'file:///Users/dev/ydlims-xmhy' } } }]
          }
        }
      }
    ],
    fiberOf: el => (el === moreBtn ? { memoizedProps: { projectId: 'proj-42' }, return: null } : null),
    platform: 'darwin',
    text: zh => zh,
    copyText: async value => { copied.push(value); },
    notify: payload => { notices.push(payload); },
    signal: controller.signal
  });

  // Simulate user clicking ⋮ on project header
  doc.dispatchEvent({ type: 'pointerdown', target: moreBtn });

  // Build simulated project dropdown menu
  const menu = new FakeNode('div');
  menu.setAttribute('role', 'menu');
  const makeItem = label => {
    const item = new FakeNode('button');
    item.setAttribute('role', 'menuitem');
    const icon = new FakeNode('span');
    icon.className = 'google-symbols';
    icon.textContent = 'content_copy';
    const textSpan = new FakeNode('span');
    textSpan.textContent = label;
    item.appendChild(icon);
    item.appendChild(textSpan);
    return item;
  };
  menu.appendChild(makeItem('复制项目名称'));
  menu.appendChild(makeItem('项目设置'));
  menu.appendChild(makeItem('在访达中显示'));
  menu.appendChild(makeItem('删除项目'));
  body.appendChild(menu);

  handle.scanRoot(menu);
  handle.scanRoot(menu); // Idempotency check

  const injectedAll = menu.querySelectorAll('[data-testid="agy-copy-project-path-item"]');
  assert.equal(injectedAll.length, 1);
  assert.equal(menu.children[1], injectedAll[0]); // Inserted right after 复制项目名称
  assert.equal(injectedAll[0].children[1].textContent, '复制项目路径');
  assert.equal(injectedAll[0].children[0].textContent, 'link');

  // Non-project menu should not be touched
  const convoMenu = new FakeNode('div');
  convoMenu.setAttribute('role', 'menu');
  convoMenu.appendChild(makeItem('重命名'));
  convoMenu.appendChild(makeItem('归档'));
  body.appendChild(convoMenu);
  handle.scanRoot(convoMenu);
  assert.equal(convoMenu.querySelectorAll('[data-testid="agy-copy-project-path-item"]').length, 0);

  // Hover toggles data-highlighted on injected item and clears sibling highlight
  menu.children[0].setAttribute('data-highlighted', '');
  injectedAll[0].dispatchEvent({ type: 'mouseenter' });
  assert.equal(injectedAll[0].hasAttribute('data-highlighted'), true);
  assert.equal(menu.children[0].hasAttribute('data-highlighted'), false);
  injectedAll[0].dispatchEvent({ type: 'mouseleave' });
  assert.equal(injectedAll[0].hasAttribute('data-highlighted'), false);

  // Clicking injected item copies path silently without showing a toast notification
  injectedAll[0].dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(copied, ['/Users/dev/ydlims-xmhy']);
  assert.equal(notices.length, 0);

  // Also verify SVG-based native menu item gets a clean visible inline SVG icon (not hidden by stroke-none)
  const svgMenu = new FakeNode('div');
  svgMenu.setAttribute('role', 'menu');
  const makeSvgItem = label => {
    const item = new FakeNode('button');
    item.setAttribute('role', 'menuitem');
    const svg = new FakeNode('svg');
    svg.className = 'stroke-none fill-current';
    const textSpan = new FakeNode('span');
    textSpan.textContent = label;
    item.appendChild(svg);
    item.appendChild(textSpan);
    return item;
  };
  svgMenu.appendChild(makeSvgItem('Copy Project Name'));
  svgMenu.appendChild(makeSvgItem('Project Settings'));
  body.appendChild(svgMenu);
  handle.scanRoot(svgMenu);
  const svgInjected = svgMenu.querySelector('[data-testid="agy-copy-project-path-item"]');
  assert.ok(svgInjected);
  const freshSvg = svgInjected.querySelector('svg');
  assert.ok(freshSvg);
  assert.equal(freshSvg.className, '');
  assert.ok(freshSvg.getAttribute('style').includes('stroke:currentColor'));

  controller.abort();
  assert.equal(menu.querySelectorAll('[data-testid="agy-copy-project-path-item"]').length, 0);
});
