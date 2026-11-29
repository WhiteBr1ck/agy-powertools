// Injects a native-styled "Copy Project Path" action into Antigravity's sidebar project (⋮) menu.

const PPM_COPY_NAME_LABELS = new Set([
  'copy project name',
  '复制项目名称',
  '複製專案名稱',
  'プロジェクト名をコピー',
  '프로젝트 이름 복사',
  'copier le nom du projet',
  'projektname kopieren',
  'projektnamen kopieren',
  'copiar nombre del proyecto',
  'copiar nome do projeto',
  'копировать название проекта',
  'sao chép tên dự án',
  'proje adını kopyala'
]);

const PPM_SIBLING_LABELS = new Set([
  'project settings',
  '项目设置',
  '專案設定',
  'プロジェクト設定',
  '프로젝트 설정',
  'paramètres du projet',
  'projekteinstellungen',
  'configuración del proyecto',
  'configurações do projeto',
  'настройки проекта',
  'cài đặt dự án',
  'proje ayarları',
  'reveal in finder',
  '在访达中显示',
  '在 finder 中顯示',
  'finder で表示',
  'finder에서 보기',
  'afficher dans le finder',
  'im finder anzeigen',
  'mostrar en finder',
  'mostrar no finder',
  'показать в finder',
  'hiển thị trong finder',
  "finder'da göster",
  'show in file explorer',
  '在文件资源管理器中显示',
  'エクスプローラーで表示',
  '파일 탐색기에서 표시',
  'afficher dans l’explorateur',
  'im datei-explorer anzeigen',
  'mostrar en el explorador de archivos',
  'mostrar no explorador de arquivos',
  'показать в проводнике',
  'hiển thị trong file explorer',
  "dosya gezgini'nde göster",
  'show in file manager',
  '在文件管理器中显示',
  'delete project',
  '删除项目',
  '刪除專案',
  'プロジェクトを削除',
  '프로젝트 삭제',
  'supprimer le projet',
  'projekt löschen',
  'eliminar proyecto',
  'excluir projeto',
  'удалить проект',
  'xóa dự án',
  'projeyi sil'
]);

function ppmDecodeSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function fileUriToDisplayPath(rawUri, { platform = '', isRemoteSsh = false } = {}) {
  const input = String(rawUri || '').trim();
  if (!input) return '';
  const clean = input.split('#')[0].split('?')[0];
  if (!/^file:\/\//i.test(clean)) {
    return clean;
  }
  try {
    const parsed = new URL(clean);
    let host = (parsed.hostname || '').trim();
    if (host.toLowerCase() === 'localhost') host = '';
    const decoded = ppmDecodeSafe(parsed.pathname || '/');
    const winDriveMatch = /^\/([A-Za-z]):(\/.*)?$/.exec(decoded);
    if (winDriveMatch) {
      const drive = winDriveMatch[1].toUpperCase();
      const rest = winDriveMatch[2] || '/';
      if (!isRemoteSsh && platform === 'win32') {
        return `${drive}:${rest.replace(/\//g, '\\')}`;
      }
      return `${drive}:${rest}`;
    }
    if (host) {
      if (!isRemoteSsh && platform === 'win32') {
        return `\\\\${host}${decoded.replace(/\//g, '\\')}`;
      }
      return `//${host}${decoded}`;
    }
    return decoded || '/';
  } catch {
    return '';
  }
}

