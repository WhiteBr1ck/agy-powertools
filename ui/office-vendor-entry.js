import { renderAsync } from 'docx-preview';

const DANGEROUS_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'meta',
  'link',
  'form',
  'input',
  'button',
  'textarea',
  'select'
]);

/**
 * 校验并净化 URL，仅保留安全链接、相对锚点与安全 data:image/*。
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeOfficeUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.startsWith('#')) return value;
  const lower = value.toLowerCase().replace(/[\u0000-\u0020]+/g, '');
  if (/^(?:javascript|vbscript|file):/.test(lower)) return '';
  if (/^data:/.test(lower)) {
    return /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,/i.test(value) ? value : '';
  }
  if (/^blob:/.test(lower)) return value;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * 原地净化渲染容器中的所有潜在 XSS 向量。
 * @param {Element|DocumentFragment|null} root
 */
export function sanitizeOfficeContainer(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return root;
  const all = Array.from(root.querySelectorAll('*'));
  for (const el of all) {
    const tag = String(el.tagName || '').toLowerCase();
    if (DANGEROUS_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (!el.attributes) continue;
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'xlink:href' || name === 'src') {
        const safe = sanitizeOfficeUrl(attr.value);
        if (!safe) {
          el.removeAttribute(attr.name);
        } else {
          if (safe !== attr.value) el.setAttribute(attr.name, safe);
          if (tag === 'a' && (name === 'href' || name === 'xlink:href') && /^(?:https?:|mailto:)/i.test(safe)) {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
          }
        }
      }
    }
  }
  return root;
}

const PUA_SYMBOL_MAP = new Map([
  [0xf0b7, '\u2022'], [0xf09f, '\u2022'], [0xf06c, '\u2022'], [0xf0a0, '\u2022'],
  [0xf06f, '\u25e6'], [0xf0a1, '\u25e6'],
  [0xf0a7, '\u25aa'], [0xf06e, '\u25aa'], [0xf071, '\u25aa'], [0xf070, '\u25aa'],
  [0xf0a8, '\u25ab'], [0xf072, '\u25ab'],
  [0xf076, '\u25c6'], [0xf075, '\u25c6'], [0xf0b2, '\u25c6'],
  [0xf0d8, '\u25b8'], [0xf0e8, '\u25b8'], [0xf0de, '\u25b8'], [0xf0ae, '\u25b8'], [0xf02a, '\u25b8'],
  [0xf0fc, '\u2713'], [0xf0fe, '\u2611'], [0xf0fb, '\u2717'], [0xf0fd, '\u2612'],
  [0xf0be, '\u2013'], [0xf02d, '\u2013'], [0xf096, '\u2013'],
  [0xf0b0, '\u00b0'], [0xf0b1, '\u00b1'], [0xf0b4, '\u00d7'], [0xf0b8, '\u00f7'],
  [0xf0b3, '\u2265'], [0xf0a3, '\u2264'], [0xf0b9, '\u2260'], [0xf0bb, '\u2248'], [0xf0a5, '\u221e']
]);

const WINGDINGS_ASCII_MAP = new Map([
  ['§', '\u25aa'],
  ['n', '\u25aa'],
  ['l', '\u2022'],
  ['o', '\u25ab'],
  ['v', '\u25c6'],
  ['q', '\u25ab'],
  ['ü', '\u2713']
]);

const SYMBOL_FONT_RE = /(?:Symbol|Wingdings(?:\s*[23])?|Webdings)/i;

function mapPuaCharCode(code) {
  return PUA_SYMBOL_MAP.get(code) || '\u2022';
}

export function normalizeWordSymbolText(text, fontHint = '') {
  const raw = String(text || '');
  if (!raw) return raw;
  let out = raw.replace(/[\uf000-\uf0ff]/g, ch => mapPuaCharCode(ch.charCodeAt(0)));
  if (SYMBOL_FONT_RE.test(fontHint) && out.length === 1 && WINGDINGS_ASCII_MAP.has(out)) {
    out = WINGDINGS_ASCII_MAP.get(out);
  }
  return out;
}

/**
 * 规范化 docx-preview 生成的列表与符号字体样式，消除跨平台 PUA 方框并修复伪元素间距。
 * @param {string} cssText
 * @returns {string}
 */
