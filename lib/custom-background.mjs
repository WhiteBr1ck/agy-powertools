import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFile, atomicWriteJson } from './atomic-fs.mjs';

export const CUSTOM_BG_MAX_BYTES = 10 * 1024 * 1024;
export const CUSTOM_BG_BASE64_MAX_LENGTH = Math.ceil(CUSTOM_BG_MAX_BYTES / 3) * 4;
export const CUSTOM_BG_META_MAX_BYTES = 16 * 1024;
export const CUSTOM_BG_OPACITY_MIN = 5;
export const CUSTOM_BG_OPACITY_MAX = 100;
export const CUSTOM_BG_OPACITY_DEFAULT = 25;
export const CUSTOM_BG_BLUR_MIN = 0;
export const CUSTOM_BG_BLUR_MAX = 30;
export const CUSTOM_BG_BLUR_DEFAULT = 0;
export const CUSTOM_BG_FITS = Object.freeze(['cover', 'contain', 'fill', 'tile']);
export const CUSTOM_BG_POSITIONS = Object.freeze(['center', 'top', 'bottom', 'left', 'right']);
export const CUSTOM_BG_ALLOWED_MIMES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const EXT_TO_MIME = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif'
});

const ALLOWED_FILENAMES = new Set(Object.keys(EXT_TO_MIME).map(ext => `background.${ext}`));
const DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\s]+)$/i;
const BASE64_RE = /^[a-z0-9+/=\s]+$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const MAX_ORIGINAL_NAME_CHARS = 120;
const MAX_IMAGE_DIMENSION = 20000;

export function customBgDir(dataDir) {
  return join(dataDir, 'custom-bg');
}

export function customBgMetaPath(dataDir) {
  return join(customBgDir(dataDir), 'meta.json');
}

export function customBgImagePath(dataDir, fileName) {
  if (typeof fileName !== 'string' || !ALLOWED_FILENAMES.has(fileName)) {
    throw new Error('Invalid custom background file name');
  }
  const dir = customBgDir(dataDir);
  const filePath = join(dir, fileName);
  if (dirname(resolve(filePath)) !== resolve(dir)) {
    throw new Error('Invalid custom background path');
  }
  return filePath;
}

export function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  // GIF: GIF87a or GIF89a
  const gifSig = buffer.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  // AVIF: ISO BMFF box with ftyp + avif/avis brand
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const boxSize = Math.min(buffer.length, buffer.readUInt32BE(0) || 32, 64);
    const header = buffer.subarray(8, boxSize).toString('ascii');
    if (header.includes('avif') || header.includes('avis')) {
      return { mimeType: 'image/avif', ext: 'avif' };
    }
  }
  return null;
}

function sanitizeOriginalName(name, fallbackExt) {
  const raw = typeof name === 'string' ? basename(name.replaceAll('\\', '/')).replace(CONTROL_CHARS_RE, '').trim() : '';
  const clean = raw.slice(0, MAX_ORIGINAL_NAME_CHARS).trim();
  return clean || `background.${fallbackExt}`;
}

function sanitizeDimension(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 && num <= MAX_IMAGE_DIMENSION ? num : 0;
}

function inspectDir(dataDir) {
  const dirPath = customBgDir(dataDir);
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) return { status: 'missing', path: dirPath };
  if (st.isSymbolicLink()) return { status: 'symlink', path: dirPath };
  if (!st.isDirectory()) return { status: 'not-dir', path: dirPath };
  return { status: 'ok', path: dirPath, stat: st };
}

function readRegularFileBounded(filePath, maxBytes) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return { status: 'missing', buffer: null };
  if (st.isSymbolicLink()) return { status: 'symlink', buffer: null };
  if (!st.isFile()) return { status: 'not-file', buffer: null };
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing', buffer: null };
    if (err?.code === 'ELOOP') return { status: 'symlink', buffer: null };
    return { status: 'error', buffer: null };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { status: 'not-file', buffer: null };
    if (fst.size > maxBytes) return { status: 'too-large', buffer: null, size: fst.size };
    const buf = Buffer.allocUnsafe(fst.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) return { status: 'too-large', buffer: null, size: offset };
    return { status: 'ok', buffer: buf.subarray(0, offset), stat: fst };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function emptyMeta(dataDir) {
  return {
    hasImage: false,
    fileName: '',
    originalName: '',
    mimeType: '',
    bytes: 0,
    width: 0,
    height: 0,
    sha256: '',
    updatedAt: '',
    path: '',
    dir: customBgDir(dataDir)
  };
}

