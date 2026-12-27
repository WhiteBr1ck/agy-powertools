// Insert native composer mentions for non-media, oversized, or count-overflow local files on drop or paste.

const COMPOSER_OVERSIZED_THRESHOLD_BYTES = 20 * 1024 * 1024;
const COMPOSER_DEFAULT_MAX_ATTACHMENTS = 5;
const COMPOSER_SIDEBAR_SELECTOR = 'aside, [role="navigation"][aria-label="Sidebar"], [role="navigation"][data-agy-original-aria-label="Sidebar"], [data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"], .bg-sidebar';
const COMPOSER_DIRECT_SELECTOR = '[data-testid="agent-input-box"], [aria-label="Message input"], [data-agy-original-aria-label="Message input"], [data-testid="agy-inline-edit-host"]';
const COMPOSER_VIEW_SELECTOR = '[data-testid="conversation-view"]';
const COMPOSER_NON_CHAT_SELECTOR = '.xterm, .monaco-editor, .monaco-diff-editor, [data-testid="agy-powertools-page"], [data-agy-powertools-root]';
const COMPOSER_EXCLUDED_SELECTOR = `${COMPOSER_NON_CHAT_SELECTOR}, [role="tree"], [role="treeitem"], [data-testid="overview-panel-host"]`;
const COMPOSER_PASTE_EXCLUDED_SELECTOR = `${COMPOSER_NON_CHAT_SELECTOR}, [data-agy-management-page], [data-testid="comment-box"], input, textarea`;
const COMPOSER_DIALOG_SELECTOR = '[role="dialog"], [aria-modal="true"]';

export function composerOversizedThresholdBytes() {
  return COMPOSER_OVERSIZED_THRESHOLD_BYTES;
}

export function composerMaxAttachments() {
  return COMPOSER_DEFAULT_MAX_ATTACHMENTS;
}

function composerDecodeSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function composerBasename(rawPath) {
  const clean = String(rawPath || '').replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function composerPathToFileUri(rawPath) {
  const input = String(rawPath || '').trim();
  if (!input || /[\x00-\x1f\x7f]/.test(input) || /^(?:\\\\|\/\/)[?.][\\/]/.test(input)) return '';

  if (/^file:\/\//i.test(input)) {
    const clean = input.split('#')[0].split('?')[0];
    try {
      const u = new URL(clean);
      let host = (u.hostname || '').toLowerCase();
      if (host === 'localhost') host = '';
      const decodedPath = composerDecodeSafe(u.pathname || '/').replace(/^\/([A-Za-z]):(?=\/|$)/, (_, d) => `/${d.toLowerCase()}:`);
      const rawSegs = decodedPath.split('/').filter(Boolean);
      if (!rawSegs.length) return '';
      if (/^[a-z]:$/i.test(rawSegs[0])) {
        const drive = rawSegs[0][0].toLowerCase();
        const rest = rawSegs.slice(1).map(encodeURIComponent);
        return rest.length ? `file:///${drive}%3A/${rest.join('/')}` : '';
      }
      const encodedSegs = rawSegs.map(encodeURIComponent);
      const hostPart = host ? encodeURIComponent(host) : '';
      return `file://${hostPart}/${encodedSegs.join('/')}`;
    } catch {
      return '';
    }
  }

  // UNC path: \\server\share\file.bin or //server/share/file.bin
  if (/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(input)) {
    const normalized = input.replace(/\\/g, '/').replace(/^\/+/, '');
    const slash = normalized.indexOf('/');
    const host = slash === -1 ? normalized : normalized.slice(0, slash);
    const rest = slash === -1 ? '' : normalized.slice(slash + 1);
    const segs = rest.split('/').filter(Boolean).map(encodeURIComponent);
    if (!host || !segs.length) return '';
    return `file://${encodeURIComponent(host.toLowerCase())}/${segs.join('/')}`;
  }

  if (input.startsWith('//')) return '';

  // Windows drive path: C:\Users\name\big file #1.mp4 or C:/Users/name/big.mp4
  const winDrive = /^([A-Za-z]):[\\/](.*)$/.exec(input);
  if (winDrive) {
    const drive = winDrive[1].toLowerCase();
    const segs = String(winDrive[2] || '').replace(/\\/g, '/').split('/').filter(Boolean).map(encodeURIComponent);
    return segs.length ? `file:///${drive}%3A/${segs.join('/')}` : '';
  }

  // POSIX absolute path: /Users/name/big file #1.mp4
  if (input.startsWith('/')) {
    const segs = input.split('/').filter(Boolean).map(encodeURIComponent);
    return segs.length ? `file:///${segs.join('/')}` : '';
  }

  return '';
}

export function isComposerExternalFileDrag(dataTransfer, internalDragActive = false) {
  if (!dataTransfer || internalDragActive) return false;
  const types = dataTransfer.types;
  if (types) {
    if (typeof types.contains === 'function' && types.contains('Files')) return true;
    try {
      if (Array.from(types).includes('Files')) return true;
    } catch {}
  }
  return Boolean(dataTransfer.files?.length);
}

function composerPointInElement(el, event) {
  if (!el || !event || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return false;
  if (typeof el.getBoundingClientRect !== 'function') return false;
  const rect = el.getBoundingClientRect();
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
  const right = Number.isFinite(rect.right) ? rect.right : (rect.left + rect.width);
  const bottom = Number.isFinite(rect.bottom) ? rect.bottom : (rect.top + rect.height);
  return (
    event.clientX >= rect.left && event.clientX <= right &&
    event.clientY >= rect.top && event.clientY <= bottom
  );
}

export function isComposerSidebarTarget(doc, target, event) {
  if (target?.closest?.(COMPOSER_SIDEBAR_SELECTOR)) return true;
  if (!doc) return false;
  const sidebar = doc.querySelector?.('[role="navigation"][aria-label="Sidebar"], [role="navigation"][data-agy-original-aria-label="Sidebar"], aside')
    || doc.querySelector?.('[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]')?.closest?.('[role="navigation"], .bg-sidebar, aside')
    || null;
  if (sidebar && composerPointInElement(sidebar, event)) return true;
  return false;
}

export function findComposerDropTarget(doc, target, event) {
  if (!doc) return null;
  if (isComposerSidebarTarget(doc, target, event)) return null;

  const direct = target?.closest?.(COMPOSER_DIRECT_SELECTOR);
  if (direct) return direct;

  if (target?.closest?.(COMPOSER_EXCLUDED_SELECTOR)) return null;

  const dialog = target?.closest?.(COMPOSER_DIALOG_SELECTOR);
  if (dialog) {
    return dialog.querySelector?.(COMPOSER_DIRECT_SELECTOR) || null;
  }

  const view = target?.closest?.(COMPOSER_VIEW_SELECTOR);
  if (view) {
    return view.querySelector?.(COMPOSER_DIRECT_SELECTOR) || view;
  }

  const main = target?.closest?.('main');
  if (main) {
    const input = main.querySelector?.(COMPOSER_DIRECT_SELECTOR);
    if (input) return input;
  }

  if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
    const candidates = typeof doc.querySelectorAll === 'function'
      ? [...doc.querySelectorAll(`${COMPOSER_DIRECT_SELECTOR}, ${COMPOSER_VIEW_SELECTOR}`)]
      : [doc.querySelector?.(COMPOSER_DIRECT_SELECTOR), doc.querySelector?.(COMPOSER_VIEW_SELECTOR)].filter(Boolean);
    for (const el of candidates) {
      if (composerPointInElement(el, event)) {
        return el.querySelector?.(COMPOSER_DIRECT_SELECTOR) || el;
      }
    }
  }

  return null;
}

export function findComposerPasteTarget(target) {
  const el = target?.nodeType === 3 ? target.parentElement : target;
  if (el?.closest?.(COMPOSER_PASTE_EXCLUDED_SELECTOR)) return null;
  const editable = el?.closest?.('[contenteditable="true"]');
  return editable?.closest?.(`${COMPOSER_DIRECT_SELECTOR}, .surface-composer-card`) ? editable : null;
}

export function isComposerMediaFile(file) {
  const type = String(file?.type || '').trim();
  const name = String(file?.name || '').trim();
  // macOS/Windows frequently assign video/mp2t to TypeScript source files (.ts/.mts/.cts).
  if (/^(?:video\/mp2t|video\/vnd\.dlna\.mpeg-tts)$/i.test(type) && /\.(?:m|c)?tsx?$/i.test(name)) {
    return false;
  }
  return /^(?:image|audio|video)\//i.test(type) ||
    /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp|aac|aif[fc]?|amr|flac|m4a|mp3|oga|ogg|opus|wav|wma|weba|avi|m4v|mkv|mov|mp4|mpe?g|ogv|webm|wmv|3g[2p])$/i.test(name);
}

