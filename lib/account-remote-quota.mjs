// Remote background quota fetcher for saved (inactive) Antigravity accounts.
// Uses each account's saved OAuth credential in the OS credential vault without switching active login.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const BASE64_BODY_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_UNWRAP_DEPTH = 3;

export const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_OAUTH_CONFIG_FILE = 'oauth-client.json';
export const DEFAULT_CLOUDCODE_ENDPOINTS = Object.freeze([
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com'
]);

export function resolveOAuthClientConfig({
  clientId = '',
  clientSecret = '',
  dataDir = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'),
  env = process.env
} = {}) {
  let id = String(clientId || '').trim();
  let secret = String(clientSecret || '').trim();
  if (!id && typeof env?.AGY_OAUTH_CLIENT_ID === 'string') id = env.AGY_OAUTH_CLIENT_ID.trim();
  if (!secret && typeof env?.AGY_OAUTH_CLIENT_SECRET === 'string') secret = env.AGY_OAUTH_CLIENT_SECRET.trim();
  if ((!id || !secret) && dataDir) {
    try {
      const cfgPath = join(dataDir, DEFAULT_OAUTH_CONFIG_FILE);
      if (existsSync(cfgPath)) {
        const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
        if (!id && typeof parsed?.clientId === 'string') id = parsed.clientId.trim();
        if (!secret && typeof parsed?.clientSecret === 'string') secret = parsed.clientSecret.trim();
      }
    } catch {}
  }
  return { clientId: id, clientSecret: secret };
}

const DEFAULT_CLIENT_VERSION = '2.36.0';

function buildApiHeaders(clientVersion = '') {
  const cleanVer = String(clientVersion || '').trim().match(/^\d+\.\d+\.\d+/)?.[0] || DEFAULT_CLIENT_VERSION;
  const plat = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch || 'arm64';
  return {
    'Content-Type': 'application/json',
    'User-Agent': `antigravity/${cleanVer} ${plat}/${arch}`,
    'X-Goog-Api-Client': 'google-cloud-sdk vscode_cloudshelleditor/0.1'
  };
}

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function decodeStrictBase64(value) {
  const clean = String(value || '').trim();
  if (!clean || clean.length % 4 !== 0 || !BASE64_BODY_RE.test(clean)) return null;
  const decoded = Buffer.from(clean, 'base64');
  return decoded.length ? decoded : null;
}

function parseTimestampMs(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return num > 1e12 ? num : num * 1000;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof raw === 'object' && raw.seconds != null) {
    const sec = Number(raw.seconds);
    const nanos = Number(raw.nanos || 0);
    if (Number.isFinite(sec)) {
      return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
    }
  }
  return null;
}

