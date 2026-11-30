(() => {
  const STYLE_ATTR = 'data-agy-beta-ai-style';
  const TRANSLATE_ROOT_ATTR = 'data-agy-translate-root';
  const POWERTOOLS_ROOT_ATTR = 'data-agy-powertools-root';
  const HIDDEN_SRC_ATTR = 'data-agy-translate-hidden';
  const BILINGUAL_SRC_ATTR = 'data-agy-translate-bilingual-src';
  const INLINE_HOST_ATTR = 'data-agy-inline-translate';
  const GHOST_ACTIVE_ATTR = 'data-agy-ghost-active';

  const STREAM_TAIL_FLUSH_MS = 480;
  const MUTATION_DEBOUNCE_MS = 80;
  const TRANSLATE_TIMEOUT_MS = 60000;
  const INLINE_BATCH_DEBOUNCE_MS = 48;
  const INLINE_BATCH_MAX = 16;
  const INLINE_TEXT_MAX_CHARS = 500;
  const PREDICT_TIMEOUT_MS = 15000;
  const MEMO_LIMIT = 600;
  const TURN_STATE_LIMIT = 100;
  const PREDICT_FAIL_COOLDOWN_MS = 60000;
  const LOADING_GRACE_MS = 160;
  const LOADING_ROTATE_MS = 2200;
  const LOADING_FADE_MS = 150;
  const BG_SETTLE_DELAY_MS = 400;
  const BG_RETRY_DELAY_MS = 600;
  const BG_STATE_LIMIT = 48;

  const PREDICT_LOADING_PHRASES = [
    ['大脑飞速旋转中…', 'Spinning up the next idea...'],
    ['正在偷看上下文…', 'Peeking at the context...'],
    ['顺着思路往下猜…', 'Following your train of thought...'],
    ['帮你先起个头…', 'Drafting a quick opener...'],
    ['预判你的下一步…', 'Anticipating your next move...'],
    ['速读刚才的内容…', 'Skimming the last turn...'],
    ['灵感正在路上…', 'Catching a good follow-up...'],
    ['替你打个草稿…', 'Sketching your next prompt...'],
    ['从上下文找线索…', 'Reading between the lines...'],
    ['琢磨接下来问什么…', 'Thinking of what comes next...']
  ];

  const THINKING_TRIGGER_SELECTOR = '[data-testid="thinking-collapsible-trigger"]';
  const VIEW_ROOT_SELECTOR = '[data-testid="conversation-view"], [data-testid="subagent-tab-conversation"]';
  const FORBIDDEN_THINKING_ANCESTOR = '[data-testid="agent-response"], [data-testid="conversation-view"], [data-testid="subagent-tab-conversation"], [data-testid="user-input-step"], body, html';
  const FORBIDDEN_THINKING_BODY = [
    '[data-testid="thinking-collapsible-trigger"]',
    '[data-testid="agent-response"]',
    '[data-testid="planner-response-text"]',
    '[data-testid="tool-group-collapsible"]',
    '[data-testid="worked-for-collapsible"]',
    '[data-testid="user-input-step"]',
    '[data-testid="cascade-system-message-toolbar"]',
    '.surface-composer-card'
  ].join(', ');
  const COMPOSER_EXCLUDED_ANCESTOR = [
    '[data-testid="agy-subagent-popover"]',
    '[data-testid="subagent-tab-conversation"]',
    '[data-testid*="search"]',
    '[role="search"]',
    '[role="dialog"]',
    '[data-agy-editor-slot]',
    '[data-agy-powertools-root]'
  ].join(', ');
  const SIDE_COMPOSER_EXCLUDED_ANCESTOR = [
    '[data-testid="agy-subagent-popover"]',
    '[data-testid*="search"]',
    '[role="search"]',
    '[data-agy-editor-slot]',
    '[data-agy-powertools-root]'
  ].join(', ');

  const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
  const STREAMING_TEXT_RE = /\bThinking\b|正在思考|思考中/i;
  const EMPTY_ZERO_WIDTH_RE = /[\u200b\ufeff]/g;
  const INLINE_EXCLUDED_ANCESTOR = [
    `[${POWERTOOLS_ROOT_ATTR}]`,
    `[${TRANSLATE_ROOT_ATTR}]`,
    '[data-testid="user-input-step"]',
    '[data-testid="planner-response-text"]',
    '[data-testid="thinking-collapsible-trigger"]',
    '[data-testid="worked-for-collapsible"]',
    '[data-markdown-root]',
    '[contenteditable]',
    'pre', 'code', 'kbd', 'samp', 'textarea', 'input',
    '.font-mono', '.monaco-editor', '.monaco-diff-editor', '.xterm'
  ].join(', ');
  const INLINE_EXIT_CODE_RE = /^(.*?)\s*[\u00b7\u2022\u2027\u30fb]\s*Exited with code (\d+)\s*$/i;
  const INLINE_EXIT_ONLY_RE = /^Exited with code (\d+)$/i;
  const INLINE_BARE_FILE_RE = /^(?:(?:[.~/\\]|[A-Za-z]:[\\/])?[\w./\\-]+\.[A-Za-z0-9]{1,10}(?:\s*#L\d+(?:-L?\d+)?)?|(?:(?:[.~/\\]|[A-Za-z]:[\\/])?[\w./\\-]*[\\/])?\.[A-Za-z0-9][A-Za-z0-9._-]{0,40}(?:\s*#L\d+(?:-L?\d+)?)?|(?:(?:[.~/\\]|[A-Za-z]:[\\/])?[\w./\\-]*[\\/])?(?:Makefile|GNUmakefile|Dockerfile|Containerfile|Jenkinsfile|Procfile|Vagrantfile|Gemfile|Rakefile|Brewfile|Justfile|Taskfile|Tiltfile|Fastfile|Podfile|Cartfile|BUILD|WORKSPACE|CMakeLists|LICENSE|LICENCE|README|CHANGELOG|CHANGES|NOTICE|AUTHORS|CONTRIBUTORS|CODEOWNERS|OWNERS|COPYING|INSTALL|NEWS|TODO)(?:\.[A-Za-z0-9_-]+)?(?:\s*#L\d+(?:-L?\d+)?)?|[A-Za-z]:\\[^\r\n:*?"<>|]+|\/[^\s]+)$/i;
  const INLINE_DURATION_RE = /^(?:\d+\s*[dhms]\s*)+$/i;
  const INLINE_STATIC_SKIP_RE = /^(?:Thought for \d|Thinking for \d|Worked for |Analyzed \d|Edited \d|Searched \d|Read \d|Ran \d|Explored \d|(?:Waiting|Running|Completed|Failed|Pending|Cancelled|Canceled|Not started)$)/i;

  const INLINE_ENGLISH_STOP_RE = /\b(?:the|and|that|with|this|from|have|will|should|would|could|into|about|check|checking|inspect|inspecting|reading|writing|editing|running|searching|updating|fixing|verifying|building|testing|loading|analyzing|thinking|working|using|for|to|of|in|on)\b/i;
  const INLINE_FRENCH_HINT_RE = /(?<![\p{L}'’])(?:les|des|une|pour|dans|avec|nous|vous|est|sont|mais|comme|aussi|être|cette|vérification|analyse|lecture|écriture|exécution|recherche|mise à jour|terminé|en cours|en attente|échec|annulé)(?!\p{L})|[àâæçéèêëîïôœùûüÿ]/iu;
  const INLINE_GERMAN_HINT_RE = /(?<![\p{L}'’])(?:der|die|das|und|ist|nicht|mit|auf|für|eine|einen|einem|werden|kann|auch|oder|über|prüfung|analyse|lesen|schreiben|ausführen|suche|abgeschlossen|läuft|wartend|fehlgeschlagen|abgebrochen)(?!\p{L})|[äöüß]/iu;
  const INLINE_SPANISH_HINT_RE = /(?<![\p{L}'’])(?:los|las|una|para|por|con|como|pero|más|este|esta|entre|sobre|desde|está|son|verificando|analizando|leyendo|ejecutando|buscando|completado|en ejecución|pendiente|fallido|cancelado)(?!\p{L})|[áéíóúñ¿¡]/iu;
  const INLINE_PORTUGUESE_HINT_RE = /(?<![\p{L}'’.])(?:para|como|mais|uma|isso|este|esta|entre|sobre|desde|pelo|pela|dos|das|nos|nas|sem|mas|porque|quando|onde|pode|fazer|com|verificando|analisando|lendo|executando|pesquisando|concluído|em execução|pendente|falhou|cancelado)(?!\p{L})|[ãõçáéíóúâêôà]/iu;
  const INLINE_VIETNAMESE_UNIQUE_RE = /[ăâđơưĂÂĐƠƯằắẳẵặầấẩẫậềếểễệồốổỗộờớởỡợừứửữự]/;
  const INLINE_VIETNAMESE_CHAR_RE = /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/g;
  const INLINE_TURKISH_UNIQUE_RE = /[ğĞıİşŞ]/;
  const INLINE_TURKISH_HINT_RE = /(?<![\p{L}'’.])(?:ve|ile|bir|bu|için|gibi|olarak|daha|olan|veya|ancak|fakat|çünkü|eğer|değil|üzerinde|sonra|önce|hata|dosya|komut|işlem|kontrol|tamamlandı|güncelleme|ayarlar|başarılı|çalışıyor|bekleniyor|başarısız|iptal)(?!\p{L})/iu;

  function formatInlineExitCode(code, lang) {
    if (lang === 'zh-TW') return `退出碼 ${code}`;
    if (lang === 'zh-CN') return `退出码 ${code}`;
    if (lang === 'ja') return `終了コード ${code}`;
    if (lang === 'ko') return `종료 코드 ${code}`;
    if (lang === 'de') return `Exit-Code ${code}`;
    if (lang === 'es') return `código de salida ${code}`;
    if (lang === 'fr') return `code de sortie ${code}`;
    if (lang === 'ru') return `код выхода ${code}`;
    if (lang === 'vi') return `mã thoát ${code}`;
    if (lang === 'pt-BR' || lang === 'pt') return `Saiu com código ${code}`;
    if (lang === 'tr' || String(lang || '').startsWith('tr-')) return `Çıkış kodu: ${code}`;
    return `Exited with code ${code}`;
  }

  function splitInlineText(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { core: '', exitCode: '' };
    const onlyExit = trimmed.match(INLINE_EXIT_ONLY_RE);
    if (onlyExit) return { core: '', exitCode: onlyExit[1] };
    const withExit = trimmed.match(INLINE_EXIT_CODE_RE);
    if (withExit) return { core: withExit[1].trim(), exitCode: withExit[2] };
    return { core: trimmed, exitCode: '' };
  }

  function shouldSkipInlineCore(text, lang) {
    const trimmed = String(text || '').trim();
    if (!trimmed || trimmed.length < 3 || trimmed.length > INLINE_TEXT_MAX_CHARS) return true;
    if (INLINE_BARE_FILE_RE.test(trimmed) || INLINE_DURATION_RE.test(trimmed) || INLINE_STATIC_SKIP_RE.test(trimmed)) return true;
    if (!/\s/.test(trimmed) && !/^[\p{L}]{4,}(?:\.{3}|\u2026)?$/u.test(trimmed)) return true;

    const han = (trimmed.match(/[\u3400-\u9fff]/g) || []).length;
    const kana = (trimmed.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (trimmed.match(/[\uac00-\ud7af]/g) || []).length;
    const cyrillic = (trimmed.match(/[\u0400-\u04ff]/g) || []).length;
    const latin = (trimmed.match(/\p{Script=Latin}/gu) || []).length;
    const total = han + kana + hangul + cyrillic + latin;
    if (total === 0) return true;

    const noAcronyms = trimmed.replace(/\b[A-Z]{2,6}\b/g, ' ');
    const effLatin = (noAcronyms.match(/\p{Script=Latin}/gu) || []).length;
    const effTotal = han + kana + hangul + cyrillic + effLatin;

    if (lang === 'zh-CN' || lang === 'zh-TW') {
      if (kana > 0 && kana / (han + kana) >= 0.1) return false;
      if (hangul > 0 && hangul / (han + hangul) >= 0.1) return false;
      return han >= 2 && effTotal > 0 && han / effTotal >= 0.4;
    }
    if (lang === 'ja') return kana >= 2 && effTotal > 0 && (kana + han) / effTotal >= 0.5;
    if (lang === 'ko') return hangul >= 2 && effTotal > 0 && hangul / effTotal >= 0.45;
    if (lang === 'ru') return cyrillic >= 3 && effTotal > 0 && cyrillic / effTotal >= 0.6;
    if (lang === 'vi') {
      const viChars = (trimmed.match(INLINE_VIETNAMESE_CHAR_RE) || []).length;
      return latin >= 3 && latin / total >= 0.7 && INLINE_VIETNAMESE_UNIQUE_RE.test(trimmed) && viChars >= 1 && !INLINE_ENGLISH_STOP_RE.test(trimmed);
    }
    if (lang === 'tr') {
      if (latin < 3 || latin / total < 0.75 || INLINE_ENGLISH_STOP_RE.test(trimmed)) return false;
      return INLINE_TURKISH_UNIQUE_RE.test(trimmed) || (latin >= 5 && INLINE_TURKISH_HINT_RE.test(trimmed));
    }
    if (lang === 'fr') {
      return latin >= 4 && latin / total >= 0.8 && INLINE_FRENCH_HINT_RE.test(trimmed) && !INLINE_ENGLISH_STOP_RE.test(trimmed);
    }
    if (lang === 'de') {
      return latin >= 4 && latin / total >= 0.8 && INLINE_GERMAN_HINT_RE.test(trimmed) && !INLINE_ENGLISH_STOP_RE.test(trimmed);
    }
    if (lang === 'es') {
      return latin >= 4 && latin / total >= 0.8 && INLINE_SPANISH_HINT_RE.test(trimmed) && !INLINE_ENGLISH_STOP_RE.test(trimmed);
    }
    if (lang === 'pt-BR') {
      return latin >= 4 && latin / total >= 0.8 && INLINE_PORTUGUESE_HINT_RE.test(trimmed) && !INLINE_ENGLISH_STOP_RE.test(trimmed);
    }
    if (lang === 'en') {
      if (latin < 3 || latin / total < 0.85) return false;
      const asciiLatin = (trimmed.match(/[A-Za-z]/g) || []).length;
      if (asciiLatin / latin < 0.97) return false;
      if (INLINE_VIETNAMESE_UNIQUE_RE.test(trimmed) || INLINE_TURKISH_UNIQUE_RE.test(trimmed)) return false;
      if (INLINE_ENGLISH_STOP_RE.test(trimmed)) return true;
      return (
        !INLINE_FRENCH_HINT_RE.test(trimmed) &&
        !INLINE_GERMAN_HINT_RE.test(trimmed) &&
        !INLINE_SPANISH_HINT_RE.test(trimmed) &&
        !INLINE_PORTUGUESE_HINT_RE.test(trimmed) &&
        !INLINE_TURKISH_HINT_RE.test(trimmed)
      );
    }
    return false;
  }

  function findPrimaryTextNode(el) {
    if (!el) return null;
    const kids = getChildrenList(el);
    let best = null;
    for (const child of kids) {
      if (isElementNode(child)) return null;
      if (isTextNode(child) && String(child.nodeValue || '').trim()) {
        if (best) return null;
        best = child;
      }
    }
    return best;
  }

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI',
    'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TD',
    'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
  ]);
  const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'SVG']);

  function getChildrenList(node) {
    if (!node) return [];
    if (node.childNodes && node.childNodes.length) return Array.from(node.childNodes);
    if (node.children && node.children.length) return Array.from(node.children);
    return [];
  }

  function isElementNode(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.nodeType === 'number') return node.nodeType === 1;
    return typeof node.tagName === 'string' && node.tagName.length > 0;
  }

  function isTextNode(node) {
    if (typeof node === 'string') return true;
    if (!node || typeof node !== 'object') return false;
    if (typeof node.nodeType === 'number') return node.nodeType === 3;
    return false;
  }

  function getNodeText(node) {
    if (typeof node === 'string') return node;
    if (!node) return '';
    return String(node.nodeValue ?? node.textContent ?? '');
  }

  function getAttr(el, name) {
    if (!el) return '';
    if (typeof el.getAttribute === 'function') {
      const val = el.getAttribute(name);
      return val == null ? '' : String(val);
    }
    return '';
  }

  function hasAttr(el, name) {
    if (!el) return false;
    if (typeof el.hasAttribute === 'function') return Boolean(el.hasAttribute(name));
    return getAttr(el, name) !== '';
  }

  function matchesSel(el, sel) {
    if (!el || typeof el.matches !== 'function') return false;
    try { return Boolean(el.matches(sel)); } catch { return false; }
  }

  function closestSel(el, sel) {
    if (!el || typeof el.closest !== 'function') return null;
    try { return el.closest(sel); } catch { return null; }
  }

  function queryAll(root, sel) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try { return Array.from(root.querySelectorAll(sel)); } catch { return []; }
  }

  function queryOne(root, sel) {
    if (!root || typeof root.querySelector !== 'function') return null;
    try { return root.querySelector(sel); } catch { return null; }
  }

  function appendChildSafe(parent, child) {
    if (!parent || !child) return;
    if (typeof parent.appendChild === 'function') parent.appendChild(child);
    else if (typeof parent.append === 'function') parent.append(child);
  }

  function clearChildrenSafe(el) {
    if (!el) return;
    if (typeof el.removeChild === 'function') {
      while (el.firstChild) el.removeChild(el.firstChild);
      return;
    }
    if (Array.isArray(el.children) && el.children.length) {
      for (const child of [...el.children]) child?.remove?.();
    }
    if (Array.isArray(el.childNodes) && el.childNodes.length) {
      el.childNodes.length = 0;
    }
    el.textContent = '';
  }

  function createTextSafe(doc, value) {
    const str = String(value ?? '');
    if (doc && typeof doc.createTextNode === 'function') return doc.createTextNode(str);
    const span = doc.createElement('span');
    span.textContent = str;
    return span;
  }

  function detectCodeLang(preEl, codeEl) {
    const candidates = [
      getAttr(codeEl, 'data-language'),
      getAttr(codeEl, 'data-lang'),
      getAttr(preEl, 'data-language'),
      getAttr(preEl, 'data-lang'),
      String(codeEl?.className || ''),
      String(preEl?.className || '')
    ];
    for (const raw of candidates) {
      if (!raw) continue;
      const match = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]+)/.exec(raw);
      if (match) return match[1];
    }
    const direct = (getAttr(codeEl, 'data-language') || getAttr(codeEl, 'data-lang') || getAttr(preEl, 'data-language') || getAttr(preEl, 'data-lang')).trim();
    return /^[a-zA-Z0-9_+#.-]+$/.test(direct) ? direct : '';
  }

  function extractRawTextExcludingButtons(node) {
    if (!node) return '';
    if (isTextNode(node)) return getNodeText(node);
    if (!isElementNode(node)) return '';
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag) || tag === 'BUTTON') return '';
    if (hasAttr(node, POWERTOOLS_ROOT_ATTR)) return '';
    const kids = getChildrenList(node);
    if (!kids.length) return String(node.textContent || '');
    return kids.map(extractRawTextExcludingButtons).join('');
  }

  function wrapInlineCode(raw) {
    const text = String(raw || '').replace(/\r\n/g, '\n');
    let maxRun = 0;
    const runs = text.match(/`+/g);
    if (runs) {
      for (const r of runs) if (r.length > maxRun) maxRun = r.length;
    }
    const ticks = '`'.repeat(maxRun + 1);
    const needsPad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && text.trim().length > 0);
    return needsPad ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
  }

  function wrapInlineStyle(raw, marker) {
    if (!raw) return '';
    const leadMatch = /^(\s*)/.exec(raw);
    const trailMatch = /(\s*)$/.exec(raw);
    const lead = leadMatch ? leadMatch[1] : '';
    const trail = trailMatch ? trailMatch[1] : '';
    const core = raw.slice(lead.length, raw.length - trail.length);
    if (!core) return raw;
    return `${lead}${marker}${core}${marker}${trail}`;
  }

  function makeFence(codeText) {
    let maxRun = 2;
    const matches = codeText.match(/`{3,}/g);
    if (matches) {
      for (const m of matches) if (m.length > maxRun) maxRun = m.length;
    }
    return '`'.repeat(maxRun + 1);
  }

  function serializeList(listEl, depth) {
    const ordered = String(listEl.tagName || '').toUpperCase() === 'OL';
    const startAttr = Number.parseInt(getAttr(listEl, 'start'), 10);
    let index = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
    const indent = '  '.repeat(depth);
    const lines = [];
    const items = getChildrenList(listEl).filter(c => isElementNode(c) && String(c.tagName || '').toUpperCase() === 'LI');
    for (const li of items) {
      const marker = ordered ? `${index++}. ` : '- ';
      const nestedLists = [];
      const inlineParts = [];
      const kids = getChildrenList(li);
      if (!kids.length) {
        const txt = String(li.textContent || '').replace(/\r\n/g, '\n').trim();
        if (txt) inlineParts.push(txt);
      } else {
        for (const child of kids) {
          if (isElementNode(child)) {
            const cTag = String(child.tagName || '').toUpperCase();
            if (cTag === 'UL' || cTag === 'OL') {
              const nested = serializeList(child, depth + 1);
              if (nested) nestedLists.push(nested);
              continue;
            }
          }
          const part = serializeNode(child, depth + 1, { inListItem: true });
          if (part) inlineParts.push(part);
        }
      }
      const body = inlineParts.join('').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
      const bodyLines = body ? body.split('\n') : [''];
      const contIndent = indent + ' '.repeat(marker.length);
      lines.push(`${indent}${marker}${bodyLines[0].trimStart()}`);
      for (let i = 1; i < bodyLines.length; i++) {
        lines.push(bodyLines[i] ? `${contIndent}${bodyLines[i]}` : '');
      }
      for (const nested of nestedLists) {
        lines.push(nested);
      }
    }
    return lines.join('\n');
  }

  function serializeTable(tableEl) {
    const rows = queryAll(tableEl, 'tr');
    if (!rows.length) return String(tableEl.textContent || '').trim();
    const out = [];
    for (const row of rows) {
      const cells = getChildrenList(row).filter(c => isElementNode(c) && (c.tagName === 'TD' || c.tagName === 'TH'));
      if (!cells.length) continue;
      out.push(cells.map(c => serializeChildren(c, 0).replace(/\n+/g, ' ').trim()).join(' | '));
    }
    return out.join('\n');
  }

  function serializeChildren(node, depth, ctx = {}) {
    const kids = getChildrenList(node);
    if (!kids.length) {
      return String(node?.textContent || '').replace(/\r\n/g, '\n');
    }
    let out = '';
    for (const child of kids) {
      out += serializeNode(child, depth, ctx);
    }
    return out;
  }

  function serializeNode(node, depth = 0, ctx = {}) {
    if (!node) return '';
    if (isTextNode(node)) {
      const raw = getNodeText(node).replace(/\r\n/g, '\n');
      if (ctx.inPre) return raw;
      return raw.replace(/[ \t\n]+/g, ' ');
    }
    if (!isElementNode(node)) return '';
    const tag = String(node.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return '';
    if (hasAttr(node, POWERTOOLS_ROOT_ATTR)) return '';

    if (tag === 'BR') return '\n';
    if (tag === 'HR') return '\n\n---\n\n';

    if (tag === 'PRE') {
      const codeEl = queryOne(node, 'code') || getChildrenList(node).find(c => isElementNode(c) && String(c.tagName || '').toUpperCase() === 'CODE');
      const lang = detectCodeLang(node, codeEl);
      let codeText = extractRawTextExcludingButtons(codeEl || node).replace(/\r\n/g, '\n');
      if (codeText.endsWith('\n')) codeText = codeText.slice(0, -1);
      const fence = makeFence(codeText);
      return `\n\n${fence}${lang}\n${codeText}\n${fence}\n\n`;
    }

    if (tag === 'CODE') {
      const raw = extractRawTextExcludingButtons(node);
      return raw ? wrapInlineCode(raw) : '';
    }

    if (tag === 'STRONG' || tag === 'B') {
      return wrapInlineStyle(serializeChildren(node, depth, ctx), '**');
    }

    if (tag === 'EM' || tag === 'I') {
      return wrapInlineStyle(serializeChildren(node, depth, ctx), '*');
    }

    if (tag === 'DEL' || tag === 'S') {
      return wrapInlineStyle(serializeChildren(node, depth, ctx), '~~');
    }

    if (tag === 'A') {
      const label = serializeChildren(node, depth, ctx).trim();
      const href = (getAttr(node, 'href') || (typeof node.href === 'string' ? node.href : '')).trim();
      if (!href) return label;
      return `[${label || href}](${href})`;
    }

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const content = serializeChildren(node, depth, ctx).replace(/\n+/g, ' ').trim();
      if (!content) return '';
      return `\n\n${'#'.repeat(level)} ${content}\n\n`;
    }

    if (tag === 'UL' || tag === 'OL') {
      const listMd = serializeList(node, depth);
      if (!listMd) return '';
      return `\n\n${listMd}\n\n`;
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = normalizeExtractedMarkdown(serializeChildren(node, depth, ctx));
      if (!inner) return '';
      const quoted = inner.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
      return `\n\n${quoted}\n\n`;
    }

    if (tag === 'TABLE') {
      const tableMd = serializeTable(node);
      return tableMd ? `\n\n${tableMd}\n\n` : '';
    }

    if (tag === 'P') {
      const inner = serializeChildren(node, depth, ctx)
        .split('\n')
        .map(line => line.trim())
        .join('\n')
        .trim();
      if (!inner) return '';
      if (ctx.inListItem) return `${inner}\n`;
      return `\n\n${inner}\n\n`;
    }

    if (BLOCK_TAGS.has(tag)) {
      const kids = getChildrenList(node);
      const hasBlockChild = kids.some(c => isElementNode(c) && BLOCK_TAGS.has(String(c.tagName || '').toUpperCase()));
      const inner = serializeChildren(node, depth, ctx);
      if (!inner.trim()) return '';
      if (hasBlockChild) return `\n\n${inner.trim()}\n\n`;
      const cleaned = inner.split('\n').map(line => line.trim()).join('\n').trim();
      return ctx.inListItem ? `${cleaned}\n` : `\n\n${cleaned}\n\n`;
    }

    return serializeChildren(node, depth, ctx);
  }

  function normalizeExtractedMarkdown(raw) {
    const text = String(raw || '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const out = [];
    let fenceChar = '';
    let fenceLen = 0;
    let blankRun = 0;

    for (const line of lines) {
      if (fenceChar) {
        out.push(line);
        const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
          fenceChar = '';
          fenceLen = 0;
        }
        blankRun = 0;
        continue;
      }

      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch) {
        fenceChar = openMatch[2][0];
        fenceLen = openMatch[2].length;
        blankRun = 0;
        out.push(line.replace(/[ \t]+$/, ''));
        continue;
      }

      if (!line.trim()) {
        if (out.length === 0) continue;
        blankRun += 1;
        if (blankRun === 1) out.push('');
        continue;
      }

      blankRun = 0;
      out.push(line.replace(/[ \t]+$/, ''));
    }

    while (out.length && out[out.length - 1] === '') out.pop();
    return out.join('\n');
  }

  function extractThinkingMarkdown(el) {
    if (!el) return '';
    if (typeof el === 'string') return normalizeExtractedMarkdown(el);
    const kids = getChildrenList(el);
    if (!kids.length) return normalizeExtractedMarkdown(String(el.textContent || ''));
    return normalizeExtractedMarkdown(serializeChildren(el, 0));
  }

  function sliceParagraphs(md, isStreaming = false) {
    const input = String(md ?? '').replace(/\r\n/g, '\n');
    if (!input.trim()) {
      return { ready: [], pendingTail: '' };
    }

    const lines = input.split('\n');
    const paragraphs = [];
    let buf = [];
    let fenceChar = '';
    let fenceLen = 0;

    const flushBuf = () => {
      if (!buf.length) return;
      const joined = buf.join('\n').trim();
      if (joined) paragraphs.push(joined);
      buf = [];
    };

    for (const line of lines) {
      if (fenceChar) {
        buf.push(line);
        const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
          fenceChar = '';
          fenceLen = 0;
        }
        continue;
      }

      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch) {
        fenceChar = openMatch[2][0];
        fenceLen = openMatch[2].length;
        buf.push(line);
        continue;
      }

      if (!line.trim()) {
        flushBuf();
        continue;
      }

      buf.push(line);
    }

    const hasUnclosedFence = Boolean(fenceChar);
    flushBuf();

    if (!paragraphs.length) {
      return { ready: [], pendingTail: '' };
    }

    if (!isStreaming) {
      return { ready: paragraphs, pendingTail: '' };
    }

    const endsWithBlankLine = !hasUnclosedFence && /\n[ \t]*\n[ \t]*$/.test(input);
    if (endsWithBlankLine) {
      return { ready: paragraphs, pendingTail: '' };
    }

    return {
      ready: paragraphs.slice(0, -1),
      pendingTail: paragraphs[paragraphs.length - 1]
    };
  }

  function isSafeHttpsUrl(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.trim().replace(/[\u0000-\u001f\u007f]/g, '');
    if (!cleaned || !/^https:\/\//i.test(cleaned)) return '';
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:') return '';
      return parsed.href;
    } catch {
      return '';
    }
  }

  function findClosingDelim(str, from, delim, requireWordBoundary) {
    let idx = str.indexOf(delim, from);
    while (idx !== -1) {
      if (idx > from && str[idx - 1] !== '\\') {
        if (!requireWordBoundary) return idx;
        const after = str[idx + delim.length] || '';
        if (!/[A-Za-z0-9]/.test(after)) return idx;
      }
      idx = str.indexOf(delim, idx + 1);
    }
    return -1;
  }

  function renderInline(parent, text, doc, depth = 0) {
    const str = String(text ?? '');
    if (!str) return;
    if (depth > 8) {
      appendChildSafe(parent, createTextSafe(doc, str));
      return;
    }

    let i = 0;
    let plain = '';
    const flushPlain = () => {
      if (!plain) return;
      appendChildSafe(parent, createTextSafe(doc, plain));
      plain = '';
    };

    while (i < str.length) {
      const ch = str[i];

      // Backslash escape
      if (ch === '\\' && i + 1 < str.length && /[\\`*_{}[\]()#+\-.!~]/.test(str[i + 1])) {
        plain += str[i + 1];
        i += 2;
        continue;
      }

      // Inline code span
      if (ch === '`') {
        let tickLen = 1;
        while (str[i + tickLen] === '`') tickLen += 1;
        const delim = '`'.repeat(tickLen);
        const closeIdx = str.indexOf(delim, i + tickLen);
        if (closeIdx !== -1) {
          flushPlain();
          let codeVal = str.slice(i + tickLen, closeIdx);
          if (codeVal.length >= 2 && codeVal.startsWith(' ') && codeVal.endsWith(' ') && codeVal.trim().length > 0) {
            codeVal = codeVal.slice(1, -1);
          }
          const codeEl = doc.createElement('code');
          codeEl.className = 'agy-md-inline-code';
          codeEl.textContent = codeVal;
          appendChildSafe(parent, codeEl);
          i = closeIdx + tickLen;
          continue;
        }
      }

      // Markdown link [label](url)
      if (ch === '[') {
        const closeBracket = str.indexOf(']', i + 1);
        if (closeBracket !== -1 && str[closeBracket + 1] === '(') {
          let parenDepth = 1;
          let j = closeBracket + 2;
          while (j < str.length && parenDepth > 0) {
            if (str[j] === '(') parenDepth += 1;
            else if (str[j] === ')') parenDepth -= 1;
            j += 1;
          }
          if (parenDepth === 0) {
            const label = str.slice(i + 1, closeBracket);
            const rawUrl = str.slice(closeBracket + 2, j - 1).trim();
            const safeHref = isSafeHttpsUrl(rawUrl);
            flushPlain();
            if (safeHref) {
              const a = doc.createElement('a');
              a.className = 'agy-md-link';
              a.setAttribute('href', safeHref);
              a.setAttribute('target', '_blank');
              a.setAttribute('rel', 'noopener noreferrer');
              renderInline(a, label || safeHref, doc, depth + 1);
              appendChildSafe(parent, a);
            } else {
              renderInline(parent, label || rawUrl, doc, depth + 1);
            }
            i = j;
            continue;
          }
        }
      }

      // Bold + italic (*** or ___)
      if ((ch === '*' || ch === '_') && str.slice(i, i + 3) === ch.repeat(3)) {
        const prevChar = i > 0 ? str[i - 1] : '';
        const boundary = ch === '_';
        if (!boundary || !/[A-Za-z0-9]/.test(prevChar)) {
          const closeIdx = findClosingDelim(str, i + 3, ch.repeat(3), boundary);
          if (closeIdx !== -1 && str.slice(i + 3, closeIdx).trim()) {
            flushPlain();
            const strong = doc.createElement('strong');
            const em = doc.createElement('em');
            renderInline(em, str.slice(i + 3, closeIdx), doc, depth + 1);
            appendChildSafe(strong, em);
            appendChildSafe(parent, strong);
            i = closeIdx + 3;
            continue;
          }
        }
      }

      // Bold (** or __)
      if ((ch === '*' || ch === '_') && str.slice(i, i + 2) === ch.repeat(2)) {
        const prevChar = i > 0 ? str[i - 1] : '';
        const boundary = ch === '_';
        if (!boundary || !/[A-Za-z0-9]/.test(prevChar)) {
          const closeIdx = findClosingDelim(str, i + 2, ch.repeat(2), boundary);
          if (closeIdx !== -1 && str.slice(i + 2, closeIdx).trim()) {
            flushPlain();
            const strong = doc.createElement('strong');
            renderInline(strong, str.slice(i + 2, closeIdx), doc, depth + 1);
            appendChildSafe(parent, strong);
            i = closeIdx + 2;
            continue;
          }
        }
      }

      // Strikethrough (~~)
      if (ch === '~' && str[i + 1] === '~') {
        const closeIdx = findClosingDelim(str, i + 2, '~~', false);
        if (closeIdx !== -1 && str.slice(i + 2, closeIdx).trim()) {
          flushPlain();
          const del = doc.createElement('del');
          renderInline(del, str.slice(i + 2, closeIdx), doc, depth + 1);
          appendChildSafe(parent, del);
          i = closeIdx + 2;
          continue;
        }
      }

      // Italic (* or _)
      if ((ch === '*' || ch === '_') && str[i + 1] !== ch && str[i + 1] && !/\s/.test(str[i + 1])) {
        const prevChar = i > 0 ? str[i - 1] : '';
        const boundary = ch === '_';
        if (!boundary || !/[A-Za-z0-9]/.test(prevChar)) {
          const closeIdx = findClosingDelim(str, i + 1, ch, boundary);
          if (closeIdx !== -1 && !/\s/.test(str[closeIdx - 1])) {
            flushPlain();
            const em = doc.createElement('em');
            renderInline(em, str.slice(i + 1, closeIdx), doc, depth + 1);
            appendChildSafe(parent, em);
            i = closeIdx + 1;
            continue;
          }
        }
      }

      plain += ch;
      i += 1;
    }

    flushPlain();
  }

  const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*$/;
  const HR_RE = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$/;
  const UL_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
  const OL_RE = /^([ \t]*)(\d+)[.)][ \t]+(.*)$/;
  const QUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;

  function renderBlocks(container, md, doc) {
    const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Fenced code block
      const fenceMatch = FENCE_OPEN_RE.exec(line);
      if (fenceMatch) {
        const fenceChar = fenceMatch[2][0];
        const fenceLen = fenceMatch[2].length;
        const lang = fenceMatch[3].trim().split(/\s+/)[0] || '';
        const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
        const codeLines = [];
        i += 1;
        while (i < lines.length) {
          if (closeRe.test(lines[i])) {
            i += 1;
            break;
          }
          codeLines.push(lines[i]);
          i += 1;
        }
        const pre = doc.createElement('pre');
        pre.className = 'agy-md-pre';
        const code = doc.createElement('code');
        code.className = 'agy-md-code';
        if (lang) code.setAttribute('data-lang', lang);
        code.textContent = codeLines.join('\n');
        appendChildSafe(pre, code);
        appendChildSafe(container, pre);
        continue;
      }

      // Heading
      const headingMatch = HEADING_RE.exec(line);
      if (headingMatch) {
        const level = Math.min(6, Math.max(1, headingMatch[1].length));
        const hEl = doc.createElement(`h${level}`);
        hEl.className = `agy-md-h agy-md-h${level}`;
        renderInline(hEl, headingMatch[2], doc);
        appendChildSafe(container, hEl);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (HR_RE.test(line)) {
        const hr = doc.createElement('hr');
        hr.className = 'agy-md-hr';
        appendChildSafe(container, hr);
        i += 1;
        continue;
      }

      // Blockquote
      if (QUOTE_RE.test(line)) {
        const quoteLines = [];
        while (i < lines.length && QUOTE_RE.test(lines[i])) {
          quoteLines.push(QUOTE_RE.exec(lines[i])[1]);
          i += 1;
        }
        const bq = doc.createElement('blockquote');
        bq.className = 'agy-md-quote';
        renderBlocks(bq, quoteLines.join('\n'), doc);
        appendChildSafe(container, bq);
        continue;
      }

      // Unordered or ordered list (with nested list support)
      const ulStart = UL_RE.exec(line);
      const olStart = !ulStart ? OL_RE.exec(line) : null;
      if (ulStart || olStart) {
        const parseList = (minIndent, expectedOrdered) => {
          const firstLine = lines[i];
          const firstOl = expectedOrdered ? OL_RE.exec(firstLine) : null;
          const listEl = doc.createElement(expectedOrdered ? 'ol' : 'ul');
          listEl.className = expectedOrdered ? 'agy-md-ol' : 'agy-md-ul';
          if (expectedOrdered && firstOl) {
            const startNum = Number.parseInt(firstOl[2], 10);
            if (Number.isFinite(startNum) && startNum !== 1) listEl.setAttribute('start', String(startNum));
          }
          const itemRe = expectedOrdered ? OL_RE : UL_RE;

          while (i < lines.length) {
            const cur = lines[i];
            if (!cur.trim()) break;
            const m = itemRe.exec(cur);
            if (!m) break;
            const indentLen = m[1].length;
            if (indentLen < minIndent) break;
            if (indentLen > minIndent) break;

            const itemTextParts = [expectedOrdered ? m[3] : m[2]];
            i += 1;
            const li = doc.createElement('li');
            li.className = 'agy-md-li';

            while (i < lines.length) {
              const next = lines[i];
              if (!next.trim()) break;
              const nextUl = UL_RE.exec(next);
              const nextOl = !nextUl ? OL_RE.exec(next) : null;
              if (nextUl || nextOl) {
                const nextIndent = (nextUl ? nextUl[1] : nextOl[1]).length;
                if (nextIndent > minIndent) {
                  if (itemTextParts.length) {
                    renderInline(li, itemTextParts.join(' '), doc);
                    itemTextParts.length = 0;
                  }
                  appendChildSafe(li, parseList(nextIndent, Boolean(nextOl)));
                  continue;
                }
                break;
              }
              if (FENCE_OPEN_RE.test(next) || HEADING_RE.test(next) || QUOTE_RE.test(next)) {
                break;
              }
              itemTextParts.push(next.trim());
              i += 1;
            }
            if (itemTextParts.length) {
              renderInline(li, itemTextParts.join(' '), doc);
            }
            appendChildSafe(listEl, li);
          }
          return listEl;
        };

        const baseIndent = (ulStart ? ulStart[1] : olStart[1]).length;
        appendChildSafe(container, parseList(baseIndent, Boolean(olStart)));
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (!cur.trim()) break;
        if (paraLines.length > 0 && (
          FENCE_OPEN_RE.test(cur) ||
          HEADING_RE.test(cur) ||
          HR_RE.test(cur) ||
          QUOTE_RE.test(cur) ||
          UL_RE.test(cur) ||
          OL_RE.test(cur)
        )) {
          break;
        }
        paraLines.push(cur);
        i += 1;
      }
      const p = doc.createElement('p');
      p.className = 'agy-md-p';
      for (let k = 0; k < paraLines.length; k++) {
        if (k > 0) appendChildSafe(p, doc.createElement('br'));
        renderInline(p, paraLines[k], doc);
      }
      appendChildSafe(container, p);
    }
  }

  function renderSafeMarkdown(container, md, explicitDoc) {
    if (!container) return;
    const doc = explicitDoc || container.ownerDocument || globalThis.document;
    if (!doc) return;
    clearChildrenSafe(container);
    const input = String(md ?? '');
    if (!input.trim()) return;
    renderBlocks(container, input, doc);
  }

  function buildStylesheet() {
    return `
      [${HIDDEN_SRC_ATTR}="true"]{display:none!important}
      [${BILINGUAL_SRC_ATTR}="true"]{opacity:0.58;margin-bottom:6px;padding-bottom:6px;border-bottom:1px dashed var(--border,rgba(128,128,128,.28))}
      [${TRANSLATE_ROOT_ATTR}="thinking"]{display:block;font:inherit;color:inherit;line-height:inherit}
      [${TRANSLATE_ROOT_ATTR}="thinking"][data-agy-translate-mode="bilingual"]{margin-top:2px}
      .agy-beta-translate-body{font:inherit;line-height:inherit;color:inherit;word-break:break-word}
      .agy-beta-translate-body > :first-child{margin-top:0}
      .agy-beta-translate-body > :last-child{margin-bottom:0}
      .agy-beta-translate-body .agy-md-p{margin:0 0 6px}
      .agy-beta-translate-body .agy-md-h{margin:8px 0 4px;font-weight:var(--agy-fw-semibold,600);line-height:1.35}
      .agy-beta-translate-body .agy-md-h1{font-size:1.12em}
      .agy-beta-translate-body .agy-md-h2{font-size:1.06em}
      .agy-beta-translate-body .agy-md-h3,.agy-beta-translate-body .agy-md-h4,.agy-beta-translate-body .agy-md-h5,.agy-beta-translate-body .agy-md-h6{font-size:1em}
      .agy-beta-translate-body .agy-md-ul,.agy-beta-translate-body .agy-md-ol{margin:0 0 6px;padding-left:1.35em}
      .agy-beta-translate-body .agy-md-ul{list-style:disc}
      .agy-beta-translate-body .agy-md-ol{list-style:decimal}
      .agy-beta-translate-body .agy-md-li{margin:2px 0}
      .agy-beta-translate-body .agy-md-quote{margin:4px 0 6px;padding-left:10px;border-left:2px solid var(--border,rgba(128,128,128,.35));opacity:.9}
      .agy-beta-translate-body .agy-md-hr{border:0;border-top:1px solid var(--border,rgba(128,128,128,.28));margin:8px 0}
      .agy-beta-translate-body .agy-md-inline-code{font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:.9em;padding:1px 4px;border-radius:4px;background:var(--muted,rgba(128,128,128,.14))}
      .agy-beta-translate-body .agy-md-pre{margin:6px 0;padding:8px 10px;border-radius:6px;background:var(--muted,rgba(128,128,128,.14));overflow-x:auto;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:.88em;line-height:1.45}
      .agy-beta-translate-body .agy-md-code{font-family:inherit;white-space:pre}
      .agy-beta-translate-body .agy-md-link{color:var(--primary,#3b82f6);text-decoration:underline;text-underline-offset:2px}
      .agy-beta-translate-bar{display:flex;align-items:center;gap:6px;margin-top:3px;flex-wrap:wrap}
      [${TRANSLATE_ROOT_ATTR}="thinking"][data-agy-translate-placement="top"] .agy-beta-translate-bar{margin-top:0;margin-bottom:6px}
      .agy-beta-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;margin-left:-6px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--muted-foreground,inherit);font-size:11.5px;line-height:1.5;font-weight:var(--agy-fw-medium,500);cursor:pointer;opacity:.76;transition:opacity .15s ease,background-color .15s ease,border-color .15s ease}
      .agy-beta-pill:hover,.agy-beta-pill:focus-visible{opacity:1;background:var(--muted,rgba(128,128,128,.12));border-color:var(--border,rgba(128,128,128,.24))}
      .agy-beta-translate-bar .agy-beta-pill ~ .agy-beta-pill,.agy-beta-translate-bar .agy-beta-error ~ .agy-beta-pill{margin-left:0}
      .agy-beta-translate-btn{margin-left:0;border-color:var(--border,rgba(128,128,128,.28))}
      .agy-beta-status{font-size:11px;color:var(--muted-foreground,inherit);opacity:.72;animation:agy-ghost-breathe 1.8s ease-in-out infinite}
      .agy-beta-error{font-size:11px;color:var(--destructive,#ef4444);opacity:.9}
      [${GHOST_ACTIVE_ATTR}="true"]{position:relative}
      [${GHOST_ACTIVE_ATTR}="true"] > :not([contenteditable="true"]):not([${POWERTOOLS_ROOT_ATTR}]).pointer-events-none,
      [${GHOST_ACTIVE_ATTR}="true"] :not([contenteditable="true"]):not([${POWERTOOLS_ROOT_ATTR}]):is([class*="placeholder"],[data-placeholder],.lexical-placeholder){opacity:0!important}
      [${GHOST_ACTIVE_ATTR}="true"] [contenteditable="true"][data-placeholder]::before{opacity:0!important}
      .agy-beta-ghost-overlay{position:absolute;inset:0;pointer-events:none;user-select:none;color:var(--placeholder,var(--muted-foreground,#8e8e93));opacity:0.78;overflow:hidden;white-space:pre-wrap;word-break:break-word;z-index:1;box-sizing:border-box}
      .agy-beta-ghost-overlay[data-agy-ghost-phase="loading"]{white-space:nowrap;text-overflow:ellipsis;animation:agy-ghost-breathe 1.8s ease-in-out infinite}
      .agy-beta-ghost-overlay[data-agy-ghost-phase="loading"] .agy-beta-ghost-label{transition:opacity 150ms ease}
      .agy-beta-ghost-overlay[data-agy-ghost-phase="ready"]{animation:agy-ghost-enter 140ms ease-out}
      .agy-beta-ghost-overlay .agy-ghost-tab{display:inline-block;font-size:10px;opacity:0.55;margin-left:6px;padding:0 4px;border-radius:4px;border:1px solid currentColor;line-height:1.35;font-family:inherit;font-weight:var(--agy-fw-medium,500);vertical-align:baseline}
      @keyframes agy-ghost-breathe{0%,100%{opacity:0.42}50%{opacity:0.74}}
      @keyframes agy-ghost-enter{from{opacity:0}to{opacity:0.78}}
      @media (prefers-reduced-motion: reduce){.agy-beta-ghost-overlay[data-agy-ghost-phase="loading"],.agy-beta-ghost-overlay[data-agy-ghost-phase="ready"],.agy-beta-status{animation:none!important}.agy-beta-ghost-overlay[data-agy-ghost-phase="loading"]{opacity:0.56}}
    `;
  }

  function hashText(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function mountBetaAi(env = {}) {
    const doc = env.document || globalThis.document;
    const win = env.window || globalThis;
    const getOptions = typeof env.options === 'function' ? env.options : () => ({});
    const getCurrentId = typeof env.currentId === 'function' ? env.currentId : () => '';
    const getIsTurnRunning = typeof env.isTurnRunning === 'function' ? env.isTurnRunning : () => false;
    const getIsCurrentTurnRunning = typeof env.isCurrentTurnRunning === 'function' ? env.isCurrentTurnRunning : getIsTurnRunning;
    const getRunningMainIds = typeof env.runningMainConversationIds === 'function' ? env.runningMainConversationIds : null;
    const subscribe = typeof env.subscribe === 'function' ? env.subscribe : () => () => {};
    const request = typeof env.request === 'function' ? env.request : async () => ({ ok: false, error: 'request unavailable' });
    const uiText = typeof env.uiText === 'function'
      ? env.uiText
      : (zh, en) => (getOptions()?.language === 'en' ? en : zh);

    let disposed = false;
    let reqSeq = 0;
    let mutationTimer = null;
    const scheduleTimeout = (fn, ms) => (typeof win?.setTimeout === 'function' ? win.setTimeout(fn, ms) : setTimeout(fn, ms));
    const cancelTimeout = id => {
      if (id === null || id === undefined) return;
      if (typeof win?.clearTimeout === 'function') win.clearTimeout(id);
      else clearTimeout(id);
    };

    // Style injection
    let styleEl = null;
    if (doc?.head && typeof doc.createElement === 'function') {
      styleEl = doc.createElement('style');
      styleEl.setAttribute(STYLE_ATTR, '');
      styleEl.textContent = buildStylesheet();
      appendChildSafe(doc.head, styleEl);
    }

    // Active RPC tracking
    const activeTranslateRequests = new Map(); // reqId -> { onDelta, block }

    const deltaHandler = (reqId, accumulatedText) => {
      if (disposed) return;
      const entry = activeTranslateRequests.get(reqId);
      if (!entry) return;
      try {
        entry.onDelta(String(accumulatedText ?? ''));
      } catch {}
    };
    const prevDeltaHandler = globalThis.__agyBetaTranslateDelta;
    globalThis.__agyBetaTranslateDelta = deltaHandler;

    function nextReqId(prefix) {
      reqSeq += 1;
      return `${prefix}-${Date.now().toString(36)}-${reqSeq}`;
    }

    function sendAbort(method, reqId) {
      if (!reqId) return;
      try {
        const res = request(method, { reqId }, 5000);
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {}
    }

    function getNormalizedOptions() {
      const raw = getOptions() || {};
      return {
        enabled: raw.enabled !== false,
        language: typeof raw.language === 'string' && raw.language.trim() ? raw.language.trim() : 'zh-CN',
        betaThinkingTranslate: Boolean(raw.betaThinkingTranslate),
        betaActivityTranslate: Boolean(raw.betaActivityTranslate),
        betaThinkingEngine: raw.betaThinkingEngine === 'ai' ? 'ai' : 'free',
        betaThinkingDisplay: raw.betaThinkingDisplay === 'bilingual' ? 'bilingual' : 'replace',
        betaThinkingTrigger: raw.betaThinkingTrigger === 'manual' ? 'manual' : 'auto',
        betaComposerPredict: Boolean(raw.betaComposerPredict),
        betaAiProvider: String(raw.betaAiProvider || ''),
        betaAiModel: String(raw.betaAiModel || ''),
        betaAiTranslateModel: String(raw.betaAiTranslateModel || ''),
        betaAiPredictModel: String(raw.betaAiPredictModel || '')
      };
    }

    function translateConfigKey(opts) {
      return JSON.stringify([
        opts.language,
        opts.betaThinkingEngine,
        opts.betaThinkingEngine === 'ai' ? opts.betaAiProvider : '',
        opts.betaThinkingEngine === 'ai' ? (opts.betaAiTranslateModel || opts.betaAiModel || '') : ''
      ]);
    }

    // LRU memo for translated markdown blocks so collapse/re-expand is instant
    const translationMemo = new Map();
    function memoGet(key) {
      if (!translationMemo.has(key)) return undefined;
      const val = translationMemo.get(key);
      translationMemo.delete(key);
      translationMemo.set(key, val);
      return val;
    }
    function memoSet(key, val) {
      translationMemo.delete(key);
      translationMemo.set(key, val);
      while (translationMemo.size > MEMO_LIMIT) {
        const oldest = translationMemo.keys().next().value;
        if (oldest === undefined) break;
        translationMemo.delete(oldest);
      }
    }
    function lookupCachedBlockTranslation(cfgKey, md) {
      const exact = memoGet(`${cfgKey}\0${md}`);
      if (typeof exact === 'string') return exact;
      const { ready } = sliceParagraphs(md, false);
      if (!ready.length) return null;
      const parts = [];
      for (const p of ready) {
        const hit = memoGet(`${cfgKey}\0${p}`);
        if (typeof hit !== 'string') return null;
        parts.push(hit);
      }
      const joined = parts.join('\n\n');
      memoSet(`${cfgKey}\0${md}`, joined);
      return joined;
    }

    // -----------------------------------------------------------------------
    // Part 1: Thinking-Only Translation
    // -----------------------------------------------------------------------
    const blockByNativeMd = new Map(); // nativeMd -> BlockState
    const observedTargetMap = new Map(); // observedEl -> Set<BlockState>
    const observedInlineMap = new Map(); // observedEl -> Set<InlineState>
    let intersectionObserver = null;

    function findObservableTarget(el) {
      let cur = el;
      while (cur && cur !== doc?.body && cur !== doc?.documentElement) {
        let display = '';
        try {
          display = win?.getComputedStyle?.(cur)?.display || cur.style?.display || '';
        } catch {
          display = cur.style?.display || '';
        }
        if (display !== 'contents') return cur;
        cur = cur.parentElement;
      }
      return el;
    }

    function ensureIntersectionObserver() {
      if (intersectionObserver) return intersectionObserver;
      const IOCtor = win?.IntersectionObserver || globalThis.IntersectionObserver;
      if (typeof IOCtor !== 'function') return null;
      try {
        intersectionObserver = new IOCtor(entries => {
          if (disposed) return;
          for (const entry of entries || []) {
            if (!entry?.isIntersecting) continue;
            const liveOpts = getNormalizedOptions();
            const blocks = observedTargetMap.get(entry.target);
            if (blocks) {
              for (const block of [...blocks]) {
                if (!block.isVisible) {
                  block.isVisible = true;
                  processThinkingBlock(block, liveOpts);
                }
              }
            }
            const inlines = observedInlineMap.get(entry.target);
            if (inlines) {
              for (const item of [...inlines]) {
                if (!item.isVisible) {
                  item.isVisible = true;
                  processInlineItem(item, liveOpts);
                }
              }
            }
          }
        }, { rootMargin: '400px 0px' });
      } catch {
        intersectionObserver = null;
      }
      return intersectionObserver;
    }

    function observeBlock(block) {
      const io = ensureIntersectionObserver();
      if (!io) {
        block.isVisible = true;
        return;
      }
      if (block.observedTarget && block.observedTarget.isConnected) return;
      const target = findObservableTarget(block.nativeMd);
      if (block.observedTarget === target) return;
      unobserveBlock(block);
      block.observedTarget = target;
      let set = observedTargetMap.get(target);
      if (!set) {
        set = new Set();
        observedTargetMap.set(target, set);
        if (!observedInlineMap.has(target)) {
          try { io.observe(target); } catch {}
        }
      }
      set.add(block);
    }

    function unobserveBlock(block) {
      const target = block.observedTarget;
      if (!target) return;
      block.observedTarget = null;
      const set = observedTargetMap.get(target);
      if (!set) return;
      set.delete(block);
      if (set.size === 0) {
        observedTargetMap.delete(target);
        if (!observedInlineMap.has(target)) {
          try { intersectionObserver?.unobserve?.(target); } catch {}
        }
      }
    }

    function isElementHiddenOrClosed(el) {
      if (!el) return true;
      if (hasAttr(el, 'hidden')) return true;
      if (getAttr(el, 'data-state') === 'closed') return true;
      return false;
    }

    function isCandidateThinkingBody(el) {
      if (!el || !isElementNode(el)) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (SKIP_TAGS.has(tag) || tag === 'BUTTON') return false;
      if (hasAttr(el, POWERTOOLS_ROOT_ATTR) || hasAttr(el, TRANSLATE_ROOT_ATTR)) return false;
      if (isElementHiddenOrClosed(el)) return false;
      if (matchesSel(el, FORBIDDEN_THINKING_BODY)) return false;
      if (queryOne(el, FORBIDDEN_THINKING_BODY)) return false;
      return true;
    }

    function findThinkingBody(trigger) {
      if (!trigger) return null;
      if (getAttr(trigger, 'aria-expanded') === 'false' || getAttr(trigger, 'data-state') === 'closed') {
        return null;
      }
      const parent = trigger.parentElement;
      if (!parent) return null;
      if (getAttr(parent, 'data-state') === 'closed') return null;

      const scanSiblingsAfter = (container, afterNode) => {
        const kids = getChildrenList(container).filter(isElementNode);
        const startIdx = kids.indexOf(afterNode);
        if (startIdx === -1) return null;
        for (let i = startIdx + 1; i < kids.length; i++) {
          const sib = kids[i];
          if (!isCandidateThinkingBody(sib)) continue;
          const mdRoot = matchesSel(sib, '[data-markdown-root]') ? sib : queryOne(sib, '[data-markdown-root]');
          const innerContent = mdRoot || queryOne(sib, '.cursor-edit');
          const target = innerContent && !hasAttr(innerContent, POWERTOOLS_ROOT_ATTR) ? innerContent : sib;
          if (!target.parentElement) continue;
          if (!String(target.textContent || '').trim()) continue;
          return { bodyWrapper: sib, nativeMd: target };
        }
        return null;
      };

      const direct = scanSiblingsAfter(parent, trigger);
      if (direct) return direct;

      // Support trigger wrapped in a single-purpose header div inside a collapsible container
      const grandparent = parent.parentElement;
      if (grandparent && !matchesSel(grandparent, FORBIDDEN_THINKING_ANCESTOR)) {
        const triggersInGrand = queryAll(grandparent, THINKING_TRIGGER_SELECTOR);
        if (triggersInGrand.length === 1 && getAttr(grandparent, 'data-state') !== 'closed') {
          return scanSiblingsAfter(grandparent, parent);
        }
      }
      return null;
    }

    function isThinkingStreaming(trigger, bodyWrapper) {
      if (!trigger) return false;
      if (getAttr(trigger, 'data-streaming') === 'true') return true;
      if (getAttr(trigger.parentElement, 'data-streaming') === 'true') return true;
      if (getAttr(bodyWrapper, 'data-streaming') === 'true') return true;
      if (matchesSel(trigger, '.animate-spin, .animate-pulse, [data-streaming="true"]')) return true;
      if (queryOne(trigger, '.animate-spin, .animate-pulse, [data-streaming="true"]')) return true;
      if (bodyWrapper && queryOne(bodyWrapper, '[data-streaming="true"]')) return true;
      const triggerText = String(trigger.textContent || '');
      if (STREAMING_TEXT_RE.test(triggerText)) return true;
      return false;
    }

    function abortBlockRequests(block) {
      if (block.tailTimer !== null) {
        cancelTimeout(block.tailTimer);
        block.tailTimer = null;
      }
      for (const reqId of [...block.inFlightReqIds]) {
        activeTranslateRequests.delete(reqId);
        block.inFlightReqIds.delete(reqId);
        sendAbort('beta.abortTranslate', reqId);
      }
      block.inFlightParas.clear();
    }

    function clearNativeMdAttributes(nativeMd) {
      if (!nativeMd) return;
      nativeMd.removeAttribute?.(HIDDEN_SRC_ATTR);
      nativeMd.removeAttribute?.(BILINGUAL_SRC_ATTR);
    }

    function teardownBlock(block) {
      abortBlockRequests(block);
      unobserveBlock(block);
      clearNativeMdAttributes(block.nativeMd);
      block.rootEl?.remove?.();
      block.rootEl = null;
      block.bodyEl = null;
      block.barEl = null;
      block.placement = '';
      blockByNativeMd.delete(block.nativeMd);
    }

    function ensureBlockDom(block, placeBefore = false) {
      const parent = block.nativeMd.parentElement;
      const desiredPlacement = placeBefore ? 'top' : 'bottom';
      if (block.rootEl && block.rootEl.parentElement === parent) {
        if (block.placement !== desiredPlacement && parent && typeof parent.insertBefore === 'function') {
          const refNode = placeBefore ? block.nativeMd : (block.nativeMd.nextSibling || null);
          if (refNode !== block.rootEl) parent.insertBefore(block.rootEl, refNode);
          block.placement = desiredPlacement;
          block.rootEl.setAttribute('data-agy-translate-placement', desiredPlacement);
        }
        return block.rootEl;
      }
      block.rootEl?.remove?.();
      const rootEl = doc.createElement('div');
      rootEl.setAttribute(TRANSLATE_ROOT_ATTR, 'thinking');
      rootEl.setAttribute(POWERTOOLS_ROOT_ATTR, 'beta-translate');
      rootEl.setAttribute('data-agy-translate-placement', desiredPlacement);

      const bodyEl = doc.createElement('div');
      bodyEl.className = 'agy-beta-translate-body';

      const barEl = doc.createElement('div');
      barEl.className = 'agy-beta-translate-bar';

      appendChildSafe(rootEl, bodyEl);
      appendChildSafe(rootEl, barEl);

      if (parent && typeof parent.insertBefore === 'function') {
        parent.insertBefore(rootEl, placeBefore ? block.nativeMd : (block.nativeMd.nextSibling || null));
      } else {
        appendChildSafe(parent, rootEl);
      }

      block.rootEl = rootEl;
      block.bodyEl = bodyEl;
      block.barEl = barEl;
      block.placement = desiredPlacement;
      return rootEl;
    }

    function renderBlockUi(block, opts) {
      if (disposed || !block.nativeMd?.isConnected) return;
      const mode = opts.betaThinkingDisplay;
      const displayMd = block.liveDisplayText || block.translatedText || '';
      const hasTranslation = Boolean(displayMd.trim());
      const isLoading = block.inFlightReqIds.size > 0;
      const needsManualButton = opts.betaThinkingTrigger === 'manual' && !block.manualRequested && !hasTranslation && !isLoading;
      const placeBefore = Boolean(
        !block.skipped && (
          needsManualButton
          || (opts.betaThinkingTrigger === 'manual' && !hasTranslation && (isLoading || Boolean(block.error)))
          || (hasTranslation && block.showOriginal)
        )
      );
      const rootEl = ensureBlockDom(block, placeBefore);
      rootEl.setAttribute('data-agy-translate-mode', mode);

      // Update nativeMd visibility attributes without touching its child tree
      if (hasTranslation && !block.showOriginal && !block.skipped) {
        if (mode === 'replace') {
          block.nativeMd.setAttribute(HIDDEN_SRC_ATTR, 'true');
          block.nativeMd.removeAttribute(BILINGUAL_SRC_ATTR);
        } else {
          block.nativeMd.removeAttribute(HIDDEN_SRC_ATTR);
          block.nativeMd.setAttribute(BILINGUAL_SRC_ATTR, 'true');
        }
      } else {
        clearNativeMdAttributes(block.nativeMd);
      }

      // Render translated body
      if (hasTranslation && !block.showOriginal && !block.skipped) {
        block.bodyEl.style && (block.bodyEl.style.display = '');
        if (block.lastRenderedMd !== displayMd) {
          renderSafeMarkdown(block.bodyEl, displayMd, doc);
          block.lastRenderedMd = displayMd;
        }
      } else {
        clearChildrenSafe(block.bodyEl);
        block.lastRenderedMd = '';
        if (block.bodyEl.style) block.bodyEl.style.display = 'none';
      }

      // Render subtle control bar
      clearChildrenSafe(block.barEl);

      if (block.skipped) {
        return;
      }

      if (needsManualButton) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'agy-beta-pill agy-beta-translate-btn';
        btn.setAttribute('data-testid', 'agy-thinking-translate-btn');
        btn.textContent = uiText('翻译思考过程', 'Translate thinking');
        btn.addEventListener?.('click', event => {
          event?.stopPropagation?.();
          if (disposed) return;
          block.manualRequested = true;
          block.error = '';
          block.isVisible = true;
          processThinkingBlock(block, getNormalizedOptions());
        });
        appendChildSafe(block.barEl, btn);
        return;
      }

      if (hasTranslation) {
        const toggle = doc.createElement('button');
        toggle.type = 'button';
        toggle.className = 'agy-beta-pill agy-beta-translate-toggle';
        toggle.setAttribute('data-testid', 'agy-thinking-translate-toggle');
        toggle.setAttribute('aria-pressed', String(Boolean(block.showOriginal)));
        toggle.textContent = block.showOriginal
          ? uiText('译文', 'Translated')
          : uiText('原文', 'Original');
        toggle.addEventListener?.('click', event => {
          event?.stopPropagation?.();
          if (disposed) return;
          block.showOriginal = !block.showOriginal;
          renderBlockUi(block, getNormalizedOptions());
        });
        appendChildSafe(block.barEl, toggle);
      }

      if (isLoading) {
        const status = doc.createElement('span');
        status.className = 'agy-beta-status';
        status.textContent = uiText('翻译中...', 'Translating...');
        appendChildSafe(block.barEl, status);
      } else if (block.error) {
        const errEl = doc.createElement('span');
        errEl.className = 'agy-beta-error';
        errEl.textContent = block.error;
        appendChildSafe(block.barEl, errEl);

        const retryBtn = doc.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'agy-beta-pill';
        retryBtn.setAttribute('data-testid', 'agy-thinking-translate-retry');
        retryBtn.textContent = uiText('重试', 'Retry');
        retryBtn.addEventListener?.('click', event => {
          event?.stopPropagation?.();
          if (disposed) return;
          block.error = '';
          block.lastFailedMd = '';
          block.manualRequested = true;
          processThinkingBlock(block, getNormalizedOptions());
        });
        appendChildSafe(block.barEl, retryBtn);
      }
    }

    function composeIncrementalText(block, paragraphs) {
      const parts = [];
      for (const para of paragraphs) {
        if (block.paraCache.has(para)) {
          parts.push(block.paraCache.get(para));
        } else if (block.paraLive.has(para)) {
          parts.push(block.paraLive.get(para));
        }
      }
      return parts.filter(Boolean).join('\n\n');
    }

    function requestParagraphTranslation(block, para, contextPrev, opts, allParas) {
      if (disposed || !para.trim()) return;
      if (block.paraCache.has(para) || block.inFlightParas.has(para)) return;

      const cfgKey = translateConfigKey(opts);
      const memoKey = `${cfgKey}\0${para}`;
      const cached = memoGet(memoKey);
      if (typeof cached === 'string') {
        block.paraCache.set(para, cached);
        block.translatedText = composeIncrementalText(block, allParas);
        block.liveDisplayText = block.translatedText;
        renderBlockUi(block, opts);
        return;
      }

      const reqId = nextReqId('trp');
      block.inFlightParas.add(para);
      block.inFlightReqIds.add(reqId);
      activeTranslateRequests.set(reqId, {
        block,
        onDelta(acc) {
          if (disposed || block.configKey !== cfgKey) return;
          block.paraLive.set(para, acc);
          block.liveDisplayText = composeIncrementalText(block, block.currentIncrementalParas || allParas);
          renderBlockUi(block, getNormalizedOptions());
        }
      });
      renderBlockUi(block, opts);

      Promise.resolve()
        .then(() => request('beta.translateThinking', {
          reqId,
          text: para,
          targetLang: opts.language,
          contextPrev: contextPrev || ''
        }, TRANSLATE_TIMEOUT_MS))
        .then(res => {
          activeTranslateRequests.delete(reqId);
          block.inFlightReqIds.delete(reqId);
          block.inFlightParas.delete(para);
          block.paraLive.delete(para);
          if (disposed || !block.nativeMd?.isConnected || block.configKey !== cfgKey) return;
          if (res?.aborted) return;
          if (res?.ok) {
            const finalText = typeof res.text === 'string' && res.text.trim() ? res.text : para;
            block.paraCache.set(para, finalText);
            memoSet(memoKey, finalText);
            block.error = '';
            const latestParas = block.currentIncrementalParas || allParas;
            block.translatedText = composeIncrementalText(block, latestParas);
            block.liveDisplayText = block.translatedText;
            if (
              !isThinkingStreaming(block.trigger, block.bodyWrapper) &&
              block.inFlightReqIds.size === 0 &&
              block.translatedText.trim() &&
              latestParas.length > 0 &&
              latestParas.every(p => block.paraCache.has(p))
            ) {
              const fullMd = extractThinkingMarkdown(block.nativeMd);
              if (fullMd) {
                block.translatedSourceMd = fullMd;
                memoSet(`${cfgKey}\0${fullMd}`, block.translatedText);
              }
            }
          } else if (res?.error) {
            block.error = String(res.error);
          }
          renderBlockUi(block, getNormalizedOptions());
        })
        .catch(err => {
          activeTranslateRequests.delete(reqId);
          block.inFlightReqIds.delete(reqId);
          block.inFlightParas.delete(para);
          block.paraLive.delete(para);
          if (disposed || !block.nativeMd?.isConnected || block.configKey !== cfgKey) return;
          if (err?.name === 'AbortError') return;
          block.error = err?.message || uiText('翻译失败', 'Translation failed');
          renderBlockUi(block, getNormalizedOptions());
        });
    }

    function requestFullBlockTranslation(block, md, opts) {
      const cfgKey = translateConfigKey(opts);
      const memoKey = `${cfgKey}\0${md}`;
      const cached = lookupCachedBlockTranslation(cfgKey, md);
      if (typeof cached === 'string') {
        block.translatedSourceMd = md;
        block.translatedText = cached;
        block.liveDisplayText = cached;
        block.skipped = false;
        block.error = '';
        renderBlockUi(block, opts);
        return;
      }

      if (block.inFlightFullMd === md && block.inFlightReqIds.size > 0) {
        renderBlockUi(block, opts);
        return;
      }

      abortBlockRequests(block);
      const reqId = nextReqId('trb');
      block.inFlightFullMd = md;
      block.inFlightReqIds.add(reqId);
      block.liveDisplayText = '';
      activeTranslateRequests.set(reqId, {
        block,
        onDelta(acc) {
          if (disposed || block.configKey !== cfgKey || block.inFlightFullMd !== md) return;
          block.liveDisplayText = acc;
          block.skipped = false;
          renderBlockUi(block, getNormalizedOptions());
        }
      });
      renderBlockUi(block, opts);

      Promise.resolve()
        .then(() => request('beta.translateThinking', {
          reqId,
          text: md,
          targetLang: opts.language,
          contextPrev: ''
        }, TRANSLATE_TIMEOUT_MS))
        .then(res => {
          activeTranslateRequests.delete(reqId);
          block.inFlightReqIds.delete(reqId);
          if (block.inFlightFullMd === md) block.inFlightFullMd = '';
          if (disposed || !block.nativeMd?.isConnected || block.configKey !== cfgKey) return;
          if (res?.aborted) return;
          if (res?.ok) {
            block.translatedSourceMd = md;
            block.error = '';
            if (res.skipped) {
              block.skipped = true;
              block.translatedText = '';
              block.liveDisplayText = '';
            } else {
              const out = typeof res.text === 'string' ? res.text : '';
              block.skipped = false;
              block.translatedText = out;
              block.liveDisplayText = out;
              if (out.trim()) memoSet(memoKey, out);
            }
          } else {
            block.lastFailedMd = md;
            block.error = res?.error ? String(res.error) : uiText('翻译失败', 'Translation failed');
          }
          renderBlockUi(block, getNormalizedOptions());
        })
        .catch(err => {
          activeTranslateRequests.delete(reqId);
          block.inFlightReqIds.delete(reqId);
          if (block.inFlightFullMd === md) block.inFlightFullMd = '';
          if (disposed || !block.nativeMd?.isConnected || block.configKey !== cfgKey) return;
          if (err?.name === 'AbortError') return;
          block.lastFailedMd = md;
          block.error = err?.message || uiText('翻译失败', 'Translation failed');
          renderBlockUi(block, getNormalizedOptions());
        });
    }

    function processThinkingBlock(block, opts) {
      if (disposed || !block.nativeMd?.isConnected) return;
      const cfgKey = translateConfigKey(opts);
      if (block.configKey !== cfgKey) {
        abortBlockRequests(block);
        block.configKey = cfgKey;
        block.paraCache.clear();
        block.paraLive.clear();
        block.usedIncremental = false;
        block.translatedSourceMd = '';
        block.translatedText = '';
        block.liveDisplayText = '';
        block.lastPendingTail = '';
        block.skipped = false;
        block.error = '';
        block.lastFailedMd = '';
      }

      const md = extractThinkingMarkdown(block.nativeMd);
      if (!md) return;

      const streaming = isThinkingStreaming(block.trigger, block.bodyWrapper);
      const shouldTranslate = opts.betaThinkingTrigger === 'auto'
        ? block.isVisible
        : block.manualRequested;

      if (opts.betaThinkingTrigger === 'auto' && !streaming && !block.isVisible) {
        const cachedHit = lookupCachedBlockTranslation(cfgKey, md);
        if (typeof cachedHit === 'string') {
          block.translatedSourceMd = md;
          block.translatedText = cachedHit;
          block.liveDisplayText = cachedHit;
          block.skipped = false;
          block.error = '';
          renderBlockUi(block, opts);
          return;
        }
      }

      if (!shouldTranslate) {
        renderBlockUi(block, opts);
        return;
      }

      if (streaming || block.usedIncremental) {
        block.usedIncremental = true;
        const { ready, pendingTail } = sliceParagraphs(md, streaming);
        const activeList = pendingTail && !streaming ? [...ready, pendingTail] : [...ready];
        block.currentIncrementalParas = pendingTail ? [...ready, pendingTail] : [...ready];

        for (let idx = 0; idx < activeList.length; idx++) {
          const para = activeList[idx];
          const prevPara = idx > 0 ? activeList[idx - 1] : '';
          const contextPrev = prevPara ? prevPara.slice(-240) : '';
          requestParagraphTranslation(block, para, contextPrev, opts, block.currentIncrementalParas);
        }

        if (streaming && pendingTail) {
          if (block.lastPendingTail !== pendingTail) {
            block.lastPendingTail = pendingTail;
            if (block.tailTimer !== null) {
              cancelTimeout(block.tailTimer);
              block.tailTimer = null;
            }
            const capturedTail = pendingTail;
            const prevPara = ready.length ? ready[ready.length - 1] : '';
            const contextPrev = prevPara ? prevPara.slice(-240) : '';
            block.tailTimer = scheduleTimeout(() => {
              block.tailTimer = null;
              if (disposed || !block.nativeMd?.isConnected) return;
              const liveOpts = getNormalizedOptions();
              if (!liveOpts.enabled || !liveOpts.betaThinkingTranslate) return;
              if (block.lastPendingTail !== capturedTail) return;
              requestParagraphTranslation(block, capturedTail, contextPrev, liveOpts, block.currentIncrementalParas || [...ready, capturedTail]);
            }, STREAM_TAIL_FLUSH_MS);
          }
        } else {
          block.lastPendingTail = '';
          if (block.tailTimer !== null) {
            cancelTimeout(block.tailTimer);
            block.tailTimer = null;
          }
        }

        block.translatedText = composeIncrementalText(block, block.currentIncrementalParas);
        block.liveDisplayText = block.translatedText;
        if (
          !streaming &&
          block.inFlightReqIds.size === 0 &&
          block.translatedText.trim() &&
          block.currentIncrementalParas.length > 0 &&
          block.currentIncrementalParas.every(p => block.paraCache.has(p))
        ) {
          block.translatedSourceMd = md;
          memoSet(`${cfgKey}\0${md}`, block.translatedText);
        }
        renderBlockUi(block, opts);
        return;
      }

      if (block.translatedSourceMd === md || block.lastFailedMd === md) {
        renderBlockUi(block, opts);
        return;
      }

      requestFullBlockTranslation(block, md, opts);
    }

    function collectThinkingTriggers() {
      const views = queryAll(doc, VIEW_ROOT_SELECTOR);
      const scopes = views.length ? views : (doc ? [doc] : []);
      const seen = new Set();
      const out = [];
      for (const scope of scopes) {
        for (const trigger of queryAll(scope, THINKING_TRIGGER_SELECTOR)) {
          if (!trigger || seen.has(trigger)) continue;
          if (closestSel(trigger, `[${POWERTOOLS_ROOT_ATTR}]`)) continue;
          seen.add(trigger);
          out.push(trigger);
        }
      }
      return out;
    }

    function syncThinkingTranslation(opts) {
      if (!opts.enabled || !opts.betaThinkingTranslate) {
        for (const block of [...blockByNativeMd.values()]) {
          teardownBlock(block);
        }
        if (intersectionObserver) {
          try { intersectionObserver.disconnect(); } catch {}
          intersectionObserver = null;
          observedTargetMap.clear();
          observedInlineMap.clear();
        }
        return;
      }

      const activeNativeMds = new Set();
      const triggers = collectThinkingTriggers();
      for (const trigger of triggers) {
        const found = findThinkingBody(trigger);
        if (!found) continue;
        const { bodyWrapper, nativeMd } = found;
        activeNativeMds.add(nativeMd);

        let block = blockByNativeMd.get(nativeMd);
        if (!block) {
          block = {
            trigger,
            bodyWrapper,
            nativeMd,
            rootEl: null,
            bodyEl: null,
            barEl: null,
            observedTarget: null,
            isVisible: false,
            manualRequested: false,
            showOriginal: false,
            usedIncremental: false,
            configKey: translateConfigKey(opts),
            paraCache: new Map(),
            paraLive: new Map(),
            inFlightParas: new Set(),
            inFlightReqIds: new Set(),
            inFlightFullMd: '',
            currentIncrementalParas: null,
            tailTimer: null,
            lastPendingTail: '',
            translatedSourceMd: '',
            translatedText: '',
            liveDisplayText: '',
            lastRenderedMd: '',
            skipped: false,
            error: '',
            lastFailedMd: ''
          };
          blockByNativeMd.set(nativeMd, block);
        } else {
          block.trigger = trigger;
          block.bodyWrapper = bodyWrapper;
        }

        observeBlock(block);
        processThinkingBlock(block, opts);
      }

      // Teardown detached or collapsed thinking blocks
      for (const [nativeMd, block] of [...blockByNativeMd.entries()]) {
        if (!activeNativeMds.has(nativeMd) || !nativeMd.isConnected) {
          teardownBlock(block);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Part 1B: Inline Activity Translation (Steps, Focus Headers, Tool Summaries & Tooltips)
    // -----------------------------------------------------------------------
    const inlineByLeaf = new Map(); // leafEl -> InlineState
    const inlineByTextNode = new WeakMap(); // textNode -> InlineState
    const inlinePendingByKey = new Map(); // memoKey -> { inFlightReqId, waiters: Set<InlineState>, cfgKey, core, targetLang }
    const inlineActiveBatches = new Map(); // reqId -> Set<memoKey>
    let inlineBatchTimer = null;

    function isInlineActive(opts) {
      return Boolean(
        opts &&
        opts.enabled &&
        opts.betaThinkingTranslate &&
        opts.betaActivityTranslate &&
        opts.betaThinkingTrigger !== 'manual'
      );
    }

    function observeInlineItem(item) {
      const io = ensureIntersectionObserver();
      if (!io) {
        item.isVisible = true;
        return;
      }
      if (item.observedTarget && item.observedTarget.isConnected) return;
      const target = findObservableTarget(item.titleHost || item.leafEl);
      if (item.observedTarget === target) return;
      unobserveInlineItem(item);
      item.observedTarget = target;
      let set = observedInlineMap.get(target);
      if (!set) {
        set = new Set();
        observedInlineMap.set(target, set);
        if (!observedTargetMap.has(target)) {
          try { io.observe(target); } catch {}
        }
      }
      set.add(item);
    }

    function unobserveInlineItem(item) {
      const target = item.observedTarget;
      if (!target) return;
      item.observedTarget = null;
      const set = observedInlineMap.get(target);
      if (!set) return;
      set.delete(item);
      if (set.size === 0) {
        observedInlineMap.delete(target);
        if (!observedTargetMap.has(target)) {
          try { intersectionObserver?.unobserve?.(target); } catch {}
        }
      }
    }

    function composeInlineRendered(origRaw, translatedCore, exitCode, lang) {
      const raw = String(origRaw || '');
      const trimmedOrig = raw.trim();
      const idx = raw.indexOf(trimmedOrig);
      const lead = idx > 0 ? raw.slice(0, idx) : '';
      const trail = idx >= 0 ? raw.slice(idx + trimmedOrig.length) : '';
      let body = '';
      if (translatedCore && exitCode) {
        body = `${translatedCore} - ${formatInlineExitCode(exitCode, lang)}`;
      } else if (translatedCore) {
        body = translatedCore;
      } else if (exitCode) {
        const { core } = splitInlineText(trimmedOrig);
        body = core ? `${core} - ${formatInlineExitCode(exitCode, lang)}` : formatInlineExitCode(exitCode, lang);
      } else {
        body = trimmedOrig;
      }
      return `${lead}${body}${trail}`;
    }

    function inspectTooltipOwnership(titleHost) {
      if (!titleHost) {
        return {
          tooltipManaged: false,
          hadNativeTitle: false,
          prevTitleAttr: null,
          origTitle: '',
          prevTipPlace: null
        };
      }
      const hasInlineMarker = hasAttr(titleHost, INLINE_HOST_ATTR);
      const hasNativeTitleProp = hasAttr(titleHost, 'data-agy-native-title');
      const hasExternalPtTip = hasAttr(titleHost, 'data-pt-tip') && !hasInlineMarker;
      const hasTitleAttr = hasAttr(titleHost, 'title');
      const currentTitleAttr = hasTitleAttr ? getAttr(titleHost, 'title') : null;
      const i18nOrigAttr = hasAttr(titleHost, 'data-agy-original-title')
        ? getAttr(titleHost, 'data-agy-original-title')
        : '';

      // Respect native-ui.js or external data-pt-tip owners without ever touching them
      if (hasNativeTitleProp || hasExternalPtTip) {
        return {
          tooltipManaged: false,
          hadNativeTitle: hasTitleAttr,
          prevTitleAttr: currentTitleAttr,
          origTitle: getAttr(titleHost, 'data-agy-native-title') || i18nOrigAttr || (currentTitleAttr || ''),
          prevTipPlace: hasAttr(titleHost, 'data-pt-tip-place') ? getAttr(titleHost, 'data-pt-tip-place') : null
        };
      }

      // Respect native-i18n.js when it has already localized the title attribute
      if (i18nOrigAttr && currentTitleAttr !== null && currentTitleAttr !== i18nOrigAttr) {
        return {
          tooltipManaged: false,
          hadNativeTitle: true,
          prevTitleAttr: currentTitleAttr,
          origTitle: i18nOrigAttr,
          prevTipPlace: hasAttr(titleHost, 'data-pt-tip-place') ? getAttr(titleHost, 'data-pt-tip-place') : null
        };
      }

      return {
        tooltipManaged: true,
        hadNativeTitle: hasTitleAttr,
        prevTitleAttr: currentTitleAttr,
        origTitle: i18nOrigAttr || (currentTitleAttr !== null ? currentTitleAttr : ''),
        prevTipPlace: hasAttr(titleHost, 'data-pt-tip-place') ? getAttr(titleHost, 'data-pt-tip-place') : null
      };
    }

    function syncInlineTooltip(item, opts) {
      const host = item.titleHost;
      if (!item.tooltipManaged || !host || !host.isConnected) return;
      // Re-check external ownership in case native-ui.js or native-i18n.js took ownership dynamically
      if (hasAttr(host, 'data-agy-native-title')) return;
      if (hasAttr(host, 'data-pt-tip') && !item.tooltipApplied && !hasAttr(host, INLINE_HOST_ATTR)) return;

      const origTip = String(item.origTitle || item.origText || '').trim();
      const renderedTip = String(item.renderedTooltip || item.renderedText || '').trim();
      if (!origTip && !renderedTip) return;

      // Never attach data-pt-tip to [data-testid="agent-loading"] unless it actually got translated with a different original
      if (item.kind === 'loading' && (!renderedTip || !origTip || renderedTip === origTip)) {
        return;
      }
      // Never mutate tooltip if nothing actually changed and there was no native title to translate
      if (!item.hadNativeTitle && renderedTip === origTip) {
        return;
      }

      const mode = opts?.betaThinkingDisplay === 'bilingual' ? 'bilingual' : 'replace';
      let tipVal = '';
      if (item.kind === 'loading' && !item.hadNativeTitle) {
        tipVal = mode === 'bilingual' ? `${renderedTip}\n${origTip}` : origTip;
      } else {
        tipVal = (mode === 'bilingual' && renderedTip && origTip && renderedTip !== origTip)
          ? `${renderedTip}\n${origTip}`
          : (renderedTip || origTip);
      }
      if (!tipVal) return;

      if (host.hasAttribute?.('title')) {
        host.removeAttribute?.('title');
      }
      if (host.getAttribute?.('data-pt-tip') !== tipVal) {
        host.setAttribute?.('data-pt-tip', tipVal);
      }
      if (!host.hasAttribute?.('data-pt-tip-place')) {
        host.setAttribute?.('data-pt-tip-place', 'top');
      }
      if (!host.hasAttribute?.(INLINE_HOST_ATTR)) {
        host.setAttribute?.(INLINE_HOST_ATTR, '1');
      }
      item.tooltipApplied = true;
      item.appliedDisplayMode = mode;
    }

    function applyInlineTranslation(item, translatedCore, opts) {
      if (disposed || !item.leafEl?.isConnected) return;
      const textNode = findPrimaryTextNode(item.leafEl) || item.textNode;
      if (!textNode || !textNode.isConnected) return;
      item.textNode = textNode;
      inlineByTextNode.set(textNode, item);

      const { exitCode } = splitInlineText(item.origText);
      const rendered = composeInlineRendered(item.origText, translatedCore, exitCode, opts.language);
      const mode = opts.betaThinkingDisplay === 'bilingual' ? 'bilingual' : 'replace';
      item.translatedCore = translatedCore || '';
      item.renderedText = rendered;
      item.appliedDisplayMode = mode;

      // Zero DOM mutation if translated output equals original text and no tooltip update is needed
      const textChanged = rendered !== item.origText;
      let nextRenderedTip = '';
      if (item.titleHost && item.titleHost.isConnected && item.tooltipManaged) {
        if (item.origTitle && item.origTitle.trim() !== item.origText.trim()) {
          const titleSplit = splitInlineText(item.origTitle);
          nextRenderedTip = composeInlineRendered(item.origTitle, translatedCore, titleSplit.exitCode, opts.language).trim();
        } else {
          nextRenderedTip = rendered.trim();
        }
      }
      const origTipTrimmed = String(item.origTitle || item.origText || '').trim();
      const tooltipChanged = Boolean(nextRenderedTip && origTipTrimmed && nextRenderedTip !== origTipTrimmed);

      if (!textChanged && !tooltipChanged) {
        item.skipped = true;
        item.lastRenderedText = item.origText;
        unobserveInlineItem(item);
        return;
      }

      item.lastRenderedText = rendered;
      if (!item.leafEl.hasAttribute?.(INLINE_HOST_ATTR)) {
        item.leafEl.setAttribute?.(INLINE_HOST_ATTR, '1');
      }
      if (textNode.nodeValue !== rendered) {
        textNode.nodeValue = rendered;
      }

      if (item.titleHost && item.titleHost.isConnected && item.tooltipManaged) {
        item.renderedTooltip = nextRenderedTip;
        syncInlineTooltip(item, opts);
      }
    }

    function teardownInlineItem(item) {
      unobserveInlineItem(item);
      if (item.pendingMemoKey) {
        const entry = inlinePendingByKey.get(item.pendingMemoKey);
        if (entry) {
          entry.waiters.delete(item);
          if (entry.waiters.size === 0 && !entry.inFlightReqId) {
            inlinePendingByKey.delete(item.pendingMemoKey);
          }
        }
        item.pendingMemoKey = '';
      }
      if (item.textNode?.isConnected && item.textNode.nodeValue === item.lastRenderedText && item.origText !== item.lastRenderedText) {
        item.textNode.nodeValue = item.origText;
      }
      if (item.titleHost?.isConnected) {
        if (item.tooltipApplied) {
          if (item.hadNativeTitle && item.prevTitleAttr !== null) {
            item.titleHost.setAttribute?.('title', item.prevTitleAttr);
          }
          item.titleHost.removeAttribute?.('data-pt-tip');
          if (item.prevTipPlace !== null) {
            item.titleHost.setAttribute?.('data-pt-tip-place', item.prevTipPlace);
          } else {
            item.titleHost.removeAttribute?.('data-pt-tip-place');
          }
          item.tooltipApplied = false;
        }
        item.titleHost.removeAttribute?.(INLINE_HOST_ATTR);
      }
      item.leafEl?.removeAttribute?.(INLINE_HOST_ATTR);
      inlineByLeaf.delete(item.leafEl);
    }

    function abortAllInlineRequests() {
      if (inlineBatchTimer !== null) {
        cancelTimeout(inlineBatchTimer);
        inlineBatchTimer = null;
      }
      inlinePendingByKey.clear();
      for (const reqId of [...inlineActiveBatches.keys()]) {
        inlineActiveBatches.delete(reqId);
        sendAbort('beta.abortTranslate', reqId);
      }
    }

    function scheduleInlineFlush() {
      if (disposed || inlineBatchTimer !== null) return;
      inlineBatchTimer = scheduleTimeout(() => {
        inlineBatchTimer = null;
        flushInlineBatches();
      }, INLINE_BATCH_DEBOUNCE_MS);
    }

    function flushInlineBatches() {
      if (disposed) return;
      const liveOpts = getNormalizedOptions();
      if (!isInlineActive(liveOpts)) return;
      const maxBatches = liveOpts.betaThinkingEngine === 'ai' ? 1 : 2;
      while (inlineActiveBatches.size < maxBatches) {
        const ready = [];
        let batchCfgKey = '';
        let batchLang = '';
        for (const [memoKey, entry] of [...inlinePendingByKey.entries()]) {
          if (entry.inFlightReqId) continue;
          const liveWaiters = [...entry.waiters].filter(w => w.leafEl?.isConnected && w.configKey === entry.cfgKey);
          if (liveWaiters.length === 0) {
            inlinePendingByKey.delete(memoKey);
            continue;
          }
          if (!batchCfgKey) {
            batchCfgKey = entry.cfgKey;
            batchLang = entry.targetLang;
          } else if (entry.cfgKey !== batchCfgKey) {
            continue;
          }
          ready.push({ memoKey, entry });
          if (ready.length >= INLINE_BATCH_MAX) break;
        }
        if (ready.length === 0) break;

        const reqId = nextReqId('trb');
        const keySet = new Set();
        for (const { memoKey, entry } of ready) {
          entry.inFlightReqId = reqId;
          keySet.add(memoKey);
        }
        inlineActiveBatches.set(reqId, keySet);

        const texts = ready.map(r => r.entry.core);
        Promise.resolve()
          .then(() => request('beta.translateBatch', {
            reqId,
            texts,
            targetLang: batchLang
          }, TRANSLATE_TIMEOUT_MS))
          .then(res => {
            inlineActiveBatches.delete(reqId);
            if (disposed) return;
            const postOpts = getNormalizedOptions();
            const active = isInlineActive(postOpts);
            const results = Array.isArray(res?.results) ? res.results : [];
            for (let i = 0; i < ready.length; i++) {
              const { memoKey, entry } = ready[i];
              inlinePendingByKey.delete(memoKey);
              const itemRes = results[i];
              let outCore = '';
              const ok = Boolean(res?.ok && itemRes && typeof itemRes.text === 'string');
              if (ok) {
                outCore = itemRes.skipped ? entry.core : (itemRes.text.trim() || entry.core);
                memoSet(memoKey, outCore);
              }
              for (const waiter of [...entry.waiters]) {
                if (waiter.pendingMemoKey === memoKey) waiter.pendingMemoKey = '';
                if (!active || !waiter.leafEl?.isConnected || waiter.configKey !== entry.cfgKey) continue;
                if (ok) {
                  applyInlineTranslation(waiter, outCore, postOpts);
                } else if (!res?.aborted) {
                  waiter.lastFailedCore = entry.core;
                }
              }
            }
            if (active && inlinePendingByKey.size > 0) flushInlineBatches();
          })
          .catch(() => {
            inlineActiveBatches.delete(reqId);
            if (disposed) return;
            const postOpts = getNormalizedOptions();
            for (const { memoKey, entry } of ready) {
              inlinePendingByKey.delete(memoKey);
              for (const waiter of [...entry.waiters]) {
                if (waiter.pendingMemoKey === memoKey) waiter.pendingMemoKey = '';
                if (waiter.leafEl?.isConnected && waiter.configKey === entry.cfgKey) {
                  waiter.lastFailedCore = entry.core;
                }
              }
            }
            if (isInlineActive(postOpts) && inlinePendingByKey.size > 0) flushInlineBatches();
          });
      }
    }

    function processInlineItem(item, opts) {
      if (disposed || !item.leafEl?.isConnected) return;
      const cfgKey = translateConfigKey(opts);
      const displayMode = opts.betaThinkingDisplay === 'bilingual' ? 'bilingual' : 'replace';

      if (
        item.configKey === cfgKey &&
        item.appliedDisplayMode === displayMode &&
        (item.translatedCore || item.skipped) &&
        item.textNode?.isConnected &&
        item.textNode.nodeValue === item.lastRenderedText
      ) {
        return;
      }

      if (item.configKey !== cfgKey) {
        if (item.pendingMemoKey) {
          const prevEntry = inlinePendingByKey.get(item.pendingMemoKey);
          if (prevEntry) {
            prevEntry.waiters.delete(item);
            if (prevEntry.waiters.size === 0 && !prevEntry.inFlightReqId) {
              inlinePendingByKey.delete(item.pendingMemoKey);
            }
          }
          item.pendingMemoKey = '';
        }
        item.configKey = cfgKey;
        item.translatedCore = '';
        item.renderedText = '';
        item.renderedTooltip = '';
        item.lastFailedCore = '';
        item.skipped = false;
        item.appliedDisplayMode = '';
        if (item.textNode?.isConnected && item.textNode.nodeValue !== item.origText) {
          item.textNode.nodeValue = item.origText;
          item.lastRenderedText = item.origText;
        }
        if (item.tooltipApplied && item.titleHost?.isConnected) {
          if (item.hadNativeTitle && item.prevTitleAttr !== null) {
            item.titleHost.setAttribute?.('title', item.prevTitleAttr);
          }
          item.titleHost.removeAttribute?.('data-pt-tip');
          if (item.prevTipPlace !== null) {
            item.titleHost.setAttribute?.('data-pt-tip-place', item.prevTipPlace);
          } else {
            item.titleHost.removeAttribute?.('data-pt-tip-place');
          }
          item.tooltipApplied = false;
        }
      }

      // Evaluate skip conditions BEFORE any DOM mutation, tooltip sync, or IntersectionObserver registration
      const { core, exitCode } = splitInlineText(item.origText);
      const skipCore = !core || shouldSkipInlineCore(core, opts.language);

      if (skipCore) {
        if (exitCode && opts.language !== 'en') {
          item.skipped = true;
          applyInlineTranslation(item, core, opts);
        } else {
          teardownInlineItem(item);
        }
        return;
      }

      // Fast path: display mode toggle on an already-translated item
      if (item.translatedCore && item.configKey === cfgKey) {
        applyInlineTranslation(item, item.translatedCore, opts);
        return;
      }

      const memoKey = `${cfgKey}\0${core}`;
      const cached = memoGet(memoKey);
      if (typeof cached === 'string') {
        applyInlineTranslation(item, cached, opts);
        return;
      }

      observeInlineItem(item);
      if (!item.isVisible) return;
      if (item.lastFailedCore === core) return;

      const existing = inlinePendingByKey.get(memoKey);
      if (existing) {
        existing.waiters.add(item);
        item.pendingMemoKey = memoKey;
        return;
      }

      item.pendingMemoKey = memoKey;
      inlinePendingByKey.set(memoKey, {
        inFlightReqId: '',
        waiters: new Set([item]),
        cfgKey,
        core,
        targetLang: opts.language
      });
      scheduleInlineFlush();
    }

    function collectInlineCandidates() {
      const views = queryAll(doc, VIEW_ROOT_SELECTOR);
      const scopes = views.length ? views : (doc ? [doc] : []);
      const seen = new Set();
      const out = [];
      const addCandidate = (leafEl, titleHost, kind) => {
        if (!leafEl || seen.has(leafEl)) return;
        if (closestSel(leafEl, INLINE_EXCLUDED_ANCESTOR)) return;
        if (getAttr(leafEl, 'aria-hidden') === 'true') return;
        const textNode = findPrimaryTextNode(leafEl);
        if (!textNode) return;
        seen.add(leafEl);
        out.push({ leafEl, textNode, titleHost: titleHost || null, kind });
      };

      for (const scope of scopes) {
        for (const span of queryAll(scope, `[data-testid="step-plan"] [data-testid="step-plan-item"] span[title], [data-testid="step-plan"] [data-testid="step-plan-item"] span[${INLINE_HOST_ATTR}]`)) {
          addCandidate(span, span, 'step');
        }
        for (const btn of queryAll(scope, 'button[data-testid="tool-group-collapsible"]')) {
          const titleSpan = queryOne(btn, `span[title], span[${INLINE_HOST_ATTR}]`);
          if (titleSpan) {
            const shimmer = queryOne(titleSpan, '.shimmer-text-content');
            addCandidate(shimmer || titleSpan, titleSpan, 'focus');
          } else {
            const shimmer = queryOne(btn, '.shimmer-text-content');
            if (shimmer) addCandidate(shimmer, null, 'focus');
          }
        }
        for (const loading of queryAll(scope, '[data-testid="agent-loading"]')) {
          const shimmer = queryOne(loading, '.shimmer-text-content');
          addCandidate(shimmer || loading, loading, 'loading');
        }
        for (const span of queryAll(scope, `button[aria-expanded] span.truncate[title], button[aria-expanded] span.truncate[${INLINE_HOST_ATTR}], [role="button"][aria-expanded] span.truncate[title], [role="button"][aria-expanded] span.truncate[${INLINE_HOST_ATTR}]`)) {
          if (closestSel(span, '[data-testid="tool-group-collapsible"], [data-testid="step-plan"]')) continue;
          addCandidate(span, span, 'summary');
        }
      }
      return out;
    }

    function syncInlineTranslation(opts) {
      if (!isInlineActive(opts)) {
        if (inlineBatchTimer !== null || inlineActiveBatches.size > 0 || inlinePendingByKey.size > 0) {
          abortAllInlineRequests();
        }
        if (inlineByLeaf.size > 0) {
          for (const item of [...inlineByLeaf.values()]) {
            teardownInlineItem(item);
          }
        }
        return;
      }

      const activeLeaves = new Set();
      const candidates = collectInlineCandidates();
      for (const { leafEl, textNode, titleHost, kind } of candidates) {
        const currentText = String(textNode.nodeValue || '');
        let item = inlineByLeaf.get(leafEl);

        if (!item) {
          // Pre-check skip BEFORE allocating state, setting attributes, or observing IO
          const { core, exitCode } = splitInlineText(currentText);
          const skipCore = !core || shouldSkipInlineCore(core, opts.language);
          if (skipCore && (!exitCode || opts.language === 'en')) {
            continue;
          }

          const tipInfo = inspectTooltipOwnership(titleHost);
          item = {
            leafEl,
            textNode,
            titleHost,
            kind,
            tooltipManaged: tipInfo.tooltipManaged,
            tooltipApplied: false,
            hadNativeTitle: tipInfo.hadNativeTitle,
            prevTitleAttr: tipInfo.prevTitleAttr,
            prevTipPlace: tipInfo.prevTipPlace,
            origText: currentText,
            origTitle: tipInfo.origTitle,
            lastRenderedText: currentText,
            translatedCore: '',
            renderedText: '',
            renderedTooltip: '',
            appliedDisplayMode: '',
            skipped: false,
            configKey: translateConfigKey(opts),
            observedTarget: null,
            isVisible: false,
            pendingMemoKey: '',
            lastFailedCore: ''
          };
          inlineByLeaf.set(leafEl, item);
          inlineByTextNode.set(textNode, item);
        } else {
          item.titleHost = titleHost;
          item.kind = kind;
          const currentTitleAttr = titleHost && titleHost.hasAttribute?.('title')
            ? String(titleHost.getAttribute('title') || '')
            : null;
          if (item.textNode !== textNode || currentText !== item.lastRenderedText) {
            if (item.pendingMemoKey) {
              const prevEntry = inlinePendingByKey.get(item.pendingMemoKey);
              if (prevEntry) {
                prevEntry.waiters.delete(item);
                if (prevEntry.waiters.size === 0 && !prevEntry.inFlightReqId) {
                  inlinePendingByKey.delete(item.pendingMemoKey);
                }
              }
              item.pendingMemoKey = '';
            }
            item.textNode = textNode;
            inlineByTextNode.set(textNode, item);
            item.origText = currentText;
            item.lastRenderedText = currentText;
            item.translatedCore = '';
            item.renderedText = '';
            item.renderedTooltip = '';
            item.appliedDisplayMode = '';
            item.skipped = false;
            item.lastFailedCore = '';
            if (currentTitleAttr !== null) {
              const tipInfo = inspectTooltipOwnership(titleHost);
              item.tooltipManaged = tipInfo.tooltipManaged;
              item.hadNativeTitle = tipInfo.hadNativeTitle;
              item.prevTitleAttr = tipInfo.prevTitleAttr;
              item.origTitle = tipInfo.origTitle;
            }
          } else if (currentTitleAttr !== null && currentTitleAttr !== item.prevTitleAttr) {
            const tipInfo = inspectTooltipOwnership(titleHost);
            item.tooltipManaged = tipInfo.tooltipManaged;
            item.hadNativeTitle = tipInfo.hadNativeTitle;
            item.prevTitleAttr = tipInfo.prevTitleAttr;
            item.origTitle = tipInfo.origTitle;
            item.appliedDisplayMode = '';
            if (item.translatedCore && item.tooltipManaged) {
              const titleSplit = splitInlineText(item.origTitle);
              item.renderedTooltip = composeInlineRendered(item.origTitle, item.translatedCore, titleSplit.exitCode, opts.language).trim();
            }
          }
        }

        activeLeaves.add(leafEl);
        processInlineItem(item, opts);
      }

      for (const [leafEl, item] of [...inlineByLeaf.entries()]) {
        if (!activeLeaves.has(leafEl) || !leafEl.isConnected) {
          teardownInlineItem(item);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Part 2: Empty-Composer Inline Gray Ghost Text Prediction (Main + Side Question)
    // -----------------------------------------------------------------------
    const wasRunningByConv = new Map();
    const knownRunningMainIds = new Set();
    const bgSettleTimers = new Map();
    const inFlightByConv = new Map(); // convKey -> reqState
    const bgStateByConv = new Map(); // convKey -> { suggestion, signature, configKey }
    const pendingAutoPredictOnSwitch = new Set();
    const turnStateByKey = new Map(); // `${convKey}\0${turnId}` -> { suggestion, dismissedByEscape, failedAt, configKey }
    const diskLookupKeys = new Set();
    let isComposing = false;

    function createPredictSlot(slotKey) {
      return {
        slotKey,
        activeGhost: null, // { phase, suggestion, conversationId, turnId, editor, container, overlay, labelSpan }
        activePredictReq: null,
        loadingGraceTimer: null,
        loadingRotateTimer: null,
        loadingFadeTimer: null,
        lastLoadingPhraseIdx: -1,
        lastConversationKey: '',
        lastTurnId: '',
        lastStepCount: 0,
        sawActivityOnConv: false,
        lastConvSwitchAt: 0,
        lastExternalTabKeyAt: 0
      };
    }

    const mainSlot = createPredictSlot('main');
    const sideSlot = createPredictSlot('side');
    const predictSlots = [mainSlot, sideSlot];

    function normalizeSigText(raw) {
      return String(raw || '')
        .replace(/\r\n/g, '\n')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[`*_~#>]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    }

    function computeTurnSignature(turns) {
      if (!Array.isArray(turns) || !turns.length) return '';
      const latest = turns[turns.length - 1];
      if (!latest || typeof latest !== 'object') return '';
      const u = normalizeSigText(latest.user);
      const a = normalizeSigText(latest.assistant);
      if (!u && !a) return '';
      const sliceHeadTail = (txt, headLen, tailLen) => (txt.length <= headLen + tailLen ? txt : `${txt.slice(0, headLen)}|${txt.slice(-tailLen)}`);
      return `s-${hashText(`${sliceHeadTail(u, 120, 60)}\0${sliceHeadTail(a, 140, 140)}`)}`;
    }

    function bgStateSet(convKey, entry) {
      if (!convKey) return;
      bgStateByConv.delete(convKey);
      bgStateByConv.set(convKey, entry);
      while (bgStateByConv.size > BG_STATE_LIMIT) {
        const oldest = bgStateByConv.keys().next().value;
        if (oldest === undefined) break;
        bgStateByConv.delete(oldest);
      }
    }

    function clearBgTimer(convKey) {
      const id = bgSettleTimers.get(convKey);
      if (id !== undefined) {
        cancelTimeout(id);
        bgSettleTimers.delete(convKey);
      }
    }

    function clearAllBgTimers() {
      for (const timerId of bgSettleTimers.values()) cancelTimeout(timerId);
      bgSettleTimers.clear();
    }

    function predictConfigKey(opts) {
      return `${opts.language}|${opts.betaAiPredictModel || ''}|${opts.betaAiModel || ''}`;
    }

    function turnStateKey(convKey, turnId) {
      return `${convKey}\0${turnId}`;
    }

    function turnStateGet(key) {
      if (!turnStateByKey.has(key)) return null;
      const val = turnStateByKey.get(key);
      turnStateByKey.delete(key);
      turnStateByKey.set(key, val);
      return val;
    }

    function turnStateSet(key, entry) {
      turnStateByKey.delete(key);
      turnStateByKey.set(key, entry);
      while (turnStateByKey.size > TURN_STATE_LIMIT) {
        const oldest = turnStateByKey.keys().next().value;
        if (oldest === undefined) break;
        turnStateByKey.delete(oldest);
      }
    }

    function clearLoadingTimers(slot) {
      if (slot.loadingGraceTimer !== null) {
        cancelTimeout(slot.loadingGraceTimer);
        slot.loadingGraceTimer = null;
      }
      if (slot.loadingRotateTimer !== null) {
        cancelTimeout(slot.loadingRotateTimer);
        slot.loadingRotateTimer = null;
      }
      if (slot.loadingFadeTimer !== null) {
        cancelTimeout(slot.loadingFadeTimer);
        slot.loadingFadeTimer = null;
      }
    }

    function pickNextLoadingPhrase(slot) {
      const count = PREDICT_LOADING_PHRASES.length;
      let idx = Math.floor(Math.random() * count);
      if (idx < 0 || idx >= count) idx = 0;
      if (count > 1 && idx === slot.lastLoadingPhraseIdx) {
        idx = (idx + 1 + Math.floor(Math.random() * (count - 1))) % count;
      }
      slot.lastLoadingPhraseIdx = idx;
      const pair = PREDICT_LOADING_PHRASES[idx];
      return uiText(pair[0], pair[1]);
    }

    function isEditorEmpty(editor) {
      if (!editor) return false;
      return !String(editor.textContent || '').replace(EMPTY_ZERO_WIDTH_RE, '').trim();
    }

    function getSideQuestionInfo(el) {
      if (!el || !isElementNode(el)) return null;
      if (closestSel(el, SIDE_COMPOSER_EXCLUDED_ANCESTOR)) return null;
      const adapterSq = typeof env.adapter?.sideQuestionSurface === 'function'
        ? env.adapter.sideQuestionSurface(el)
        : null;
      if (adapterSq && adapterSq.isSideQuestion) return adapterSq;
      if (closestSel(el, '[data-testid*="side-question"], [data-side-question="true"]')) {
        return { isSideQuestion: true, conversationId: '', parentId: '', running: false };
      }
      return null;
    }

    function isEditableHost(el) {
      if (!el || !isElementNode(el)) return false;
      const attr = getAttr(el, 'contenteditable');
      return attr === 'true' || attr === '';
    }

    function isValidMainComposer(el) {
      if (!isEditableHost(el)) return false;
      if (closestSel(el, COMPOSER_EXCLUDED_ANCESTOR)) return false;
      if (getSideQuestionInfo(el)) return false;
      return true;
    }

    function collectComposerCandidates(root) {
      if (!root) return [];
      const seen = new Set();
      const out = [];
      for (const sel of [
        '[data-testid="agent-input-box"] [contenteditable="true"]',
        '[data-testid="agent-input-box"] [contenteditable=""]',
        '.surface-composer-card [contenteditable="true"][role="textbox"]',
        '.surface-composer-card [contenteditable="true"]',
        '.surface-composer-card [contenteditable=""]'
      ]) {
        for (const el of queryAll(root, sel)) {
          if (!el || seen.has(el)) continue;
          seen.add(el);
          out.push(el);
        }
      }
      return out;
    }

    function hasEnabledBoolAttr(el, name) {
      if (!el) return false;
      if (typeof el.hasAttribute === 'function' && el.hasAttribute(name)) {
        return getAttr(el, name) !== 'false';
      }
      return false;
    }

    function isElementVisible(el) {
      if (!el || el.isConnected === false) return false;
      for (let cur = el; cur; cur = cur.parentElement) {
        if (cur.isConnected === false || cur.hidden === true || hasEnabledBoolAttr(cur, 'hidden') || getAttr(cur, 'aria-hidden') === 'true') return false;
        if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return false;
        if (typeof win?.getComputedStyle === 'function') {
          try {
            const cs = win.getComputedStyle(cur);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
          } catch {}
        }
      }
      return true;
    }

    function composerHitBox(editor) {
      if (!editor) return null;
      return closestSel(editor, '[data-testid="agent-input-box"], .surface-composer-card') || editor.parentElement || editor;
    }

    function isInteractiveControlTarget(target) {
      return Boolean(target && closestSel(target, 'button, [role="button"], [data-testid*="selector"], [data-agy-powertools-root]'));
    }

    function isScopeStreamingBusy(scope) {
      if (!scope) return false;
      for (const el of queryAll(scope, '[data-streaming="true"], [data-testid="stop-button"], [data-testid="agent-input-box"] button[aria-label*="Stop"], [data-testid="agent-input-box"] button[aria-label*="停止"], .surface-composer-card button[aria-label*="Stop"], .surface-composer-card button[aria-label*="停止"]')) {
        if (!isElementVisible(el)) continue;
        if (el.disabled === true || hasEnabledBoolAttr(el, 'disabled') || getAttr(el, 'aria-disabled') === 'true') continue;
        return true;
      }
      return false;
    }

    function findMainComposer() {
      const convView = queryOne(doc, '[data-testid="conversation-view"]');
      const searchRoots = convView ? [convView, doc] : [doc];
      let fallback = null;
      for (const root of searchRoots) {
        for (const el of collectComposerCandidates(root)) {
          if (!isValidMainComposer(el)) continue;
          if (isElementVisible(el)) return el;
          if (!fallback) fallback = el;
        }
      }
      return fallback;
    }

    function findSideQuestionScope(editor) {
      if (!editor) return null;
      const stepSel = '[data-testid="user-input-step"], [data-testid="agent-response"]';
      let fallbackScope = null;
      for (let cur = editor.parentElement; cur && cur !== doc.body && cur !== doc.documentElement; cur = cur.parentElement) {
        if (matchesSel(cur, '[data-testid="conversation-view"], [data-testid="aux-pane-split"]')) break;
        if (queryOne(cur, '[data-testid="conversation-view"]')) break;
        if (queryOne(cur, stepSel)) return cur;
        if (matchesSel(cur, '[data-testid="subagent-tab-conversation"]') || !fallbackScope || !matchesSel(fallbackScope, '[data-testid="subagent-tab-conversation"]')) {
          fallbackScope = cur;
        }
      }
      return fallbackScope || editor.parentElement || editor;
    }

    function resolveMainSurface() {
      const editor = findMainComposer();
      const convId = String(getCurrentId() || '');
      const convKey = convId || '__default__';
      const scope = queryOne(doc, '[data-testid="conversation-view"]') || doc;
      return {
        slotKey: 'main',
        editor,
        scope,
        allowSubagentTab: false,
        convId,
        convKey,
        running: Boolean(getIsCurrentTurnRunning(convId))
      };
    }

    function resolveSideQuestionSurface() {
      const candidates = [
        ...collectComposerCandidates(doc),
        ...queryAll(doc, '[aria-label="Message input"][contenteditable="true"], [aria-label="Message input"][contenteditable=""], [data-agy-original-aria-label="Message input"][contenteditable="true"], [data-agy-original-aria-label="Message input"][contenteditable=""], [data-testid="subagent-tab-conversation"] [contenteditable="true"], [data-testid="subagent-tab-conversation"] [contenteditable=""], [data-testid*="side-question"] [contenteditable="true"], [data-side-question="true"] [contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable=""][role="textbox"]')
      ];
      const seen = new Set();
      let fallback = null;
      for (const el of candidates) {
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (!isEditableHost(el)) continue;
        const info = getSideQuestionInfo(el);
        if (!info) continue;
        const scope = findSideQuestionScope(el);
        if (!scope) continue;
        const sqId = String(info.conversationId || '');
        const fallbackParent = String(getCurrentId() || info.parentId || '__default__');
        const convKey = sqId || `sq:${fallbackParent}`;
        const built = {
          slotKey: 'side',
          editor: el,
          scope,
          allowSubagentTab: true,
          convId: sqId || convKey,
          convKey,
          running: Boolean(info.running || isScopeStreamingBusy(scope))
        };
        if (isElementVisible(el)) return built;
        if (!fallback) fallback = built;
      }
      return fallback;
    }

    function resolveSlotSurface(slotKey) {
      return slotKey === 'side' ? resolveSideQuestionSurface() : resolveMainSurface();
    }

    function findSlotByTarget(target) {
      if (!target) return null;
      for (const slot of predictSlots) {
        const ghostEditor = slot.activeGhost?.editor?.isConnected ? slot.activeGhost.editor : null;
        if (ghostEditor && isNodeInside(ghostEditor, target)) return slot;
        const liveEditor = resolveSlotSurface(slot.slotKey)?.editor;
        if (liveEditor && isNodeInside(liveEditor, target)) return slot;
      }
      if (!isInteractiveControlTarget(target)) {
        for (const slot of predictSlots) {
          const liveEditor = resolveSlotSurface(slot.slotKey)?.editor;
          const hitBox = composerHitBox(liveEditor);
          if (hitBox && isNodeInside(hitBox, target)) return slot;
        }
      }
      return null;
    }

    function abortSlotInFlightPredict(slot, targetConvKey = null) {
      if (targetConvKey === null) {
        clearLoadingTimers(slot);
        const surface = resolveSlotSurface(slot.slotKey);
        const curConvKey = slot.activePredictReq?.convKey || surface?.convKey || '';
        const req = slot.activePredictReq || (curConvKey ? inFlightByConv.get(curConvKey) : null) || null;
        if (!req) return;
        const reqId = req.reqId;
        req.aborted = true;
        if (slot.activePredictReq === req) slot.activePredictReq = null;
        if (inFlightByConv.get(req.convKey) === req) inFlightByConv.delete(req.convKey);
        sendAbort('beta.abortPredict', reqId);
        return;
      }
      const req = inFlightByConv.get(targetConvKey);
      if (!req) return;
      req.aborted = true;
      inFlightByConv.delete(targetConvKey);
      for (const s of predictSlots) {
        if (s.activePredictReq === req) {
          s.activePredictReq = null;
          clearLoadingTimers(s);
        }
      }
      sendAbort('beta.abortPredict', req.reqId);
    }

    function abortAllInFlightPredicts() {
      for (const slot of predictSlots) {
        clearLoadingTimers(slot);
        slot.activePredictReq = null;
      }
      for (const req of [...inFlightByConv.values()]) {
        req.aborted = true;
        sendAbort('beta.abortPredict', req.reqId);
      }
      inFlightByConv.clear();
    }

    function clearSlotGhostOverlay(slot) {
      clearLoadingTimers(slot);
      const ghost = slot.activeGhost;
      if (!ghost) return;
      try { ghost.container?.removeAttribute?.(GHOST_ACTIVE_ATTR); } catch {}
      try { ghost.overlay?.remove?.(); } catch {}
      slot.activeGhost = null;
    }

    function detachSlotForegroundPredict(slot) {
      clearSlotGhostOverlay(slot);
      slot.activePredictReq = null;
    }

    function dismissSlotGhostAndAbort(slot, targetConvKey = null) {
      clearSlotGhostOverlay(slot);
      abortSlotInFlightPredict(slot, targetConvKey);
    }

    function syncGhostOverlayTypography(editor, overlay) {
      if (!editor || !overlay || !overlay.style) return;
      try {
        const cs = win?.getComputedStyle?.(editor);
        if (!cs) return;
        const props = [
          'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
          'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'
        ];
        for (const prop of props) {
          if (cs[prop]) overlay.style[prop] = cs[prop];
        }
      } catch {}
    }

    function mountSlotLoadingOverlay(slot, editor, conversationId, turnId, phrase) {
      clearSlotGhostOverlay(slot);
      if (!editor || !editor.isConnected || !isEditorEmpty(editor) || isComposing) return false;
      const container = editor.parentElement || editor;
      if (!container) return false;

      container.setAttribute(GHOST_ACTIVE_ATTR, 'true');

      const overlay = doc.createElement('div');
      overlay.setAttribute(POWERTOOLS_ROOT_ATTR, 'beta-ghost');
      overlay.setAttribute('data-testid', 'agy-composer-ghost-text');
      overlay.setAttribute('data-agy-ghost-phase', 'loading');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.className = 'agy-beta-ghost-overlay';

      const labelSpan = doc.createElement('span');
      labelSpan.className = 'agy-beta-ghost-label';
      labelSpan.textContent = phrase;

      appendChildSafe(overlay, labelSpan);
      syncGhostOverlayTypography(editor, overlay);

      if (container !== editor && typeof container.insertBefore === 'function') {
        container.insertBefore(overlay, editor.nextSibling || null);
      } else {
        appendChildSafe(container, overlay);
      }

      slot.activeGhost = {
        phase: 'loading',
        suggestion: '',
        conversationId,
        turnId,
        editor,
        container,
        overlay,
        labelSpan
      };
      return true;
    }

    function scheduleSlotLoadingRotation(slot, reqState) {
      if (slot.loadingRotateTimer !== null) {
        cancelTimeout(slot.loadingRotateTimer);
        slot.loadingRotateTimer = null;
      }
      const holdMs = Math.max(0, LOADING_ROTATE_MS - LOADING_FADE_MS);
      slot.loadingRotateTimer = scheduleTimeout(() => {
        slot.loadingRotateTimer = null;
        if (disposed || reqState.aborted || slot.activePredictReq !== reqState) return;
        const ghost = slot.activeGhost;
        if (!ghost || ghost.phase !== 'loading' || !ghost.labelSpan) return;
        const surface = resolveSlotSurface(slot.slotKey);
        const liveEditor = ghost.editor?.isConnected ? ghost.editor : surface?.editor;
        if (!liveEditor || !isEditorEmpty(liveEditor) || isComposing) {
          clearSlotGhostOverlay(slot);
          return;
        }
        const nextPhrase = pickNextLoadingPhrase(slot);
        const label = ghost.labelSpan;
        if (label.style) label.style.opacity = '0';
        if (slot.loadingFadeTimer !== null) cancelTimeout(slot.loadingFadeTimer);
        slot.loadingFadeTimer = scheduleTimeout(() => {
          slot.loadingFadeTimer = null;
          if (disposed || reqState.aborted || slot.activePredictReq !== reqState) return;
          if (!slot.activeGhost || slot.activeGhost.phase !== 'loading' || slot.activeGhost.labelSpan !== label) return;
          label.textContent = nextPhrase;
          if (label.style) label.style.opacity = '';
          scheduleSlotLoadingRotation(slot, reqState);
        }, LOADING_FADE_MS);
      }, holdMs);
    }

    function mountSlotGhostOverlay(slot, editor, suggestion, conversationId, turnId) {
      clearSlotGhostOverlay(slot);
      if (!editor || !editor.isConnected || !isEditorEmpty(editor) || isComposing) return;
      const container = editor.parentElement || editor;
      if (!container) return;

      container.setAttribute(GHOST_ACTIVE_ATTR, 'true');

      const overlay = doc.createElement('div');
      overlay.setAttribute(POWERTOOLS_ROOT_ATTR, 'beta-ghost');
      overlay.setAttribute('data-testid', 'agy-composer-ghost-text');
      overlay.setAttribute('data-agy-ghost-phase', 'ready');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.className = 'agy-beta-ghost-overlay';

      const labelSpan = doc.createElement('span');
      labelSpan.className = 'agy-beta-ghost-label';
      labelSpan.textContent = suggestion;

      const tabKbd = doc.createElement('kbd');
      tabKbd.className = 'agy-ghost-tab';
      tabKbd.textContent = 'Tab';

      appendChildSafe(overlay, labelSpan);
      appendChildSafe(overlay, tabKbd);
      syncGhostOverlayTypography(editor, overlay);

      if (container !== editor && typeof container.insertBefore === 'function') {
        container.insertBefore(overlay, editor.nextSibling || null);
      } else {
        appendChildSafe(container, overlay);
      }

      slot.activeGhost = {
        phase: 'ready',
        suggestion,
        conversationId,
        turnId,
        editor,
        container,
        overlay,
        labelSpan
      };
    }

    function extractCleanText(node, skipSelector) {
      if (!node) return '';
      if (isTextNode(node)) return getNodeText(node);
      if (!isElementNode(node)) return '';
      const tag = String(node.tagName || '').toUpperCase();
      if (SKIP_TAGS.has(tag) || tag === 'BUTTON') return '';
      if (hasAttr(node, POWERTOOLS_ROOT_ATTR) || hasAttr(node, TRANSLATE_ROOT_ATTR)) return '';
      if (skipSelector && matchesSel(node, skipSelector)) return '';
      const kids = getChildrenList(node);
      if (!kids.length) return String(node.textContent || '');
      const parts = [];
      for (const child of kids) {
        const chunk = extractCleanText(child, skipSelector);
        if (chunk) parts.push(chunk);
      }
      return parts.join(BLOCK_TAGS.has(tag) ? '\n' : '');
    }

    function extractAssistantText(responseEl) {
      const plannerNodes = queryAll(responseEl, '[data-testid="planner-response-text"]');
      if (plannerNodes.length) {
        return plannerNodes
          .map(n => extractCleanText(n, `[${POWERTOOLS_ROOT_ATTR}], [${TRANSLATE_ROOT_ATTR}]`).trim())
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 1600);
      }

      const excludedBodies = new Set();
      for (const trigger of queryAll(responseEl, THINKING_TRIGGER_SELECTOR)) {
        const found = findThinkingBody(trigger);
        if (found?.bodyWrapper) excludedBodies.add(found.bodyWrapper);
        if (found?.nativeMd) excludedBodies.add(found.nativeMd);
      }

      const skipSel = [
        `[${POWERTOOLS_ROOT_ATTR}]`,
        `[${TRANSLATE_ROOT_ATTR}]`,
        THINKING_TRIGGER_SELECTOR,
        '[data-testid="tool-group-collapsible"]',
        '[data-testid="worked-for-collapsible"]',
        '[data-testid="cascade-system-message-toolbar"]'
      ].join(', ');

      const walk = node => {
        if (!node) return '';
        if (isTextNode(node)) return getNodeText(node);
        if (!isElementNode(node)) return '';
        if (excludedBodies.has(node)) return '';
        const tag = String(node.tagName || '').toUpperCase();
        if (SKIP_TAGS.has(tag) || tag === 'BUTTON') return '';
        if (matchesSel(node, skipSel)) return '';
        const kids = getChildrenList(node);
        if (!kids.length) return String(node.textContent || '');
        const parts = [];
        for (const child of kids) {
          const piece = walk(child);
          if (piece) parts.push(piece);
        }
        return parts.join(BLOCK_TAGS.has(tag) ? '\n' : '');
      };

      return walk(responseEl).replace(/\n{3,}/g, '\n\n').trim().slice(0, 1600);
    }

    function extractRecentTurns(scopeRoot = null, { allowSubagentTab = false } = {}) {
      const scope = scopeRoot || queryOne(doc, '[data-testid="conversation-view"]') || doc;
      if (!scope) return { turns: [], stepCount: 0 };
      const excludeSel = allowSubagentTab
        ? `[${POWERTOOLS_ROOT_ATTR}]`
        : `[${POWERTOOLS_ROOT_ATTR}], [data-testid="subagent-tab-conversation"], [data-testid*="side-question"], [data-side-question="true"]`;
      const steps = queryAll(scope, '[data-testid="user-input-step"], [data-testid="agent-response"]')
        .filter(el => !closestSel(el, excludeSel));

      const pairs = [];
      let current = null;
      for (const step of steps) {
        const testId = getAttr(step, 'data-testid');
        if (testId === 'user-input-step') {
          if (current && (current.user || current.assistant)) pairs.push(current);
          const bubble = queryOne(step, '[data-testid="user-message-bubble"]') || step;
          const userText = extractCleanText(bubble, `[${POWERTOOLS_ROOT_ATTR}]`).replace(/\n{3,}/g, '\n\n').trim().slice(0, 1200);
          current = { user: userText, assistant: '' };
        } else if (testId === 'agent-response') {
          const assistantText = extractAssistantText(step);
          if (!current) current = { user: '', assistant: assistantText };
          else current.assistant = current.assistant ? `${current.assistant}\n${assistantText}`.trim() : assistantText;
        }
      }
      if (current && (current.user || current.assistant)) pairs.push(current);
      const nonEmpty = pairs.filter(p => p.user || p.assistant);
      return { turns: nonEmpty.slice(-2), stepCount: steps.length };
    }

    function getSurfaceTurnSnapshot(surface) {
      if (!surface) return null;
      let { turns, stepCount } = extractRecentTurns(surface.scope, { allowSubagentTab: Boolean(surface.allowSubagentTab) });
      if ((!turns.length || !turns[turns.length - 1]?.assistant?.trim()) && surface.slotKey === 'side' && surface.editor && typeof env.adapter?.sideQuestionTurns === 'function') {
        try {
          const sqSnap = env.adapter.sideQuestionTurns(surface.editor);
          if (sqSnap && Array.isArray(sqSnap.turns) && sqSnap.turns.length) {
            turns = sqSnap.turns;
            stepCount = Math.max(stepCount, Number(sqSnap.stepCount || 0));
          } else if (sqSnap && Number(sqSnap.stepCount || 0) > 0 && surface.convId && !String(surface.convId).startsWith('sq:')) {
            return { turns: null, stepCount: Number(sqSnap.stepCount), turnId: `sq-sc-${Number(sqSnap.stepCount)}` };
          }
        } catch {}
      }
      if (!turns.length) return null;
      const latest = turns[turns.length - 1];
      const turnId = `t${stepCount}-${hashText(`${latest.user}\0${latest.assistant}`)}`;
      return { turns, stepCount, turnId };
    }

    function scheduleSlotLoadingOverlayForActive(slot, reqState) {
      clearLoadingTimers(slot);
      if (!reqState || reqState.aborted || slot.activePredictReq !== reqState) return;
      if (slot.activeGhost?.phase === 'loading' && slot.activeGhost.conversationId === reqState.conversationId) return;
      slot.loadingGraceTimer = scheduleTimeout(() => {
        slot.loadingGraceTimer = null;
        if (disposed || reqState.aborted || slot.activePredictReq !== reqState) return;
        const liveOpts = getNormalizedOptions();
        const surface = resolveSlotSurface(slot.slotKey);
        if (!liveOpts.enabled || !liveOpts.betaComposerPredict || !surface || surface.running) return;
        if (surface.convKey !== reqState.convKey) return;
        const liveEditor = surface.editor;
        if (!liveEditor || !isEditorEmpty(liveEditor) || isComposing) return;
        const phrase = pickNextLoadingPhrase(slot);
        if (mountSlotLoadingOverlay(slot, liveEditor, reqState.conversationId, reqState.turnId || '', phrase)) {
          scheduleSlotLoadingRotation(slot, reqState);
        }
      }, LOADING_GRACE_MS);
    }

    function restoreSlotCachedGhost(slot, surface, opts) {
      const editor = surface?.editor;
      if (!editor || !editor.isConnected || !isEditorEmpty(editor) || isComposing) return false;
      if (!opts.enabled || !opts.betaComposerPredict || surface.running) return false;
      const snap = getSurfaceTurnSnapshot(surface);
      if (!snap) return false;
      const configKey = predictConfigKey(opts);
      let entry = turnStateGet(turnStateKey(surface.convKey, snap.turnId));
      if (!entry) {
        const bgEntry = bgStateByConv.get(surface.convKey);
        if (bgEntry && bgEntry.suggestion && bgEntry.configKey === configKey) {
          const domSig = computeTurnSignature(snap.turns);
          if (!bgEntry.signature || !domSig || bgEntry.signature === domSig) {
            entry = {
              suggestion: bgEntry.suggestion,
              dismissedByEscape: false,
              failedAt: 0,
              configKey
            };
            turnStateSet(turnStateKey(surface.convKey, snap.turnId), entry);
          }
        }
      }
      if (!entry || entry.dismissedByEscape || !entry.suggestion) return false;
      if (entry.configKey !== configKey) return false;
      if (
        slot.activeGhost &&
        slot.activeGhost.phase === 'ready' &&
        slot.activeGhost.editor === editor &&
        slot.activeGhost.suggestion === entry.suggestion &&
        slot.activeGhost.turnId === snap.turnId
      ) {
        return true;
      }
      mountSlotGhostOverlay(slot, editor, entry.suggestion, surface.convId, snap.turnId);
      return true;
    }

    function triggerSlotPrediction(slot, surface, opts, source = 'turn-end', precomputed = null) {
      const editor = precomputed?.editor || surface?.editor;
      if (!editor || !isEditorEmpty(editor) || isComposing) return;

      let turns = precomputed?.turns;
      let turnId = precomputed?.turnId;
      if (turns === undefined || !turnId) {
        const snap = getSurfaceTurnSnapshot(surface);
        if (!snap) return;
        turns = snap.turns;
        turnId = snap.turnId;
      }

      const convId = surface.convId;
      const convKey = surface.convKey;
      const configKey = precomputed?.configKey || predictConfigKey(opts);
      const turnSignature = precomputed?.turnSignature || computeTurnSignature(turns);
      const existingReq = slot.activePredictReq || inFlightByConv.get(convKey) || null;
      if (
        existingReq &&
        existingReq.convKey === convKey &&
        !existingReq.aborted &&
        (existingReq.turnId === turnId || (turnSignature && existingReq.turnSignature === turnSignature))
      ) {
        if (slot.activePredictReq !== existingReq) {
          slot.activePredictReq = existingReq;
          scheduleSlotLoadingOverlayForActive(slot, existingReq);
        }
        return;
      }

      abortSlotInFlightPredict(slot, convKey);
      if (slot.activeGhost?.phase === 'loading') {
        clearSlotGhostOverlay(slot);
      }
      const reqId = nextReqId(slot.slotKey === 'side' ? 'sqpred' : 'pred');
      const reqState = { reqId, slotKey: slot.slotKey, convKey, conversationId: convId, turnId, turnSignature, source, configKey, isBackground: false, aborted: false };
      slot.activePredictReq = reqState;
      inFlightByConv.set(convKey, reqState);

      scheduleSlotLoadingOverlayForActive(slot, reqState);

      Promise.resolve()
        .then(() => request('beta.predictIntent', {
          reqId,
          conversationId: convId,
          turnId,
          turnSignature,
          ...(Array.isArray(turns) && turns.length ? { turns } : {}),
          language: opts.language || ''
        }, PREDICT_TIMEOUT_MS))
        .then(res => {
          if (inFlightByConv.get(convKey) === reqState) inFlightByConv.delete(convKey);
          if (slot.activePredictReq === reqState) {
            slot.activePredictReq = null;
            clearLoadingTimers(slot);
          }
          if (disposed || reqState.aborted) {
            if (slot.activeGhost?.phase === 'loading' && slot.activeGhost.turnId === turnId) clearSlotGhostOverlay(slot);
            return;
          }
          const liveOpts = getNormalizedOptions();
          const liveSurface = resolveSlotSurface(slot.slotKey);
          const sameConv = Boolean(liveSurface && liveSurface.convKey === convKey);
          if (!res?.ok) {
            if (sameConv && slot.activeGhost?.phase === 'loading') clearSlotGhostOverlay(slot);
            if (!res?.aborted) {
              const key = turnStateKey(convKey, turnId);
              const existing = turnStateGet(key);
              turnStateSet(key, {
                suggestion: existing?.suggestion || '',
                dismissedByEscape: Boolean(existing?.dismissedByEscape),
                failedAt: Date.now(),
                configKey
              });
            }
            return;
          }
          const suggestion = !res.skipped && typeof res.suggestion === 'string' ? res.suggestion.trim() : '';
          if (!suggestion) {
            if (sameConv && slot.activeGhost?.phase === 'loading') clearSlotGhostOverlay(slot);
            return;
          }
          const key = turnStateKey(convKey, turnId);
          const existing = turnStateGet(key);
          if (existing?.dismissedByEscape) {
            if (sameConv && slot.activeGhost?.phase === 'loading') clearSlotGhostOverlay(slot);
            return;
          }
          turnStateSet(key, {
            suggestion,
            dismissedByEscape: false,
            failedAt: 0,
            configKey
          });
          bgStateSet(convKey, {
            suggestion,
            signature: typeof res.turnSignature === 'string' && res.turnSignature ? res.turnSignature : turnSignature,
            configKey
          });
          if (!liveOpts.enabled || !liveOpts.betaComposerPredict || !sameConv || liveSurface.running) {
            if (slot.activeGhost?.phase === 'loading' && slot.activeGhost.conversationId === convId) clearSlotGhostOverlay(slot);
            return;
          }
          const liveEditor = liveSurface.editor;
          if (!liveEditor || !isEditorEmpty(liveEditor) || isComposing) {
            if (slot.activeGhost?.phase === 'loading') clearSlotGhostOverlay(slot);
            return;
          }
          mountSlotGhostOverlay(slot, liveEditor, suggestion, convId, turnId);
        })
        .catch(err => {
          if (inFlightByConv.get(convKey) === reqState) inFlightByConv.delete(convKey);
          if (slot.activePredictReq === reqState) {
            slot.activePredictReq = null;
            clearLoadingTimers(slot);
          }
          if (slot.activeGhost?.phase === 'loading' && slot.activeGhost.turnId === turnId) {
            clearSlotGhostOverlay(slot);
          }
          if (disposed || reqState.aborted || err?.name === 'AbortError') return;
          const key = turnStateKey(convKey, turnId);
          const existing = turnStateGet(key);
          turnStateSet(key, {
            suggestion: existing?.suggestion || '',
            dismissedByEscape: Boolean(existing?.dismissedByEscape),
            failedAt: Date.now(),
            configKey
          });
        });
    }

    function scheduleBackgroundPrediction(bgConvId, opts, delayMs = BG_SETTLE_DELAY_MS, attempt = 0) {
      if (disposed || !bgConvId) return;
      clearBgTimer(bgConvId);
      const timerId = scheduleTimeout(() => {
        bgSettleTimers.delete(bgConvId);
        if (disposed) return;
        const liveOpts = getNormalizedOptions();
        if (!liveOpts.enabled || !liveOpts.betaComposerPredict) return;
        const curMainId = String(getCurrentId() || '');
        const runningIds = getRunningMainIds ? getRunningMainIds() : [];
        if (Array.isArray(runningIds) && runningIds.includes(bgConvId)) return;
        if (curMainId === bgConvId) {
          const mainSurface = resolveMainSurface();
          if (mainSurface && !mainSurface.running) {
            maybeTriggerOrRestoreSlotPrediction(mainSlot, mainSurface, liveOpts, 'turn-end');
          }
          return;
        }
        const configKey = predictConfigKey(liveOpts);
        const existingInFlight = inFlightByConv.get(bgConvId);
        if (existingInFlight && !existingInFlight.aborted) return;

        const reqId = nextReqId('bgpred');
        const reqState = { reqId, slotKey: 'main', convKey: bgConvId, conversationId: bgConvId, turnId: '', turnSignature: '', source: 'background', configKey, isBackground: true, aborted: false };
        inFlightByConv.set(bgConvId, reqState);

        Promise.resolve()
          .then(() => request('beta.predictIntent', {
            reqId,
            conversationId: bgConvId,
            language: liveOpts.language || ''
          }, PREDICT_TIMEOUT_MS))
          .then(res => {
            if (inFlightByConv.get(bgConvId) === reqState) inFlightByConv.delete(bgConvId);
            if (mainSlot.activePredictReq === reqState) {
              mainSlot.activePredictReq = null;
              clearLoadingTimers(mainSlot);
            }
            if (disposed || reqState.aborted) {
              if (mainSlot.activeGhost?.phase === 'loading' && mainSlot.activeGhost.conversationId === bgConvId) clearSlotGhostOverlay(mainSlot);
              return;
            }
            const curAfterOpts = getNormalizedOptions();
            const curAfterId = String(getCurrentId() || '');
            if (res?.skipped && res?.code === 'no-transcript') {
              if (curAfterId === bgConvId) {
                const mainSurface = resolveMainSurface();
                if (mainSurface && !mainSurface.running) {
                  maybeTriggerOrRestoreSlotPrediction(mainSlot, mainSurface, curAfterOpts, 'turn-end');
                }
              } else if (attempt === 0) {
                scheduleBackgroundPrediction(bgConvId, curAfterOpts, BG_RETRY_DELAY_MS, 1);
              } else {
                pendingAutoPredictOnSwitch.add(bgConvId);
              }
              return;
            }
            const suggestion = res?.ok && !res?.skipped && typeof res.suggestion === 'string' ? res.suggestion.trim() : '';
            if (!suggestion) {
              if (curAfterId === bgConvId && mainSlot.activeGhost?.phase === 'loading') clearSlotGhostOverlay(mainSlot);
              return;
            }
            pendingAutoPredictOnSwitch.delete(bgConvId);
            bgStateSet(bgConvId, {
              suggestion,
              signature: typeof res.turnSignature === 'string' ? res.turnSignature : '',
              configKey
            });
            const mainSurface = resolveMainSurface();
            if (curAfterId === bgConvId && curAfterOpts.enabled && curAfterOpts.betaComposerPredict && mainSurface && !mainSurface.running) {
              const liveEditor = mainSurface.editor;
              if (liveEditor && isEditorEmpty(liveEditor) && !isComposing) {
                if (!restoreSlotCachedGhost(mainSlot, mainSurface, curAfterOpts)) {
                  mountSlotGhostOverlay(mainSlot, liveEditor, suggestion, bgConvId, reqState.turnId || '');
                }
              }
            }
          })
          .catch(() => {
            if (inFlightByConv.get(bgConvId) === reqState) inFlightByConv.delete(bgConvId);
            if (mainSlot.activePredictReq === reqState) {
              mainSlot.activePredictReq = null;
              clearLoadingTimers(mainSlot);
            }
            if (mainSlot.activeGhost?.phase === 'loading' && mainSlot.activeGhost.conversationId === bgConvId) {
              clearSlotGhostOverlay(mainSlot);
            }
          });
      }, delayMs);
      bgSettleTimers.set(bgConvId, timerId);
    }

    function maybeTriggerOrRestoreSlotPrediction(slot, surface, opts, source) {
      const editor = surface?.editor;
      if (!editor || !isEditorEmpty(editor) || isComposing) return;
      if (!opts.enabled || !opts.betaComposerPredict || surface.running) return;

      const snap = getSurfaceTurnSnapshot(surface);
      if (!snap) return;

      const { turns, turnId } = snap;
      const convId = surface.convId;
      const convKey = surface.convKey;
      const configKey = predictConfigKey(opts);
      const turnSignature = computeTurnSignature(turns);
      const key = turnStateKey(convKey, turnId);
      let entry = turnStateGet(key);

      if (!entry) {
        const bgEntry = bgStateByConv.get(convKey);
        if (bgEntry && bgEntry.suggestion && bgEntry.configKey === configKey && (!bgEntry.signature || !turnSignature || bgEntry.signature === turnSignature)) {
          entry = {
            suggestion: bgEntry.suggestion,
            dismissedByEscape: false,
            failedAt: 0,
            configKey
          };
          turnStateSet(key, entry);
        }
      }

      if (entry) {
        if (entry.dismissedByEscape) return;
        if (entry.suggestion && entry.configKey === configKey) {
          if (
            !(slot.activeGhost &&
              slot.activeGhost.phase === 'ready' &&
              slot.activeGhost.editor === editor &&
              slot.activeGhost.suggestion === entry.suggestion &&
              slot.activeGhost.turnId === turnId)
          ) {
            mountSlotGhostOverlay(slot, editor, entry.suggestion, convId, turnId);
          }
          return;
        }
        if (entry.failedAt && Date.now() - entry.failedAt < PREDICT_FAIL_COOLDOWN_MS && entry.configKey === configKey) {
          return;
        }
      }

      const existingReq = slot.activePredictReq || inFlightByConv.get(convKey) || null;
      if (
        existingReq &&
        existingReq.convKey === convKey &&
        !existingReq.aborted &&
        (existingReq.turnId === turnId || existingReq.isBackground || (turnSignature && existingReq.turnSignature === turnSignature))
      ) {
        if (slot.activePredictReq !== existingReq) {
          slot.activePredictReq = existingReq;
          scheduleSlotLoadingOverlayForActive(slot, existingReq);
        }
        return;
      }

      triggerSlotPrediction(slot, surface, opts, source, { editor, turns, turnId, turnSignature, configKey });
    }

    function lookupSlotPersistedGhost(slot, surface, opts, snap) {
      if (!slot || !surface || !snap || !surface.convId) return;
      const configKey = predictConfigKey(opts);
      const tKey = turnStateKey(surface.convKey, snap.turnId);
      const existing = turnStateGet(tKey);
      if (existing && (existing.dismissedByEscape || (existing.suggestion && existing.configKey === configKey))) return;
      const lookupKey = `${tKey}\0${configKey}`;
      if (diskLookupKeys.has(lookupKey)) return;
      diskLookupKeys.add(lookupKey);
      if (diskLookupKeys.size > TURN_STATE_LIMIT * 2) {
        const oldest = diskLookupKeys.values().next().value;
        if (oldest !== undefined) diskLookupKeys.delete(oldest);
      }
      const turnSignature = computeTurnSignature(snap.turns);
      Promise.resolve()
        .then(() => request('beta.lookupPredict', {
          conversationId: surface.convId,
          turnId: snap.turnId,
          turnSignature,
          ...(Array.isArray(snap.turns) && snap.turns.length ? { turns: snap.turns } : {}),
          language: opts.language || ''
        }, PREDICT_TIMEOUT_MS))
        .then(res => {
          if (disposed || !res?.ok) return;
          if (res.dismissed) {
            turnStateSet(tKey, {
              suggestion: '',
              dismissedByEscape: true,
              failedAt: 0,
              configKey
            });
            return;
          }
          const suggestion = res.hit && typeof res.suggestion === 'string' ? res.suggestion.trim() : '';
          if (!suggestion) return;
          const after = turnStateGet(tKey);
          if (after?.dismissedByEscape) return;
          turnStateSet(tKey, {
            suggestion,
            dismissedByEscape: false,
            failedAt: 0,
            configKey
          });
          bgStateSet(surface.convKey, {
            suggestion,
            signature: typeof res.turnSignature === 'string' && res.turnSignature ? res.turnSignature : turnSignature,
            configKey
          });
          const liveOpts = getNormalizedOptions();
          const liveSurface = resolveSlotSurface(slot.slotKey);
          if (!liveOpts.enabled || !liveOpts.betaComposerPredict || !liveSurface || liveSurface.convKey !== surface.convKey || liveSurface.running) return;
          if (slot.activeGhost || slot.activePredictReq) return;
          const liveEditor = liveSurface.editor;
          if (!liveEditor || !liveEditor.isConnected || !isEditorEmpty(liveEditor) || isComposing) return;
          mountSlotGhostOverlay(slot, liveEditor, suggestion, liveSurface.convId, snap.turnId);
        })
        .catch(() => {});
    }

    function syncSurfaceSlot(slot, surface, opts) {
      if (!surface) {
        detachSlotForegroundPredict(slot);
        slot.lastConversationKey = '';
        slot.lastTurnId = '';
        slot.lastStepCount = 0;
        slot.sawActivityOnConv = false;
        return;
      }
      const convId = surface.convId;
      const convKey = surface.convKey;
      const running = Boolean(surface.running);

      const switched = Boolean(slot.lastConversationKey && slot.lastConversationKey !== convKey);
      if (switched) {
        detachSlotForegroundPredict(slot);
        slot.lastConvSwitchAt = Date.now();
        slot.lastTurnId = '';
        slot.lastStepCount = 0;
        slot.sawActivityOnConv = false;
      }
      const wasFirstMount = !slot.lastConversationKey;
      slot.lastConversationKey = convKey;

      const prevRunning = Boolean(wasRunningByConv.get(convKey));
      wasRunningByConv.set(convKey, running);

      if (running) {
        slot.sawActivityOnConv = true;
        clearBgTimer(convKey);
        bgStateByConv.delete(convKey);
        pendingAutoPredictOnSwitch.delete(convKey);
        clearSlotGhostOverlay(slot);
        abortSlotInFlightPredict(slot, convKey);
        return;
      }

      if (slot.activeGhost) {
        if (!slot.activeGhost.overlay?.isConnected || (surface.editor && slot.activeGhost.editor !== surface.editor)) {
          clearSlotGhostOverlay(slot);
        } else {
          const editor = slot.activeGhost.editor?.isConnected ? slot.activeGhost.editor : surface.editor;
          if (!editor || !isEditorEmpty(editor) || isComposing) {
            dismissSlotGhostAndAbort(slot, convKey);
          }
        }
      }

      const snap = getSurfaceTurnSnapshot(surface);
      const prevTurnId = slot.lastTurnId;
      const nextTurnId = snap?.turnId || '';
      slot.lastTurnId = nextTurnId;
      slot.lastStepCount = snap?.stepCount || 0;

      const sameHydratedTranscript = Boolean(
        prevTurnId &&
        prevTurnId.startsWith('sq-sc-') &&
        nextTurnId.startsWith('t')
      );
      const hasSideReply = Boolean(
        snap?.turns?.at(-1)?.assistant?.trim() ||
        (snap && snap.turns === null && snap.stepCount > 0)
      );
      const sideNewReplyArrived = Boolean(
        slot.slotKey === 'side' &&
        !switched &&
        !wasFirstMount &&
        slot.sawActivityOnConv &&
        nextTurnId &&
        prevTurnId &&
        prevTurnId !== nextTurnId &&
        !sameHydratedTranscript &&
        hasSideReply
      );

      if ((prevRunning && !running) || sideNewReplyArrived) {
        pendingAutoPredictOnSwitch.delete(convKey);
        maybeTriggerOrRestoreSlotPrediction(slot, surface, opts, 'turn-end');
        return;
      }

      const pendingInFlight = !slot.activePredictReq ? inFlightByConv.get(convKey) : null;
      if (pendingInFlight && !pendingInFlight.aborted) {
        const editor = surface.editor;
        if (editor && isEditorEmpty(editor) && !isComposing) {
          slot.activePredictReq = pendingInFlight;
          scheduleSlotLoadingOverlayForActive(slot, pendingInFlight);
        }
        return;
      }

      if (!slot.activeGhost && !slot.activePredictReq) {
        const editor = surface.editor;
        if (editor && isEditorEmpty(editor) && !isComposing) {
          if (restoreSlotCachedGhost(slot, surface, opts)) {
            pendingAutoPredictOnSwitch.delete(convKey);
            return;
          }
          if (pendingAutoPredictOnSwitch.has(convKey) && snap) {
            pendingAutoPredictOnSwitch.delete(convKey);
            maybeTriggerOrRestoreSlotPrediction(slot, surface, opts, 'turn-end');
            return;
          }
          if (snap) {
            lookupSlotPersistedGhost(slot, surface, opts, snap);
          }
        }
      }
    }

    function syncComposerPredict(opts) {
      const mainConvId = String(getCurrentId() || '');

      if (!opts.enabled || !opts.betaComposerPredict) {
        clearAllBgTimers();
        knownRunningMainIds.clear();
        bgStateByConv.clear();
        pendingAutoPredictOnSwitch.clear();
        wasRunningByConv.clear();
        turnStateByKey.clear();
        diskLookupKeys.clear();
        for (const slot of predictSlots) {
          clearSlotGhostOverlay(slot);
          slot.lastConversationKey = slot.slotKey === 'main' ? (mainConvId || '__default__') : '';
        }
        abortAllInFlightPredicts();
        return;
      }

      if (getRunningMainIds) {
        const runningList = getRunningMainIds();
        const currentRunningSet = new Set(Array.isArray(runningList) ? runningList.filter(Boolean) : []);
        for (const id of currentRunningSet) {
          clearBgTimer(id);
          pendingAutoPredictOnSwitch.delete(id);
        }
        for (const prevId of knownRunningMainIds) {
          if (!currentRunningSet.has(prevId) && prevId !== mainConvId) {
            scheduleBackgroundPrediction(prevId, opts, BG_SETTLE_DELAY_MS, 0);
          }
        }
        knownRunningMainIds.clear();
        for (const id of currentRunningSet) knownRunningMainIds.add(id);
      }

      syncSurfaceSlot(mainSlot, resolveMainSurface(), opts);
      syncSurfaceSlot(sideSlot, resolveSideQuestionSurface(), opts);
    }

    function isNodeInside(container, target) {
      if (!container || !target) return false;
      if (container === target) return true;
      if (typeof container.contains === 'function') return Boolean(container.contains(target));
      for (let cur = target; cur; cur = cur.parentElement) {
        if (cur === container) return true;
      }
      return false;
    }

    function insertTextIntoComposer(editor, text) {
      let inserted = false;
      if (typeof doc?.execCommand === 'function') {
        try {
          inserted = Boolean(doc.execCommand('insertText', false, text));
        } catch {
          inserted = false;
        }
      }
      if (!inserted && typeof editor.dispatchEvent === 'function') {
        const InputEventCtor = win?.InputEvent || globalThis.InputEvent;
        let evt = null;
        if (typeof InputEventCtor === 'function') {
          try {
            evt = new InputEventCtor('beforeinput', {
              inputType: 'insertText',
              data: text,
              bubbles: true,
              cancelable: true
            });
          } catch {
            evt = null;
          }
        }
        if (!evt) {
          evt = {
            type: 'beforeinput',
            inputType: 'insertText',
            data: text,
            bubbles: true,
            cancelable: true
          };
        }
        editor.dispatchEvent(evt);
      }
    }

    function onDocumentKeyDown(event) {
      if (disposed || !event) return;

      if (event.key === 'Tab' && event.isTrusted !== false) {
        const now = Date.now();
        for (const slot of predictSlots) {
          const surface = resolveSlotSurface(slot.slotKey);
          const ed = (slot.activeGhost?.editor?.isConnected ? slot.activeGhost.editor : null) || surface?.editor;
          const fromInside = ed && (isNodeInside(ed, event.target) || isNodeInside(ed, doc?.activeElement));
          if (!fromInside) slot.lastExternalTabKeyAt = now;
        }
      }

      const targetSlot = findSlotByTarget(event.target) || findSlotByTarget(doc?.activeElement);
      if (!targetSlot) return;
      if (!targetSlot.activeGhost && !targetSlot.activePredictReq) return;

      const surface = resolveSlotSurface(targetSlot.slotKey);
      const editor = (targetSlot.activeGhost?.editor?.isConnected ? targetSlot.activeGhost.editor : null) || surface?.editor;
      if (!editor) return;

      const focusedInEditor = isNodeInside(editor, doc?.activeElement) || isNodeInside(editor, event.target);

      if (event.key === 'Escape' && (targetSlot.activeGhost || targetSlot.activePredictReq) && focusedInEditor) {
        const convKey = surface?.convKey || targetSlot.lastConversationKey || '__default__';
        const snap = getSurfaceTurnSnapshot(surface);
        const turnId = targetSlot.activeGhost?.turnId || targetSlot.activePredictReq?.turnId || snap?.turnId || '';
        const turnSig = targetSlot.activePredictReq?.turnSignature || (snap ? computeTurnSignature(snap.turns) : '');
        const opts = getNormalizedOptions();
        if (turnId) {
          const key = turnStateKey(convKey, turnId);
          const existing = turnStateGet(key);
          turnStateSet(key, {
            suggestion: existing?.suggestion || (targetSlot.activeGhost?.phase === 'ready' ? targetSlot.activeGhost.suggestion : ''),
            dismissedByEscape: true,
            failedAt: existing?.failedAt || 0,
            configKey: existing?.configKey || predictConfigKey(opts)
          });
        }
        const convId = surface?.convId || targetSlot.activeGhost?.conversationId || '';
        if (convId && (turnId || turnSig)) {
          void Promise.resolve(request('beta.dismissPredict', {
            conversationId: convId,
            turnId,
            turnSignature: turnSig,
            language: opts.language || ''
          })).catch(() => {});
        }
        dismissSlotGhostAndAbort(targetSlot, convKey);
        return;
      }

      if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        !isComposing &&
        targetSlot.activeGhost &&
        targetSlot.activeGhost.phase === 'ready' &&
        targetSlot.activeGhost.suggestion &&
        isNodeInside(editor, doc?.activeElement) &&
        isEditorEmpty(editor)
      ) {
        event.preventDefault?.();
        event.stopPropagation?.();
        const text = targetSlot.activeGhost.suggestion;
        clearSlotGhostOverlay(targetSlot);
        insertTextIntoComposer(editor, text);
      }
    }

    function onDocumentBeforeInput(event) {
      if (disposed) return;
      const slot = findSlotByTarget(event?.target) || findSlotByTarget(doc?.activeElement);
      if (!slot) return;
      const surface = resolveSlotSurface(slot.slotKey);
      const editor = (slot.activeGhost?.editor?.isConnected ? slot.activeGhost.editor : null) || surface?.editor;
      if (!editor) return;
      if (event?.target && !isNodeInside(editor, event.target)) return;
      slot.sawActivityOnConv = true;
      const inputType = String(event?.inputType || '');
      if (inputType.startsWith('delete') && isEditorEmpty(editor)) return;
      if (!isEditorEmpty(editor) || !inputType || !inputType.startsWith('delete')) {
        dismissSlotGhostAndAbort(slot, surface?.convKey || null);
      }
    }

    function onDocumentInput(event) {
      if (disposed) return;
      const matchedSlot = event?.target ? findSlotByTarget(event.target) : null;
      const targets = matchedSlot ? [matchedSlot] : predictSlots;
      for (const slot of targets) {
        const surface = resolveSlotSurface(slot.slotKey);
        const editor = (slot.activeGhost?.editor?.isConnected ? slot.activeGhost.editor : null) || surface?.editor;
        if (!editor) continue;
        const inEditor = !event?.target || isNodeInside(editor, event.target);
        if (!inEditor && isEditorEmpty(editor)) continue;

        if (!isEditorEmpty(editor) || isComposing) {
          dismissSlotGhostAndAbort(slot, surface?.convKey || null);
          continue;
        }

        const opts = getNormalizedOptions();
        if (!opts.enabled || !opts.betaComposerPredict || !surface || surface.running) {
          dismissSlotGhostAndAbort(slot, surface?.convKey || null);
          continue;
        }
        restoreSlotCachedGhost(slot, surface, opts);
      }
    }

    function onDocumentPaste(event) {
      if (disposed) return;
      const slot = event?.target ? findSlotByTarget(event.target) : findSlotByTarget(doc?.activeElement);
      if (!slot) return;
      const surface = resolveSlotSurface(slot.slotKey);
      const editor = (slot.activeGhost?.editor?.isConnected ? slot.activeGhost.editor : null) || surface?.editor;
      if (!editor) return;
      if (!event?.target || isNodeInside(editor, event.target)) {
        dismissSlotGhostAndAbort(slot, surface?.convKey || null);
      }
    }

    function onDocumentPointerDown(event) {
      if (disposed || !event) return;
      if (event.isTrusted === false) return;
      if (event.button != null && event.button !== 0) return;
      const opts = getNormalizedOptions();
      if (!opts.enabled || !opts.betaComposerPredict || isComposing) return;
      const slot = findSlotByTarget(event.target);
      if (!slot) return;
      slot.sawActivityOnConv = true;
      const surface = resolveSlotSurface(slot.slotKey);
      if (!surface || surface.running || !surface.editor || !isEditorEmpty(surface.editor)) return;
      const inEditor = isNodeInside(surface.editor, event.target);
      if (!inEditor && isInteractiveControlTarget(event.target)) return;
      const hitBox = composerHitBox(surface.editor);
      if (!inEditor && !(hitBox && isNodeInside(hitBox, event.target))) return;
      maybeTriggerOrRestoreSlotPrediction(slot, surface, opts, 'user-focus');
    }

    function onDocumentFocusIn(event) {
      if (disposed || !event || event.isTrusted === false) return;
      const opts = getNormalizedOptions();
      if (!opts.enabled || !opts.betaComposerPredict || isComposing) return;
      const slot = findSlotByTarget(event.target);
      if (!slot) return;
      slot.sawActivityOnConv = true;
      const surface = resolveSlotSurface(slot.slotKey);
      if (!surface || surface.running || !surface.editor || !isEditorEmpty(surface.editor)) return;
      if (!isNodeInside(surface.editor, event.target)) return;
      const now = Date.now();
      if (now - slot.lastConvSwitchAt <= 350) return;
      if (now - slot.lastExternalTabKeyAt > 150) return;
      maybeTriggerOrRestoreSlotPrediction(slot, surface, opts, 'user-focus');
    }

    function onDocumentFocusOut() {
      // Keep in-flight prediction requests and loading animation intact across focus changes within the same conversation.
    }

    function onCompositionStart(event) {
      if (disposed) return;
      const slot = (event?.target ? findSlotByTarget(event.target) : null) || findSlotByTarget(doc?.activeElement);
      if (slot) {
        const surface = resolveSlotSurface(slot.slotKey);
        const editor = (slot.activeGhost?.editor?.isConnected ? slot.activeGhost.editor : null) || surface?.editor;
        if (!editor || !event?.target || isNodeInside(editor, event.target)) {
          isComposing = true;
          dismissSlotGhostAndAbort(slot, surface?.convKey || null);
        }
      }
    }

    function onCompositionEnd() {
      isComposing = false;
    }

    doc?.addEventListener?.('keydown', onDocumentKeyDown, true);
    doc?.addEventListener?.('beforeinput', onDocumentBeforeInput, true);
    doc?.addEventListener?.('input', onDocumentInput, true);
    doc?.addEventListener?.('paste', onDocumentPaste, true);
    doc?.addEventListener?.('pointerdown', onDocumentPointerDown, true);
    doc?.addEventListener?.('focusin', onDocumentFocusIn, true);
    doc?.addEventListener?.('focusout', onDocumentFocusOut, true);
    doc?.addEventListener?.('compositionstart', onCompositionStart, true);
    doc?.addEventListener?.('compositionend', onCompositionEnd, true);

    // -----------------------------------------------------------------------
    // Sync, Observer & Lifecycle
    // -----------------------------------------------------------------------
    function sync() {
      if (disposed) return;
      const opts = getNormalizedOptions();
      syncThinkingTranslation(opts);
      syncInlineTranslation(opts);
      syncComposerPredict(opts);
    }

    function scheduleSync() {
      if (disposed || mutationTimer !== null) return;
      mutationTimer = scheduleTimeout(() => {
        mutationTimer = null;
        sync();
      }, MUTATION_DEBOUNCE_MS);
    }

    let mutationObserver = null;
    const MOCtor = win?.MutationObserver || globalThis.MutationObserver;
    if (typeof MOCtor === 'function' && doc?.body) {
      try {
        mutationObserver = new MOCtor(records => {
          if (disposed) return;
          const liveOpts = getNormalizedOptions();
          const inlineEnabled = isInlineActive(liveOpts);
          const relevant = (records || []).some(rec => {
            const target = rec?.target;
            if (!target) return false;
            if (rec.type === 'attributes' && rec.attributeName === 'title') {
              if (!inlineEnabled) return false;
              const titleEl = isElementNode(target) ? target : target.parentElement;
              if (titleEl && hasAttr(titleEl, INLINE_HOST_ATTR) && !hasAttr(titleEl, 'title')) return false;
            }
            if (rec.type === 'characterData') {
              const tracked = inlineByTextNode.get(target);
              if (tracked && target.nodeValue === tracked.lastRenderedText) return false;
            }
            const el = isElementNode(target) ? target : target.parentElement;
            if (!el) return false;
            if (closestSel(el, `[${POWERTOOLS_ROOT_ATTR}], [contenteditable="true"], [contenteditable=""]`)) return false;
            return true;
          });
          if (relevant) scheduleSync();
        });
        mutationObserver.observe(doc.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['aria-expanded', 'data-state', 'data-streaming', 'class', 'title']
        });
      } catch {
        mutationObserver = null;
      }
    }

    const unsubStore = subscribe(() => {
      if (!disposed) sync();
    });

    function dispose() {
      if (disposed) return;
      disposed = true;

      if (mutationTimer !== null) {
        cancelTimeout(mutationTimer);
        mutationTimer = null;
      }
      try { unsubStore?.(); } catch {}
      try { mutationObserver?.disconnect?.(); } catch {}
      mutationObserver = null;

      doc?.removeEventListener?.('keydown', onDocumentKeyDown, true);
      doc?.removeEventListener?.('beforeinput', onDocumentBeforeInput, true);
      doc?.removeEventListener?.('input', onDocumentInput, true);
      doc?.removeEventListener?.('paste', onDocumentPaste, true);
      doc?.removeEventListener?.('pointerdown', onDocumentPointerDown, true);
      doc?.removeEventListener?.('focusin', onDocumentFocusIn, true);
      doc?.removeEventListener?.('focusout', onDocumentFocusOut, true);
      doc?.removeEventListener?.('compositionstart', onCompositionStart, true);
      doc?.removeEventListener?.('compositionend', onCompositionEnd, true);

      // Abort & cleanup Thinking translation
      for (const block of [...blockByNativeMd.values()]) {
        teardownBlock(block);
      }
      // Abort & cleanup Inline activity translation
      abortAllInlineRequests();
      for (const item of [...inlineByLeaf.values()]) {
        teardownInlineItem(item);
      }
      for (const reqId of [...activeTranslateRequests.keys()]) {
        activeTranslateRequests.delete(reqId);
        sendAbort('beta.abortTranslate', reqId);
      }
      try { intersectionObserver?.disconnect?.(); } catch {}
      intersectionObserver = null;
      observedTargetMap.clear();
      observedInlineMap.clear();

      // Safety sweep for any remaining translate roots or attributes
      for (const el of queryAll(doc, `[${TRANSLATE_ROOT_ATTR}="thinking"], [${POWERTOOLS_ROOT_ATTR}="beta-translate"]`)) {
        el.remove?.();
      }
      for (const el of queryAll(doc, `[${HIDDEN_SRC_ATTR}]`)) {
        el.removeAttribute?.(HIDDEN_SRC_ATTR);
      }
      for (const el of queryAll(doc, `[${BILINGUAL_SRC_ATTR}]`)) {
        el.removeAttribute?.(BILINGUAL_SRC_ATTR);
      }
      for (const el of queryAll(doc, `[${INLINE_HOST_ATTR}]`)) {
        el.removeAttribute?.(INLINE_HOST_ATTR);
      }

      // Abort & cleanup Composer ghost text
      clearAllBgTimers();
      knownRunningMainIds.clear();
      bgStateByConv.clear();
      pendingAutoPredictOnSwitch.clear();
      for (const slot of predictSlots) {
        clearSlotGhostOverlay(slot);
      }
      abortAllInFlightPredicts();
      for (const el of queryAll(doc, `[${POWERTOOLS_ROOT_ATTR}="beta-ghost"], [data-testid="agy-composer-ghost-text"]`)) {
        el.remove?.();
      }
      for (const el of queryAll(doc, `[${GHOST_ACTIVE_ATTR}]`)) {
        el.removeAttribute?.(GHOST_ACTIVE_ATTR);
      }

      // Remove injected stylesheet
      styleEl?.remove?.();
      styleEl = null;

      // Restore or remove global delta hook
      if (globalThis.__agyBetaTranslateDelta === deltaHandler) {
        if (prevDeltaHandler === undefined) delete globalThis.__agyBetaTranslateDelta;
        else globalThis.__agyBetaTranslateDelta = prevDeltaHandler;
      }

      wasRunningByConv.clear();
      turnStateByKey.clear();
      diskLookupKeys.clear();
      translationMemo.clear();
    }

    // Initial sync
    sync();

    return { sync, dispose };
  }

  globalThis.__agyBetaAi = {
    mountBetaAi,
    extractThinkingMarkdown,
    renderSafeMarkdown,
    sliceParagraphs
  };
})();