export function normalizeWordSymbolCss(cssText) {
  let out = String(cssText || '');
  if (!out) return out;
  out = out.replace(/[\uf000-\uf0ff]/g, ch => mapPuaCharCode(ch.charCodeAt(0)));
  out = out.replace(/\\(?:00)?f0([0-9a-f]{2})\s?/gi, (_, hex) => {
    const code = Number.parseInt(`f0${hex}`, 16);
    return mapPuaCharCode(code);
  });
  out = out.replace(/\{[^}]*\}/g, block => {
    let next = block;
    if (SYMBOL_FONT_RE.test(next)) {
      next = next.replace(/content\s*:\s*(['"])([^'"]*)\1/gi, (full, q, inner) => {
        const replaced = inner.replace(/^(.)(\\9|\\00a0|\\a0)?$/i, (_, ch, tail = '') => {
          return `${WINGDINGS_ASCII_MAP.get(ch) || ch}${tail}`;
        });
        return `content: ${q}${replaced}${q}`;
      });
    }
    next = next.replace(/font-family\s*:\s*['"]?(?:Symbol|Wingdings(?:\s*[23])?|Webdings)['"]?/gi, 'font-family: system-ui, -apple-system, "Segoe UI", sans-serif');
    next = next.replace(/(content\s*:\s*['"][^'"]*?)\\9([^'"]*['"])/gi, '$1\\00a0\\00a0$2');
    return next;
  });
  return out;
}

function walkTextNodes(node, visit) {
  if (!node) return;
  if (node.nodeType === 3) {
    visit(node);
    return;
  }
  const children = node.childNodes;
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    walkTextNodes(children[i], visit);
  }
}

/**
 * 将容器内的 Word 私有符号字体及字符统一规范化为标准跨平台 Unicode 字符。
 * @param {Element|DocumentFragment|null} root
 */
export function normalizeWordSymbols(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return root;
  for (const styleEl of Array.from(root.querySelectorAll('style'))) {
    styleEl.textContent = normalizeWordSymbolCss(styleEl.textContent || '');
  }
  for (const el of Array.from(root.querySelectorAll('[style]'))) {
    const styleText = el.getAttribute?.('style') || '';
    if (SYMBOL_FONT_RE.test(styleText)) {
      const fontHint = styleText;
      walkTextNodes(el, textNode => {
        textNode.nodeValue = normalizeWordSymbolText(textNode.nodeValue, fontHint);
      });
      if (el.style) {
        el.style.fontFamily = 'system-ui, -apple-system, "Segoe UI", sans-serif';
      } else {
        el.setAttribute('style', styleText.replace(/font-family\s*:\s*[^;]+/gi, 'font-family: system-ui, -apple-system, "Segoe UI", sans-serif'));
      }
    }
  }
  walkTextNodes(root, textNode => {
    const val = textNode.nodeValue || '';
    if (/[\uf000-\uf0ff]/.test(val)) {
      textNode.nodeValue = normalizeWordSymbolText(val);
    }
  });
  return root;
}

/**
 * 净化 HTML 字符串并移除危险脚本与事件属性。
 * @param {string} html
 * @returns {string}
 */
export function sanitizeOfficeHtml(html) {
  const raw = String(html || '');
  if (!raw) return '';
  if (typeof DOMParser === 'function' && typeof document !== 'undefined') {
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    sanitizeOfficeContainer(doc.body);
    return doc.body.innerHTML;
  }
  return raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<(?:iframe|object|embed|applet|base|meta|link|form)\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*(?:javascript|vbscript):[\s\S]*?\2/gi, '$1="#"');
}

/**
 * 使用 docx-preview 渲染 DOCX 二进制内容并执行 XSS 净化。
 * @param {ArrayBuffer|Uint8Array} data
 * @param {HTMLElement} container
 * @param {HTMLElement|null} styleContainer
 * @param {object} options
 */
export async function renderDocx(data, container, styleContainer = null, options = {}) {
  const result = await renderAsync(data, container, styleContainer, {
    className: 'agy-docx',
    inWrapper: false,
    ignoreWidth: false,
    ignoreHeight: false,
    ignoreFonts: false,
    breakPages: true,
    ignoreLastRenderedPageBreak: true,
    experimental: false,
    trimXmlDeclaration: true,
    useBase64URL: true,
    ...options
  });
  sanitizeOfficeContainer(container);
  normalizeWordSymbols(container);
  if (styleContainer && styleContainer !== container) {
    sanitizeOfficeContainer(styleContainer);
    normalizeWordSymbols(styleContainer);
  }
  return result;
}

export { renderAsync };