export function parseOAuthCredential(bufferOrText, depth = 0) {
  const empty = { email: '', accessToken: '', refreshToken: '', expiryMs: null, clientId: '', clientSecret: '' };
  if (!bufferOrText || depth > MAX_UNWRAP_DEPTH) return empty;
  try {
    const text = Buffer.isBuffer(bufferOrText) ? bufferOrText.toString('utf8') : String(bufferOrText);
    const trimmed = text.trim();
    if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
      const decoded = decodeStrictBase64(trimmed.slice(GO_KEYRING_B64_PREFIX.length));
      if (!decoded) return empty;
      try {
        return parseOAuthCredential(decoded, depth + 1);
      } finally {
        decoded.fill(0);
      }
    }
    if (!trimmed.startsWith('{')) return empty;
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return empty;

    const tokenObj = parsed.token && typeof parsed.token === 'object' ? parsed.token : null;
    let email = normalizeEmail(parsed.id_token_email || parsed.email || tokenObj?.id_token_email || tokenObj?.email);
    let accessToken = typeof tokenObj?.access_token === 'string'
      ? tokenObj.access_token.trim()
      : (typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '');
    let refreshToken = typeof tokenObj?.refresh_token === 'string'
      ? tokenObj.refresh_token.trim()
      : (typeof parsed.refresh_token === 'string' ? parsed.refresh_token.trim() : '');
    let expiryMs = parseTimestampMs(
      tokenObj?.expiry ?? tokenObj?.expiry_date ?? tokenObj?.expires_at ?? parsed.expiry ?? parsed.expiry_date ?? parsed.expires_at
    );
    let clientId = typeof parsed.client_id === 'string'
      ? parsed.client_id.trim()
      : (typeof tokenObj?.client_id === 'string' ? tokenObj.client_id.trim() : '');
    let clientSecret = typeof parsed.client_secret === 'string'
      ? parsed.client_secret.trim()
      : (typeof tokenObj?.client_secret === 'string' ? tokenObj.client_secret.trim() : '');

    if ((!refreshToken || !accessToken || !email) && typeof parsed.token === 'string' && parsed.token && depth < MAX_UNWRAP_DEPTH) {
      const inner = decodeStrictBase64(parsed.token);
      if (inner) {
        try {
          const nested = parseOAuthCredential(inner, depth + 1);
          if (!email) email = nested.email;
          if (!accessToken) accessToken = nested.accessToken;
          if (!refreshToken) refreshToken = nested.refreshToken;
          if (expiryMs == null) expiryMs = nested.expiryMs;
          if (!clientId) clientId = nested.clientId;
          if (!clientSecret) clientSecret = nested.clientSecret;
        } finally {
          inner.fill(0);
        }
      }
    }

    return { email, accessToken, refreshToken, expiryMs, clientId, clientSecret };
  } catch {
    return empty;
  }
}

export async function exchangeRefreshToken({
  refreshToken,
  fetcher = fetch,
  tokenUrl = DEFAULT_OAUTH_TOKEN_URL,
  clientId = '',
  clientSecret = '',
  dataDir = '',
  env = process.env,
  timeoutMs = 15000,
  now = () => Date.now()
} = {}) {
  const cleanRefresh = String(refreshToken || '').trim();
  if (!cleanRefresh) {
    return { ok: false, authError: true, error: '账号缺少刷新令牌，请重新登录' };
  }
  const resolvedClient = resolveOAuthClientConfig({
    clientId,
    clientSecret,
    ...(dataDir ? { dataDir } : {}),
    env
  });
  if (!resolvedClient.clientId || !resolvedClient.clientSecret) {
    return {
      ok: false,
      authError: false,
      missingClientConfig: true,
      error: '缺少本机 OAuth 客户端配置（oauth-client.json），无法静默续期过期令牌'
    };
  }
  const body = new URLSearchParams({
    client_id: resolvedClient.clientId,
    client_secret: resolvedClient.clientSecret,
    refresh_token: cleanRefresh,
    grant_type: 'refresh_token'
  }).toString();

  let res;
  try {
    res = await fetcher(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      timeoutMs,
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
    });
  } catch (err) {
    return { ok: false, authError: false, error: err?.message || '刷新登录令牌网络超时' };
  }

  let data = null;
  try { data = JSON.parse(await res.text()); } catch {}

  if (!res.ok) {
    const errCode = String(data?.error || '').trim().toLowerCase();
    const authError = res.status === 401 || errCode === 'invalid_grant' || errCode === 'unauthorized_client' || errCode === 'invalid_client';
    const message = authError
      ? '登录凭据已失效，请重新登录该账号'
      : (data?.error_description || data?.error || `令牌刷新失败 (HTTP ${res.status})`);
    return { ok: false, authError, status: res.status, error: message };
  }

  const accessToken = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
  if (!accessToken) {
    return { ok: false, authError: false, error: '令牌刷新未返回 access_token' };
  }
  const expiresIn = Number(data?.expires_in || 3600);
  const expiryMs = now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000);
  return { ok: true, accessToken, expiryMs };
}

