import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { resolveVerifiedLocalFilePath } from './launcher.mjs';

export const OFFICE_EXTENSIONS = Object.freeze(['.xlsx', '.xls', '.csv', '.tsv', '.docx', '.doc']);
export const SPREADSHEET_EXTENSIONS = Object.freeze(['.xlsx', '.xls', '.csv', '.tsv']);
export const DOCUMENT_EXTENSIONS = Object.freeze(['.docx', '.doc']);

export const MAX_OFFICE_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 4000;
export const MAX_ZIP_ENTRY_UNCOMPRESSED = 32 * 1024 * 1024;
export const MAX_ZIP_TOTAL_UNCOMPRESSED = 64 * 1024 * 1024;
export const DEFAULT_PAGE_ROWS = 200;
export const MAX_PAGE_ROWS = 1000;
export const DEFAULT_CHUNK_BYTES = 512 * 1024;

const PDF_CACHE_MAX_FILES = 30;
const PDF_CACHE_MAX_BYTES = 150 * 1024 * 1024;
const WORKSPACE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '.turbo'
]);

const BUILTIN_DATE_FMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58
]);

const BUILTIN_NUM_FMTS = new Map([
  [1, '0'],
  [2, '0.00'],
  [3, '#,##0'],
  [4, '#,##0.00'],
  [9, '0%'],
  [10, '0.00%'],
  [11, '0.00E+00'],
  [14, 'yyyy-mm-dd'],
  [15, 'd-mmm-yy'],
  [16, 'd-mmm'],
  [17, 'mmm-yy'],
  [18, 'h:mm AM/PM'],
  [19, 'h:mm:ss AM/PM'],
  [20, 'h:mm'],
  [21, 'h:mm:ss'],
  [22, 'yyyy-mm-dd h:mm']
]);

/**
 * 识别路径或 file:// URI 的 Office 类型信息。
 */
export function classifyOfficeFile(target) {
  const raw = String(target || '').trim();
  if (!raw) {
    return { supported: false, ext: '', kind: '', format: '', nativeSupported: false, requiresLibreOffice: false };
  }
  const clean = raw.split('#')[0].split('?')[0];
  const ext = extname(clean).toLowerCase();
  if (!OFFICE_EXTENSIONS.includes(ext)) {
    return { supported: false, ext, kind: '', format: '', nativeSupported: false, requiresLibreOffice: false };
  }
  const format = ext.slice(1);
  const kind = SPREADSHEET_EXTENSIONS.includes(ext) ? 'spreadsheet' : 'document';
  const requiresLibreOffice = ext === '.doc' || ext === '.xls';
  return {
    supported: true,
    ext,
    kind,
    format,
    nativeSupported: !requiresLibreOffice,
    requiresLibreOffice
  };
}

export function isOfficeFile(target) {
  return classifyOfficeFile(target).supported;
}

/**
 * 将工作区或文件引用解析为本地绝对路径。
 */
export async function resolveOfficeLocalPath(uriOrPath, { platform = process.platform } = {}) {
  const raw = String(uriOrPath || '').trim();
  if (!raw) throw new Error('文件路径不能为空');
  if (/^file:\/\//i.test(raw)) {
    return resolveVerifiedLocalFilePath(raw, { platform });
  }
  return resolve(raw);
}

/**
 * 校验目标文件必须位于给定的任意工作区目录内部（防止路径遍历与符号链接逃逸）。
 */
export async function resolveWorkspaceScopedFilePath(uriOrPath, workspaceUris = [], { platform = process.platform } = {}) {
  const roots = [];
  for (const wsUri of Array.isArray(workspaceUris) ? workspaceUris : []) {
    const rawWs = String(wsUri || '').trim();
    if (!rawWs) continue;
    try {
      const wsPath = /^file:\/\//i.test(rawWs)
        ? await resolveVerifiedLocalFilePath(rawWs, { platform })
        : resolve(rawWs);
      const realRoot = realpathSync(wsPath);
      if (statSync(realRoot).isDirectory()) {
        roots.push(realRoot);
      }
    } catch {
      // 忽略无效工作区路径
    }
  }
  if (!roots.length) {
    throw new Error('当前没有可用的工作区目录');
  }

  const candidate = await resolveOfficeLocalPath(uriOrPath, { platform });
  let realFile;
  try {
    realFile = realpathSync(candidate);
  } catch {
    throw new Error('文件不存在或无法访问');
  }
  const st = statSync(realFile);
  if (!st.isFile()) {
    throw new Error('目标路径不是文件');
  }
  const inside = roots.some(root => {
    const rel = relative(root, realFile);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  });
  if (!inside) {
    throw new Error('仅允许预览当前工作区内的 Office 文件');
  }
  return realFile;
}

/**
 * 扫描当前工作区内的 Office 文档与表格文件。
 */
export async function listWorkspaceOfficeFiles(workspaceUris = [], { maxDepth = 6, maxFiles = 300, platform = process.platform } = {}) {
  const results = [];
  const seenFiles = new Set();

  for (const wsUri of Array.isArray(workspaceUris) ? workspaceUris : []) {
    let rootPath = '';
    try {
      const raw = String(wsUri || '').trim();
      if (!raw) continue;
      rootPath = /^file:\/\//i.test(raw)
        ? await resolveVerifiedLocalFilePath(raw, { platform })
        : resolve(raw);
      rootPath = realpathSync(rootPath);
      if (!statSync(rootPath).isDirectory()) continue;
    } catch {
      continue;
    }

    const wsName = basename(rootPath) || rootPath;
    const walk = (dir, depth) => {
      if (depth > maxDepth || results.length >= maxFiles) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxFiles) break;
        if (entry.name.startsWith('~$') || entry.name.startsWith('.~')) continue;
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (WORKSPACE_SKIP_DIRS.has(entry.name)) continue;
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const meta = classifyOfficeFile(entry.name);
        if (!meta.supported) continue;
        let real;
        let st;
        try {
          real = realpathSync(full);
          st = statSync(real);
        } catch {
          continue;
        }
        if (seenFiles.has(real)) continue;
        seenFiles.add(real);
        results.push({
          uri: pathToFileURL(real).href,
          path: real,
          relativePath: relative(rootPath, real).split(sep).join('/'),
          workspaceName: wsName,
          name: entry.name,
          ext: meta.ext,
          kind: meta.kind,
          format: meta.format,
          nativeSupported: meta.nativeSupported,
          requiresLibreOffice: meta.requiresLibreOffice,
          size: st.size,
          mtimeMs: Math.trunc(st.mtimeMs)
        });
      }
    };
    walk(rootPath, 0);
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return results;
}

