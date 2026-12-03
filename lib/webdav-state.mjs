import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { DEFAULT_PBKDF2_ITERATIONS, isEncryptedEnvelope, sha256Hex } from './webdav-crypto.mjs';
import { isBackupFileName, normalizeWebdavBaseUrl } from './webdav-client.mjs';
import {
  WEBDAV_BUNDLE_SCOPE,
  WEBDAV_MASTER_PWD_SCOPE,
  WEBDAV_ORIGIN_HASH_SCOPE,
  WEBDAV_PASSWORD_SCOPE
} from './webdav-keyring.mjs';

export {
  WEBDAV_BUNDLE_SCOPE,
  WEBDAV_MASTER_PWD_SCOPE,
  WEBDAV_ORIGIN_HASH_SCOPE,
  WEBDAV_PASSWORD_SCOPE
};

export const REMOTE_NEWER_CLOCK_TOLERANCE_MS = 60_000;
export const MAX_PASSWORD_HINT_LEN = 64;

export function defaultState() {
  return {
    version: 1,
    hasSavedPassword: false,
    savedPasswordOriginHash: '',
    lastSyncAt: 0,
    lastSyncStatus: '',
    lastSyncError: '',
    lastUploadFileName: '',
    lastUploadedFingerprint: '',
    lastAutoSkipAt: 0,
    lastRestoreAt: 0,
    lastRestoreFileName: '',
    dismissedRemoteFileName: '',
    masterPassword: {
      version: 1,
      enabled: false,
      kdf: 'PBKDF2-SHA256',
      iterations: DEFAULT_PBKDF2_ITERATIONS,
      wrappedDekByPassword: null,
      wrappedDekByRecovery: null,
      passwordHint: '',
      recoveryKeyCreatedAt: 0,
      rememberInKeyring: false
    }
  };
}

export function sanitizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const mp = raw.masterPassword && typeof raw.masterPassword === 'object' ? raw.masterPassword : {};
  const mpEnabled = Boolean(
    mp.enabled &&
    isEncryptedEnvelope(mp.wrappedDekByPassword) &&
    isEncryptedEnvelope(mp.wrappedDekByRecovery)
  );
  const hash = typeof raw.savedPasswordOriginHash === 'string' && /^[a-f0-9]{64}$/i.test(raw.savedPasswordOriginHash)
    ? raw.savedPasswordOriginHash.toLowerCase()
    : '';
  return {
    version: 1,
    hasSavedPassword: Boolean(raw.hasSavedPassword && hash),
    savedPasswordOriginHash: raw.hasSavedPassword && hash ? hash : '',
    lastSyncAt: Number.isFinite(raw.lastSyncAt) && raw.lastSyncAt > 0 ? raw.lastSyncAt : 0,
    lastSyncStatus: ['success', 'error', 'skipped'].includes(raw.lastSyncStatus) ? raw.lastSyncStatus : '',
    lastSyncError: typeof raw.lastSyncError === 'string' ? raw.lastSyncError.slice(0, 512) : '',
    lastUploadFileName: typeof raw.lastUploadFileName === 'string' && isBackupFileName(raw.lastUploadFileName) ? raw.lastUploadFileName : '',
    lastUploadedFingerprint: typeof raw.lastUploadedFingerprint === 'string' ? raw.lastUploadedFingerprint.slice(0, 128) : '',
    lastAutoSkipAt: Number.isFinite(raw.lastAutoSkipAt) && raw.lastAutoSkipAt > 0 ? raw.lastAutoSkipAt : 0,
    lastRestoreAt: Number.isFinite(raw.lastRestoreAt) && raw.lastRestoreAt > 0 ? raw.lastRestoreAt : 0,
    lastRestoreFileName: typeof raw.lastRestoreFileName === 'string' && isBackupFileName(raw.lastRestoreFileName) ? raw.lastRestoreFileName : '',
    dismissedRemoteFileName: typeof raw.dismissedRemoteFileName === 'string' && isBackupFileName(raw.dismissedRemoteFileName) ? raw.dismissedRemoteFileName : '',
    masterPassword: mpEnabled
      ? {
          version: 1,
          enabled: true,
          kdf: 'PBKDF2-SHA256',
          iterations: Number.isInteger(mp.iterations) && mp.iterations >= 1 ? mp.iterations : DEFAULT_PBKDF2_ITERATIONS,
          wrappedDekByPassword: mp.wrappedDekByPassword,
          wrappedDekByRecovery: mp.wrappedDekByRecovery,
          passwordHint: typeof mp.passwordHint === 'string' ? mp.passwordHint.trim().slice(0, MAX_PASSWORD_HINT_LEN) : '',
          recoveryKeyCreatedAt: Number.isFinite(mp.recoveryKeyCreatedAt) ? mp.recoveryKeyCreatedAt : 0,
          rememberInKeyring: Boolean(mp.rememberInKeyring)
        }
      : base.masterPassword
  };
}