const COMPOSER_DOCUMENT_MIME_RE = /^(?:application\/pdf|application\/msword|application\/rtf|application\/vnd\.(?:ms-|openxmlformats-officedocument|oasis\.opendocument))/i;
const COMPOSER_DOCUMENT_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|pages|numbers|key)$/i;
const COMPOSER_TEXT_MIME_RE = /^(?:text\/|application\/(?:json|ld\+json|xml|xhtml\+xml|yaml|x-yaml|toml|javascript|x-javascript|ecmascript|typescript|sql|graphql|x-sh|x-httpd-php|x-ndjson))/i;
const COMPOSER_TEXT_EXT_RE = /\.(?:txt|log|out|err|csv|tsv|json|jsonl|ndjson|jsonc|json5|xml|yaml|yml|toml|ini|cfg|conf|env|properties|md|mdx|markdown|rst|tex|sql|graphql|gql|html?|css|scss|sass|less|m?c?[jt]sx?|pyi?|rb|go|rs|java|kts?|scala|swift|[ch](?:pp|xx|h)?|cc|cs|php|sh|bash|zsh|fish|ps1|psm1|bat|cmd|lua|r|pl|pm|dart|exs?|erl|hs|ml|clj|vue|svelte|astro|prisma|proto|tfvars?|hcl|dockerfile|makefile|gitignore|gitattributes|editorconfig|diff|patch|srt|vtt|har)$/i;
const COMPOSER_TEXT_BASENAME_RE = /^(?:makefile|dockerfile|gemfile|rakefile|procfile|cmakelists\.txt|readme|license|changelog|notice|authors|contributors|codeowners)$/i;

export function isComposerLocalTextFile(file) {
  if (!file || isComposerMediaFile(file)) return false;
  const type = String(file.type || '').trim();
  const name = String(file.name || '').trim();
  if (COMPOSER_DOCUMENT_MIME_RE.test(type) || COMPOSER_DOCUMENT_EXT_RE.test(name)) return false;
  if (COMPOSER_TEXT_MIME_RE.test(type)) return true;
  if (COMPOSER_TEXT_EXT_RE.test(name)) return true;
  const base = composerBasename(name);
  return Boolean(base && COMPOSER_TEXT_BASENAME_RE.test(base));
}

function composerTransferHasFilesHint(transfer) {
  if (!transfer) return false;
  const types = transfer.types;
  if (types) {
    if (typeof types.contains === 'function' && (types.contains('Files') || types.contains('text/uri-list'))) return true;
    try {
      const list = Array.from(types);
      if (list.includes('Files') || list.includes('text/uri-list')) return true;
    } catch {}
  }
  if (transfer.files?.length) return true;
  if (transfer.items) {
    try {
      if (Array.from(transfer.items).some(item => item?.kind === 'file')) return true;
    } catch {}
  }
  return false;
}

export function parseComposerUriList(raw) {
  const input = String(raw || '');
  if (!input) return [];
  const out = [];
  const seen = new Set();
  for (const line of input.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !/^file:\/\//i.test(trimmed)) continue;
    const uri = composerPathToFileUri(trimmed);
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    out.push({
      uri,
      path: uri,
      name: composerDecodeSafe(composerBasename(uri))
    });
  }
  return out;
}