export function statOfficeFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { exists: false, mtimeMs: 0, size: 0, stamp: '0:0' };
    const mtimeMs = Math.trunc(st.mtimeMs);
    return { exists: true, mtimeMs, size: st.size, stamp: `${mtimeMs}:${st.size}` };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, stamp: '0:0' };
  }
}

/* ========================================================================== */
/* 安全 ZIP 解析器（零外部依赖，防 Zip Bomb 与路径穿越）                          */
/* ========================================================================== */

function readU64LE(buf, offset) {
  const lo = buf.readUInt32LE(offset);
  const hi = buf.readUInt32LE(offset + 4);
  return hi * 4294967296 + lo;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

function isSafeZipEntryName(name) {
  if (!name || name.length > 512) return false;
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) return false;
  return name.split(/[\\/]/).every(part => part !== '..');
}

export function readZipEntries(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) throw new Error('无效的压缩文档');
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) throw new Error('无效的 ZIP 目录结构');

  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  // 处理 ZIP64
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locOffset = eocdOffset - 20;
    if (locOffset >= 0 && buf.readUInt32LE(locOffset) === 0x07064b50) {
      const zip64Offset = readU64LE(buf, locOffset + 8);
      if (zip64Offset + 56 <= buf.length && buf.readUInt32LE(zip64Offset) === 0x06064b50) {
        totalEntries = readU64LE(buf, zip64Offset + 32);
        cdSize = readU64LE(buf, zip64Offset + 40);
        cdOffset = readU64LE(buf, zip64Offset + 48);
      }
    }
  }

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('压缩文档包含过多条目，已拒绝解析');
  }
  if (cdOffset < 0 || cdOffset + cdSize > buf.length) {
    throw new Error('ZIP 中央目录偏移越界');
  }

  const entries = new Map();
  let cursor = cdOffset;
  let totalDeclaredUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP 中央目录记录损坏');
    }
    const compression = buf.readUInt16LE(cursor + 10);
    let compressedSize = buf.readUInt32LE(cursor + 20);
    let uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    let localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > buf.length) throw new Error('ZIP 条目长度越界');

    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    // 读取 ZIP64 extra field
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let exPos = cursor + 46 + nameLen;
      const exEnd = exPos + extraLen;
      while (exPos + 4 <= exEnd) {
        const headerId = buf.readUInt16LE(exPos);
        const dataSize = buf.readUInt16LE(exPos + 2);
        if (headerId === 0x0001) {
          let fieldPos = exPos + 4;
          if (uncompressedSize === 0xffffffff && fieldPos + 8 <= exPos + 4 + dataSize) {
            uncompressedSize = readU64LE(buf, fieldPos);
            fieldPos += 8;
          }
          if (compressedSize === 0xffffffff && fieldPos + 8 <= exPos + 4 + dataSize) {
            compressedSize = readU64LE(buf, fieldPos);
            fieldPos += 8;
          }
          if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= exPos + 4 + dataSize) {
            localHeaderOffset = readU64LE(buf, fieldPos);
          }
          break;
        }
        exPos += 4 + dataSize;
      }
    }

    if (!isSafeZipEntryName(name)) {
      throw new Error(`ZIP 包含不安全路径: ${name}`);
    }
    if (uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED) {
      throw new Error(`ZIP 条目 ${name} 解压后超过安全体积限制`);
    }
    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new Error('ZIP 解压总体积超过安全限制');
    }

    entries.set(name, {
      name,
      compression,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });
    cursor = recordEnd;
  }

  return entries;
}

