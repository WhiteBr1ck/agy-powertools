export const BACKUP_FILENAME_PREFIX = 'agy-powertools-backup-';
export const BACKUP_FILENAME_RE =
  /^agy-powertools-backup-(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(\.enc)?\.json\.gz$/;

const PREFERRED_COLLECTION_ORDER = new Map([
  ['我的坚果云', 0],
  ['my nutstore', 1]
]);

export function isBackupFileName(fileName) {
  if (typeof fileName !== 'string') return false;
  const m = BACKUP_FILENAME_RE.exec(fileName);
  if (!m) return false;
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

export function isEncryptedBackupFileName(fileName) {
  const m = BACKUP_FILENAME_RE.exec(String(fileName || ''));
  return Boolean(m && m[7] === '.enc');
}

export function parseBackupFileTimestamp(fileName) {
  const m = BACKUP_FILENAME_RE.exec(String(fileName || ''));
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), 0);
  return Number.isFinite(dt.getTime()) ? dt.getTime() : null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function buildBackupFileName(encrypted, date = new Date()) {
  const ext = encrypted ? '.enc.json.gz' : '.json.gz';
  return `${BACKUP_FILENAME_PREFIX}${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}_${pad2(date.getHours())}-${pad2(date.getMinutes())}-${pad2(date.getSeconds())}${ext}`;
}

function decodeXmlEntities(text) {
  if (!text || !text.includes('&')) return text;
  return text
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]{1,7});/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function stripXmlNoise(xml) {
  let out = String(xml || '').replace(/^\uFEFF/, '');
  let idx = out.indexOf('<!--');
  while (idx !== -1) {
    const end = out.indexOf('-->', idx + 4);
    if (end === -1) break;
    out = out.slice(0, idx) + out.slice(end + 3);
    idx = out.indexOf('<!--', idx);
  }
  return out;
}