export function partitionResolvedComposerEntries(entries, {
  existingFilesByUri = null,
  maxBytes = COMPOSER_OVERSIZED_THRESHOLD_BYTES,
  maxAttachments = COMPOSER_DEFAULT_MAX_ATTACHMENTS,
  existingAttachmentCount = 0,
  canReadLocalPaths = true,
  canInsertDirectory = false
} = {}) {
  const oversizedRefs = [];
  const normalFiles = [];
  const unresolvedOversized = [];
  const passthroughFiles = [];

  const threshold = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes)
    : COMPOSER_OVERSIZED_THRESHOLD_BYTES;
  const rawMaxAttachments = Number(maxAttachments);
  const attachmentLimit = Number.isFinite(rawMaxAttachments) && rawMaxAttachments >= 0
    ? Math.floor(rawMaxAttachments)
    : COMPOSER_DEFAULT_MAX_ATTACHMENTS;
  const rawExisting = Number(existingAttachmentCount);
  const existingCount = Number.isFinite(rawExisting) && rawExisting > 0 ? Math.floor(rawExisting) : 0;
  const allowLocalRefs = canReadLocalPaths !== false;

  const prepared = [];
  let inlineCandidateCount = 0;

  for (const raw of Array.isArray(entries) ? entries : []) {
    if (!raw || typeof raw !== 'object') continue;
    const rawPath = String(raw.path || '').trim();
    const uri = String(raw.uri || (rawPath ? composerPathToFileUri(rawPath) : '')).trim();
    if (!uri) continue;
    const isDir = Boolean(raw.isDirectory || raw.kind === 'directory');
    const name = String(raw.name || composerBasename(rawPath) || composerDecodeSafe(composerBasename(uri)) || '').trim();
    const size = Number(raw.size);
    const matchedFile = raw.file || existingFilesByUri?.get?.(uri) || null;
    const fileLike = matchedFile || { name, type: String(raw.type || ''), size: Number.isFinite(size) ? size : 0 };
    const isMedia = !isDir && isComposerMediaFile(fileLike);
    const isOversized = !isDir && Number.isFinite(size) && size > threshold;

    let reason = '';
    if (isDir) {
      if (canInsertDirectory && allowLocalRefs) reason = 'directory';
    } else if (isOversized) {
      reason = 'oversized';
    } else if (!isMedia && allowLocalRefs) {
      reason = 'non-media';
    } else if (!matchedFile && allowLocalRefs) {
      reason = 'non-media';
    }

    const isInlineCandidate = !isDir && !reason && Boolean(matchedFile);
    if (isInlineCandidate) inlineCandidateCount++;

    prepared.push({
      file: matchedFile,
      isDir,
      name,
      size: Number.isFinite(size) ? size : 0,
      isOversized,
      rawPath: rawPath || uri,
      uri,
      reason,
      isInlineCandidate
    });
  }

  const remainingSlots = Math.max(0, attachmentLimit - existingCount);
  const countLimitExceeded = allowLocalRefs && inlineCandidateCount > remainingSlots;
  const seenUris = new Set();

  for (const item of prepared) {
    let reason = item.reason;
    if (!reason && item.isInlineCandidate && countLimitExceeded) {
      reason = 'count-limit';
    }

    if (!reason) {
      if (item.file) {
        normalFiles.push(item.file);
        passthroughFiles.push(item.file);
      }
      continue;
    }

    if (seenUris.has(item.uri)) continue;
    seenUris.add(item.uri);
    oversizedRefs.push({
      file: item.file,
      path: item.rawPath,
      uri: item.uri,
      name: item.name,
      size: item.size,
      isDirectory: item.isDir,
      kind: item.isDir ? 'directory' : 'file',
      oversized: item.isOversized,
      reason,
      entryKnown: true
    });
  }

  return { oversizedRefs, normalFiles, unresolvedOversized, passthroughFiles };
}