export function safeOriginOf(rawUrl) {
  try {
    return normalizeWebdavBaseUrl(rawUrl).origin;
  } catch {
    return '';
  }
}

export function detectNewerRemoteBackup(backups, state, remoteDir = '') {
  if (!Array.isArray(backups) || backups.length === 0) return null;
  const latest = backups[0];
  if (!latest?.fileName) return null;
  const knownFiles = new Set(
    [state.lastUploadFileName, state.lastRestoreFileName, state.dismissedRemoteFileName].filter(Boolean)
  );
  if (knownFiles.has(latest.fileName)) return null;
  const remoteTs = latest.createdAt ?? latest.lastModified ?? 0;
  if (remoteTs <= 0) return null;
  const localKnownTs = Math.max(state.lastSyncAt || 0, state.lastRestoreAt || 0);
  if (localKnownTs > 0 && remoteTs <= localKnownTs + REMOTE_NEWER_CLOCK_TOLERANCE_MS) return null;
  return {
    fileName: latest.fileName,
    createdAt: remoteTs,
    size: latest.size || 0,
    encrypted: Boolean(latest.encrypted),
    remoteDir: remoteDir || ''
  };
}

export function createWebdavStateStore({ dataDir, keyring }) {
  const statePath = join(dataDir, 'webdav-state.json');

  function loadState() {
    try {
      if (!existsSync(statePath)) return defaultState();
      const st = lstatSync(statePath);
      if (st.isSymbolicLink() || !st.isFile()) return defaultState();
      return sanitizeState(JSON.parse(readFileSync(statePath, 'utf8')));
    } catch {
      return defaultState();
    }
  }

  function saveState(nextState) {
    const clean = sanitizeState(nextState);
    atomicWriteJson(statePath, clean, { mode: 0o600, dirMode: 0o700 });
    return clean;
  }

  // Instant 0ms status check using RAM cache + non-secret state metadata (NEVER spawns PowerShell).
  function peekBoundWebdavPassword(url, state = loadState()) {
    const origin = safeOriginOf(url);
    if (!origin) return { exists: false, mismatch: false };
    const expectedHash = sha256Hex(origin);
    const cached = keyring.peekCache();
    if (cached.loaded || cached.webdavPassword) {
      if (!cached.webdavPassword) return { exists: false, mismatch: false };
      if (cached.originHash !== expectedHash) return { exists: false, mismatch: true };
      return { exists: true, mismatch: false };
    }
    if (!state.hasSavedPassword) return { exists: false, mismatch: false };
    if (state.savedPasswordOriginHash !== expectedHash) return { exists: false, mismatch: true };
    return { exists: true, mismatch: false };
  }

  async function readBoundWebdavPasswordAsync(url) {
    const origin = safeOriginOf(url);
    if (!origin) return { ok: true, exists: false, value: '', mismatch: false };
    const expectedHash = sha256Hex(origin);
    const cached = keyring.peekCache();
    if (cached.webdavPassword) {
      if (cached.originHash !== expectedHash) {
        return { ok: true, exists: false, value: '', mismatch: true, available: true };
      }
      return { ok: true, exists: true, value: cached.webdavPassword, mismatch: false, available: true };
    }
    const res = await keyring.ensureLoaded();
    if (!res?.ok) {
      return { ok: false, exists: false, value: '', available: res?.available !== false, error: res?.error || '读取系统凭据失败' };
    }
    const b = res.bundle;
    if (!b.webdavPassword) return { ok: true, exists: false, value: '', mismatch: false, available: true };
    if (b.originHash !== expectedHash) return { ok: true, exists: false, value: '', mismatch: true, available: true };
    return { ok: true, exists: true, value: b.webdavPassword, mismatch: false, available: true };
  }

  function writeBoundWebdavPassword(url, password) {
    const origin = safeOriginOf(url);
    if (!origin) throw new Error('请先填写有效的 WebDAV 服务地址后再保存密码');
    const originHash = sha256Hex(origin);
    keyring.setWebdavPassword(originHash, password);
    const cur = loadState();
    saveState({ ...cur, hasSavedPassword: true, savedPasswordOriginHash: originHash });
    return { ok: true };
  }

  function clearBoundWebdavPassword() {
    keyring.clearWebdavPassword();
    const cur = loadState();
    if (cur.hasSavedPassword || cur.savedPasswordOriginHash) {
      saveState({ ...cur, hasSavedPassword: false, savedPasswordOriginHash: '' });
    }
  }

  return {
    hasStateFile: () => existsSync(statePath),
    loadState,
    saveState,
    peekBoundWebdavPassword,
    readBoundWebdavPasswordAsync,
    writeBoundWebdavPassword,
    clearBoundWebdavPassword
  };
}