function normalizeQuotaBucket(bucket, nowMs) {
  if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) return null;
  const resetTimeMs = parseTimestampMs(bucket.resetTime ?? bucket.resetTimeMs);
  const rawFrac = bucket.remaining?.case === 'remainingFraction'
    ? bucket.remaining.value
    : bucket.remainingFraction;
  let remainingFraction = typeof rawFrac === 'number' && Number.isFinite(rawFrac)
    ? Math.max(0, Math.min(1, rawFrac))
    : null;
  // Proto3 JSON omits 0.0 default float values when a bucket is exhausted.
  if (remainingFraction == null && Number.isFinite(resetTimeMs) && resetTimeMs > nowMs) {
    remainingFraction = 0;
  }
  const bucketId = String(bucket.bucketId || bucket.id || '');
  const labelText = `${bucketId} ${bucket.displayName || ''} ${bucket.window || ''}`;
  const windowType = bucket.window === 'weekly' || /weekly|7d|week/i.test(labelText) ? 'weekly' : '5h';
  const normalizedReset = remainingFraction != null && remainingFraction >= 1 && bucket.description === ''
    ? null
    : resetTimeMs;
  return {
    bucketId: bucketId || `${windowType}-bucket`,
    window: windowType,
    remainingFraction,
    resetTimeMs: normalizedReset
  };
}

export function normalizeQuotaSummaryPayload(payload, { nowMs = Date.now() } = {}) {
  const rawGroups = Array.isArray(payload?.groups)
    ? payload.groups
    : Array.isArray(payload?.response?.groups)
      ? payload.response.groups
      : [];
  return rawGroups
    .filter(g => g && typeof g === 'object' && typeof g.displayName === 'string' && g.displayName.trim())
    .map(g => ({
      displayName: g.displayName.trim(),
      buckets: (Array.isArray(g.buckets) ? g.buckets : [])
        .map(b => normalizeQuotaBucket(b, nowMs))
        .filter(Boolean)
    }))
    .filter(g => g.buckets.length > 0);
}

function classifyModelFamily(modelKey, modelInfo = {}) {
  const text = `${modelKey || ''} ${modelInfo?.displayName || ''} ${modelInfo?.label || ''}`.toLowerCase();
  if (/argon/.test(text)) return { key: 'argon', displayName: 'Argon Models' };
  if (/claude|gpt|oss|sonnet|opus|haiku/.test(text)) return { key: 'claude', displayName: 'Claude and GPT models' };
  if (/gemini/.test(text)) return { key: 'gemini', displayName: 'Gemini Models' };
  return null;
}

export function normalizeAvailableModelsPayload(payload, { nowMs = Date.now() } = {}) {
  const models = payload?.models && typeof payload.models === 'object' ? payload.models : null;
  if (!models) return [];
  const pools = new Map();

  const recordBucket = (family, win, info) => {
    if (!info || typeof info !== 'object') return;
    const resetTimeMs = parseTimestampMs(info.resetTime ?? info.resetTimeMs);
    let remainingFraction = typeof info.remainingFraction === 'number' && Number.isFinite(info.remainingFraction)
      ? Math.max(0, Math.min(1, info.remainingFraction))
      : null;
    if (remainingFraction == null && Number.isFinite(resetTimeMs) && resetTimeMs > nowMs) {
      remainingFraction = 0;
    }
    if (remainingFraction == null && resetTimeMs == null) return;
    let pool = pools.get(family.key);
    if (!pool) {
      pool = { displayName: family.displayName, buckets: new Map() };
      pools.set(family.key, pool);
    }
    const existing = pool.buckets.get(win);
    const candidate = {
      bucketId: `${family.key}-${win}`,
      window: win,
      remainingFraction,
      resetTimeMs
    };
    if (!existing) {
      pool.buckets.set(win, candidate);
      return;
    }
    const existingFrac = existing.remainingFraction ?? 2;
    const nextFrac = candidate.remainingFraction ?? 2;
    if (nextFrac < existingFrac || (nextFrac === existingFrac && (candidate.resetTimeMs || 0) > (existing.resetTimeMs || 0))) {
      pool.buckets.set(win, candidate);
    }
  };

  for (const [modelKey, modelInfo] of Object.entries(models)) {
    if (!modelInfo || typeof modelInfo !== 'object') continue;
    const family = classifyModelFamily(modelKey, modelInfo);
    if (!family) continue;
    if (modelInfo.quotaInfo) recordBucket(family, '5h', modelInfo.quotaInfo);
    if (modelInfo.weeklyQuotaInfo) recordBucket(family, 'weekly', modelInfo.weeklyQuotaInfo);
  }

  const order = ['gemini', 'claude', 'argon'];
  const groups = [];
  for (const key of order) {
    const pool = pools.get(key);
    if (!pool || !pool.buckets.size) continue;
    const buckets = [];
    if (pool.buckets.has('weekly')) buckets.push(pool.buckets.get('weekly'));
    if (pool.buckets.has('5h')) buckets.push(pool.buckets.get('5h'));
    groups.push({ displayName: pool.displayName, buckets });
  }
  return groups;
}