export function partitionDroppedComposerFiles(dataTransfer, {
  getPathForFile,
  maxBytes = COMPOSER_OVERSIZED_THRESHOLD_BYTES,
  maxAttachments = COMPOSER_DEFAULT_MAX_ATTACHMENTS,
  existingAttachmentCount = 0,
  canReadLocalPaths = true,
  canInsertDirectory = false
} = {}) {
  const oversizedRefs = [];
  const normalFiles = [];
  const unresolvedOversized = [];
  const passthroughFiles = [];

  const threshold = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes)
    : COMPOSER_OVERSIZED_THRESHOLD_BYTES;
  const rawMaxAttachments = Number(maxAttachments);
  const attachmentLimit = Number.isFinite(rawMaxAttachments) && rawMaxAttachments >= 0
    ? Math.floor(rawMaxAttachments)
    : COMPOSER_DEFAULT_MAX_ATTACHMENTS;
  const rawExisting = Number(existingAttachmentCount);
  const existingCount = Number.isFinite(rawExisting) && rawExisting > 0 ? Math.floor(rawExisting) : 0;
  const allowLocalRefs = canReadLocalPaths !== false;

  const files = Array.from(dataTransfer?.files || []);
  const fileItems = Array.from(dataTransfer?.items || []).filter(item => !item?.kind || item.kind === 'file');
  const count = Math.max(files.length, fileItems.length);
  const items = [];
  const extractedUris = new Set();
  let inlineCandidateCount = 0;

  for (let i = 0; i < count; i++) {
    const item = fileItems[i] || null;
    let file = files[i] || null;
    if (!file && typeof item?.getAsFile === 'function') {
      try { file = item.getAsFile() || null; } catch {}
    }
    if (!file) continue;

    let entry = null;
    if (typeof item?.webkitGetAsEntry === 'function') {
      try { entry = item.webkitGetAsEntry() || null; } catch {}
    }
    const mime = String(file.type || '').trim();
    const isInodeDir = /^inode\/directory$/i.test(mime);
    const entryKnown = Boolean(entry) || isInodeDir;
    const isDir = Boolean(entry?.isDirectory) || isInodeDir;
    const size = Number(file.size);
    const isMedia = !isDir && isComposerMediaFile(file);
    const isOversized = !isDir && Number.isFinite(size) && size > threshold;

    let rawPath = '';
    if (typeof getPathForFile === 'function') {
      try { rawPath = String(getPathForFile(file) || ''); } catch {}
    }
    if (!rawPath && typeof file.path === 'string') rawPath = file.path;
    rawPath = rawPath.trim();
    const uri = rawPath ? composerPathToFileUri(rawPath) : '';
    if (uri) extractedUris.add(uri);

    let reason = '';
    if (isDir) {
      if (canInsertDirectory && allowLocalRefs && uri) reason = 'directory';
    } else if (isOversized) {
      reason = 'oversized';
    } else if (!isMedia && allowLocalRefs) {
      reason = 'non-media';
    }

    const isInlineCandidate = !isDir && !reason;
    if (isInlineCandidate) inlineCandidateCount++;

    items.push({
      file,
      isDir,
      entryKnown,
      size,
      isOversized,
      rawPath,
      uri,
      reason,
      isInlineCandidate
    });
  }

  let uriListRaw = '';
  if (typeof dataTransfer?.getData === 'function') {
    try { uriListRaw = String(dataTransfer.getData('text/uri-list') || ''); } catch {}
  }
  if (uriListRaw && allowLocalRefs) {
    for (const entry of parseComposerUriList(uriListRaw)) {
      if (extractedUris.has(entry.uri)) continue;
      extractedUris.add(entry.uri);
      items.push({
        file: null,
        isDir: false,
        entryKnown: false,
        size: 0,
        isOversized: false,
        rawPath: entry.path,
        uri: entry.uri,
        nameOverride: entry.name,
        reason: 'non-media',
        isInlineCandidate: false
      });
    }
  }

  const remainingSlots = Math.max(0, attachmentLimit - existingCount);
  const countLimitExceeded = allowLocalRefs && inlineCandidateCount > remainingSlots;
  const seenUris = new Set();

  for (const item of items) {
    let reason = item.reason;
    if (!reason && item.isInlineCandidate && countLimitExceeded && item.uri) {
      reason = 'count-limit';
    }

    if (!reason) {
      if (item.file) {
        normalFiles.push(item.file);
        passthroughFiles.push(item.file);
      }
      continue;
    }

    if (!item.uri) {
      if (item.file) {
        if (item.isOversized) unresolvedOversized.push(item.file);
        else normalFiles.push(item.file);
        passthroughFiles.push(item.file);
      }
      continue;
    }

    if (seenUris.has(item.uri)) continue;
    seenUris.add(item.uri);
    oversizedRefs.push({
      file: item.file,
      path: item.rawPath,
      uri: item.uri,
      name: String(item.file?.name || item.nameOverride || composerBasename(item.rawPath) || '').trim(),
      size: item.size,
      isDirectory: item.isDir,
      kind: item.isDir ? 'directory' : 'file',
      oversized: item.isOversized,
      reason,
      entryKnown: item.entryKnown
    });
  }

  return { oversizedRefs, normalFiles, unresolvedOversized, passthroughFiles, resolvedLocalCount: extractedUris.size };
}