export function extractProjectFolderPath(entry, opts = {}) {
  const project = entry?.project && typeof entry.project === 'object' ? entry.project : entry;
  if (!project || typeof project !== 'object') return null;

  const candidates = [];
  const resources = Array.isArray(project.projectResources?.resources)
    ? project.projectResources.resources
    : (Array.isArray(project.resources) ? project.resources : []);

  for (const res of resources) {
    if (!res || typeof res !== 'object') continue;
    const typeCase = res.type?.case;
    const typeVal = res.type?.value;
    if (typeCase === 'gitFolder' && typeVal) {
      if (typeof typeVal.folderUri === 'string' && typeVal.folderUri) candidates.push(typeVal.folderUri);
      else if (typeof typeVal.uri === 'string' && typeVal.uri) candidates.push(typeVal.uri);
    } else if (typeCase === 'folderUri' && typeVal) {
      if (typeof typeVal === 'string') candidates.push(typeVal);
      else if (typeof typeVal.folderUri === 'string' && typeVal.folderUri) candidates.push(typeVal.folderUri);
      else if (typeof typeVal.uri === 'string' && typeVal.uri) candidates.push(typeVal.uri);
    }
    if (typeof res.folderUri === 'string' && res.folderUri) candidates.push(res.folderUri);
    if (typeof res.gitFolder?.folderUri === 'string' && res.gitFolder.folderUri) candidates.push(res.gitFolder.folderUri);
    if (typeof res.uri === 'string' && res.uri) candidates.push(res.uri);
    if (typeof res.path === 'string' && res.path) candidates.push(res.path);
  }

  for (const field of [project.folderUri, project.workspaceFolderAbsoluteUri, project.rootUri, project.rootPath, project.path]) {
    if (typeof field === 'string' && field.trim()) candidates.push(field.trim());
  }

  for (const raw of candidates) {
    const path = fileUriToDisplayPath(raw, opts);
    if (path) return { uri: raw, path };
  }
  return null;
}

function ppmNormalizeLabel(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function ppmCollectVisibleText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.nodeValue || '');
  if (node.nodeType !== 1) return '';
  const tag = String(node.tagName || '').toLowerCase();
  if (tag === 'svg' || tag === 'img') return '';
  const cls = String(node.className || '');
  if (cls.includes('google-symbols') || cls.includes('material-symbols')) return '';
  if (node.getAttribute?.('aria-hidden') === 'true') return '';
  let out = '';
  for (const child of node.childNodes || []) {
    out += ppmCollectVisibleText(child);
  }
  return out;
}

function ppmReadItemLabels(el) {
  const labels = [];
  if (!el) return labels;
  const visibleText = ppmNormalizeLabel(ppmCollectVisibleText(el));
  if (visibleText) labels.push(visibleText);
  const fullText = ppmNormalizeLabel(el.textContent);
  if (fullText && fullText !== visibleText) labels.push(fullText);
  const aria = ppmNormalizeLabel(el.getAttribute?.('aria-label'));
  if (aria) labels.push(aria);
  const origAria = ppmNormalizeLabel(el.getAttribute?.('data-agy-original-aria-label'));
  if (origAria) labels.push(origAria);
  const origTitle = ppmNormalizeLabel(el.getAttribute?.('data-agy-original-title'));
  if (origTitle) labels.push(origTitle);
  return labels;
}

function ppmExtractProjectHintFromFiber(el, fiberOf) {
  if (!el || typeof fiberOf !== 'function') return null;
  let node = null;
  try { node = fiberOf(el); } catch { return null; }
  let projectId = '';
  let projectName = '';
  let projectObj = null;

  for (let hop = 0; node && hop < 16; hop++, node = node.return) {
    const props = node.memoizedProps;
    if (!props || typeof props !== 'object') continue;
    if (!projectObj && props.project && typeof props.project === 'object' && (props.project.id || props.project.projectResources)) {
      projectObj = props.project;
    }
    if (!projectObj && props.item?.project && typeof props.item.project === 'object') {
      projectObj = props.item.project;
    }
    if (!projectId) {
      const id = props.projectId || props.brandedProjectId || props.project?.id || props.item?.project?.id || props.item?.id || '';
      if (typeof id === 'string' && id.trim()) projectId = id.trim();
    }
    if (!projectName) {
      const name = props.projectName || props.project?.name || props.item?.project?.name || props.item?.name || '';
      if (typeof name === 'string' && name.trim()) projectName = name.trim();
    }
    if (projectId && projectObj) break;
  }

  if (!projectId && !projectName && !projectObj) return null;
  return { projectId, projectName, projectObj };
}