export function extractZipEntry(buffer, entry) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const off = entry.localHeaderOffset;
  if (off < 0 || off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
    throw new Error(`ZIP 本地头损坏: ${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error(`ZIP 数据偏移越界: ${entry.name}`);
  }
  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.compression === 0) {
    if (slice.length > MAX_ZIP_ENTRY_UNCOMPRESSED) throw new Error('ZIP 条目超过体积上限');
    return slice;
  }
  if (entry.compression === 8) {
    return inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED });
  }
  throw new Error(`不支持的 ZIP 压缩方式 (${entry.compression})`);
}

/* ========================================================================== */
/* XML 辅助与 XLSX 原生解析                                                    */
/* ========================================================================== */

function decodeXmlEntities(text) {
  if (!text || !text.includes('&')) return text || '';
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return _;
  });
}

function parseXmlAttrs(attrText) {
  const attrs = Object.create(null);
  if (!attrText) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function findTagMatches(xml, localTagName) {
  const openRe = new RegExp(`<(?:[\\w.-]+:)?${localTagName}(?=[\\s/>])([^>]*?)(\\/?)>`, 'g');
  const closeRe = new RegExp(`</(?:[\\w.-]+:)?${localTagName}>`, 'g');
  const out = [];
  let m;
  while ((m = openRe.exec(xml)) !== null) {
    const rawAttr = m[1] || '';
    const selfClosing = m[2] === '/' || /\/\s*$/.test(rawAttr);
    const attrs = parseXmlAttrs(selfClosing ? rawAttr.replace(/\/\s*$/, '') : rawAttr);
    if (selfClosing) {
      out.push({ attrs, body: '' });
      continue;
    }
    closeRe.lastIndex = openRe.lastIndex;
    const cm = closeRe.exec(xml);
    if (!cm) {
      out.push({ attrs, body: '' });
      break;
    }
    out.push({ attrs, body: xml.slice(openRe.lastIndex, cm.index) });
    openRe.lastIndex = closeRe.lastIndex;
  }
  return out;
}

function extractInlineText(xmlFragment) {
  if (!xmlFragment) return '';
  // 移除拼音注音块 <rPh>...</rPh>
  const cleaned = xmlFragment.replace(/<(?:[\w.-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?rPh>/g, '');
  const parts = [];
  for (const tTag of findTagMatches(cleaned, 't')) {
    if (tTag.body) parts.push(decodeXmlEntities(tTag.body));
  }
  return parts.join('');
}

function normalizeZipPath(baseDir, target) {
  const clean = String(target || '').replaceAll('\\', '/');
  if (!clean) return '';
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  const stack = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const part of clean.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

function columnLettersToIndex(letters) {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      col = col * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      col = col * 26 + (code - 96);
    }
  }
  return col - 1;
}

export function columnIndexToLetters(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

function parseCellRef(ref) {
  const m = /^([A-Za-z]+)(\d+)$/.exec(String(ref || '').trim());
  if (!m) return null;
  return {
    col: columnLettersToIndex(m[1]),
    row: Number.parseInt(m[2], 10) - 1
  };
}

function isLikelyDateFormatCode(formatCode) {
  if (!formatCode) return false;
  // 剔除引号内字面量与颜色/条件方括号
  const stripped = String(formatCode)
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '');
  return /[ymdhsa]/i.test(stripped) && !/^(?:General|@|[#0.,E+%-]+)$/i.test(stripped);
}

function excelSerialToDateString(serial, { date1904 = false, formatCode = '' } = {}) {
  if (!Number.isFinite(serial)) return String(serial);
  let days = serial;
  if (!date1904) {
    // Excel 1900 闰年 bug（把 1900-02-29 算作第 60 天）
    if (days >= 60) days -= 1;
    days -= 1;
  }
  const baseMs = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1900, 0, 1);
  const ms = Math.round(baseMs + days * 86400000);
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return String(serial);

  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mi = String(dt.getUTCMinutes()).padStart(2, '0');
  const ss = String(dt.getUTCSeconds()).padStart(2, '0');

  const lowerFmt = String(formatCode || '').toLowerCase();
  const hasTime = (serial % 1 !== 0) || /[hs]/.test(lowerFmt.replace(/"[^"]*"/g, ''));
  const hasDate = serial >= 1 && (!/^[hs:\s.amp/]+$/.test(lowerFmt.replace(/"[^"]*"/g, '')));
  if (hasDate && hasTime) return `${yyyy}-${mm}-${dd} ${hh}:${mi}${ss !== '00' ? ':' + ss : ''}`;
  if (hasTime && !hasDate) return `${hh}:${mi}${ss !== '00' ? ':' + ss : ''}`;
  return `${yyyy}-${mm}-${dd}`;
}

function splitExcelFormatSections(formatCode) {
  const sections = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < formatCode.length; i++) {
    const ch = formatCode[i];
    if (ch === '\\' && i + 1 < formatCode.length) {
      cur += ch + formatCode[++i];
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && ch === ';') {
      sections.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  sections.push(cur);
  return sections;
}

function formatNumericValue(num, styleInfo, { date1904 = false } = {}) {
  if (!Number.isFinite(num)) return { text: '', type: 'empty' };
  if (styleInfo?.isDate) {
    return {
      text: excelSerialToDateString(num, { date1904, formatCode: styleInfo.formatCode }),
      type: 'date'
    };
  }
  const rawFmt = styleInfo?.formatCode || '';
  const sections = rawFmt ? splitExcelFormatSections(rawFmt) : [];
  let fmt = rawFmt;
  let useAbs = false;
  if (sections.length > 1) {
    if (num > 0) fmt = sections[0];
    else if (num < 0) { fmt = sections[1]; useAbs = true; }
    else fmt = sections[2] ?? sections[0];
  }
  // 剥离条件/颜色/区域方括号并提取 [$symbol-locale] 货币符号
  let localeCurrency = '';
  const withoutBrackets = fmt.replace(/\[([^\]]*)\]/g, (_, inner) => {
    if (inner.startsWith('$') && !localeCurrency) {
      localeCurrency = inner.slice(1).split('-')[0] || '';
    }
    return '';
  });
  // 去掉填充占位符 *. 与留白占位符 _.
  const cleanedFmt = withoutBrackets
    .replace(/\*./g, '')
    .replace(/_./g, '');
  const strippedTokens = cleanedFmt
    .replace(/"([^"]*)"/g, '')
    .replace(/\\./g, '');
  if (strippedTokens.includes('%')) {
    const decimalsMatch = /\.([0#]+)/.exec(strippedTokens);
    const digits = decimalsMatch ? decimalsMatch[1].length : 0;
    return { text: `${(num * 100).toFixed(digits)}%`, type: 'number' };
  }
  // 去除浮点的 1e-12 尾数误差
  const clean = Math.abs(num) < 1e15 ? Number(num.toPrecision(15)) : num;
  const signPrefix = useAbs ? '' : (clean < 0 ? '-' : '');
  const absVal = Math.abs(clean);

  // 展开引号字面量与反斜杠单字符转义（兼容 LibreOffice 输出的 \¥#,##0.00;"-¥"#,##0.00）
  const unescapedFmt = cleanedFmt
    .replace(/"([^"]*)"/g, '$1')
    .replace(/\\(.)/g, '$1')
    .trim();
  const firstDigit = unescapedFmt.search(/[#0]/);
  if (firstDigit === -1) {
    return { text: String(clean), type: 'number' };
  }
  let lastDigit = firstDigit;
  for (let i = unescapedFmt.length - 1; i >= firstDigit; i--) {
    if (unescapedFmt[i] === '#' || unescapedFmt[i] === '0') {
      lastDigit = i;
      break;
    }
  }
  let rawPrefix = unescapedFmt.slice(0, firstDigit);
  const rawSuffix = unescapedFmt.slice(lastDigit + 1);
  if (localeCurrency && !rawPrefix.includes(localeCurrency)) {
    rawPrefix += localeCurrency;
  }

  if (strippedTokens.includes(',') || /\.[0#]+/.test(strippedTokens)) {
    const decimalsMatch = /\.([0#]+)/.exec(strippedTokens);
    const digits = decimalsMatch ? Math.min(decimalsMatch[1].length, 6) : 0;
    const useGrouping = strippedTokens.includes(',');
    const formatted = absVal.toLocaleString('en-US', {
      useGrouping,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
    return {
      text: `${signPrefix}${rawPrefix}${formatted}${rawSuffix}`,
      type: 'number'
    };
  }
  if (rawPrefix || rawSuffix) {
    return {
      text: `${signPrefix}${rawPrefix}${absVal}${rawSuffix}`,
      type: 'number'
    };
  }
  return { text: String(clean), type: 'number' };
}

function parseStylesXml(xml) {
  const customNumFmts = new Map();
  for (const m of findTagMatches(xml, 'numFmt')) {
    const id = Number.parseInt(m.attrs.numFmtId, 10);
    if (Number.isFinite(id) && m.attrs.formatCode) {
      customNumFmts.set(id, m.attrs.formatCode);
    }
  }
  const cellXfsSection = /<(?:[\w.-]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?cellXfs>/.exec(xml);
  const cellXfs = [];
  if (cellXfsSection) {
    for (const xf of findTagMatches(cellXfsSection[1], 'xf')) {
      const numFmtId = Number.parseInt(xf.attrs.numFmtId || '0', 10);
      const formatCode = customNumFmts.get(numFmtId) ?? BUILTIN_NUM_FMTS.get(numFmtId) ?? '';
      const isDate = BUILTIN_DATE_FMT_IDS.has(numFmtId) || isLikelyDateFormatCode(formatCode);
      const alignTag = findTagMatches(xf.body, 'alignment')[0];
      cellXfs.push({
        numFmtId,
        formatCode,
        isDate,
        align: alignTag?.attrs?.horizontal || ''
      });
    }
  }
  return cellXfs;
}

function parseSharedStringsXml(xml) {
  const strings = [];
  const siRe = /<(?:[\w.-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    strings.push(extractInlineText(m[1]));
  }
  return strings;
}

function parseWorkbookXml(workbookXml, relsXml) {
  const rels = new Map();
  for (const rel of findTagMatches(relsXml, 'Relationship')) {
    if (rel.attrs.Id && rel.attrs.Target) {
      rels.set(rel.attrs.Id, {
        type: rel.attrs.Type || '',
        target: normalizeZipPath('xl', rel.attrs.Target)
      });
    }
  }

  const pr = findTagMatches(workbookXml, 'workbookPr')[0];
  const date1904 = pr?.attrs?.date1904 === '1' || pr?.attrs?.date1904 === 'true';

  const sheets = [];
  for (const sh of findTagMatches(workbookXml, 'sheet')) {
    const rId = sh.attrs['r:id'] || sh.attrs.id || '';
    const rel = rels.get(rId);
    if (!rel?.target) continue;
    sheets.push({
      name: sh.attrs.name || `Sheet ${sheets.length + 1}`,
      sheetId: sh.attrs.sheetId || '',
      state: sh.attrs.state || 'visible',
      target: rel.target
    });
  }
  return { date1904, sheets };
}

function parseWorksheetXml(sheetXml, { sharedStrings = [], styles = [], date1904 = false } = {}) {
  // 解析列宽
  const colWidths = [];
  const colsMatch = /<(?:[\w.-]+:)?cols\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?cols>/.exec(sheetXml);
  if (colsMatch) {
    for (const col of findTagMatches(colsMatch[1], 'col')) {
      const min = Number.parseInt(col.attrs.min || '0', 10);
      const max = Number.parseInt(col.attrs.max || '0', 10);
      const width = Number.parseFloat(col.attrs.width || '0');
      if (min > 0 && max >= min && Number.isFinite(width) && width > 0) {
        const clampedMax = Math.min(max, 256);
        for (let c = min - 1; c < clampedMax; c++) {
          colWidths[c] = Math.round(Math.min(Math.max(width * 8 + 14, 56), 420));
        }
      }
    }
  }

  // 解析冻结窗格
  const pane = findTagMatches(sheetXml, 'pane')[0];
  const frozenRows = pane?.attrs?.ySplit ? Math.max(0, Number.parseInt(pane.attrs.ySplit, 10) || 0) : 0;
  const frozenCols = pane?.attrs?.xSplit ? Math.max(0, Number.parseInt(pane.attrs.xSplit, 10) || 0) : 0;

  // 解析合并单元格
  const merges = [];
  for (const mc of findTagMatches(sheetXml, 'mergeCell')) {
    const ref = mc.attrs.ref || '';
    const [startRef, endRef] = ref.split(':');
    const s = parseCellRef(startRef);
    const e = parseCellRef(endRef || startRef);
    if (s && e && e.row >= s.row && e.col >= s.col) {
      merges.push({ sr: s.row, sc: s.col, er: e.row, ec: e.col });
    }
  }

  const autoFilter = findTagMatches(sheetXml, 'autoFilter')[0]?.attrs?.ref || '';

  // 解析行与单元格
  const rowsMap = new Map();
  let maxRow = -1;
  let maxCol = -1;

  const sheetDataMatch = /<(?:[\w.-]+:)?sheetData\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?sheetData>/.exec(sheetXml);
  const sheetDataXml = sheetDataMatch ? sheetDataMatch[1] : '';

  let nextRowIndex = 0;
  for (const rowTag of findTagMatches(sheetDataXml, 'row')) {
    const rowAttrs = rowTag.attrs;
    const rowBody = rowTag.body;
    const rowIndex = rowAttrs.r ? Math.max(0, Number.parseInt(rowAttrs.r, 10) - 1) : nextRowIndex;
    nextRowIndex = rowIndex + 1;
    if (!rowBody) continue;

    let rowCells = rowsMap.get(rowIndex);
    if (!rowCells) {
      rowCells = new Map();
      rowsMap.set(rowIndex, rowCells);
    }

    let nextColIndex = 0;
    for (const cellTag of findTagMatches(rowBody, 'c')) {
      const cAttrs = cellTag.attrs;
      const cBody = cellTag.body;
      const pos = cAttrs.r ? parseCellRef(cAttrs.r) : null;
      const colIndex = pos ? pos.col : nextColIndex;
      const targetRow = pos ? pos.row : rowIndex;
      nextColIndex = colIndex + 1;

      if (targetRow > maxRow) maxRow = targetRow;
      if (colIndex > maxCol) maxCol = colIndex;

      const t = cAttrs.t || 'n';
      const styleIdx = cAttrs.s !== undefined ? Number.parseInt(cAttrs.s, 10) : -1;
      const styleInfo = styleIdx >= 0 ? styles[styleIdx] : null;

      const fTag = findTagMatches(cBody, 'f')[0];
      const formula = fTag ? decodeXmlEntities(fTag.body) : '';
      const vTag = findTagMatches(cBody, 'v')[0];
      const rawVal = vTag ? decodeXmlEntities(vTag.body) : '';

      let value = '';
      let type = 'empty';
      if (t === 's') {
        const idx = Number.parseInt(rawVal, 10);
        value = Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        type = 'string';
      } else if (t === 'inlineStr') {
        const isMatch = /<(?:[\w.-]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?is>/.exec(cBody);
        value = isMatch ? extractInlineText(isMatch[1]) : extractInlineText(cBody);
        type = 'string';
      } else if (t === 'str') {
        value = rawVal;
        type = 'string';
      } else if (t === 'b') {
        value = rawVal === '1' || rawVal.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
        type = 'boolean';
      } else if (t === 'e') {
        value = rawVal || '#ERROR!';
        type = 'error';
      } else if (rawVal !== '') {
        const num = Number(rawVal);
        if (Number.isFinite(num)) {
          const formatted = formatNumericValue(num, styleInfo, { date1904 });
          value = formatted.text;
          type = formatted.type;
        } else {
          value = rawVal;
          type = 'string';
        }
      } else if (formula) {
        value = `=${formula}`;
        type = 'formula';
      }

      if (value !== '' || formula) {
        let targetMap = rowsMap.get(targetRow);
        if (!targetMap) {
          targetMap = new Map();
          rowsMap.set(targetRow, targetMap);
        }
        targetMap.set(colIndex, {
          v: value,
          t: type,
          ...(formula ? { f: formula } : {}),
          ...(styleInfo?.align ? { align: styleInfo.align } : {})
        });
      }
    }
  }

  for (const m of merges) {
    if (m.er > maxRow) maxRow = m.er;
    if (m.ec > maxCol) maxCol = m.ec;
  }

  return {
    totalRows: Math.max(0, maxRow + 1),
    totalCols: Math.max(0, maxCol + 1),
    colWidths,
    frozenRows,
    frozenCols,
    merges,
    autoFilter,
    rowsMap
  };
}

function buildRowPage(sheetData, { rowOffset = 0, rowLimit = DEFAULT_PAGE_ROWS, query = '' } = {}) {
  const safeLimit = Math.min(Math.max(1, Number(rowLimit) || DEFAULT_PAGE_ROWS), MAX_PAGE_ROWS);
  const safeOffset = Math.max(0, Number(rowOffset) || 0);
  const cleanQuery = String(query || '').trim().toLowerCase();
  const totalCols = sheetData.totalCols;
  const totalRows = sheetData.totalRows;

  const extractDenseRow = r => {
    const map = sheetData.rowsMap.get(r);
    const cells = new Array(totalCols);
    for (let c = 0; c < totalCols; c++) {
      cells[c] = map?.get(c) || null;
    }
    return { index: r, cells };
  };

  if (cleanQuery) {
    const matchedIndices = [];
    for (let r = 0; r < totalRows; r++) {
      const map = sheetData.rowsMap.get(r);
      if (!map) continue;
      let hit = false;
      for (const cell of map.values()) {
        if (
          String(cell.v || '').toLowerCase().includes(cleanQuery) ||
          (cell.f && String(cell.f).toLowerCase().includes(cleanQuery))
        ) {
          hit = true;
          break;
        }
      }
      if (hit) matchedIndices.push(r);
    }
    const pageIndices = matchedIndices.slice(safeOffset, safeOffset + safeLimit);
    return {
      totalRows,
      matchedRows: matchedIndices.length,
      rowOffset: safeOffset,
      rowLimit: safeLimit,
      rows: pageIndices.map(extractDenseRow)
    };
  }

  const end = Math.min(totalRows, safeOffset + safeLimit);
  const rows = [];
  for (let r = safeOffset; r < end; r++) {
    rows.push(extractDenseRow(r));
  }
  return {
    totalRows,
    matchedRows: totalRows,
    rowOffset: safeOffset,
    rowLimit: safeLimit,
    rows
  };
}

export function parseXlsxBuffer(buffer, { sheetIndex = 0, rowOffset = 0, rowLimit = DEFAULT_PAGE_ROWS, query = '' } = {}) {
  const entries = readZipEntries(buffer);
  const wbEntry = entries.get('xl/workbook.xml');
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  if (!wbEntry || !relsEntry) {
    throw new Error('无效的 Excel (.xlsx) 文档：缺少工作簿定义');
  }
  const workbookXml = extractZipEntry(buffer, wbEntry).toString('utf8');
  const relsXml = extractZipEntry(buffer, relsEntry).toString('utf8');
  const workbook = parseWorkbookXml(workbookXml, relsXml);
  if (!workbook.sheets.length) {
    throw new Error('Excel 文档不包含任何工作表');
  }

  const sstEntry = entries.get('xl/sharedStrings.xml');
  const sharedStrings = sstEntry ? parseSharedStringsXml(extractZipEntry(buffer, sstEntry).toString('utf8')) : [];
  const stylesEntry = entries.get('xl/styles.xml');
  const styles = stylesEntry ? parseStylesXml(extractZipEntry(buffer, stylesEntry).toString('utf8')) : [];

  const safeSheetIdx = Math.min(Math.max(0, Number(sheetIndex) || 0), workbook.sheets.length - 1);
  const activeSheetMeta = workbook.sheets[safeSheetIdx];
  const sheetEntry = entries.get(activeSheetMeta.target);
  if (!sheetEntry) {
    throw new Error(`找不到工作表数据: ${activeSheetMeta.name}`);
  }
  const sheetXml = extractZipEntry(buffer, sheetEntry).toString('utf8');
  const parsedSheet = parseWorksheetXml(sheetXml, {
    sharedStrings,
    styles,
    date1904: workbook.date1904
  });
  const paged = buildRowPage(parsedSheet, { rowOffset, rowLimit, query });

  return {
    format: 'xlsx',
    sheets: workbook.sheets.map((s, idx) => ({
      index: idx,
      name: s.name,
      hidden: s.state === 'hidden' || s.state === 'veryHidden'
    })),
    activeSheetIndex: safeSheetIdx,
    activeSheetName: activeSheetMeta.name,
    totalCols: parsedSheet.totalCols,
    colWidths: parsedSheet.colWidths,
    frozenRows: parsedSheet.frozenRows,
    frozenCols: parsedSheet.frozenCols,
    merges: parsedSheet.merges,
    autoFilter: parsedSheet.autoFilter,
    ...paged
  };
}

/* ========================================================================== */
/* CSV / TSV RFC 4180 解析器                                                   */
/* ========================================================================== */

function detectDelimiter(text, ext) {
  if (ext === '.tsv') return '\t';
  const sampleLines = text.split(/\r\n|\n|\r/, 20).filter(Boolean);
  const candidates = [',', ';', '\t'];
  let best = ',';
  let bestScore = -1;
  for (const delim of candidates) {
    let counts = [];
    for (const line of sampleLines) {
      let inQuotes = false;
      let count = 0;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (!inQuotes && ch === delim) count++;
      }
      counts.push(count);
    }
    const nonZero = counts.filter(c => c > 0);
    if (!nonZero.length) continue;
    const avg = nonZero.reduce((a, b) => a + b, 0) / counts.length;
    if (avg > bestScore) {
      bestScore = avg;
      best = delim;
    }
  }
  return best;
}

function decodeDelimitedText(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      text = new TextDecoder('gb18030').decode(buf);
    } catch {
      text = buf.toString('utf8');
    }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

export function parseDelimitedBuffer(buffer, { ext = '.csv', rowOffset = 0, rowLimit = DEFAULT_PAGE_ROWS, query = '' } = {}) {
  const text = decodeDelimitedText(buffer);
  const delimiter = detectDelimiter(text, ext);

  const rawRows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rawRows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rawRows.push(row);
  }
  // 去掉末尾纯空行
  while (rawRows.length > 0 && rawRows[rawRows.length - 1].length === 1 && rawRows[rawRows.length - 1][0] === '') {
    rawRows.pop();
  }

  let totalCols = 0;
  for (const r of rawRows) {
    if (r.length > totalCols) totalCols = r.length;
  }

  const rowsMap = new Map();
  for (let r = 0; r < rawRows.length; r++) {
    const cols = rawRows[r];
    const map = new Map();
    for (let c = 0; c < cols.length; c++) {
      const val = cols[c];
      if (val !== '') {
        const isNum = /^-?\d+(?:\.\d+)?$/.test(val.trim());
        map.set(c, { v: val, t: isNum ? 'number' : 'string' });
      }
    }
    if (map.size > 0) rowsMap.set(r, map);
  }

  const sheetData = {
    totalRows: rawRows.length,
    totalCols,
    colWidths: [],
    frozenRows: rawRows.length > 1 ? 1 : 0,
    frozenCols: 0,
    merges: [],
    autoFilter: '',
    rowsMap
  };
  const paged = buildRowPage(sheetData, { rowOffset, rowLimit, query });

  return {
    format: ext === '.tsv' ? 'tsv' : 'csv',
    delimiter,
    sheets: [{ index: 0, name: ext === '.tsv' ? 'TSV' : 'CSV', hidden: false }],
    activeSheetIndex: 0,
    activeSheetName: ext === '.tsv' ? 'TSV' : 'CSV',
    totalCols,
    colWidths: [],
    frozenRows: sheetData.frozenRows,
    frozenCols: 0,
    merges: [],
    autoFilter: '',
    ...paged
  };
}

// 轻量工作簿文件缓存，避免切 Sheet/翻页重复解压磁盘读取
const parsedWorkbookCache = new Map();
const MAX_PARSED_WORKBOOK_CACHE = 4;

export function parseSpreadsheetFile(filePath, { sheetIndex = 0, rowOffset = 0, rowLimit = DEFAULT_PAGE_ROWS, query = '' } = {}) {
  const realPath = realpathSync(filePath);
  const st = statSync(realPath);
  if (!st.isFile()) throw new Error('目标路径不是文件');
  if (st.size > MAX_OFFICE_FILE_BYTES) {
    throw new Error(`文件过大（超过 ${Math.round(MAX_OFFICE_FILE_BYTES / (1024 * 1024))} MB 预览限制）`);
  }
  const meta = classifyOfficeFile(realPath);
  if (meta.kind !== 'spreadsheet') {
    throw new Error(`不支持的表格文件格式: ${meta.ext || '未知'}`);
  }
  if (meta.requiresLibreOffice) {
    throw new Error('旧版 .xls 二进制格式需通过 LibreOffice 转换为 PDF 预览');
  }

  const cacheKey = `${realPath}|${Math.trunc(st.mtimeMs)}|${st.size}`;
  let buffer = parsedWorkbookCache.get(cacheKey);
  if (buffer) {
    parsedWorkbookCache.delete(cacheKey);
    parsedWorkbookCache.set(cacheKey, buffer);
  } else {
    buffer = readFileSync(realPath);
    if (parsedWorkbookCache.size >= MAX_PARSED_WORKBOOK_CACHE) {
      const oldestKey = parsedWorkbookCache.keys().next().value;
      parsedWorkbookCache.delete(oldestKey);
    }
    parsedWorkbookCache.set(cacheKey, buffer);
  }

  const parsed = meta.ext === '.xlsx'
    ? parseXlsxBuffer(buffer, { sheetIndex, rowOffset, rowLimit, query })
    : parseDelimitedBuffer(buffer, { ext: meta.ext, rowOffset, rowLimit, query });

  return {
    ...parsed,
    path: realPath,
    name: basename(realPath),
    size: st.size,
    mtimeMs: Math.trunc(st.mtimeMs)
  };
}

export function inspectDocxFile(filePath) {
  const realPath = realpathSync(filePath);
  const st = statSync(realPath);
  if (!st.isFile()) throw new Error('目标路径不是文件');
  if (st.size > MAX_OFFICE_FILE_BYTES) {
    throw new Error(`文件过大（超过 ${Math.round(MAX_OFFICE_FILE_BYTES / (1024 * 1024))} MB 预览限制）`);
  }
  const meta = classifyOfficeFile(realPath);
  if (meta.ext !== '.docx') {
    throw new Error('仅 .docx 格式支持内置原生排版渲染');
  }
  const buffer = readFileSync(realPath);
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('无效的 .docx 文件（非有效 ZIP 压缩头）');
  }
  const entries = readZipEntries(buffer);
  if (!entries.has('word/document.xml')) {
    throw new Error('无效的 .docx 文件（缺少 word/document.xml）');
  }
  return {
    path: realPath,
    name: basename(realPath),
    size: st.size,
    mtimeMs: Math.trunc(st.mtimeMs),
    entryCount: entries.size
  };
}

export function readFileChunkBase64(filePath, { offset = 0, length = DEFAULT_CHUNK_BYTES } = {}) {
  const realPath = realpathSync(filePath);
  const st = statSync(realPath);
  if (!st.isFile()) throw new Error('目标路径不是文件');
  if (st.size > MAX_OFFICE_FILE_BYTES) {
    throw new Error(`文件过大（超过 ${Math.round(MAX_OFFICE_FILE_BYTES / (1024 * 1024))} MB 限制）`);
  }
  const safeOffset = Math.min(Math.max(0, Number(offset) || 0), st.size);
  const safeLength = Math.min(Math.max(1, Number(length) || DEFAULT_CHUNK_BYTES), 1024 * 1024);
  const remaining = Math.max(0, st.size - safeOffset);
  const toRead = Math.min(remaining, safeLength);
  const buf = Buffer.alloc(toRead);
  if (toRead > 0) {
    const fd = openSync(realPath, 'r');
    try {
      readSync(fd, buf, 0, toRead, safeOffset);
    } finally {
      closeSync(fd);
    }
  }
  const nextOffset = safeOffset + toRead;
  return {
    path: realPath,
    name: basename(realPath),
    offset: safeOffset,
    nextOffset,
    byteLength: toRead,
    totalBytes: st.size,
    mtimeMs: Math.trunc(st.mtimeMs),
    done: nextOffset >= st.size,
    chunkBase64: buf.toString('base64')
  };
}

/* ========================================================================== */
/* 本机 LibreOffice (soffice) 探测与高保真 PDF 转换引擎                          */
/* ========================================================================== */

function findExecutableOnPath(names, pathEnv = '', exists = existsSync) {
  const dirs = String(pathEnv || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return '';
}

let cachedLibreOfficeInfo = null;

export function detectLibreOffice({ platform = process.platform, env = process.env, exists = existsSync, force = false } = {}) {
  if (!force && cachedLibreOfficeInfo && platform === process.platform && env === process.env && exists === existsSync) {
    return cachedLibreOfficeInfo;
  }

  const candidates = [];
  if (env?.AGY_LIBREOFFICE_PATH) candidates.push(env.AGY_LIBREOFFICE_PATH);
  if (platform === 'darwin') {
    candidates.push(
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      '/opt/homebrew/bin/soffice',
      '/usr/local/bin/soffice'
    );
  } else if (platform === 'win32') {
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      join(pf, 'LibreOffice', 'program', 'soffice.exe'),
      join(pf86, 'LibreOffice', 'program', 'soffice.exe')
    );
  } else {
    candidates.push('/usr/bin/soffice', '/usr/local/bin/soffice', '/snap/bin/libreoffice');
  }

  let found = candidates.find(p => p && exists(p)) || '';
  if (!found) {
    found = findExecutableOnPath(
      platform === 'win32' ? ['soffice.exe', 'soffice.com'] : ['soffice', 'libreoffice'],
      env?.PATH || '',
      exists
    );
  }

  const result = {
    available: Boolean(found),
    path: found
  };
  if (platform === process.platform && env === process.env && exists === existsSync) {
    cachedLibreOfficeInfo = result;
  }
  return result;
}

function defaultExecFile(file, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, args, { ...options, shell: false }, (error, stdout, stderr) => {
      if (error) {
        const msg = String(stderr || stdout || error.message || 'LibreOffice 转换失败').trim();
        const err = new Error(msg);
        err.cause = error;
        rejectPromise(err);
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });
}

function prunePdfCache(cacheDir) {
  try {
    const files = readdirSync(cacheDir)
      .filter(name => name.endsWith('.pdf'))
      .map(name => {
        const full = join(cacheDir, name);
        try {
          const st = statSync(full);
          return { path: full, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    let totalSize = 0;
    for (let i = 0; i < files.length; i++) {
      totalSize += files[i].size;
      if (i >= PDF_CACHE_MAX_FILES || totalSize > PDF_CACHE_MAX_BYTES) {
        try { unlinkSync(files[i].path); } catch {}
      }
    }
  } catch {}
}

export function createOfficePdfConverter({
  cacheDir = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'office-preview-cache'),
  detect = () => detectLibreOffice(),
  runExec = defaultExecFile,
  tempRoot = tmpdir()
} = {}) {
  const inflight = new Map();

  return {
    getCapabilities() {
      const lo = detect();
      return {
        libreOfficeAvailable: Boolean(lo?.available),
        libreOfficePath: lo?.path || '',
        supportedExtensions: [...OFFICE_EXTENSIONS]
      };
    },

    async convertToPdf(filePath, { timeoutMs = 45000 } = {}) {
      const realPath = realpathSync(filePath);
      const st = statSync(realPath);
      if (!st.isFile()) throw new Error('目标路径不是文件');
      if (st.size > MAX_OFFICE_FILE_BYTES) {
        throw new Error(`文件过大（超过 ${Math.round(MAX_OFFICE_FILE_BYTES / (1024 * 1024))} MB 转换限制）`);
      }
      const meta = classifyOfficeFile(realPath);
      if (!meta.supported) {
        throw new Error(`不支持的文件类型: ${meta.ext || '未知'}`);
      }

      const lo = detect();
      if (!lo?.available || !lo.path) {
        throw new Error('未检测到本机 LibreOffice（soffice），无法使用高保真 PDF 模式');
      }

      const key = createHash('sha256')
        .update(`${realPath}|${Math.trunc(st.mtimeMs)}|${st.size}`)
        .digest('hex');
      const cachedPdfPath = join(cacheDir, `${key}.pdf`);
      if (existsSync(cachedPdfPath)) {
        const pdfStat = statSync(cachedPdfPath);
        if (pdfStat.isFile() && pdfStat.size > 0) {
          return {
            pdfPath: cachedPdfPath,
            size: pdfStat.size,
            cached: true,
            sourcePath: realPath,
            sourceName: basename(realPath)
          };
        }
      }

      if (inflight.has(key)) {
        return inflight.get(key);
      }

      const task = (async () => {
        mkdirSync(cacheDir, { recursive: true });
        const workDir = join(tempRoot, `agy-office-${randomUUID()}`);
        const profileDir = join(workDir, 'profile');
        const outDir = join(workDir, 'out');
        mkdirSync(profileDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        try {
          const userInstallation = pathToFileURL(profileDir).href;
          await runExec(
            lo.path,
            [
              '--headless',
              '--nologo',
              '--nodefault',
              '--norestore',
              '--nolockcheck',
              `-env:UserInstallation=${userInstallation}`,
              '--convert-to',
              'pdf',
              '--outdir',
              outDir,
              realPath
            ],
            { timeout: timeoutMs, windowsHide: true }
          );

          const produced = readdirSync(outDir).find(name => name.toLowerCase().endsWith('.pdf'));
          if (!produced) {
            throw new Error('LibreOffice 未生成 PDF 输出文件');
          }
          const producedPath = join(outDir, produced);
          const tmpTarget = join(cacheDir, `.${key}-${randomUUID()}.tmp.pdf`);
          try {
            renameSync(producedPath, tmpTarget);
          } catch {
            // 跨磁盘 EXDEV 时回退复制写入
            const bytes = readFileSync(producedPath);
            const { writeFileSync } = await import('node:fs');
            writeFileSync(tmpTarget, bytes);
          }
          renameSync(tmpTarget, cachedPdfPath);
          prunePdfCache(cacheDir);

          const pdfStat = statSync(cachedPdfPath);
          return {
            pdfPath: cachedPdfPath,
            size: pdfStat.size,
            cached: false,
            sourcePath: realPath,
            sourceName: basename(realPath)
          };
        } finally {
          try { rmSync(workDir, { recursive: true, force: true }); } catch {}
        }
      })();

      inflight.set(key, task);
      try {
        return await task;
      } finally {
        inflight.delete(key);
      }
    }
  };
}
