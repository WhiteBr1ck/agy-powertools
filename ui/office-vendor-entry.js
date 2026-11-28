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
        if (!safe) el.removeAttribute(attr.name);
        else if (safe !== attr.value) el.setAttribute(attr.name, safe);
      }
    }
  }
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
    inWrapper: true,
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
  if (styleContainer && styleContainer !== container) {
    sanitizeOfficeContainer(styleContainer);
  }
  return result;
}

export { renderAsync };