function ppmFindProjectHintFromElement(target, fiberOf) {
  if (!target) return null;
  if (target.closest?.('a[href^="/c/"]')) return null;

  const container = target.closest?.('[data-testid="project-header-container"]')
    || target.closest?.('[data-testid="project-header"]')?.parentElement
    || null;
  const headerBtn = container?.querySelector?.('[data-testid="project-header"]')
    || target.closest?.('[data-testid="project-header"]')
    || null;

  const fiberHint = ppmExtractProjectHintFromFiber(target, fiberOf)
    || (headerBtn ? ppmExtractProjectHintFromFiber(headerBtn, fiberOf) : null)
    || (container ? ppmExtractProjectHintFromFiber(container, fiberOf) : null);

  let domName = '';
  if (headerBtn) {
    domName = String(
      headerBtn.getAttribute?.('data-project-label')
      || headerBtn.dataset?.projectLabel
      || headerBtn.textContent
      || ''
    ).trim();
  }

  if (!container && !headerBtn && !fiberHint) return null;
  return {
    projectId: fiberHint?.projectId || '',
    projectName: fiberHint?.projectName || domName,
    projectObj: fiberHint?.projectObj || null
  };
}

function ppmIsIconElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (tag === 'svg' || tag === 'img' || tag === 'i') return true;
  if (el.getAttribute?.('aria-hidden') === 'true') return true;
  const cls = typeof el.className === 'string' ? el.className : '';
  return cls.includes('google-symbols') || cls.includes('material-symbols') || cls.includes('material-icons');
}

function ppmUpdateClonedLabel(cloneEl, labelText) {
  // Walk right-to-left skipping icon nodes so we only replace the text label on the right.
  const walk = node => {
    if (!node) return false;
    if (node.nodeType === 3) {
      if (String(node.nodeValue || '').trim()) {
        node.nodeValue = labelText;
        return true;
      }
      return false;
    }
    if (node.nodeType !== 1) return false;
    if (ppmIsIconElement(node)) return false;
    const children = [...(node.childNodes || [])];
    for (let i = children.length - 1; i >= 0; i--) {
      if (walk(children[i])) return true;
    }
    return false;
  };
  if (!walk(cloneEl)) {
    cloneEl.textContent = labelText;
  }
}

