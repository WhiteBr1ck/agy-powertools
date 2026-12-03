import { homedir } from 'node:os';
import { createProxyFetcher } from './proxy.mjs';
import {
  BACKUP_FILENAME_PREFIX,
  BACKUP_FILENAME_RE,
  isBackupFileName,
  isEncryptedBackupFileName,
  parseBackupFileTimestamp,
  buildBackupFileName,
  parseWebdavPropfindXml,
  parseChildCollectionNames
} from './webdav-xml.mjs';

export {
  BACKUP_FILENAME_PREFIX,
  BACKUP_FILENAME_RE,
  isBackupFileName,
  isEncryptedBackupFileName,
  parseBackupFileTimestamp,
  buildBackupFileName,
  parseWebdavPropfindXml,
  parseChildCollectionNames
};

const MAX_REDIRECTS = 3;
const MAX_TRANSIENT_RETRIES = 1;
const TRANSIENT_RETRY_DELAY_MS = 600;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_ERROR_RE = /econnreset|epipe|etimedout|und_err_socket|other side closed|socket hang up|fetch failed/i;
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_BACKUP_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4096;

const PROPFIND_EXISTS_XML =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';
const PROPFIND_LIST_XML =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>';

export class WebdavRequestError extends Error {
  constructor(message, { status, statusText = '', responseBody = '', code = '' } = {}) {
    super(message);
    this.name = 'WebdavRequestError';
    this.status = status;
    this.statusText = statusText;
    this.responseBody = responseBody;
    if (code) this.code = code;
  }
}

function hasRawAuthorityAtSign(urlStr) {
  const idx = urlStr.indexOf('://');
  if (idx === -1) return false;
  const rest = urlStr.slice(idx + 3);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  return authority.includes('@');
}

export function normalizeWebdavBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new WebdavRequestError('WebDAV 服务地址不能为空', { code: 'empty-url' });
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512 || CONTROL_OR_SPACE_RE.test(trimmed)) {
    throw new WebdavRequestError('WebDAV 服务地址包含非法字符或超出长度限制', { code: 'invalid-url' });
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new WebdavRequestError('WebDAV 服务地址必须以 https:// 或 http:// 开头', { code: 'invalid-protocol' });
  }
  if (hasRawAuthorityAtSign(trimmed)) {
    throw new WebdavRequestError('WebDAV 服务地址中请勿直接嵌入用户名或密码', { code: 'credentials-in-url' });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebdavRequestError('WebDAV 服务地址格式无效', { code: 'invalid-url' });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebdavRequestError('WebDAV 服务地址仅支持 https:// 或 http://', { code: 'invalid-protocol' });
  }
  if (!parsed.hostname) {
    throw new WebdavRequestError('WebDAV 服务地址缺少主机名', { code: 'invalid-url' });
  }
  if (parsed.username || parsed.password) {
    throw new WebdavRequestError('WebDAV 服务地址中请勿直接嵌入用户名或密码', { code: 'credentials-in-url' });
  }
  if (parsed.search || parsed.hash) {
    throw new WebdavRequestError('WebDAV 服务地址不应包含查询参数或锚点', { code: 'invalid-url' });
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    baseUrl: `${parsed.origin}${cleanPath}`,
    origin: parsed.origin,
    basePath: cleanPath,
    isPlainHttp: parsed.protocol === 'http:'
  };
}