function composerDismissNativeOverlay(target, doc) {
  if (!target || typeof target.dispatchEvent !== 'function') return;
  const view = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const DragEvt = view?.DragEvent || (typeof DragEvent === 'function' ? DragEvent : null);
  const Evt = view?.Event || (typeof Event === 'function' ? Event : null);
  const DT = view?.DataTransfer || (typeof DataTransfer === 'function' ? DataTransfer : null);
  try {
    if (DragEvt) {
      const emptyDt = DT ? new DT() : undefined;
      target.dispatchEvent(new DragEvt('dragleave', { bubbles: true, cancelable: true, relatedTarget: null, ...(emptyDt ? { dataTransfer: emptyDt } : {}) }));
      target.dispatchEvent(new DragEvt('dragend', { bubbles: true, cancelable: false, ...(emptyDt ? { dataTransfer: emptyDt } : {}) }));
      if (emptyDt) {
        target.dispatchEvent(new DragEvt('drop', { bubbles: true, cancelable: true, dataTransfer: emptyDt }));
      }
    } else if (Evt) {
      target.dispatchEvent(new Evt('dragleave', { bubbles: true, cancelable: true }));
      target.dispatchEvent(new Evt('dragend', { bubbles: true }));
    }
  } catch {}
}

function composerForwardViaSyntheticEvent(type, target, doc, files) {
  if (!target || typeof target.dispatchEvent !== 'function' || !files?.length) return false;
  const view = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const EventCtor = type === 'paste'
    ? view?.ClipboardEvent || globalThis.ClipboardEvent
    : view?.DragEvent || globalThis.DragEvent;
  const DT = view?.DataTransfer || (typeof DataTransfer === 'function' ? DataTransfer : null);
  if (!EventCtor || !DT) return false;
  try {
    const dt = new DT();
    for (const file of files) dt.items.add(file);
    const init = type === 'paste' ? { clipboardData: dt } : { dataTransfer: dt };
    target.dispatchEvent(new EventCtor(type, { bubbles: true, cancelable: true, ...init }));
    return true;
  } catch {
    return false;
  }
}