function ppmCreatePathSvg(doc) {
  if (typeof doc?.createElementNS !== 'function') return null;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('style', 'width:16px;height:16px;flex-shrink:0;display:inline-block;fill:none;stroke:currentColor;');
  const p1 = doc.createElementNS(ns, 'path');
  p1.setAttribute('d', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z');
  const p2 = doc.createElementNS(ns, 'path');
  p2.setAttribute('d', 'M9 13h6');
  const p3 = doc.createElementNS(ns, 'path');
  p3.setAttribute('d', 'M12.5 10.5L15 13l-2.5 2.5');
  svg.appendChild(p1);
  svg.appendChild(p2);
  svg.appendChild(p3);
  return svg;
}

function ppmUpdateClonedIcon(cloneEl, doc) {
  const symbolSpan = cloneEl.querySelector?.('.google-symbols, .material-symbols, .material-icons, [class*="google-symbols"]');
  if (symbolSpan) {
    symbolSpan.textContent = 'link';
    return;
  }
  const existingSvg = cloneEl.querySelector?.('svg');
  const freshSvg = ppmCreatePathSvg(doc);
  if (existingSvg && freshSvg && existingSvg.parentNode) {
    existingSvg.parentNode.insertBefore(freshSvg, existingSvg);
    existingSvg.remove?.();
    return;
  }
  const existingIcon = cloneEl.querySelector?.('i, [aria-hidden="true"]');
  if (existingIcon && freshSvg && existingIcon.parentNode) {
    existingIcon.parentNode.insertBefore(freshSvg, existingIcon);
    existingIcon.remove?.();
    return;
  }
  if (freshSvg) {
    if (typeof cloneEl.insertBefore === 'function') {
      cloneEl.insertBefore(freshSvg, cloneEl.firstChild || null);
    }
  }
}

export function installProjectPathMenu(doc, {
  enabled = () => true,
  getProjects = () => [],
  fiberOf = null,
  platform = '',
  isRemoteSsh = () => false,
  text = (zh, en) => zh || en,
  copyText = null,
  notify = null,
  signal = null
} = {}) {
  if (!doc || !doc.body) return { dispose() {} };

  let lastTrigger = null;
  let disposed = false;

  const ensureStyle = () => {
    if (!doc.head || doc.getElementById?.('agy-project-path-menu-style')) return;
    if (typeof doc.createElement !== 'function') return;
    const style = doc.createElement('style');
    style.id = 'agy-project-path-menu-style';
    style.setAttribute?.('data-agy-powertools-root', 'project-path-menu-style');
    style.textContent = [
      '[data-testid="agy-copy-project-path-item"]{cursor:pointer;transition:background-color 120ms ease,color 120ms ease}',
      '[data-testid="agy-copy-project-path-item"]:hover,[data-testid="agy-copy-project-path-item"]:focus-visible,[data-testid="agy-copy-project-path-item"][data-highlighted]{background-color:var(--secondary,color-mix(in srgb,var(--foreground,#fff) 10%,transparent))!important;color:var(--foreground,inherit)}'
    ].join('\n');
    doc.head.appendChild(style);
  };
  ensureStyle();

  const recordTrigger = event => {
    if (disposed || !enabled()) return;
    const hint = ppmFindProjectHintFromElement(event?.target, fiberOf);
    if (!hint) return;
    lastTrigger = { ...hint, atMs: Date.now() };
  };

  const resolveFolderPathForMenu = menuEl => {
    const menuFiberHint = ppmExtractProjectHintFromFiber(menuEl, fiberOf);
    const recentHint = lastTrigger && (Date.now() - lastTrigger.atMs) <= 5000 ? lastTrigger : null;
    const hint = menuFiberHint || recentHint;
    if (!hint) return null;

    const opts = { platform, isRemoteSsh: Boolean(isRemoteSsh()) };
    const list = Array.isArray(getProjects?.()) ? getProjects() : [];

    if (hint.projectId) {
      const byId = list.find(item => (item?.project?.id || item?.id) === hint.projectId);
      const found = extractProjectFolderPath(byId, opts);
      if (found) return found;
    }
    if (hint.projectObj) {
      const found = extractProjectFolderPath(hint.projectObj, opts);
      if (found) return found;
    }
    if (hint.projectName) {
      const targetName = hint.projectName.trim().toLowerCase();
      const byName = list.find(item => String(item?.project?.name || item?.name || '').trim().toLowerCase() === targetName);
      const found = extractProjectFolderPath(byName, opts);
      if (found) return found;
    }
    return null;
  };

  const performCopy = async path => {
    try {
      if (typeof copyText === 'function') {
        await copyText(path);
      } else if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
        await globalThis.navigator.clipboard.writeText(path);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch {}
  };

  const closeMenu = menuEl => {
    try {
      if (typeof KeyboardEvent === 'function') {
        const esc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
        (menuEl || doc).dispatchEvent(esc);
        doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      }
    } catch {}
  };

  const tryEnhanceMenu = menuEl => {
    if (disposed || !enabled() || !menuEl || menuEl.nodeType !== 1) return false;
    if (menuEl.querySelector?.('[data-testid="agy-copy-project-path-item"]')) return false;

    const candidates = [...(menuEl.querySelectorAll?.('[role="menuitem"], button') || [])]
      .filter(el => el && el.nodeType === 1 && !el.closest?.('[data-agy-powertools-root]'));
    if (candidates.length < 2) return false;

    let copyNameItem = null;
    let siblingHits = 0;
    for (const item of candidates) {
      const labels = ppmReadItemLabels(item);
      if (!copyNameItem && labels.some(l => PPM_COPY_NAME_LABELS.has(l))) {
        copyNameItem = item;
      }
      if (labels.some(l => PPM_SIBLING_LABELS.has(l))) {
        siblingHits++;
      }
    }

    if (!copyNameItem && siblingHits < 2) return false;

    const resolved = resolveFolderPathForMenu(menuEl);
    if (!resolved?.path) return false;

    const anchor = copyNameItem || candidates[0];
    const cloned = anchor.cloneNode(true);
    cloned.removeAttribute?.('id');
    cloned.removeAttribute?.('data-highlighted');
    cloned.removeAttribute?.('data-active');
    cloned.setAttribute?.('data-testid', 'agy-copy-project-path-item');
    cloned.setAttribute?.('data-agy-powertools-root', 'project-path-menu');
    cloned.setAttribute?.('title', resolved.path);
    const labelText = text('复制项目路径', 'Copy Project Path');
    if (cloned.hasAttribute?.('aria-label')) cloned.setAttribute('aria-label', labelText);
    cloned.removeAttribute?.('data-agy-original-aria-label');
    cloned.removeAttribute?.('data-agy-original-title');
    ensureStyle();

    ppmUpdateClonedLabel(cloned, labelText);
    ppmUpdateClonedIcon(cloned, doc);

    const setHighlighted = active => {
      if (active) {
        for (const sibling of menuEl.querySelectorAll?.('[data-highlighted]') || []) {
          if (sibling !== cloned) sibling.removeAttribute?.('data-highlighted');
        }
        cloned.setAttribute?.('data-highlighted', '');
      } else {
        cloned.removeAttribute?.('data-highlighted');
      }
    };
    cloned.addEventListener?.('mouseenter', () => setHighlighted(true));
    cloned.addEventListener?.('pointerenter', () => setHighlighted(true));
    cloned.addEventListener?.('focus', () => setHighlighted(true));
    cloned.addEventListener?.('mouseleave', () => setHighlighted(false));
    cloned.addEventListener?.('pointerleave', () => setHighlighted(false));
    cloned.addEventListener?.('blur', () => setHighlighted(false));

    const onTrigger = event => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      event?.stopImmediatePropagation?.();
      const targetPath = resolved.path;
      closeMenu(menuEl);
      void performCopy(targetPath);
    };

    cloned.addEventListener?.('click', onTrigger);
    cloned.addEventListener?.('keydown', event => {
      if (event?.key === 'Enter' || event?.key === ' ') onTrigger(event);
    });

    if (typeof anchor.insertAdjacentElement === 'function') {
      anchor.insertAdjacentElement('afterend', cloned);
    } else if (anchor.parentNode) {
      anchor.parentNode.insertBefore(cloned, anchor.nextSibling || null);
    }
    return true;
  };

  const scanRoot = root => {
    if (!root || root.nodeType !== 1) return;
    if (root.matches?.('[role="menu"], [data-radix-menu-content]') || root.getAttribute?.('role') === 'menu') {
      tryEnhanceMenu(root);
      return;
    }
    const menus = root.querySelectorAll?.('[role="menu"], [data-radix-menu-content]') || [];
    if (menus.length) {
      for (const menu of menus) tryEnhanceMenu(menu);
      return;
    }
    // Fallback for Base UI / custom popover menus that omit role="menu" on the wrapper.
    if (root.querySelector?.('[role="menuitem"], button')) {
      tryEnhanceMenu(root);
    }
  };

  const captureOpts = signal ? { capture: true, signal } : { capture: true };
  doc.addEventListener('pointerdown', recordTrigger, captureOpts);
  doc.addEventListener('mousedown', recordTrigger, captureOpts);
  doc.addEventListener('click', recordTrigger, captureOpts);
  doc.addEventListener('keydown', event => {
    if (event?.key === 'Enter' || event?.key === ' ') recordTrigger(event);
  }, captureOpts);

  let observer = null;
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(records => {
      if (disposed || !enabled()) return;
      for (const record of records) {
        for (const added of record.addedNodes || []) {
          if (added?.nodeType !== 1) continue;
          if (added.getAttribute?.('data-agy-powertools-root') === 'project-path-menu') continue;
          scanRoot(added);
        }
      }
    });
    observer.observe(doc.body, { childList: true, subtree: true });
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    observer?.disconnect?.();
    observer = null;
    lastTrigger = null;
    for (const el of [...(doc.querySelectorAll?.('[data-testid="agy-copy-project-path-item"]') || [])]) {
      el.remove?.();
    }
    doc.getElementById?.('agy-project-path-menu-style')?.remove?.();
  };

  signal?.addEventListener?.('abort', dispose, { once: true });
  return { dispose, scanRoot };
}