export function normalizeRemoteDir(raw = '') {
  if (typeof raw !== 'string') throw new WebdavRequestError('远端目录路径无效', { code: 'invalid-dir' });
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '';
  if (trimmed.length > 256) throw new WebdavRequestError('远端目录路径过长', { code: 'invalid-dir' });
  if (trimmed.includes('\\')) throw new WebdavRequestError('远端目录路径严禁包含反斜杠 "\\"', { code: 'invalid-dir' });
  if (/[\0\r\n?#]/.test(trimmed)) throw new WebdavRequestError('远端目录路径包含非法控制字符或查询符号', { code: 'invalid-dir' });
  if (trimmed.includes('//')) throw new WebdavRequestError('远端目录路径严禁包含空路径段 "//"', { code: 'invalid-dir' });
  if (/%(?:2e|2E|2f|2F|5c|5C)/.test(trimmed)) {
    throw new WebdavRequestError('远端目录路径包含非法编码字符', { code: 'invalid-dir' });
  }

  let decodedCheck;
  try {
    decodedCheck = decodeURIComponent(trimmed);
  } catch {
    throw new WebdavRequestError('远端目录路径包含无效的 URL 编码', { code: 'invalid-dir' });
  }
  if (decodedCheck.includes('\\') || decodedCheck.includes('//') || /[\0\r\n?#]/.test(decodedCheck)) {
    throw new WebdavRequestError('远端目录路径包含非法编码字符', { code: 'invalid-dir' });
  }

  const stripped = trimmed.replace(/^\/+|\/+$/g, '');
  if (!stripped) return '';
  const segments = [];
  for (const seg of stripped.split('/')) {
    const decodedSeg = decodeURIComponent(seg);
    if (!seg || !decodedSeg || seg === '.' || seg === '..' || decodedSeg === '.' || decodedSeg === '..') {
      throw new WebdavRequestError('远端目录路径严禁包含 "."、".." 或空路径段', { code: 'invalid-dir' });
    }
    if (decodedSeg.includes('/') || decodedSeg.includes('\\')) {
      throw new WebdavRequestError('远端目录路径段包含非法分隔符', { code: 'invalid-dir' });
    }
    segments.push(decodedSeg);
  }
  return segments.join('/');
}

export function encodeRemoteDirPath(remoteDir) {
  return remoteDir
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
}

export function resolveTargetUrls(config) {
  const urlInfo = normalizeWebdavBaseUrl(config?.url || '');
  const remoteDir = normalizeRemoteDir(config?.remoteDir ?? '');
  const targetDirUrl = remoteDir
    ? `${urlInfo.baseUrl}/${encodeRemoteDirPath(remoteDir)}`
    : urlInfo.baseUrl;
  return { ...urlInfo, remoteDir, targetDirUrl };
}

export function redactWebdavMessage(raw, secret = '') {
  let msg = raw instanceof Error ? raw.message : String(raw || '');
  const s = typeof secret === 'string' ? secret : '';
  if (s && s.length >= 3) msg = msg.split(s).join('[REDACTED]');
  msg = msg.replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, 'Basic [REDACTED]');
  return msg.replace(/[\r\n]+/g, ' ').trim();
}

const WEBDAV_ERROR_RULES = [
  {
    match: (s, c) => s === 401 || /\b401\b|unauthorized/.test(c),
    message: 'WebDAV 鉴权失败（401）：请检查账号与应用专用密码；若使用坚果云，请在官网「账户信息 -> 安全选项」生成第三方应用密码而非登录密码。'
  },
  {
    match: (s, c) =>
      /ancestors?[-_\s]?not[-_\s]?found/.test(c) ||
      s === 405 ||
      (s === 409 && c.includes('ancestor')) ||
      /\b405\b|method not allowed/.test(c),
    message: 'WebDAV 无法在根目录直接创建目录（405）：请填写完整 WebDAV 子路径（例如 https://dav.jianguoyun.com/dav/），或先在网盘中手动创建目标文件夹。'
  },
  {
    match: (s, c) => s === 403 || /\b403\b|forbidden/.test(c),
    message: 'WebDAV 访问被拒绝（403）：请确认应用密码、读写权限或将远端目录填写在已有同步文件夹下（例如 我的坚果云/AgyPowertoolsBackups）。'
  },
  {
    match: (s, c) => s === 404 || /\b404\b|not found/.test(c),
    message: 'WebDAV 路径或备份文件不存在（404）：请检查服务地址与远端目录设置。'
  },
  {
    match: (s, c) => s === 409 || /\b409\b|conflict/.test(c),
    message: 'WebDAV 目录层级冲突（409）：父目录可能尚未创建，请检查远端目录配置。'
  },
  {
    match: (s, c) => s === 412 || s === 423 || /\b423\b|locked/.test(c),
    message: 'WebDAV 资源被锁定或并发冲突（412/423），请稍后重试。'
  },
  {
    match: (s, c) => s === 507 || /insufficient storage/.test(c),
    message: 'WebDAV 网盘空间不足（507），请清理远端存储空间后再试。'
  },
  {
    match: (_s, c) => /cross-origin redirect|不允许跨源重定向|https 降级/.test(c),
    message: '出于凭据安全策略，WebDAV 同步已拦截跨源或降级重定向，请直接使用目标服务器的最终地址。'
  },
  {
    match: (_s, c) => /etimedout|econnrefused|enotfound|econnreset|timeout|abort|fetch failed|network|超时/.test(c),
    message: 'WebDAV 网络连接失败或请求超时，请检查服务地址、代理设置与当前网络环境。'
  }
];

export function formatWebdavError(err, secret = '') {
  const status = typeof err?.status === 'number' ? err.status : undefined;
  const body = typeof err?.responseBody === 'string' ? err.responseBody : '';
  const rawMsg = redactWebdavMessage(err, secret);
  if (err?.code && ['empty-url', 'invalid-url', 'invalid-protocol', 'credentials-in-url', 'invalid-dir', 'too-large', 'cross-origin-redirect'].includes(err.code)) {
    return rawMsg;
  }
  const combined = `${rawMsg}\n${body}`.toLowerCase();
  for (const rule of WEBDAV_ERROR_RULES) {
    if (rule.match(status, combined)) return rule.message;
  }
  return rawMsg || 'WebDAV 操作失败，请检查配置与网络连接';
}

async function readBoundedBytes(response, maxBytes) {
  const contentLen = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new WebdavRequestError(`WebDAV 响应体积超出限制（最大 ${Math.round(maxBytes / 1024 / 1024)} MiB）`, { code: 'too-large' });
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new WebdavRequestError(`WebDAV 响应体积超出限制（最大 ${Math.round(maxBytes / 1024 / 1024)} MiB）`, { code: 'too-large' });
    }
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WebdavRequestError(`WebDAV 响应体积超出限制（最大 ${Math.round(maxBytes / 1024 / 1024)} MiB）`, { code: 'too-large' });
      }
      chunks.push(buf);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

function buildSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  return typeof AbortSignal.any === 'function'
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : externalSignal;
}