function groupFamilyKey(group) {
  const name = String(group?.displayName || '').toLowerCase();
  if (/argon/.test(name)) return 'argon';
  if (/claude|gpt/.test(name)) return 'claude';
  if (/gemini/.test(name)) return 'gemini';
  return name;
}

function mergeQuotaGroups(primaryGroups, fallbackGroups) {
  if (!primaryGroups.length) return fallbackGroups;
  if (!fallbackGroups.length) return primaryGroups;
  const merged = primaryGroups.map(g => ({ ...g, buckets: [...(g.buckets || [])] }));
  const byFamily = new Map(merged.map(g => [groupFamilyKey(g), g]));
  for (const fb of fallbackGroups) {
    const key = groupFamilyKey(fb);
    if (!byFamily.has(key)) {
      merged.push(fb);
      byFamily.set(key, fb);
      continue;
    }
    const target = byFamily.get(key);
    for (const bucket of fb.buckets || []) {
      if (!target.buckets.some(b => b.window === bucket.window)) {
        target.buckets.push(bucket);
      }
    }
  }
  return merged;
}

async function postCloudCodeJson({ url, accessToken, body, fetcher, timeoutMs, clientVersion = '' }) {
  let res;
  try {
    res = await fetcher(url, {
      method: 'POST',
      headers: {
        ...buildApiHeaders(clientVersion),
        Authorization: `Bearer ${accessToken}`
      },
      body: JSON.stringify(body || {}),
      timeoutMs,
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
    });
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || '请求超时或网络不可达', data: null };
  }
  let data = null;
  try { data = JSON.parse(await res.text()); } catch {}
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: msg, data };
  }
  return { ok: true, status: res.status, data };
}

function extractProjectId(loadData) {
  const raw = loadData?.cloudaicompanionProject ?? loadData?.project ?? '';
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object' && typeof raw.id === 'string') return raw.id.trim();
  return '';
}

function extractTier(loadData) {
  const raw = loadData?.paidTier || loadData?.userTier || loadData?.currentTier;
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  return (id || name) ? { id, name } : null;
}