export function installComposerOversizedDrop(document, {
  enabled,
  isSupported,
  maxBytes = COMPOSER_OVERSIZED_THRESHOLD_BYTES,
  maxAttachments = COMPOSER_DEFAULT_MAX_ATTACHMENTS,
  getAttachmentCount,
  getPathForFile,
  canReadLocalPaths,
  canInsertReference,
  canInsertDirectory,
  resolveLocalEntries,
  readClipboardFiles,
  fallbackInsertText,
  insertReferences,
  forwardNormalFiles,
  canReplayFiles,
  text,
  notify,
  signal
} = {}) {
  if (!document?.addEventListener) return;
  let internalDragActive = false;
  let bypassingSyntheticEvent = false;

  const label = (zh, en) => typeof text === 'function' ? text(zh, en) : en;

  const formatEntrySummary = list => {
    const names = list.map(item => item.name || item.path).filter(Boolean);
    if (names.length <= 6) return names.join(', ');
    return `${names.slice(0, 6).join(', ')} (+${names.length - 6})`;
  };

  const runBypassing = fn => {
    bypassingSyntheticEvent = true;
    try { return fn(); }
    finally { bypassingSyntheticEvent = false; }
  };

  const onDragStart = () => {
    internalDragActive = true;
  };
  const onDragEnd = () => {
    internalDragActive = false;
  };

  const reportFailure = (type, message) => {
    if (signal?.aborted) return;
    notify?.({
      title: label('引用到输入框失败', 'Failed to attach file'),
      message: String(message || ''),
      tag: `agy-composer-oversized-${type}-error`
    });
  };

  const forwardFiles = async (files, composerTarget, eventTarget, type) => {
    let replayed = false;
    const isOriginalTarget = canReplayFiles?.(composerTarget);
    const canDispatch = () => eventTarget?.isConnected !== false && composerTarget?.isConnected !== false &&
      (!isOriginalTarget || isOriginalTarget());
    try {
      if (!files.length) return;
      if (typeof forwardNormalFiles === 'function') {
        const result = await forwardNormalFiles(files, composerTarget);
        if (signal?.aborted || (result !== false && result?.ok !== false)) return;
      }
      if (canDispatch()) {
        replayed = runBypassing(() => composerForwardViaSyntheticEvent(type, eventTarget, document, files));
      }
      if (type === 'paste' && !replayed) reportFailure(type, files.map(file => file.name).join(', '));
    } catch (error) {
      reportFailure(type, error?.message);
    } finally {
      if (type === 'drop' && !replayed && !signal?.aborted && canDispatch()) {
        runBypassing(() => composerDismissNativeOverlay(eventTarget, document));
      }
    }
  };

  const insertMentions = async (entries, composerTarget, type) => {
    try {
      await insertReferences(entries, composerTarget);
      if (signal?.aborted) return;
      const oversizedEntries = entries.filter(item => item.oversized === true);
      if (oversizedEntries.length) {
        notify?.({
          title: oversizedEntries.length === 1
            ? label('大文件已作为引用插入', 'Large file inserted as reference')
            : label('已作为引用插入大文件', 'Large files inserted as references'),
          message: formatEntrySummary(oversizedEntries),
          tag: `agy-composer-oversized-${type}`
        });
      }
      const countLimitEntries = entries.filter(item => item.reason === 'count-limit');
      if (countLimitEntries.length) {
        notify?.({
          title: label('超出附件数量上限，已转为路径引用', 'Attachment limit reached; inserted as file references'),
          message: formatEntrySummary(countLimitEntries),
          tag: `agy-composer-count-limit-${type}`
        });
      }
    } catch (error) {
      reportFailure(type, error?.message);
    }
  };

  const mayBeUnknownDirectory = item => {
    if (!item || item.entryKnown || item.isDirectory || item.oversized || !item.path) return false;
    const mime = String(item.file?.type || '').trim();
    return !mime || /^application\/octet-stream$/i.test(mime);
  };

  const enrichEntryKinds = async (entries, composerTarget, isOriginalTarget) => {
    if (typeof resolveLocalEntries !== 'function') return entries;
    const unknown = entries.filter(mayBeUnknownDirectory);
    if (!unknown.length) return entries;
    let resolved = [];
    try {
      resolved = await resolveLocalEntries(unknown.map(item => item.path));
    } catch {
      return entries;
    }
    if (signal?.aborted || composerTarget?.isConnected === false || (isOriginalTarget && !isOriginalTarget())) {
      return null;
    }
    const byUri = new Map();
    const byPath = new Map();
    for (const info of Array.isArray(resolved) ? resolved : []) {
      if (!info || typeof info !== 'object') continue;
      if (info.uri) byUri.set(info.uri, info);
      if (info.path) byPath.set(info.path, info);
    }
    return entries.map(item => {
      const info = byUri.get(item.uri) || byPath.get(item.path);
      if (!info?.exists) return item;
      if (info.isDirectory) {
        return {
          ...item,
          isDirectory: true,
          kind: 'directory',
          reason: 'directory',
          oversized: false,
          size: 0,
          entryKnown: true
        };
      }
      return {
        ...item,
        size: Number.isFinite(Number(info.size)) ? Number(info.size) : item.size,
        entryKnown: true
      };
    });
  };

  const onFileTransfer = async event => {
    if (bypassingSyntheticEvent) return;
    const type = event.type;
    const isPaste = type === 'paste';
    const wasInternal = internalDragActive;
    if (!isPaste) internalDragActive = false;
    if (event.defaultPrevented) return;
    if (typeof enabled === 'function' && !enabled()) return;
    if (typeof isSupported === 'function' && !isSupported()) return;
    const transfer = isPaste ? event.clipboardData : event.dataTransfer;
    if (!transfer || (!isPaste && !isComposerExternalFileDrag(transfer, wasInternal))) return;

    const composerTarget = isPaste
      ? findComposerPasteTarget(event.target)
      : findComposerDropTarget(document, event.target, event);
    if (!composerTarget) return;

    const resolvedMaxBytes = typeof maxBytes === 'function' ? maxBytes(composerTarget) : maxBytes;
    const resolvedMaxAttachments = typeof maxAttachments === 'function' ? maxAttachments(composerTarget) : maxAttachments;
    const existingAttachmentCount = typeof getAttachmentCount === 'function' ? getAttachmentCount(composerTarget) : 0;
    const allowLocalPaths = typeof canReadLocalPaths === 'function' ? canReadLocalPaths(composerTarget) !== false : true;
    const allowDirectory = typeof canInsertDirectory === 'function' ? canInsertDirectory(composerTarget) === true : false;

    const hasFilesType = isPaste ? composerTransferHasFilesHint(transfer) : true;
    let plainText = '';
    if (isPaste && hasFilesType && typeof transfer.getData === 'function') {
      try { plainText = String(transfer.getData('text/plain') || ''); } catch {}
    }
    const rawFilesList = Array.from(transfer.files || []);
    const rawFileItems = Array.from(transfer.items || []).filter(item => !item?.kind || item.kind === 'file');
    const rawFileCount = Math.max(rawFilesList.length, rawFileItems.length);
    const plainTextLines = plainText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

    // Must read DataTransfer files and paths synchronously before any await.
    const { oversizedRefs, passthroughFiles, resolvedLocalCount } = partitionDroppedComposerFiles(transfer, {
      getPathForFile,
      maxBytes: resolvedMaxBytes,
      maxAttachments: resolvedMaxAttachments,
      existingAttachmentCount,
      canReadLocalPaths: allowLocalPaths,
      canInsertDirectory: allowDirectory
    });

    const canInsert = typeof insertReferences === 'function' &&
      (typeof canInsertReference !== 'function' || canInsertReference(composerTarget));
    const shouldProbeClipboard = Boolean(
      isPaste && allowLocalPaths && canInsert && typeof readClipboardFiles === 'function' && hasFilesType && (
        (resolvedLocalCount === 0 && (rawFileCount === 0 || plainText.trim().length > 0)) ||
        (rawFileCount > 0 && plainTextLines.length > rawFileCount)
      )
    );

    if (shouldProbeClipboard) {
      const existingFilesByUri = new Map();
      for (const file of rawFilesList) {
        let rawPath = '';
        if (typeof getPathForFile === 'function') {
          try { rawPath = String(getPathForFile(file) || ''); } catch {}
        }
        if (!rawPath && typeof file?.path === 'string') rawPath = file.path;
        const uri = rawPath.trim() ? composerPathToFileUri(rawPath.trim()) : '';
        if (uri && !existingFilesByUri.has(uri)) existingFilesByUri.set(uri, file);
      }

      event.preventDefault?.();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      else event.stopPropagation?.();

      const isOriginalTarget = canReplayFiles?.(composerTarget);
      let nativeEntries = [];
      try {
        const res = await readClipboardFiles();
        nativeEntries = Array.isArray(res) ? res : (Array.isArray(res?.entries) ? res.entries : []);
      } catch {
        nativeEntries = [];
      }
      if (signal?.aborted || composerTarget?.isConnected === false || (isOriginalTarget && !isOriginalTarget())) return;

      if (nativeEntries.length) {
        const partitioned = partitionResolvedComposerEntries(nativeEntries, {
          existingFilesByUri,
          maxBytes: resolvedMaxBytes,
          maxAttachments: resolvedMaxAttachments,
          existingAttachmentCount,
          canReadLocalPaths: allowLocalPaths,
          canInsertDirectory: allowDirectory
        });
        if (partitioned.oversizedRefs.length || partitioned.passthroughFiles.length) {
          await Promise.all([
            forwardFiles(partitioned.passthroughFiles, composerTarget, composerTarget, type),
            partitioned.oversizedRefs.length ? insertMentions(partitioned.oversizedRefs, composerTarget, type) : Promise.resolve()
          ]);
          return;
        }
      }

      if (passthroughFiles.length) {
        await forwardFiles(passthroughFiles, composerTarget, composerTarget, type);
      } else if (plainText && typeof fallbackInsertText === 'function') {
        fallbackInsertText(composerTarget, plainText);
      }
      return;
    }

    if (!oversizedRefs.length || !canInsert) return;

    event.preventDefault?.();
    if (isPaste && event.stopImmediatePropagation) event.stopImmediatePropagation();
    else event.stopPropagation?.();

    // Both native calls must resolve the editor before an upload can outlive this chat.
    const eventTarget = isPaste ? composerTarget : event.target || composerTarget;
    const isOriginalTarget = canReplayFiles?.(composerTarget);
    const forwardPromise = forwardFiles(passthroughFiles, composerTarget, eventTarget, type);
    const needsStat = allowDirectory && typeof resolveLocalEntries === 'function' && oversizedRefs.some(mayBeUnknownDirectory);
    const mentionPromise = needsStat
      ? enrichEntryKinds(oversizedRefs, composerTarget, isOriginalTarget).then(finalRefs => (
        finalRefs?.length ? insertMentions(finalRefs, composerTarget, type) : undefined
      ))
      : insertMentions(oversizedRefs, composerTarget, type);
    await Promise.all([forwardPromise, mentionPromise]);
  };

  document.addEventListener('dragstart', onDragStart, { capture: true, signal });
  document.addEventListener('dragend', onDragEnd, { capture: true, signal });
  document.addEventListener('drop', onFileTransfer, { capture: true, signal });
  document.addEventListener('paste', onFileTransfer, { capture: true, signal });
  const win = document.defaultView || (typeof window !== 'undefined' ? window : null);
  win?.addEventListener?.('blur', onDragEnd, { signal });
}