function findFallbackImageFile(dataDir) {
  const dirInfo = inspectDir(dataDir);
  if (dirInfo.status !== 'ok') return null;
  let entries;
  try { entries = readdirSync(dirInfo.path); } catch { return null; }
  for (const name of entries.sort()) {
    if (!ALLOWED_FILENAMES.has(name)) continue;
    const filePath = customBgImagePath(dataDir, name);
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= CUSTOM_BG_MAX_BYTES) {
      return { fileName: name, filePath, stat: st };
    }
  }
  return null;
}

export function getCustomBgMeta(dataDir) {
  const dirInfo = inspectDir(dataDir);
  if (dirInfo.status !== 'ok') return emptyMeta(dataDir);

  const metaRes = readRegularFileBounded(customBgMetaPath(dataDir), CUSTOM_BG_META_MAX_BYTES);
  if (metaRes.status === 'ok') {
    try {
      const parsed = JSON.parse(metaRes.buffer.toString('utf8'));
      if (parsed && typeof parsed === 'object' && ALLOWED_FILENAMES.has(parsed.fileName)) {
        const filePath = customBgImagePath(dataDir, parsed.fileName);
        const st = lstatSync(filePath, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= CUSTOM_BG_MAX_BYTES) {
          const ext = parsed.fileName.slice('background.'.length);
          const mimeType = CUSTOM_BG_ALLOWED_MIMES.includes(parsed.mimeType) ? parsed.mimeType : (EXT_TO_MIME[ext] || '');
          return {
            hasImage: true,
            fileName: parsed.fileName,
            originalName: sanitizeOriginalName(parsed.originalName, ext),
            mimeType,
            bytes: st.size,
            width: sanitizeDimension(parsed.width),
            height: sanitizeDimension(parsed.height),
            sha256: typeof parsed.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(parsed.sha256) ? parsed.sha256.toLowerCase() : '',
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(st.mtimeMs).toISOString(),
            path: filePath,
            dir: dirInfo.path
          };
        }
      }
    } catch {}
  }

  const fallback = findFallbackImageFile(dataDir);
  if (!fallback) return emptyMeta(dataDir);
  const ext = fallback.fileName.slice('background.'.length);
  return {
    hasImage: true,
    fileName: fallback.fileName,
    originalName: fallback.fileName,
    mimeType: EXT_TO_MIME[ext] || '',
    bytes: fallback.stat.size,
    width: 0,
    height: 0,
    sha256: '',
    updatedAt: new Date(fallback.stat.mtimeMs).toISOString(),
    path: fallback.filePath,
    dir: dirInfo.path
  };
}

export function readCustomBgImage(dataDir) {
  const meta = getCustomBgMeta(dataDir);
  if (!meta.hasImage || !meta.path) return { ...meta, base64: '', dataUrl: '' };
  const read = readRegularFileBounded(meta.path, CUSTOM_BG_MAX_BYTES);
  if (read.status !== 'ok' || !read.buffer) {
    return { ...emptyMeta(dataDir), base64: '', dataUrl: '' };
  }
  const detected = detectImageFormat(read.buffer);
  if (!detected) {
    return { ...emptyMeta(dataDir), base64: '', dataUrl: '' };
  }
  const base64 = read.buffer.toString('base64');
  const mimeType = detected.mimeType;
  return {
    ...meta,
    mimeType,
    bytes: read.buffer.length,
    base64,
    dataUrl: `data:${mimeType};base64,${base64}`
  };
}