async function queryQuotaWithAccessToken({ accessToken, fetcher, endpoints, timeoutMs, nowMs, clientVersion = '' }) {
  let lastError = '无法获取账号额度';
  let sawAuthError = false;

  for (const base of endpoints) {
    const cleanBase = String(base || '').replace(/\/+$/, '');
    if (!cleanBase) continue;

    let projectId = '';
    let tier = null;
    const loadRes = await postCloudCodeJson({
      url: `${cleanBase}/v1internal:loadCodeAssist`,
      accessToken,
      body: {
        metadata: {
          ideType: 'ANTIGRAVITY',
          platform: 'PLATFORM_UNSPECIFIED',
          pluginType: 'GEMINI'
        }
      },
      fetcher,
      timeoutMs,
      clientVersion
    });

    if (loadRes.status === 401) {
      return { ok: false, status: 401, authError: true, error: '访问令牌已过期' };
    }
    if (loadRes.ok && loadRes.data) {
      projectId = extractProjectId(loadRes.data);
      tier = extractTier(loadRes.data);
    }

    const reqBody = projectId ? { project: projectId } : {};
    const summaryRes = await postCloudCodeJson({
      url: `${cleanBase}/v1internal:retrieveUserQuotaSummary`,
      accessToken,
      body: reqBody,
      fetcher,
      timeoutMs,
      clientVersion
    });
    if (summaryRes.status === 401) {
      return { ok: false, status: 401, authError: true, error: '访问令牌已过期' };
    }

    let groups = summaryRes.ok ? normalizeQuotaSummaryPayload(summaryRes.data, { nowMs }) : [];
    const families = new Set(groups.map(groupFamilyKey));
    const needsFallback = !groups.length || !families.has('gemini') || !families.has('claude');

    if (needsFallback) {
      const modelsRes = await postCloudCodeJson({
        url: `${cleanBase}/v1internal:fetchAvailableModels`,
        accessToken,
        body: reqBody,
        fetcher,
        timeoutMs,
        clientVersion
      });
      if (modelsRes.status === 401) {
        return { ok: false, status: 401, authError: true, error: '访问令牌已过期' };
      }
      if (modelsRes.ok) {
        const fbGroups = normalizeAvailableModelsPayload(modelsRes.data, { nowMs });
        groups = mergeQuotaGroups(groups, fbGroups);
      } else if (!summaryRes.ok) {
        lastError = summaryRes.error || modelsRes.error || lastError;
        if (summaryRes.status === 403 || modelsRes.status === 403) sawAuthError = false;
      }
    }

    if (groups.length > 0) {
      return { ok: true, groups, tier, endpoint: cleanBase };
    }
    if (!summaryRes.ok && summaryRes.error) {
      lastError = summaryRes.error;
    }
  }

  return { ok: false, authError: sawAuthError, error: lastError };
}