function resolveSameOriginRedirect(currentUrl, location) {
  let prevUrl;
  let nextUrl;
  try {
    prevUrl = new URL(currentUrl);
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new WebdavRequestError('WebDAV 服务端返回了无效的重定向地址', { code: 'cross-origin-redirect' });
  }
  if (prevUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
    throw new WebdavRequestError('出于凭据安全策略，禁止 HTTPS 降级重定向到 HTTP', { code: 'cross-origin-redirect' });
  }
  if (nextUrl.origin !== prevUrl.origin) {
    throw new WebdavRequestError('出于凭据安全策略，WebDAV 同步不允许跨源重定向', { code: 'cross-origin-redirect' });
  }
  return nextUrl.toString();
}

function buildHttpError(resp, secret = '') {
  const baseErr = new WebdavRequestError(`HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}`, {
    status: resp.status,
    statusText: resp.statusText,
    responseBody: resp.bodyText || ''
  });
  return new WebdavRequestError(formatWebdavError(baseErr, secret), {
    status: resp.status,
    statusText: resp.statusText,
    responseBody: resp.bodyText || ''
  });
}

function createAuthHeader(username = '', password = '') {
  if (!username && !password) return '';
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export function createWebdavClient({ fetcher, home = homedir(), env = process.env } = {}) {
  const activeFetch = typeof fetcher === 'function' ? fetcher : createProxyFetcher({ home, env });

  async function sendRequest(config, reqOpts) {
    const authHeader = createAuthHeader(config.username || '', config.password || '');
    const state = {
      url: reqOpts.url,
      method: String(reqOpts.method || 'GET').toUpperCase(),
      headers: {
        ...(reqOpts.headers || {}),
        ...(authHeader ? { Authorization: authHeader } : {})
      },
      body: reqOpts.body
    };
    const timeoutMs = reqOpts.timeoutMs ?? (state.method === 'PUT' || state.method === 'GET' ? 45_000 : 15_000);
    const responseType = reqOpts.responseType || 'text';
    const maxBytes = reqOpts.maxBytes ?? (responseType === 'binary' ? MAX_BACKUP_DOWNLOAD_BYTES : MAX_XML_BYTES);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let resp;
      for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
        try {
          resp = await activeFetch(state.url, {
            method: state.method,
            headers: state.headers,
            body: state.body,
            redirect: 'manual',
            timeoutMs,
            signal: buildSignal(timeoutMs, reqOpts.signal)
          });
          break;
        } catch (err) {
          if (err instanceof WebdavRequestError) throw err;
          const isExternalAbort = Boolean(reqOpts.signal?.aborted);
          const rawErr = `${err?.code || ''} ${err?.cause?.code || ''} ${err?.message || ''} ${err?.cause?.message || ''}`;
          const canRetry = !isExternalAbort && attempt < MAX_TRANSIENT_RETRIES && TRANSIENT_ERROR_RE.test(rawErr);
          if (canRetry) {
            await new Promise(resolve => {
              const t = setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS);
              t.unref?.();
            });
            if (reqOpts.signal?.aborted) {
              throw new WebdavRequestError(formatWebdavError(err, config.password));
            }
            continue;
          }
          throw new WebdavRequestError(formatWebdavError(err, config.password));
        }
      }

      const location = resp.headers?.get?.('location') || resp.headers?.location || '';
      if (REDIRECT_STATUSES.has(resp.status) && location) {
        await resp.body?.cancel?.().catch(() => {});
        if (hop >= MAX_REDIRECTS) {
          throw new WebdavRequestError(`WebDAV 重定向次数过多（超过 ${MAX_REDIRECTS} 次）`);
        }
        const nextUrl = resolveSameOriginRedirect(state.url, location);
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && state.method !== 'GET' && state.method !== 'HEAD')) {
          state.method = 'GET';
          state.body = undefined;
          for (const k of Object.keys(state.headers)) {
            if (k.toLowerCase() === 'content-type' || k.toLowerCase() === 'content-length') delete state.headers[k];
          }
        }
        state.url = nextUrl;
        continue;
      }

      const ok = resp.status >= 200 && resp.status < 300;
      if (!ok && resp.status !== 207) {
        let errText = '';
        try { errText = (await readBoundedBytes(resp, MAX_ERROR_BODY_BYTES)).toString('utf8'); } catch {}
        return { ok, status: resp.status, statusText: resp.statusText || '', bodyText: errText, bodyBytes: null };
      }
      if (reqOpts.discardBody) {
        await resp.body?.cancel?.().catch(() => {});
        return { ok, status: resp.status, statusText: resp.statusText || '', bodyText: '', bodyBytes: null };
      }
      const bytes = await readBoundedBytes(resp, maxBytes);
      return {
        ok,
        status: resp.status,
        statusText: resp.statusText || '',
        bodyBytes: responseType === 'binary' ? bytes : null,
        bodyText: responseType === 'binary' ? '' : bytes.toString('utf8')
      };
    }

    throw new WebdavRequestError(`WebDAV 重定向次数过多（超过 ${MAX_REDIRECTS} 次）`);
  }

  async function probeDir(config, dirUrl, signal) {
    return sendRequest(config, {
      url: dirUrl,
      method: 'PROPFIND',
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_EXISTS_XML,
      signal
    });
  }

  async function createSegments(config, prefixUrl, segments, signal) {
    let currentUrl = prefixUrl;
    for (let i = 0; i < segments.length; i += 1) {
      currentUrl = `${currentUrl}/${encodeURIComponent(segments[i])}`;
      const dirUrl = `${currentUrl}/`;
      const resp = await sendRequest(config, { url: dirUrl, method: 'MKCOL', discardBody: true, signal });
      if (resp.status === 200 || resp.status === 201 || resp.status === 204) continue;
      if (resp.status === 405 && !/ancestors?[-_\s]?not[-_\s]?found/i.test(resp.bodyText || '')) {
        const check = await probeDir(config, dirUrl, signal);
        if (check.status === 200 || check.status === 207) continue;
      }
      return { ok: false, failedIndex: i, error: buildHttpError(resp, config.password) };
    }
    return { ok: true };
  }

  async function ensureRemoteDirectory(config, baseUrl, rawRemoteDir, signal) {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const remoteDir = rawRemoteDir ? normalizeRemoteDir(rawRemoteDir) : '';
    if (!remoteDir) return '';

    const rawSegments = remoteDir.split('/');
    const encodedPath = encodeRemoteDirPath(remoteDir);
    const finalDirUrl = `${cleanBase}/${encodedPath}/`;

    const probe = await probeDir(config, finalDirUrl, signal);
    if (probe.status === 200 || probe.status === 207) return remoteDir;
    if (probe.status === 401 || probe.status >= 500) throw buildHttpError(probe, config.password);

    const directRes = await createSegments(config, cleanBase, rawSegments, signal);
    if (directRes.ok) return remoteDir;

    if (directRes.failedIndex === 0 && (directRes.error.status === 403 || directRes.error.status === 405 || directRes.error.status === 409)) {
      const rootList = await sendRequest(config, {
        url: `${cleanBase}/`,
        method: 'PROPFIND',
        headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_LIST_XML,
        signal
      });
      if (rootList.ok || rootList.status === 207) {
        const candidates = parseChildCollectionNames(rootList.bodyText, `${cleanBase}/`).filter(n => n !== rawSegments[0]);
        for (const rootFolder of candidates) {
          const candidateDir = `${rootFolder}/${remoteDir}`;
          const candidatePrefix = `${cleanBase}/${encodeURIComponent(rootFolder)}`;
          const candidateFinal = `${candidatePrefix}/${encodedPath}/`;
          const cProbe = await probeDir(config, candidateFinal, signal);
          if (cProbe.status === 200 || cProbe.status === 207) return candidateDir;
          if (cProbe.status === 401 || cProbe.status >= 500) continue;
          const nested = await createSegments(config, candidatePrefix, rawSegments, signal);
          if (nested.ok) return candidateDir;
        }
      }
    }
    throw directRes.error;
  }

  async function testConnection(config, { signal } = {}) {
    const { baseUrl, remoteDir, targetDirUrl, isPlainHttp } = resolveTargetUrls(config);
    if (remoteDir) {
      const directProbe = await probeDir(config, `${targetDirUrl}/`, signal);
      if (directProbe.status === 200 || directProbe.status === 207) {
        return {
          ok: true,
          baseUrl,
          remoteDir,
          targetDirUrl,
          isPlainHttp,
          message: `WebDAV 连接与目录校验成功：${targetDirUrl}`
        };
      }
      if (directProbe.status === 401 || directProbe.status >= 500) {
        throw buildHttpError(directProbe, config.password);
      }
      const effectiveRemoteDir = await ensureRemoteDirectory(config, baseUrl, remoteDir, signal);
      const effectiveTargetDirUrl = effectiveRemoteDir !== remoteDir
        ? `${baseUrl}/${encodeRemoteDirPath(effectiveRemoteDir)}`
        : targetDirUrl;
      return {
        ok: true,
        baseUrl,
        remoteDir: effectiveRemoteDir,
        targetDirUrl: effectiveTargetDirUrl,
        isPlainHttp,
        message: effectiveRemoteDir !== remoteDir
          ? `WebDAV 连接成功，已自动创建并使用目录「${effectiveRemoteDir}」`
          : `WebDAV 连接与目录校验成功：${effectiveTargetDirUrl}`
      };
    }

    const rootResp = await probeDir(config, `${baseUrl}/`, signal);
    if (rootResp.status === 401 || rootResp.status === 403 || rootResp.status >= 500) {
      throw buildHttpError(rootResp, config.password);
    }
    if (!rootResp.ok && rootResp.status !== 207) {
      const optResp = await sendRequest(config, { url: `${baseUrl}/`, method: 'OPTIONS', discardBody: true, signal });
      if (optResp.status === 401 || optResp.status === 403 || optResp.status >= 500) {
        throw buildHttpError(optResp, config.password);
      }
      if (!optResp.ok) throw buildHttpError(rootResp, config.password);
    }
    return {
      ok: true,
      baseUrl,
      remoteDir: '',
      targetDirUrl: baseUrl,
      isPlainHttp,
      message: `WebDAV 连接与目录校验成功：${baseUrl}`
    };
  }

  async function listBackups(config, { signal } = {}) {
    const { targetDirUrl } = resolveTargetUrls(config);
    const resp = await sendRequest(config, {
      url: `${targetDirUrl}/`,
      method: 'PROPFIND',
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_LIST_XML,
      signal
    });
    if (resp.status === 404) return [];
    if (!resp.ok && resp.status !== 207) throw buildHttpError(resp, config.password);
    return parseWebdavPropfindXml(resp.bodyText, targetDirUrl);
  }

  async function deleteBackup(config, fileName, { signal } = {}) {
    if (!isBackupFileName(fileName)) {
      throw new WebdavRequestError(`非法的备份文件名，拒绝删除: ${fileName}`);
    }
    const { targetDirUrl } = resolveTargetUrls(config);
    const resp = await sendRequest(config, {
      url: `${targetDirUrl}/${encodeURIComponent(fileName)}`,
      method: 'DELETE',
      discardBody: true,
      signal
    });
    if (!resp.ok && resp.status !== 204 && resp.status !== 404) {
      throw buildHttpError(resp, config.password);
    }
  }

  async function cleanupExpiredBackups(config, uploadedFileName, nowMs, signal) {
    const days = Number(config.retentionDays);
    if (!Number.isFinite(days) || days <= 0) return [];
    const cutoff = nowMs - days * 86_400_000;
    const deleted = [];
    try {
      const backups = await listBackups(config, { signal });
      for (const item of backups) {
        if (item.fileName === uploadedFileName) continue;
        const itemTs = item.createdAt ?? item.lastModified;
        if (itemTs === undefined || itemTs >= cutoff) continue;
        try {
          await deleteBackup(config, item.fileName, { signal });
          deleted.push(item.fileName);
        } catch { /* Ignore individual cleanup errors. */ }
      }
    } catch { /* Do not fail upload when cleanup fails. */ }
    return deleted;
  }

  async function uploadBackup(config, archiveBytes, { encrypted = false, fileName = '', nowMs = Date.now(), signal } = {}) {
    const { baseUrl, remoteDir, targetDirUrl } = resolveTargetUrls(config);
    const finalName = fileName || buildBackupFileName(encrypted, new Date(nowMs));
    if (!isBackupFileName(finalName)) {
      throw new WebdavRequestError(`非法的备份文件名: ${finalName}`);
    }
    const effectiveRemoteDir = remoteDir ? await ensureRemoteDirectory(config, baseUrl, remoteDir, signal) : remoteDir;
    const effectiveDirUrl = effectiveRemoteDir ? `${baseUrl}/${encodeRemoteDirPath(effectiveRemoteDir)}` : targetDirUrl;
    const effectiveConfig = effectiveRemoteDir !== remoteDir ? { ...config, remoteDir: effectiveRemoteDir } : config;

    const putResp = await sendRequest(effectiveConfig, {
      url: `${effectiveDirUrl}/${encodeURIComponent(finalName)}`,
      method: 'PUT',
      headers: {
        'Content-Type': encrypted ? 'application/octet-stream' : 'application/gzip'
      },
      body: archiveBytes,
      timeoutMs: 60_000,
      discardBody: true,
      signal
    });
    if (!putResp.ok && putResp.status !== 201 && putResp.status !== 204) {
      throw buildHttpError(putResp, config.password);
    }
    const deletedExpiredFiles = await cleanupExpiredBackups(effectiveConfig, finalName, nowMs, signal);
    return {
      fileName: finalName,
      encrypted: Boolean(encrypted),
      uploadedAt: nowMs,
      size: archiveBytes.byteLength,
      deletedExpiredFiles,
      remoteDir: effectiveRemoteDir
    };
  }

  async function downloadBackup(config, fileName, { signal } = {}) {
    if (!isBackupFileName(fileName)) {
      throw new WebdavRequestError(`非法的备份文件名，拒绝下载: ${fileName}`);
    }
    const { targetDirUrl } = resolveTargetUrls(config);
    const resp = await sendRequest(config, {
      url: `${targetDirUrl}/${encodeURIComponent(fileName)}`,
      method: 'GET',
      headers: { Accept: 'application/octet-stream, application/gzip, */*' },
      responseType: 'binary',
      timeoutMs: 60_000,
      signal
    });
    if (!resp.ok) throw buildHttpError(resp, config.password);
    return resp.bodyBytes || Buffer.alloc(0);
  }

  return {
    testConnection,
    listBackups,
    uploadBackup,
    downloadBackup,
    deleteBackup
  };
}
