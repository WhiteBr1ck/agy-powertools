import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DEFAULT_SETTINGS, normalizeSettings, stripProxyUrlCredentials } from './settings.mjs';
import { ACTIVE_TARGET } from './credential-vault.mjs';
import { sha256Hex } from './webdav-crypto.mjs';

export const WEBDAV_SNAPSHOT_FORMAT = 'agy-powertools-webdav-snapshot';
export const WEBDAV_SNAPSHOT_SCHEMA_VERSION = 1;
export const WEBDAV_SNAPSHOT_MAX_PLAIN_BYTES = 16 * 1024 * 1024;
export const CUSTOM_CSS_MAX_BYTES = 256 * 1024;
export const CUSTOM_I18N_MAX_BYTES = 512 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const AVATAR_DATA_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

export const WEBDAV_NEVER_SYNC_SETTING_KEYS = new Set([
  'enabled',
  'autoAllow',
  'syncEnabled',
  'syncDir',
  'syncDeviceName',
  'syncSshHosts',
  'webdavEnabled',
  'webdavAutoSync',
  'webdavUrl',
  'webdavUsername',
  'webdavRemoteDir',
  'webdavRetentionDays',
  'webdavSyncSettings',
  'webdavSyncCustomCss',
  'webdavSyncCustomI18n',
  'webdavSyncAccountsMeta',
  'webdavSyncAccountCredentials',
  'webdavSyncAiProviders'
]);

export const AI_MODEL_SETTING_KEYS = new Set([
  'betaAiModel',
  'betaAiTranslateModel',
  'betaAiPredictModel',
  'externalWorkerTarget'
]);

export const ACCOUNT_CONTROL_SETTING_KEYS = new Set([
  'multiAccount',
  'autoSwitchAccount',
  'autoSwitchQuotaGroup'
]);

export function normalizeEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  return EMAIL_RE.test(clean) ? clean : '';
}

function sanitizeAvatarUrl(url) {
  const val = String(url || '').trim();
  if (!val || val.length > 49152) return '';
  if (AVATAR_DATA_RE.test(val)) return val;
  try {
    if (new URL(val).protocol === 'https:') return val;
  } catch {}
  return '';
}

function readSafeTextFile(filePath, maxBytes) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
      return { exists: false, content: '' };
    }
    const content = readFileSync(filePath, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > maxBytes) return { exists: false, content: '' };
    return { exists: true, content };
  } catch {
    return { exists: false, content: '' };
  }
}

export function readRawAccountsState(dataDir) {
  const filePath = join(dataDir, 'accounts.json');
  try {
    if (!existsSync(filePath)) return { version: 2, activeId: '', pendingAlias: '', pendingSwitch: null, lastAutoSwitchAtMs: 0, accounts: [] };
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return { version: 2, activeId: '', pendingAlias: '', pendingSwitch: null, lastAutoSwitchAtMs: 0, accounts: [] };
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
      return { version: 2, activeId: '', pendingAlias: '', pendingSwitch: null, lastAutoSwitchAtMs: 0, accounts: [] };
    }
    return parsed;
  } catch {
    return { version: 2, activeId: '', pendingAlias: '', pendingSwitch: null, lastAutoSwitchAtMs: 0, accounts: [] };
  }
}

export function sanitizeAccountMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const email = normalizeEmail(raw.email);
  if (!email) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id = ACCOUNT_ID_RE.test(rawId) && !rawId.startsWith('preview-') ? rawId : '';
  if (!id) return null;
  return {
    id,
    email,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '',
    alias: typeof raw.alias === 'string' ? raw.alias.trim().slice(0, 40) : '',
    avatarUrl: sanitizeAvatarUrl(raw.avatarUrl),
    tier: raw.tier && typeof raw.tier === 'object'
      ? { id: String(raw.tier.id || '').slice(0, 64), name: String(raw.tier.name || '').slice(0, 80) }
      : { id: '', name: '' },
    disabled: Boolean(raw.disabled),
    onboardingAccepted: Boolean(raw.onboardingAccepted),
    isGcpTos: typeof raw.isGcpTos === 'boolean' ? raw.isGcpTos : null
  };
}