export async function fetchRemoteAccountQuota({
  credentialText,
  expectedEmail = '',
  fetcher = fetch,
  now = () => Date.now(),
  endpoints = DEFAULT_CLOUDCODE_ENDPOINTS,
  tokenUrl = DEFAULT_OAUTH_TOKEN_URL,
  clientId = '',
  clientSecret = '',
  dataDir = '',
  env = process.env,
  clientVersion = '',
  timeoutMs = 15000
} = {}) {
  const cred = parseOAuthCredential(credentialText);
  const cleanExpected = normalizeEmail(expectedEmail);
  if (cleanExpected && cred.email && cred.email !== cleanExpected) {
    return {
      ok: false,
      authError: true,
      mismatch: true,
      error: `凭据归属 ${cred.email}，与目标账号 ${cleanExpected} 不一致`
    };
  }
  if (!cred.accessToken && !cred.refreshToken) {
    return { ok: false, authError: true, error: '未读取到有效 OAuth 凭据，请重新登录该账号' };
  }

  const nowMs = now();
  const resolvedClient = resolveOAuthClientConfig({
    clientId: clientId || cred.clientId,
    clientSecret: clientSecret || cred.clientSecret,
    ...(dataDir ? { dataDir } : {}),
    env
  });
  const effectiveClientId = resolvedClient.clientId;
  const effectiveClientSecret = resolvedClient.clientSecret;

  let accessToken = cred.accessToken;
  let tokenFresh = Boolean(accessToken && (!Number.isFinite(cred.expiryMs) || cred.expiryMs > nowMs + 60_000));
  let refreshedOnce = false;

  if (!tokenFresh && cred.refreshToken) {
    const refreshed = await exchangeRefreshToken({
      refreshToken: cred.refreshToken,
      fetcher,
      tokenUrl,
      clientId: effectiveClientId,
      clientSecret: effectiveClientSecret,
      dataDir,
      env,
      timeoutMs,
      now
    });
    if (!refreshed.ok) return refreshed;
    accessToken = refreshed.accessToken;
    refreshedOnce = true;
  }

  let queryRes = await queryQuotaWithAccessToken({
    accessToken,
    fetcher,
    endpoints,
    timeoutMs,
    nowMs,
    clientVersion
  });

  if (!queryRes.ok && queryRes.status === 401 && !refreshedOnce && cred.refreshToken) {
    const refreshed = await exchangeRefreshToken({
      refreshToken: cred.refreshToken,
      fetcher,
      tokenUrl,
      clientId: effectiveClientId,
      clientSecret: effectiveClientSecret,
      dataDir,
      env,
      timeoutMs,
      now
    });
    if (!refreshed.ok) return refreshed;
    queryRes = await queryQuotaWithAccessToken({
      accessToken: refreshed.accessToken,
      fetcher,
      endpoints,
      timeoutMs,
      nowMs: now(),
      clientVersion
    });
  }

  if (!queryRes.ok) return queryRes;
  return {
    ok: true,
    groups: queryRes.groups,
    tier: queryRes.tier,
    endpoint: queryRes.endpoint,
    syncedAtMs: now()
  };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function refreshAccountsRemoteQuotas({
  accountsStore,
  vault,
  fetcher = fetch,
  accountId = '',
  includeActive = false,
  now = () => Date.now(),
  staggerMs = 200,
  endpoints = DEFAULT_CLOUDCODE_ENDPOINTS,
  tokenUrl = DEFAULT_OAUTH_TOKEN_URL,
  clientId = '',
  clientSecret = '',
  dataDir = '',
  env = process.env,
  clientVersion = '',
  timeoutMs = 15000
} = {}) {
  const snapshot = accountsStore.list();
  const allAccounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  const activeId = snapshot?.activeId || '';

  let targets;
  if (accountId) {
    targets = allAccounts.filter(a => a.id === accountId);
    if (!targets.length) throw new Error('账号不存在');
  } else {
    targets = allAccounts.filter(a => !a.disabled && a.hasCredential !== false && (includeActive || a.id !== activeId));
  }

  const updates = [];
  const errors = [];
  let refreshed = 0;
  let skipped = 0;

  for (let i = 0; i < targets.length; i++) {
    const acct = targets[i];
    if (!accountId && acct.disabled) {
      skipped++;
      continue;
    }
    if (acct.id === activeId && !includeActive) {
      skipped++;
      continue;
    }
    if (i > 0 && staggerMs > 0) await wait(staggerMs);

    const readFn = typeof accountsStore.readSavedCredential === 'function'
      ? () => accountsStore.readSavedCredential(acct.id)
      : typeof vault?.readSavedRaw === 'function'
        ? () => vault.readSavedRaw(acct.id)
        : null;

    if (!readFn) {
      errors.push({ accountId: acct.id, email: acct.email, authError: false, error: '当前系统不支持读取已保存凭据' });
      continue;
    }

    const rawRes = readFn();
    if (!rawRes?.ok || !rawRes.exists || !rawRes.text) {
      errors.push({
        accountId: acct.id,
        email: acct.email,
        authError: true,
        error: rawRes?.error || '未找到该账号的本地凭据，请重新登录'
      });
      continue;
    }

    const res = await fetchRemoteAccountQuota({
      credentialText: rawRes.text,
      expectedEmail: acct.email,
      fetcher,
      now,
      endpoints,
      tokenUrl,
      clientId,
      clientSecret,
      dataDir,
      env,
      clientVersion,
      timeoutMs
    });

    if (res.ok && Array.isArray(res.groups) && res.groups.length > 0) {
      updates.push({
        accountId: acct.id,
        groups: res.groups,
        syncedAtMs: res.syncedAtMs || now(),
        ...(res.tier ? { tier: res.tier } : {})
      });
      refreshed++;
    } else {
      errors.push({
        accountId: acct.id,
        email: acct.email,
        authError: Boolean(res.authError),
        error: res.error || '刷新额度失败'
      });
    }
  }

  let nextSnapshot = snapshot;
  if (updates.length > 0 && typeof accountsStore.applyRemoteQuotas === 'function') {
    nextSnapshot = accountsStore.applyRemoteQuotas(updates);
  } else if (errors.length > 0 && !updates.length && typeof accountsStore.refreshLocalQuotas === 'function') {
    nextSnapshot = accountsStore.refreshLocalQuotas({ accountId: accountId || '' });
  }

  return {
    ...nextSnapshot,
    ok: errors.length === 0 || refreshed > 0,
    checked: targets.length,
    refreshed,
    failed: errors.length,
    skipped,
    errors
  };
}