function findTagBlocks(xml, localName) {
  const blocks = [];
  const lower = xml.toLowerCase();
  const target = localName.toLowerCase();
  let pos = 0;
  while (pos < xml.length) {
    const openStart = lower.indexOf('<', pos);
    if (openStart === -1) break;
    const openEnd = lower.indexOf('>', openStart + 1);
    if (openEnd === -1) break;
    const rawTag = lower.slice(openStart + 1, openEnd).trim();
    if (!rawTag || rawTag.startsWith('/') || rawTag.startsWith('?') || rawTag.startsWith('!')) {
      pos = openEnd + 1;
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const nameToken = rawTag.replace(/\/$/, '').split(/[\s/]+/)[0] || '';
    const colon = nameToken.indexOf(':');
    const local = colon === -1 ? nameToken : nameToken.slice(colon + 1);
    if (local !== target) {
      pos = openEnd + 1;
      continue;
    }
    if (selfClosing) {
      blocks.push('');
      pos = openEnd + 1;
      continue;
    }
    let depth = 1;
    let cursor = openEnd + 1;
    let foundEnd = -1;
    let contentEnd = -1;
    while (cursor < xml.length && depth > 0) {
      const lt = lower.indexOf('<', cursor);
      if (lt === -1) break;
      const gt = lower.indexOf('>', lt + 1);
      if (gt === -1) break;
      const inner = lower.slice(lt + 1, gt).trim();
      if (inner.startsWith('/')) {
        const closeName = inner.slice(1).trim().split(/\s+/)[0] || '';
        const cColon = closeName.indexOf(':');
        const cLocal = cColon === -1 ? closeName : closeName.slice(cColon + 1);
        if (cLocal === target) {
          depth -= 1;
          if (depth === 0) {
            contentEnd = lt;
            foundEnd = gt + 1;
            break;
          }
        }
      } else if (!inner.startsWith('?') && !inner.startsWith('!') && !inner.endsWith('/')) {
        const subName = inner.split(/[\s/]+/)[0] || '';
        const sColon = subName.indexOf(':');
        const sLocal = sColon === -1 ? subName : subName.slice(sColon + 1);
        if (sLocal === target) depth += 1;
      }
      cursor = gt + 1;
    }
    if (foundEnd === -1) break;
    blocks.push(xml.slice(openEnd + 1, contentEnd));
    pos = foundEnd;
  }
  return blocks;
}

function readFirstTagText(xml, localName) {
  const blocks = findTagBlocks(xml, localName);
  if (!blocks.length) return undefined;
  let content = blocks[0];
  if (content.startsWith('<![CDATA[') && content.endsWith(']]>')) {
    content = content.slice(9, -3);
  }
  return decodeXmlEntities(content.replace(/<[^>]*>/g, '')).trim();
}

function hasLocalTag(xml, localName) {
  return findTagBlocks(xml, localName).length > 0;
}

function isSuccessfulStatusText(statusText) {
  if (!statusText) return true;
  return /\b2\d{2}\b/i.test(statusText) && !/\b[45]\d{2}\b/i.test(statusText);
}

function extractNormalizedPathname(rawHref) {
  const trimmed = String(rawHref || '').trim();
  if (!trimmed) return { pathname: '', endsWithSlash: false };
  const withoutQuery = trimmed.split(/[?#]/)[0] || '';
  let pathname = withoutQuery;
  if (/^https?:\/\//i.test(withoutQuery)) {
    try {
      pathname = new URL(withoutQuery).pathname;
    } catch {
      pathname = withoutQuery;
    }
  }
  const endsWithSlash = pathname.endsWith('/');
  const decodedSegments = pathname
    .split('/')
    .filter(Boolean)
    .map(seg => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
  return { pathname: `/${decodedSegments.join('/')}`, endsWithSlash };
}

function extractActivePropsXml(responseXml) {
  const propstats = findTagBlocks(responseXml, 'propstat');
  if (propstats.length > 0) {
    const okProps = [];
    for (const ps of propstats) {
      const statusText = readFirstTagText(ps, 'status');
      if (!isSuccessfulStatusText(statusText)) continue;
      const props = findTagBlocks(ps, 'prop');
      okProps.push(...(props.length ? props : [ps]));
    }
    return okProps.length ? okProps : null;
  }
  const respStatus = readFirstTagText(responseXml, 'status');
  if (!isSuccessfulStatusText(respStatus)) return null;
  const direct = findTagBlocks(responseXml, 'prop');
  return direct.length ? direct : [responseXml];
}

function isCollectionProps(propsXmlList) {
  return propsXmlList.some(propXml => {
    const rtypes = findTagBlocks(propXml, 'resourcetype');
    return rtypes.some(rt => hasLocalTag(rt, 'collection'));
  });
}

function pickPropText(propsXmlList, localName) {
  for (const propXml of propsXmlList) {
    const val = readFirstTagText(propXml, localName);
    if (val !== undefined && val.length > 0) return val;
  }
  return undefined;
}

export function parseWebdavPropfindXml(xml, baseDirUrl = '') {
  const cleaned = stripXmlNoise(xml);
  if (!cleaned) return [];
  const baseDirPathname = baseDirUrl ? extractNormalizedPathname(baseDirUrl).pathname : '';
  const byFileName = new Map();

  for (const responseXml of findTagBlocks(cleaned, 'response')) {
    const href = readFirstTagText(responseXml, 'href');
    if (!href) continue;
    const { pathname, endsWithSlash } = extractNormalizedPathname(href);
    if (!pathname || pathname === '/' || endsWithSlash || (baseDirPathname && pathname === baseDirPathname)) continue;
    const propsList = extractActivePropsXml(responseXml);
    if (!propsList || isCollectionProps(propsList)) continue;
    const segments = pathname.split('/').filter(Boolean);
    const fileName = segments[segments.length - 1] || '';
    if (!isBackupFileName(fileName)) continue;

    const sizeRaw = pickPropText(propsList, 'getcontentlength');
    const size = sizeRaw && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : 0;
    const modRaw = pickPropText(propsList, 'getlastmodified');
    const parsedMod = modRaw ? Date.parse(modRaw) : NaN;
    const lastModified = Number.isFinite(parsedMod) ? parsedMod : undefined;
    const etagRaw = pickPropText(propsList, 'getetag');
    const etag = etagRaw ? etagRaw.replace(/^W\//i, '').replace(/^"|"$/g, '') : undefined;
    const createdAt = parseBackupFileTimestamp(fileName) ?? lastModified;

    byFileName.set(fileName, {
      fileName,
      href,
      encrypted: isEncryptedBackupFileName(fileName),
      size,
      ...(lastModified !== undefined ? { lastModified } : {}),
      ...(etag ? { etag } : {}),
      ...(createdAt !== undefined ? { createdAt } : {})
    });
  }

  return [...byFileName.values()].sort((a, b) => ((b.createdAt ?? 0) - (a.createdAt ?? 0)) || b.fileName.localeCompare(a.fileName));
}

export function parseChildCollectionNames(xml, baseDirUrl) {
  const cleaned = stripXmlNoise(xml);
  if (!cleaned) return [];
  const baseDirPathname = extractNormalizedPathname(baseDirUrl).pathname;
  const prefix = baseDirPathname === '/' ? '/' : `${baseDirPathname}/`;
  const seen = new Set();
  const names = [];

  for (const responseXml of findTagBlocks(cleaned, 'response')) {
    const href = readFirstTagText(responseXml, 'href');
    if (!href) continue;
    const { pathname, endsWithSlash } = extractNormalizedPathname(href);
    if (!pathname || pathname === baseDirPathname || !pathname.startsWith(prefix)) continue;
    const rel = pathname.slice(prefix.length).replace(/\/+$/, '');
    if (!rel || rel.includes('/')) continue;
    const propsList = extractActivePropsXml(responseXml);
    if (!propsList) continue;
    if ((isCollectionProps(propsList) || endsWithSlash) && !seen.has(rel)) {
      seen.add(rel);
      names.push(rel);
    }
  }

  return names.sort((a, b) => {
    const pa = PREFERRED_COLLECTION_ORDER.get(a.toLowerCase()) ?? 99;
    const pb = PREFERRED_COLLECTION_ORDER.get(b.toLowerCase()) ?? 99;
    return pa - pb;
  });
}