export function extractSyncableSettings(rawSettings = {}, { includeAiModels = false, includeAccountControls = false } = {}) {
  const normalized = normalizeSettings(rawSettings);
  const out = {};
  for (const [key, value] of Object.entries(normalized)) {
    if (WEBDAV_NEVER_SYNC_SETTING_KEYS.has(key)) continue;
    if (!includeAiModels && AI_MODEL_SETTING_KEYS.has(key)) continue;
    if (!includeAccountControls && ACCOUNT_CONTROL_SETTING_KEYS.has(key)) continue;
    if (key === 'proxyUrl') {
      out[key] = stripProxyUrlCredentials(value).url || '';
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function buildWebdavSnapshot({
  dataDir,
  settingsObj,
  aiProvidersStore,
  credentialVault,
  preloadedCredentials = null,
  pluginVersion = '',
  deviceName = '',
  encrypted = false,
  now = Date.now(),
  scope = {}
}) {
  const curSettings = normalizeSettings(settingsObj || {});
  const includeSettings = scope.settings ?? curSettings.webdavSyncSettings !== false;
  const includeCustomCss = scope.customCss ?? curSettings.webdavSyncCustomCss !== false;
  const includeCustomI18n = scope.customI18n ?? curSettings.webdavSyncCustomI18n !== false;
  const includeAccountsMeta = scope.accountsMeta ?? curSettings.webdavSyncAccountsMeta !== false;

  // Hard security gate: sensitive credentials/API keys are strictly forbidden in plaintext mode.
  const wantAccountCredentials = Boolean(scope.accountsCredentials ?? curSettings.webdavSyncAccountCredentials);
  const wantAiProviders = Boolean(scope.aiProviders ?? curSettings.webdavSyncAiProviders);
  const includeAccountCredentials = Boolean(encrypted && wantAccountCredentials);
  const includeAiProviders = Boolean(encrypted && wantAiProviders);

  const snapshot = {
    format: WEBDAV_SNAPSHOT_FORMAT,
    schemaVersion: WEBDAV_SNAPSHOT_SCHEMA_VERSION,
    app: 'agy-powertools',
    pluginVersion: String(pluginVersion || ''),
    createdAt: Number.isFinite(now) ? now : Date.now(),
    deviceName: String(deviceName || '').slice(0, 64),
    included: {
      settings: Boolean(includeSettings),
      customCss: Boolean(includeCustomCss),
      customI18n: Boolean(includeCustomI18n),
      accountsMeta: Boolean(includeAccountsMeta),
      accountsCredentials: includeAccountCredentials,
      aiProviders: includeAiProviders
    }
  };

  if (includeSettings) {
    snapshot.settings = extractSyncableSettings(curSettings, {
      includeAiModels: includeAiProviders,
      includeAccountControls: includeAccountsMeta
    });
  }

  if (includeCustomCss) {
    snapshot.customCss = readSafeTextFile(join(dataDir, 'custom.css'), CUSTOM_CSS_MAX_BYTES);
  }

  if (includeCustomI18n) {
    snapshot.customI18n = readSafeTextFile(join(dataDir, 'custom-i18n.json'), CUSTOM_I18N_MAX_BYTES);
  }

  if (includeAccountsMeta || includeAccountCredentials) {
    const rawState = readRawAccountsState(dataDir);
    const metaList = [];
    const seenEmails = new Set();
    for (const item of rawState.accounts || []) {
      const clean = sanitizeAccountMeta(item);
      if (!clean || seenEmails.has(clean.email)) continue;
      seenEmails.add(clean.email);
      metaList.push(clean);
    }
    const credentials = [];
    if (includeAccountCredentials) {
      if (Array.isArray(preloadedCredentials)) {
        const metaIds = new Set(metaList.map(m => m.id));
        for (const c of preloadedCredentials) {
          if (c && metaIds.has(c.id) && typeof c.email === 'string' && typeof c.envelope === 'string' && c.envelope) {
            credentials.push({ id: c.id, email: c.email, envelope: c.envelope });
          }
        }
      } else if (credentialVault && typeof credentialVault.readTargetEnvelope === 'function') {
        const byId = new Map((rawState.accounts || []).map(a => [a?.id, a]));
        for (const acct of metaList) {
          const rawAcct = byId.get(acct.id);
          if (rawAcct?.quarantined) continue;
          let readRes = null;
          try {
            readRes = credentialVault.readTargetEnvelope(credentialVault.targetFor(acct.id), { expectedEmail: acct.email });
          } catch {}
          if ((!readRes?.ok || !readRes?.exists) && rawState.activeId === acct.id) {
            try {
              readRes = credentialVault.readTargetEnvelope(ACTIVE_TARGET, { expectedEmail: acct.email });
            } catch {}
          }
          if (readRes?.ok && readRes.exists && typeof readRes.envelope === 'string' && readRes.envelope) {
            credentials.push({ id: acct.id, email: acct.email, envelope: readRes.envelope });
          }
        }
      }
    }
    snapshot.accounts = {
      meta: metaList,
      ...(includeAccountCredentials ? { credentials } : {})
    };
  }

  if (includeAiProviders && aiProvidersStore && typeof aiProvidersStore.list === 'function') {
    const providers = aiProvidersStore.list();
    const modelAssignments = {};
    for (const key of AI_MODEL_SETTING_KEYS) {
      modelAssignments[key] = typeof curSettings[key] === 'string' ? curSettings[key] : '';
    }
    snapshot.aiProviders = { providers, modelAssignments };
  }

  return snapshot;
}

function canonicalValue(val) {
  if (Array.isArray(val)) return val.map(canonicalValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const key of Object.keys(val).sort()) {
      out[key] = canonicalValue(val[key]);
    }
    return out;
  }
  return val;
}

export function computeSnapshotFingerprint(snapshot) {
  const core = {
    included: snapshot?.included || {},
    settings: snapshot?.settings || null,
    customCss: snapshot?.customCss || null,
    customI18n: snapshot?.customI18n || null,
    accounts: snapshot?.accounts || null,
    aiProviders: snapshot?.aiProviders || null
  };
  return sha256Hex(JSON.stringify(canonicalValue(core)));
}

export function isGzipBytes(bytes) {
  return Boolean(bytes && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b);
}

export function encodeSnapshotGzip(snapshot) {
  const jsonBuf = Buffer.from(JSON.stringify(snapshot, null, 2), 'utf8');
  if (jsonBuf.length > WEBDAV_SNAPSHOT_MAX_PLAIN_BYTES) {
    throw new Error('快照数据体积超出 16 MiB 上限');
  }
  return gzipSync(jsonBuf, { level: 9 });
}

export function validateWebdavSnapshot(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('无效的 WebDAV 快照结构');
  }
  if (parsed.format !== WEBDAV_SNAPSHOT_FORMAT) {
    throw new Error('不支持的备份文件格式（非 Agy Powertools WebDAV 快照）');
  }
  if (!Number.isInteger(parsed.schemaVersion) || parsed.schemaVersion < 1 || parsed.schemaVersion > WEBDAV_SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(`不支持的快照架构版本: ${String(parsed.schemaVersion)}`);
  }
  if (!parsed.included || typeof parsed.included !== 'object') {
    throw new Error('快照缺少有效的 included 清单');
  }
  return parsed;
}

export function decodeSnapshotGzip(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rawText;
  if (isGzipBytes(buf)) {
    try {
      rawText = gunzipSync(buf, { maxOutputLength: WEBDAV_SNAPSHOT_MAX_PLAIN_BYTES }).toString('utf8');
    } catch {
      throw new Error('快照 Gzip 解压失败或体积超出安全上限');
    }
  } else {
    if (buf.length > WEBDAV_SNAPSHOT_MAX_PLAIN_BYTES) throw new Error('快照体积超出 16 MiB 上限');
    rawText = buf.toString('utf8');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('快照 JSON 格式损坏');
  }
  return validateWebdavSnapshot(parsed);
}

export function summarizeSnapshot(snapshot) {
  const inc = snapshot?.included || {};
  const settingsCount = snapshot?.settings && typeof snapshot.settings === 'object' ? Object.keys(snapshot.settings).length : 0;
  const accountsCount = Array.isArray(snapshot?.accounts?.meta) ? snapshot.accounts.meta.length : 0;
  const credentialsCount = Array.isArray(snapshot?.accounts?.credentials) ? snapshot.accounts.credentials.length : 0;
  const providersCount = Array.isArray(snapshot?.aiProviders?.providers) ? snapshot.aiProviders.providers.length : 0;
  return {
    createdAt: Number.isFinite(snapshot?.createdAt) ? snapshot.createdAt : 0,
    pluginVersion: typeof snapshot?.pluginVersion === 'string' ? snapshot.pluginVersion : '',
    deviceName: typeof snapshot?.deviceName === 'string' ? snapshot.deviceName : '',
    included: {
      settings: Boolean(inc.settings),
      customCss: Boolean(inc.customCss),
      customI18n: Boolean(inc.customI18n),
      accountsMeta: Boolean(inc.accountsMeta),
      accountsCredentials: Boolean(inc.accountsCredentials),
      aiProviders: Boolean(inc.aiProviders)
    },
    counts: {
      settings: settingsCount,
      customCssBytes: snapshot?.customCss?.exists ? Buffer.byteLength(snapshot.customCss.content || '', 'utf8') : 0,
      customI18nBytes: snapshot?.customI18n?.exists ? Buffer.byteLength(snapshot.customI18n.content || '', 'utf8') : 0,
      accounts: accountsCount,
      accountCredentials: credentialsCount,
      aiProviders: providersCount
    }
  };
}

function diffTextBlock(localBlock, remoteBlock) {
  const localContent = localBlock?.exists ? String(localBlock.content || '') : '';
  const remoteContent = remoteBlock?.exists ? String(remoteBlock.content || '') : '';
  if (localContent === remoteContent) {
    return { status: 'unchanged', localBytes: Buffer.byteLength(localContent, 'utf8'), remoteBytes: Buffer.byteLength(remoteContent, 'utf8') };
  }
  if (!localContent && remoteContent) {
    return { status: 'added', localBytes: 0, remoteBytes: Buffer.byteLength(remoteContent, 'utf8') };
  }
  if (localContent && !remoteContent) {
    return { status: 'cleared', localBytes: Buffer.byteLength(localContent, 'utf8'), remoteBytes: 0 };
  }
  return { status: 'changed', localBytes: Buffer.byteLength(localContent, 'utf8'), remoteBytes: Buffer.byteLength(remoteContent, 'utf8') };
}

export function computeSnapshotDiff(localSnapshot, remoteSnapshot) {
  const inc = remoteSnapshot?.included || {};
  const changedSettingKeys = [];
  if (inc.settings && remoteSnapshot?.settings && typeof remoteSnapshot.settings === 'object') {
    const localSet = localSnapshot?.settings || {};
    for (const [key, remoteVal] of Object.entries(remoteSnapshot.settings)) {
      if (WEBDAV_NEVER_SYNC_SETTING_KEYS.has(key) || !Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
      if (JSON.stringify(localSet[key]) !== JSON.stringify(remoteVal)) {
        changedSettingKeys.push(key);
      }
    }
  }

  const customCss = inc.customCss ? diffTextBlock(localSnapshot?.customCss, remoteSnapshot?.customCss) : { status: 'excluded' };
  const customI18n = inc.customI18n ? diffTextBlock(localSnapshot?.customI18n, remoteSnapshot?.customI18n) : { status: 'excluded' };

  const localAcctsByEmail = new Map((localSnapshot?.accounts?.meta || []).map(a => [a.email, a]));
  const remoteAccts = Array.isArray(remoteSnapshot?.accounts?.meta) ? remoteSnapshot.accounts.meta : [];
  let accountsAdded = 0;
  let accountsUpdated = 0;
  for (const rAcct of remoteAccts) {
    const email = normalizeEmail(rAcct?.email);
    if (!email) continue;
    const lAcct = localAcctsByEmail.get(email);
    if (!lAcct) {
      accountsAdded += 1;
    } else if (lAcct.alias !== rAcct.alias || Boolean(lAcct.disabled) !== Boolean(rAcct.disabled) || lAcct.name !== rAcct.name) {
      accountsUpdated += 1;
    }
  }
  const credentialsCount = Array.isArray(remoteSnapshot?.accounts?.credentials) ? remoteSnapshot.accounts.credentials.length : 0;

  const localProviders = Array.isArray(localSnapshot?.aiProviders?.providers) ? localSnapshot.aiProviders.providers : [];
  const localProvById = new Map(localProviders.map(p => [p.id, p]));
  const remoteProviders = Array.isArray(remoteSnapshot?.aiProviders?.providers) ? remoteSnapshot.aiProviders.providers : [];
  let providersAdded = 0;
  let providersUpdated = 0;
  for (const rProv of remoteProviders) {
    if (!rProv?.id) continue;
    const lProv = localProvById.get(rProv.id);
    if (!lProv) {
      providersAdded += 1;
    } else if (
      lProv.name !== rProv.name ||
      lProv.baseUrl !== rProv.baseUrl ||
      lProv.protocol !== rProv.protocol ||
      lProv.apiKey !== rProv.apiKey ||
      JSON.stringify(lProv.models) !== JSON.stringify(rProv.models)
    ) {
      providersUpdated += 1;
    }
  }

  return {
    settings: {
      included: Boolean(inc.settings),
      changedCount: changedSettingKeys.length,
      changedKeys: changedSettingKeys.slice(0, 10)
    },
    customCss,
    customI18n,
    accounts: {
      included: Boolean(inc.accountsMeta || inc.accountsCredentials),
      remoteTotal: remoteAccts.length,
      added: accountsAdded,
      updated: accountsUpdated,
      credentialsCount
    },
    aiProviders: {
      included: Boolean(inc.aiProviders),
      remoteTotal: remoteProviders.length,
      added: providersAdded,
      updated: providersUpdated
    }
  };
}