function decodeBase64Image({ base64, dataUrl } = {}) {
  let raw = '';
  if (typeof dataUrl === 'string' && dataUrl.trim()) {
    const match = DATA_URL_RE.exec(dataUrl.trim());
    if (!match) {
      const err = new Error('不支持的图片格式，请上传 PNG、JPG、WebP、GIF 或 AVIF 图片');
      err.code = 'invalid-format';
      throw err;
    }
    raw = match[1];
  } else if (typeof base64 === 'string' && base64.trim()) {
    raw = base64.trim();
    if (!BASE64_RE.test(raw)) {
      const err = new Error('图片数据格式无效');
      err.code = 'invalid-data';
      throw err;
    }
  } else {
    const err = new Error('缺少图片数据');
    err.code = 'missing-image';
    throw err;
  }

  const compact = raw.replace(/\s+/g, '');
  if (!compact) {
    const err = new Error('缺少图片数据');
    err.code = 'missing-image';
    throw err;
  }
  if (compact.length > CUSTOM_BG_BASE64_MAX_LENGTH + 16) {
    const err = new Error('图片文件过大（最大支持 10 MB）');
    err.code = 'too-large';
    throw err;
  }
  const buffer = Buffer.from(compact, 'base64');
  if (!buffer.length) {
    const err = new Error('图片数据无效');
    err.code = 'invalid-data';
    throw err;
  }
  if (buffer.length > CUSTOM_BG_MAX_BYTES) {
    const err = new Error('图片文件过大（最大支持 10 MB）');
    err.code = 'too-large';
    throw err;
  }
  const detected = detectImageFormat(buffer);
  if (!detected) {
    const err = new Error('不支持的图片格式，请上传 PNG、JPG、WebP、GIF 或 AVIF 图片');
    err.code = 'invalid-format';
    throw err;
  }
  return { buffer, ...detected };
}

export function saveCustomBgImage(dataDir, payload = {}) {
  const { buffer, mimeType, ext } = decodeBase64Image(payload);
  const dirInfo = inspectDir(dataDir);
  if (dirInfo.status === 'symlink' || dirInfo.status === 'not-dir') {
    const err = new Error('背景目录路径不可用');
    err.code = 'invalid-dir';
    throw err;
  }
  if (dirInfo.status === 'missing') {
    mkdirSync(dirInfo.path, { recursive: true });
  }

  const fileName = `background.${ext}`;
  const targetPath = customBgImagePath(dataDir, fileName);
  const existingTarget = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existingTarget && (existingTarget.isSymbolicLink() || !existingTarget.isFile())) {
    const err = new Error('背景文件路径不可用');
    err.code = 'invalid-path';
    throw err;
  }
  const metaPath = customBgMetaPath(dataDir);
  const existingMeta = lstatSync(metaPath, { throwIfNoEntry: false });
  if (existingMeta && (existingMeta.isSymbolicLink() || !existingMeta.isFile())) {
    const err = new Error('背景元数据路径不可用');
    err.code = 'invalid-path';
    throw err;
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const updatedAt = new Date().toISOString();
  const originalName = sanitizeOriginalName(payload.fileName || payload.originalName, ext);
  const width = sanitizeDimension(payload.width);
  const height = sanitizeDimension(payload.height);

  atomicWriteFile(targetPath, buffer);
  atomicWriteJson(metaPath, {
    version: 1,
    fileName,
    originalName,
    mimeType,
    bytes: buffer.length,
    width,
    height,
    sha256,
    updatedAt
  });

  // Clean up any stale background files with other extensions.
  for (const candidate of ALLOWED_FILENAMES) {
    if (candidate === fileName) continue;
    const oldPath = customBgImagePath(dataDir, candidate);
    const st = lstatSync(oldPath, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile()) {
      try { unlinkSync(oldPath); } catch {}
    }
  }

  return {
    hasImage: true,
    fileName,
    originalName,
    mimeType,
    bytes: buffer.length,
    width,
    height,
    sha256,
    updatedAt,
    path: targetPath,
    dir: dirInfo.path
  };
}

export function clearCustomBgImage(dataDir) {
  const dirInfo = inspectDir(dataDir);
  let cleared = false;
  if (dirInfo.status === 'ok') {
    for (const candidate of ALLOWED_FILENAMES) {
      const filePath = customBgImagePath(dataDir, candidate);
      const st = lstatSync(filePath, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile()) {
        try { unlinkSync(filePath); cleared = true; } catch {}
      }
    }
    const metaPath = customBgMetaPath(dataDir);
    const metaSt = lstatSync(metaPath, { throwIfNoEntry: false });
    if (metaSt && !metaSt.isSymbolicLink() && metaSt.isFile()) {
      try { unlinkSync(metaPath); cleared = true; } catch {}
    }
  }
  return { cleared, ...emptyMeta(dataDir) };
}

export function customBgFileStamp(dataDir) {
  const meta = getCustomBgMeta(dataDir);
  if (!meta.hasImage || !meta.path) return '';
  const st = lstatSync(meta.path, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return '';
  return `${meta.fileName}:${st.size}:${Math.trunc(st.mtimeMs)}:${meta.sha256}`;
}
