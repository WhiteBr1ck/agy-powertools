import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteJson } from './atomic-fs.mjs';
import { ACTIVE_TARGET, createCredentialVault } from './credential-vault.mjs';
import { antigravityUserDataDir } from './paths.mjs';
import { rankAutoSwitchCandidates, selectAutoSwitchCandidate } from './account-helpers.mjs';
import { verifiedSwitchProfileDir, resolveSwitchScopePath } from './relaunch-worker.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AICODE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/aicode';
const PLACEHOLDER_AT_PREFIX = 'ya29.a0expired_placeholder_token_for_rt_refresh_';
const EXPIRED_PLACEHOLDER_ISO = '2020-01-01T00:00:00Z';
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const BASE64_BODY_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const AUTO_SWITCH_COOLDOWN_MS = 120 * 1000;
const PENDING_SWITCH_TTL_MS = 5 * 60 * 1000;
const DESKTOP_AUTH_SETTLE_MS = 20_000;
const AVATAR_DATA_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function clone(value) {
  return structuredClone(value);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeRefreshHash(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function parseMissingAiCodeScope(grantedScopes) {
  if (!Array.isArray(grantedScopes) || grantedScopes.length === 0) return null;
  const cleaned = grantedScopes.map(s => String(s || '').trim()).filter(Boolean);
  if (!cleaned.length) return null;
  return !cleaned.includes(AICODE_OAUTH_SCOPE);
}

function hashRefreshTokenSecret(secret) {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (!clean) return '';
  const buf = Buffer.from(clean, 'utf8');
  try {
    return createHash('sha256').update(buf).digest('hex').slice(0, 12).toLowerCase();
  } finally {
    buf.fill(0);
  }
}

function normalizeScopeList(raw) {
  if (Array.isArray(raw)) {
    const cleaned = [...new Set(raw.map(s => String(s || '').trim()).filter(Boolean))];
    return cleaned.length ? cleaned : null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const cleaned = [...new Set(raw.trim().split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
    return cleaned.length ? cleaned : null;
  }
  return null;
}

function validateBareRefreshToken(value) {
  const clean = typeof value === 'string' ? value.trim() : '';
  return Boolean(clean && clean.length >= 10 && clean.length <= 4096 && !/[\s\x00-\x1f\x7f]/.test(clean));
}

function decodeBase64Text(encoded) {
  const compact = String(encoded || '').replace(/\s+/g, '');
  if (!compact || !BASE64_BODY_RE.test(compact)) return '';
  const buf = Buffer.from(compact, 'base64');
  try {
    return buf.length ? buf.toString('utf8') : '';
  } finally {
    buf.fill(0);
  }
}

export function parseRefreshTokenInput(rawInput, _depth = 0) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error('请输入 Refresh Token 或凭据 JSON');
  }
  if (_depth > 2) {
    throw new Error('凭据嵌套层数过多，请提供标准凭据 JSON 或 Refresh Token');
  }
  let text = rawInput.trim();
  if (!text.startsWith('{') && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  if (!text) {
    throw new Error('请输入 Refresh Token 或凭据 JSON');
  }
  if (text.startsWith(GO_KEYRING_B64_PREFIX)) {
    const decoded = decodeBase64Text(text.slice(GO_KEYRING_B64_PREFIX.length));
    if (!decoded) throw new Error('凭据 Base64 格式无效，请检查粘贴内容');
    return parseRefreshTokenInput(decoded, _depth + 1);
  }
  if (!text.startsWith('{')) {
    if (!validateBareRefreshToken(text)) {
      throw new Error('Refresh Token 格式无效（长度需在 10 到 4096 个字符之间，且不能包含空白或控制字符）');
    }
    return {
      refreshToken: text,
      accessToken: '',
      expiry: '',
      email: '',
      alias: '',
      name: '',
      grantedScopes: null
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('凭据 JSON 语法无效，请检查粘贴内容是否完整');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('凭据 JSON 必须为对象格式');
  }

  let nested = null;
  if (typeof parsed.envelope === 'string' && parsed.envelope.trim()) {
    try { nested = parseRefreshTokenInput(parsed.envelope, _depth + 1); } catch {}
  } else if (parsed.envelope && typeof parsed.envelope === 'object' && !Array.isArray(parsed.envelope)) {
    try { nested = parseRefreshTokenInput(JSON.stringify(parsed.envelope), _depth + 1); } catch {}
  }
  let innerWsl = null;
  if (typeof parsed.token === 'string' && parsed.token.trim()) {
    const decodedToken = decodeBase64Text(parsed.token);
    if (decodedToken && decodedToken.trim().startsWith('{')) {
      try { innerWsl = parseRefreshTokenInput(decodedToken, _depth + 1); } catch {}
    }
  }

  const tokenObj = parsed.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token) ? parsed.token : null;
  const credsObj = parsed.credentials && typeof parsed.credentials === 'object' && !Array.isArray(parsed.credentials) ? parsed.credentials : null;
  const credsTokenObj = credsObj?.token && typeof credsObj.token === 'object' && !Array.isArray(credsObj.token) ? credsObj.token : null;
  const acctObj = parsed.account && typeof parsed.account === 'object' && !Array.isArray(parsed.account) ? parsed.account : null;

  const pickStr = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };

  const refreshToken = pickStr(
    tokenObj?.refresh_token, tokenObj?.refreshToken,
    credsTokenObj?.refresh_token, credsTokenObj?.refreshToken,
    credsObj?.refresh_token, credsObj?.refreshToken,
    parsed.refresh_token, parsed.refreshToken,
    innerWsl?.refreshToken, nested?.refreshToken
  );
  if (!validateBareRefreshToken(refreshToken)) {
    throw new Error('未在凭据 JSON 中找到有效的 refresh_token，请检查内容');
  }

  const accessToken = pickStr(
    tokenObj?.access_token, tokenObj?.accessToken,
    credsTokenObj?.access_token, credsTokenObj?.accessToken,
    credsObj?.access_token, credsObj?.accessToken,
    parsed.access_token, parsed.accessToken,
    innerWsl?.accessToken, nested?.accessToken
  );
  const expiry = pickStr(
    tokenObj?.expiry, tokenObj?.expires_at,
    credsTokenObj?.expiry, credsTokenObj?.expires_at,
    credsObj?.expiry, credsObj?.expires_at,
    parsed.expiry, parsed.expires_at,
    innerWsl?.expiry, nested?.expiry
  );
  const rawEmail = pickStr(
    parsed.id_token_email, parsed.email,
    credsObj?.id_token_email, credsObj?.email,
    acctObj?.email,
    tokenObj?.id_token_email, tokenObj?.email,
    innerWsl?.email, nested?.email
  );
  const email = EMAIL_RE.test(rawEmail) ? normalizeEmail(rawEmail) : '';
  const alias = pickStr(acctObj?.alias, parsed.alias, innerWsl?.alias, nested?.alias).slice(0, 40);
  const name = pickStr(acctObj?.name, parsed.name, innerWsl?.name, nested?.name).slice(0, 80);

  const grantedScopes =
    normalizeScopeList(parsed.grantedScopes)
    || normalizeScopeList(parsed.granted_scopes)
    || normalizeScopeList(parsed.scopes)
    || normalizeScopeList(parsed.scope)
    || normalizeScopeList(tokenObj?.grantedScopes)
    || normalizeScopeList(tokenObj?.scopes)
    || normalizeScopeList(tokenObj?.scope)
    || normalizeScopeList(credsObj?.grantedScopes)
    || normalizeScopeList(credsObj?.scopes)
    || normalizeScopeList(credsObj?.scope)
    || innerWsl?.grantedScopes
    || nested?.grantedScopes
    || null;

  return { refreshToken, accessToken, expiry, email, alias, name, grantedScopes };
}

async function defaultGoogleTokenInfoFetcher(accessToken) {
  if (typeof globalThis.fetch !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const url = `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`;
    const res = await globalThis.fetch(url, { signal: controller.signal });
    if (!res?.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object') return null;
    return {
      email: typeof data.email === 'string' ? normalizeEmail(data.email) : '',
      scopes: normalizeScopeList(data.scope || data.scopes)
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function hashesCollide(aHash, aRefreshHash, bHash, bRefreshHash) {
  return Boolean((aHash && bHash && aHash === bHash) || (aRefreshHash && bRefreshHash && aRefreshHash === bRefreshHash));
}

function normalizeLoginMethod(value) {
  return value === 'rt' || value === 'oauth' ? value : '';
}

function isInvalidatedSlot(acct, info) {
  if (!acct || !info?.exists) return false;
  if (acct.invalidRefreshHash && info.refreshHash && info.refreshHash === acct.invalidRefreshHash) return true;
  if (acct.invalidCredHash && info.hash && info.hash === acct.invalidCredHash) return true;
  return false;
}

function emailMatches(actualEmail, expectedEmail) {
  const actual = normalizeEmail(actualEmail);
  const expected = normalizeEmail(expectedEmail);
  return Boolean(actual && expected && actual === expected);
}

function sanitizeAvatarUrl(url) {
  const value = String(url || '').trim();
  if (!value || value.length > 49152) return '';
  if (AVATAR_DATA_RE.test(value)) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:') return value;
  } catch {}
  return '';
}

function sanitizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups
    .filter(g => g && typeof g.displayName === 'string')
    .map(g => ({
      displayName: g.displayName,
      buckets: Array.isArray(g.buckets)
        ? g.buckets
          .filter(b => b && b.disabled !== true)
          .map(b => {
            const remainingFraction = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
              ? Math.max(0, Math.min(1, b.remainingFraction))
              : null;
            const rawResetMs = Number.isFinite(b.resetTimeMs) ? b.resetTimeMs : null;
            const resetTimeMs = (remainingFraction != null && remainingFraction >= 1 && b.description === '') ? null : rawResetMs;
            return {
              bucketId: String(b.bucketId || ''),
              window: b.window === 'weekly' || /weekly/i.test(b.bucketId || '') ? 'weekly' : '5h',
              remainingFraction,
              resetTimeMs
            };
          })
        : []
    }));
}

function sanitizePendingSwitch(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.targetId !== 'string' || typeof value.targetEmail !== 'string' || !Number.isFinite(value.atMs)) return null;
  return {
    targetId: value.targetId,
    targetEmail: value.targetEmail,
    atMs: value.atMs,
    fromLsAddress: typeof value.fromLsAddress === 'string' ? value.fromLsAddress : '',
    ...(value.manual === true ? { manual: true } : {}),
    ...(typeof value.switchId === 'string' && value.switchId ? { switchId: value.switchId } : {}),
    ...(typeof value.profileDir === 'string' && value.profileDir ? { profileDir: value.profileDir } : {})
  };
}

export function createAccountsStore(
  directory = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'),
  {
    now = () => Date.now(),
    vault: providedVault,
    relaunch = null,
    platform = '',
    env = process.env,
    home = homedir(),
    wsl,
    lsAddress = '',
    userDataDir = '',
    appStoragePath = undefined,
    scopePath = '',
    tokenInfoFetcher = undefined
  } = {}
) {
  const path = join(directory, 'accounts.json');
  const vault = providedVault || createCredentialVault({ platform: platform || process.platform, env, home, wsl });
  const effectivePlatform = platform
    || (vault?.backend === 'win32-credman'
      ? 'win32'
      : vault?.backend === 'darwin-keychain'
        ? 'darwin'
        : (vault?.backend === 'linux-secret-service' || vault?.backend === 'wsl-wincred' ? 'linux' : process.platform));
  const resolvedUserDataDir = userDataDir
    || (typeof appStoragePath === 'string' && appStoragePath ? dirname(appStoragePath) : '')
    || (scopePath ? dirname(scopePath) : '')
    || antigravityUserDataDir({ platform: effectivePlatform, env, home, wsl });
  const resolvedAppStoragePath = appStoragePath === null || appStoragePath === ''
    ? ''
    : (appStoragePath || join(resolvedUserDataDir, 'app_storage.json'));
  const resolvedScopePath = scopePath
    || (typeof appStoragePath === 'string' && appStoragePath ? join(dirname(appStoragePath), 'credential-user-scope') : join(resolvedUserDataDir, 'credential-user-scope'));

  const strictIdentity = typeof vault?.inspectActive === 'function';
  let confirmedQuotaEmailValue = '';
  let vaultRead;
  let asyncBackupInProgress = false;

  function identityOk(actualEmail, expectedEmail) {
    if (!strictIdentity && !normalizeEmail(actualEmail)) return true;
    return emailMatches(actualEmail, expectedEmail);
  }

  function currentLsAddress(override = '') {
    return String(override || lsAddress || env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  }

  function readOnboardingState() {
    if (!resolvedAppStoragePath) return null;
    try {
      if (!existsSync(resolvedAppStoragePath)) return null;
      const parsed = JSON.parse(readFileSync(resolvedAppStoragePath, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const rawEmail = parsed['agy.onboarding.lastLoginUsername'] ?? parsed['jetski.onboarding.lastLoginUsername'] ?? '';
      const rawTos = parsed['agy.onboarding.lastLoginIsGcpTos'] ?? parsed['jetski.onboarding.lastLoginIsGcpTos'];
      const email = normalizeEmail(rawEmail);
      const isGcpTos = rawTos === 'true' || rawTos === true ? true : (rawTos === 'false' || rawTos === false ? false : null);
      return { email, isGcpTos };
    } catch {
      return null;
    }
  }

  function writeState(state) {
    atomicWriteJson(path, state, { mode: 0o600 });
  }

  function loadState() {
    try {
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) {
          const accounts = parsed.accounts
            .filter(a => a && typeof a.id === 'string' && typeof a.email === 'string')
            .filter(a => a.source !== 'preview' && !a.id.startsWith('preview-'))
            .map(a => ({
              id: a.id,
              email: a.email,
              name: typeof a.name === 'string' ? a.name : '',
              alias: typeof a.alias === 'string' ? a.alias : '',
              avatarUrl: sanitizeAvatarUrl(a.avatarUrl),
              tier: a.tier && typeof a.tier === 'object' ? { id: String(a.tier.id || ''), name: String(a.tier.name || '') } : { id: '', name: '' },
              groups: sanitizeGroups(a.groups),
              ...(Array.isArray(a.availableModels) && a.availableModels.length
                ? { availableModels: [...new Set(a.availableModels.map(m => String(m || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 64) }
                : {}),
              disabled: Boolean(a.disabled),
              hasCredential: a.hasCredential !== false,
              credHash: typeof a.credHash === 'string' ? a.credHash : '',
              refreshHash: normalizeRefreshHash(a.refreshHash),
              invalidCredHash: typeof a.invalidCredHash === 'string' ? a.invalidCredHash : '',
              invalidRefreshHash: normalizeRefreshHash(a.invalidRefreshHash),
              quarantined: a.quarantined === true,
              onboardingAccepted: Boolean(a.onboardingAccepted),
              isGcpTos: typeof a.isGcpTos === 'boolean' ? a.isGcpTos : null,
              ...(typeof a.missingAiCodeScope === 'boolean' ? { missingAiCodeScope: a.missingAiCodeScope } : {}),
              ...(normalizeLoginMethod(a.loginMethod) ? { loginMethod: normalizeLoginMethod(a.loginMethod) } : {}),
              syncedAtMs: Number.isFinite(a.syncedAtMs) ? a.syncedAtMs : null,
              lastUsedAtMs: Number.isFinite(a.lastUsedAtMs) ? a.lastUsedAtMs : null
            }));
          const activeId = accounts.some(a => a.id === parsed.activeId) ? parsed.activeId : '';
          return {
            version: 2,
            activeId,
            pendingAlias: typeof parsed.pendingAlias === 'string' ? parsed.pendingAlias : '',
            pendingSwitch: sanitizePendingSwitch(parsed.pendingSwitch),
            lastAutoSwitchAtMs: Number.isFinite(parsed.lastAutoSwitchAtMs) ? parsed.lastAutoSwitchAtMs : 0,
            accounts
          };
        }
      }
    } catch {}
    return {
      version: 2,
      activeId: '',
      pendingAlias: '',
      pendingSwitch: null,
      lastAutoSwitchAtMs: 0,
      accounts: []
    };
  }

  function vaultCapability() {
    if (vaultRead) return vaultRead.cap;
    if (typeof vault?.probe === 'function') return vault.probe();
    return { supported: Boolean(vault?.supported), backend: vault?.backend || '', reason: '' };
  }

  function isNativeWindows(cap) {
    return wsl !== true && Boolean(platform === 'win32' || cap?.backend === 'win32-credman' || vault?.backend === 'win32-credman');
  }

  function restoresAfterExit(cap) {
    return isNativeWindows(cap) || (wsl !== true &&
      (platform === 'darwin' || cap?.backend === 'darwin-keychain' || vault?.backend === 'darwin-keychain'));
  }

  function publicAccount({ credHash, refreshHash, invalidCredHash, invalidRefreshHash, quarantined, ...rest }) {
    return rest;
  }

  function snapshotResponse(state) {
    const cap = vaultCapability();
    return clone({
      activeId: state.activeId,
      accounts: state.accounts.map(publicAccount),
      vaultSupported: Boolean(cap.supported),
      ...(cap.reason ? { vaultReason: cap.reason } : {}),
      lastAutoSwitchAtMs: state.lastAutoSwitchAtMs || 0,
      ...(state.pendingSwitch ? { switchPending: true } : {})
    });
  }

  function readSavedInfo(accountId) {
    if (!vaultCapability().supported) return { exists: false, hash: '', email: '', refreshHash: '' };
    const cached = vaultRead?.items?.get(vault.targetFor(accountId));
    if (cached || typeof vault.inspectSaved === 'function') {
      const info = cached || vault.inspectSaved(accountId) || {};
      if (info.unavailable) throw new Error('暂时无法读取系统中保存的账号凭据，请重试');
      return {
        exists: Boolean(info.exists),
        hash: typeof info.hash === 'string' ? info.hash : '',
        email: normalizeEmail(info.email),
        refreshHash: normalizeRefreshHash(info.refreshHash)
      };
    }
    return { exists: Boolean(vault.hasSaved?.(accountId)), hash: '', email: '', refreshHash: '' };
  }

  function readActiveInfo() {
    if (!vaultCapability().supported) return { exists: false, hash: '', email: '', refreshHash: '' };
    const cached = vaultRead?.items?.get(ACTIVE_TARGET);
    if (cached || typeof vault.inspectActive === 'function') {
      const info = cached || vault.inspectActive() || {};
      return {
        exists: Boolean(info.exists),
        unavailable: info.unavailable === true,
        hash: typeof info.hash === 'string' ? info.hash : '',
        email: normalizeEmail(info.email),
        refreshHash: normalizeRefreshHash(info.refreshHash)
      };
    }
    return { exists: false, hash: '', email: '', refreshHash: '' };
  }

  function conflictingOwner(state, target, info) {
    if (!info?.refreshHash) return false;
    return state.accounts.some(other => {
      if (other.id === target?.id || !other.hasCredential || other.quarantined) return false;
      let otherRefresh = other.refreshHash;
      if (!otherRefresh) {
        const saved = readSavedInfo(other.id);
        if (saved.exists && identityOk(saved.email, other.email) && saved.refreshHash) {
          other.refreshHash = saved.refreshHash;
          otherRefresh = saved.refreshHash;
        }
      }
      return Boolean(otherRefresh && otherRefresh === info.refreshHash);
    });
  }

  function* backupActiveSteps(state, target, info = readActiveInfo(), freshLogin = false) {
    if (info.unavailable) return { ok: false, mismatch: true, actualEmail: info.email };
    if (target.quarantined) {
      const priorRefresh = target.invalidRefreshHash || target.refreshHash;
      const hasNewHash = Boolean(info.hash && info.hash !== target.credHash && info.hash !== target.invalidCredHash);
      const hasNewRefresh = !priorRefresh || Boolean(info.refreshHash && info.refreshHash !== priorRefresh);
      if (!(freshLogin && hasNewHash && hasNewRefresh)) {
        return { ok: false, mismatch: true, actualEmail: info.email };
      }
    } else if (isInvalidatedSlot(target, info)) {
      return { ok: false, mismatch: true, actualEmail: info.email };
    }
    if (conflictingOwner(state, target, info)) {
      return { ok: false, mismatch: true, actualEmail: info.email };
    }
    if (strictIdentity && (!info.exists || !emailMatches(info.email, target.email))) {
      return { ok: false, mismatch: true, actualEmail: info.email };
    }
    const saved = yield { target, info };
    if (saved?.ok) {
      const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || info.refreshHash;
      if (savedRefreshHash) target.refreshHash = savedRefreshHash;
      if (freshLogin) {
        target.quarantined = false;
        target.invalidCredHash = '';
        target.invalidRefreshHash = '';
      }
    }
    return saved;
  }

  function buildPendingSwitch(target, ts, deferredRestore) {
    const pending = { targetId: target.id, targetEmail: target.email, atMs: ts, fromLsAddress: currentLsAddress() };
    if (!deferredRestore) return pending;
    if (!/^[0-9a-f]{12}$/i.test(target.credHash)) throw new Error('无法校验目标账号凭据指纹，请重新登录该账号');
    try {
      const profileDir = verifiedSwitchProfileDir(resolvedUserDataDir);
      if (isNativeWindows()) resolveSwitchScopePath(profileDir, resolvedScopePath);
      return { ...pending, switchId: randomUUID(), profileDir };
    } catch {
      throw new Error('无法确认账号切换的用户数据目录或凭据缓存路径');
    }
  }

  function readSwitchReceipt(pending) {
    try {
      const receipt = JSON.parse(readFileSync(join(directory, 'relaunch-ack.json'), 'utf8'));
      if ([receipt.failedSwitchId, receipt.appliedSwitchId, receipt.switchId].includes(pending.switchId)) return receipt;
    } catch {}
    return null;
  }

  function switchFailureReason(pending, receipt, ts) {
    if (receipt?.failedSwitchId === pending.switchId || receipt?.ok === false) {
      return typeof receipt.reason === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(receipt.reason) ? receipt.reason : 'credential-switch-failed';
    }
    if (ts - pending.atMs >= PENDING_SWITCH_TTL_MS) return 'switch-confirmation-timeout';
    return '';
  }

  function clearFailedSwitch(state, pending, { resetAutoCooldown = false } = {}) {
    state.pendingSwitch = null;
    // Let a rejected launch retry, but apply the cooldown after a worker has
    // started to avoid repeatedly restarting from an unchanged, depleted account.
    if (resetAutoCooldown && state.lastAutoSwitchAtMs === pending.atMs) state.lastAutoSwitchAtMs = 0;
    writeState(state);
  }

  function hasLiveDeferredSwitch(state, ts) {
    const pending = state.pendingSwitch;
    if (!pending?.switchId) return Boolean(pending && ts - pending.atMs < PENDING_SWITCH_TTL_MS);
    if (!switchFailureReason(pending, readSwitchReceipt(pending), ts)) return true;
    clearFailedSwitch(state, pending);
    return false;
  }

  function normalizeRelaunchResult(launched, deferredRestore = false) {
    const manualRestartRequired = Boolean(launched?.manualRestartRequired) ||
      launched?.scheduled === false ||
      (deferredRestore && launched?.scheduled !== true);
    const relaunching = !manualRestartRequired;
    const relaunchReason = manualRestartRequired ? String(launched?.reason || 'relaunch-blocked') : '';
    const relaunchError = manualRestartRequired ? String(launched?.error || launched?.reason || '') : '';
    const switchMayBeApplied = Boolean(launched?.appliedSwitchId || launched?.restoreFailed);
    const manualCommand = manualRestartRequired && typeof launched?.manualCommand === 'string' ? launched.manualCommand : '';
    return { relaunching, manualRestartRequired, relaunchReason, relaunchError, manualCommand, switchMayBeApplied };
  }

  function runRelaunch(triggerRelaunch, options = undefined, deferredRestore = false) {
    if (!triggerRelaunch || typeof relaunch !== 'function') {
      return {
        relaunching: false,
        manualRestartRequired: deferredRestore,
        relaunchReason: deferredRestore ? 'relaunch-disabled' : '',
        relaunchError: '',
        manualCommand: ''
      };
    }
    try {
      const launched = options ? relaunch(options) : relaunch();
      if (launched && typeof launched.then === 'function') {
        return launched.then(
          resolved => normalizeRelaunchResult(resolved, deferredRestore),
          error => ({
            relaunching: false,
            manualRestartRequired: true,
            relaunchReason: 'relaunch-failed',
            relaunchError: error?.message || '自动重启失败',
            manualCommand: ''
          })
        );
      }
      return normalizeRelaunchResult(launched, deferredRestore);
    } catch (error) {
      return {
        relaunching: false,
        manualRestartRequired: true,
        relaunchReason: 'relaunch-failed',
        relaunchError: error?.message || '自动重启失败',
        manualCommand: ''
      };
    }
  }

  function scheduleDeferredOrImmediateRelaunch(state, target, triggerRelaunch, onboardingSync, deferredRestore, finish) {
    const pending = state.pendingSwitch;
    const relaunchOpts = deferredRestore
      ? {
          ...(onboardingSync ? { onboardingSync } : {}),
          credentialSwitch: {
            accountId: target.id,
            expectedEmail: target.email,
            ...(target.credHash ? { expectedHash: target.credHash } : {}),
            switchId: pending.switchId
          },
          profileDir: pending.profileDir,
          ...(isNativeWindows() ? { clearScopePath: join(pending.profileDir, 'credential-user-scope') } : {})
        }
      : (onboardingSync ? { onboardingSync } : undefined);

    const done = result => {
      if (deferredRestore && !result.relaunching) {
        const latest = loadState();
        if (latest.pendingSwitch?.switchId === pending.switchId) {
          clearFailedSwitch(latest, pending, { resetAutoCooldown: !result.switchMayBeApplied });
        }
        const detail = result.relaunchError || result.relaunchReason;
        const msg = result.switchMayBeApplied
          ? '未能确认账号切换，请重新打开 Antigravity 检查当前账号'
          : '未能安全重启，未执行凭据切换。请检查重启设置后重试';
        throw new Error(detail ? msg + ' (' + detail + ')' : msg);
      }
      return finish(result);
    };
    const outcome = runRelaunch(triggerRelaunch, relaunchOpts, deferredRestore);
    return outcome && typeof outcome.then === 'function' ? outcome.then(done) : done(outcome);
  }

  function saveActive({ target, info }, async = false) {
    const opts = { expectedEmail: target.email, ...(info.hash ? { expectedHash: info.hash } : {}) };
    if (async && info.hash) {
      const slot = vaultRead?.items?.get(vault.targetFor(target.id));
      if (slot?.exists && !slot.unavailable && slot.hash === info.hash && identityOk(slot.email, target.email) &&
          (!info.refreshHash || normalizeRefreshHash(slot.refreshHash) === info.refreshHash)) return { ...slot, ok: true };
      if (typeof vault.saveActiveToAsync === 'function') return vault.saveActiveToAsync(target.id, opts);
    }
    return vault.saveActiveTo(target.id, opts);
  }

  function assertNoAsyncBackup() {
    if (asyncBackupInProgress) throw new Error('正在备份账号凭据，请稍候');
  }

  function runSyncSteps(steps) {
    assertNoAsyncBackup();
    const first = steps.next();
    return first.done ? first.value : steps.next(saveActive(first.value)).value;
  }

  function backupActive(...args) {
    return runSyncSteps(backupActiveSteps(...args));
  }

  function withVaultRead(read, fn) {
    const previous = vaultRead;
    vaultRead = read;
    try { return fn(); } finally { vaultRead = previous; }
  }

  async function runWithVaultRead(steps, chooseTargets, stale) {
    const cap = await (vault.probeAsync?.() ?? vaultCapability());
    const guard = state => JSON.stringify([state, state.pendingSwitch?.switchId ? readSwitchReceipt(state.pendingSwitch) : null]);
    const state = loadState();
    const before = guard(state);
    const read = { cap };
    if (cap.supported && typeof vault.inspectManyAsync === 'function' && typeof vault.targetFor === 'function') {
      read.items = await vault.inspectManyAsync(chooseTargets(state).map(id => vault.targetFor(id)).concat(ACTIVE_TARGET));
    }
    if (before !== guard(loadState())) return withVaultRead(read, stale);
    assertNoAsyncBackup();
    const first = withVaultRead(read, () => steps.next());
    if (first.done) return first.value;
    asyncBackupInProgress = true;
    try {
      const saved = await withVaultRead(read, () => saveActive(first.value, Boolean(read.items)));
      if (before !== guard(loadState())) return withVaultRead(read, stale);
      return withVaultRead(read, () => steps.next(saved).value);
    } finally {
      asyncBackupInProgress = false;
    }
  }

  const syncSteps = Symbol();
  const refreshSteps = Symbol();
  const store = {
    count() {
      return loadState().accounts.length;
    },

    async listAsync() {
      const cap = await (vault.probeAsync?.() ?? vaultCapability());
      return withVaultRead({ cap }, () => store.list());
    },

    syncActive(snapshot) {
      return runSyncSteps(store[syncSteps](snapshot));
    },

    syncActiveAsync(snapshot) {
      return runWithVaultRead(store[syncSteps](snapshot), state => state.accounts.filter(account =>
        account.id === state.activeId || account.id === state.pendingSwitch?.targetId || emailMatches(account.email, snapshot?.email) ||
        (account.hasCredential && !account.quarantined && (!account.credHash || !account.refreshHash))
      ).map(account => account.id), () => ({ ...store.list(), canRecordQuota: false, syncSkipped: true }));
    },

    refreshCredentials(opts) {
      return runSyncSteps(store[refreshSteps](opts));
    },

    refreshCredentialsAsync(opts) {
      return runWithVaultRead(store[refreshSteps](opts), state => state.accounts.map(account => account.id), () => {
        throw new Error('账号状态已更改，请重试凭据校验');
      });
    },

    list() {
      return snapshotResponse(loadState());
    },

    confirmedQuotaEmail() {
      return confirmedQuotaEmailValue;
    },

    canRecordQuota(email, { multiAccountEnabled = true } = {}) {
      if (!multiAccountEnabled) return true;
      const clean = normalizeEmail(email);
      return Boolean(clean && confirmedQuotaEmailValue && confirmedQuotaEmailValue === clean);
    },

    clearConfirmedQuota() {
      confirmedQuotaEmailValue = '';
    },

    *[syncSteps]({ email, name = '', avatarUrl = '', tier = null, groups = null, availableModels = null, lsAddress: overrideLs = '' } = {}) {
      confirmedQuotaEmailValue = '';
      const cleanEmail = String(email || '').trim();
      const state = loadState();
      const ts = now();
      const pending = state.pendingSwitch;
      let confirmingSwitch = false;
      let verifiedActiveInfo;
      if (pending?.switchId) {
        const receipt = readSwitchReceipt(pending);
        const applied = receipt?.appliedSwitchId === pending.switchId && receipt.state === 'launched' && receipt.ok === true;
        const fail = reason => {
          clearFailedSwitch(state, pending);
          return clone({
            ...snapshotResponse(state),
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            switchMismatch: { expectedEmail: pending.targetEmail, actualEmail: EMAIL_RE.test(cleanEmail) ? cleanEmail : '', restoreFailed: !applied, reason },
            credentialMismatch: { uiEmail: cleanEmail, targetEmail: pending.targetEmail, afterSwitch: true }
          });
        };
        const ignored = () => clone({ ...snapshotResponse(state), confirmedQuotaEmail: '', canRecordQuota: false, pendingSwitchIgnored: true, syncSkipped: true });
        const failed = switchFailureReason(pending, receipt, ts);
        if (failed) return fail(failed);
        if (applied && emailMatches(cleanEmail, pending.targetEmail)) {
          verifiedActiveInfo = readActiveInfo();
          confirmingSwitch = verifiedActiveInfo.exists && !verifiedActiveInfo.unavailable &&
            emailMatches(verifiedActiveInfo.email, pending.targetEmail);
        }
        if (!confirmingSwitch) {
          // Worker readiness, credential restore, and a new LS address do not prove Electron changed accounts.
          // Give auth state time to load after startup; a stale cache is not bad saved credentials.
          const restoredAt = Number.isFinite(receipt?.at) ? Math.min(ts, receipt.at) : pending.atMs;
          if (applied && ts - restoredAt >= DESKTOP_AUTH_SETTLE_MS && EMAIL_RE.test(cleanEmail) &&
              !emailMatches(cleanEmail, pending.targetEmail)) return fail('desktop-account-mismatch');
          if (applied && ts - restoredAt >= DESKTOP_AUTH_SETTLE_MS && verifiedActiveInfo?.exists &&
              !verifiedActiveInfo.unavailable) return fail('desktop-credential-mismatch');
          return ignored();
        }
      }
      if (!EMAIL_RE.test(cleanEmail)) {
        return clone({ ...snapshotResponse(state), confirmedQuotaEmail: '', canRecordQuota: false });
      }
      const cap = vaultCapability();

      // Legacy immediate restore still needs to ignore the old renderer while it exits.
      if (pending && !pending.switchId) {
        const expired = ts - pending.atMs >= PENDING_SWITCH_TTL_MS;
        const oldLs = pending.fromLsAddress;
        const liveLs = currentLsAddress(overrideLs);
        const newSession = Boolean(oldLs && liveLs && oldLs !== liveLs);
        if (emailMatches(cleanEmail, pending.targetEmail) || expired) {
          state.pendingSwitch = null;
        } else if (newSession) {
          state.pendingSwitch = null;
          const failedTarget = state.accounts.find(a => a.id === pending.targetId);
          if (failedTarget) {
            const saved = cap.supported ? readSavedInfo(failedTarget.id) : {};
            failedTarget.quarantined = true;
            failedTarget.hasCredential = false;
            failedTarget.invalidCredHash = saved.hash || failedTarget.credHash || failedTarget.invalidCredHash || '';
            failedTarget.invalidRefreshHash = saved.refreshHash || failedTarget.refreshHash || failedTarget.invalidRefreshHash || '';
          }
          state.activeId = state.accounts.find(a => emailMatches(a.email, cleanEmail))?.id || '';
          writeState(state);
          return clone({
            ...snapshotResponse(state), confirmedQuotaEmail: '', canRecordQuota: false,
            switchMismatch: { expectedEmail: pending.targetEmail, actualEmail: cleanEmail },
            credentialMismatch: { uiEmail: cleanEmail, targetEmail: pending.targetEmail, afterSwitch: true }
          });
        } else {
          return clone({ ...snapshotResponse(state), confirmedQuotaEmail: '', canRecordQuota: false, pendingSwitchIgnored: true, syncSkipped: true });
        }
      }

      // Guard against credential/UI drift (e.g. a stale in-process TokenSource overwrote the active keyring
      // with a previous account while the UI still displays the newer account): never clobber the displayed
      // account's vault slot or quota with another account's credential and usage.
      const activeInfo = cap.supported ? (verifiedActiveInfo || readActiveInfo()) : null;
      if (cap.supported) {
        const owner = state.accounts.find(a => normalizeEmail(a.email) === normalizeEmail(cleanEmail));
        if (strictIdentity && (!activeInfo.exists || !emailMatches(activeInfo.email, cleanEmail))) {
          return clone({
            ...snapshotResponse(state),
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            credentialMismatch: {
              uiEmail: cleanEmail,
              credentialEmail: activeInfo.email
            }
          });
        }
        if (owner?.quarantined || (owner && isInvalidatedSlot(owner, activeInfo))) {
          return clone({
            ...snapshotResponse(state),
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            credentialMismatch: {
              uiEmail: cleanEmail,
              credentialEmail: activeInfo.email
            }
          });
        }
        if (activeInfo.exists && activeInfo.refreshHash) {
          const prevActive = state.accounts.find(a => a.id === state.activeId);
          if (
            prevActive &&
            normalizeEmail(prevActive.email) !== normalizeEmail(cleanEmail) &&
            prevActive.hasCredential &&
            prevActive.refreshHash &&
            activeInfo.refreshHash === prevActive.refreshHash
          ) {
            const prevSaved = readSavedInfo(prevActive.id);
            if (!prevSaved.exists || identityOk(prevSaved.email, prevActive.email)) {
              return clone({
                ...snapshotResponse(state),
                confirmedQuotaEmail: '',
                canRecordQuota: false,
                credentialMismatch: {
                  uiEmail: cleanEmail,
                  credentialEmail: prevActive.email
                }
              });
            }
          }
          if (conflictingOwner(state, owner, activeInfo)) {
            return clone({
              ...snapshotResponse(state),
              confirmedQuotaEmail: '',
              canRecordQuota: false,
              credentialMismatch: {
                uiEmail: cleanEmail,
                credentialEmail: activeInfo.email
              }
            });
          }
        }
      }

      const preSnapshot = snapshotResponse(state);
      const cleanGroups = sanitizeGroups(groups);
      const cleanModels = Array.isArray(availableModels)
        ? [...new Set(availableModels.map(m => String(m || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 64)
        : null;
      let target = state.accounts.find(a => a.email.toLowerCase() === cleanEmail.toLowerCase());
      if (!target) {
        const appliedAlias = String(state.pendingAlias || '').trim().slice(0, 40);
        state.pendingAlias = '';
        target = {
          id: `acct-${randomUUID().slice(0, 8)}`,
          email: cleanEmail,
          name: String(name || '').trim() || cleanEmail.split('@')[0],
          alias: appliedAlias,
          avatarUrl: sanitizeAvatarUrl(avatarUrl),
          tier: tier ? { id: String(tier.id || ''), name: String(tier.name || '') } : { id: '', name: '' },
          groups: cleanGroups,
          ...(cleanModels && cleanModels.length ? { availableModels: cleanModels } : {}),
          disabled: false,
          hasCredential: false,
          credHash: '',
          refreshHash: '',
          invalidCredHash: '',
          invalidRefreshHash: '',
          quarantined: false,
          onboardingAccepted: false,
          isGcpTos: null,
          loginMethod: 'oauth',
          syncedAtMs: cleanGroups.length > 0 ? ts : null,
          lastUsedAtMs: ts
        };
        state.accounts.push(target);
      } else {
        if (typeof name === 'string' && name.trim()) target.name = name.trim();
        const cleanAvatar = sanitizeAvatarUrl(avatarUrl);
        if (cleanAvatar) target.avatarUrl = cleanAvatar;
        if (tier && (tier.id || tier.name)) target.tier = { id: String(tier.id || ''), name: String(tier.name || '') };
        if (cleanModels && cleanModels.length) target.availableModels = cleanModels;
        if (cleanGroups.length > 0) {
          target.groups = cleanGroups;
          target.syncedAtMs = ts;
        }
        target.lastUsedAtMs = ts;
        if (state.pendingAlias && state.activeId !== target.id) {
          target.alias = String(state.pendingAlias).trim().slice(0, 40);
          state.pendingAlias = '';
        }
      }
      const obState = readOnboardingState();
      if (obState && obState.email && obState.email === normalizeEmail(target.email)) {
        target.onboardingAccepted = true;
        if (typeof obState.isGcpTos === 'boolean') target.isGcpTos = obState.isGcpTos;
      } else if (cleanGroups.length > 0) {
        target.onboardingAccepted = true;
      }
      state.activeId = target.id;
      if (cap.supported) {
        const saved = yield* backupActiveSteps(state, target, activeInfo, false);
        if (saved?.mismatch || (strictIdentity && !saved?.ok)) {
          return clone({
            ...preSnapshot,
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            credentialMismatch: {
              uiEmail: cleanEmail,
              credentialEmail: normalizeEmail(saved?.actualEmail)
            }
          });
        }
        if (saved?.ok) {
          target.hasCredential = true;
          const savedHash = typeof saved.hash === 'string' ? saved.hash : '';
          const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || activeInfo?.refreshHash || '';
          if (savedHash) target.credHash = savedHash;
          if (savedRefreshHash) target.refreshHash = savedRefreshHash;
          if (savedHash || savedRefreshHash) {
            // Detect duplicate/clobbered vault slots on other accounts so we never silently switch into the same token.
            for (const other of state.accounts) {
              if (other.id === target.id || other.quarantined) continue;
              let otherHash = other.credHash;
              let otherRefreshHash = other.refreshHash;
              if (other.hasCredential && (!otherHash || (savedRefreshHash && !otherRefreshHash))) {
                const info = readSavedInfo(other.id);
                if (!info.exists || !identityOk(info.email, other.email) || isInvalidatedSlot(other, info)) {
                  other.hasCredential = false;
                  other.credHash = '';
                  other.refreshHash = '';
                  continue;
                }
                if (info.hash) {
                  otherHash = info.hash;
                  other.credHash = info.hash;
                }
                if (info.refreshHash) {
                  otherRefreshHash = info.refreshHash;
                  other.refreshHash = info.refreshHash;
                }
              }
              if (hashesCollide(otherHash, otherRefreshHash, savedHash, savedRefreshHash)) {
                other.hasCredential = false;
                other.credHash = '';
                other.refreshHash = '';
              }
            }
          }
        }
      }
      if (confirmingSwitch) state.pendingSwitch = null;
      writeState(state);
      confirmedQuotaEmailValue = normalizeEmail(target.email);
      return clone({
        ...snapshotResponse(state),
        confirmedQuotaEmail: confirmedQuotaEmailValue,
        canRecordQuota: Boolean(confirmedQuotaEmailValue),
        ...(pending?.manual && emailMatches(confirmedQuotaEmailValue, pending.targetEmail) ? { manualSwitchConfirmed: true } : {})
      });
    },

    prepareAdd({ pendingAlias = '' } = {}) {
      assertNoAsyncBackup();
      const state = loadState();
      const active = state.accounts.find(a => a.id === state.activeId);
      const ts = now();
      const cap = vaultCapability();
      const deferredRestore = restoresAfterExit(cap);
      const hasPendingSwitch = deferredRestore ? hasLiveDeferredSwitch(state, ts)
        : Boolean(state.pendingSwitch && ts - state.pendingSwitch.atMs < PENDING_SWITCH_TTL_MS);
      if (deferredRestore && hasPendingSwitch) {
        throw new Error('正在切换账号，请稍候');
      }
      state.pendingSwitch = null;
      if (!cap.supported) {
        throw new Error(cap.reason || '当前系统不支持凭据库操作，无法添加多账号');
      }
      const prevActiveInfo = readActiveInfo();
      let prevCredHash = prevActiveInfo.hash || '';
      let prevRefreshHash = prevActiveInfo.refreshHash || '';
      let backedUpId = '';
      if (active && !hasPendingSwitch) {
        const saved = backupActive(state, active, prevActiveInfo, false);
        if (saved?.mismatch) {
          // A conflicting label isn't evidence of ownership. Leave both backups alone to prevent chimera contamination.
        } else if (!saved?.ok || !vault.hasSaved(active.id)) {
          const detail = typeof saved?.error === 'string' && saved.error.trim() ? `（${saved.error.trim()}）` : '';
          throw new Error(`无法保存当前账号凭证${detail}，已取消添加操作以保护当前登录`);
        } else {
          active.hasCredential = true;
          if (typeof saved.hash === 'string' && saved.hash) {
            active.credHash = saved.hash;
            prevCredHash = saved.hash;
          }
          const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || prevActiveInfo.refreshHash;
          if (savedRefreshHash) {
            active.refreshHash = savedRefreshHash;
            prevRefreshHash = savedRefreshHash;
          }
          backedUpId = active.id;
        }
      }
      state.pendingAlias = String(pendingAlias || '').trim().slice(0, 40);
      writeState(state);
      return clone({
        ok: true,
        backedUpId,
        prevCredHash,
        prevRefreshHash,
        ...snapshotResponse(state)
      });
    },

    completeAdd({ email = '', prevEmail = '', prevCredHash = '', prevRefreshHash = '', triggerRelaunch = true } = {}) {
      assertNoAsyncBackup();
      confirmedQuotaEmailValue = '';
      const state = loadState();
      const cleanEmail = String(email || '').trim();
      const normEmail = normalizeEmail(cleanEmail);
      const normPrevEmail = normalizeEmail(prevEmail);
      const ts = now();
      const cap = vaultCapability();
      const deferredRestore = restoresAfterExit(cap);
      if (deferredRestore && hasLiveDeferredSwitch(state, ts)) throw new Error('正在切换账号，请稍候');
      const activeInfo = cap.supported ? readActiveInfo() : { exists: false, hash: '', email: '', refreshHash: '' };
      const uiUnchanged = Boolean(normPrevEmail && normEmail && normEmail === normPrevEmail);
      const keyringUnchanged = Boolean(prevCredHash && activeInfo.exists && activeInfo.hash && activeInfo.hash === prevCredHash);

      // Cancelled / no-op sign-in: neither UI email nor active keyring changed.
      if (uiUnchanged && keyringUnchanged) {
        if (state.pendingAlias) {
          state.pendingAlias = '';
          writeState(state);
        }
        const existing = state.accounts.find(a => normalizeEmail(a.email) === normEmail) || null;
        return clone({
          ok: true,
          relaunching: false,
          manualRestartRequired: false,
          ...(existing ? { account: publicAccount(existing) } : {}),
          ...snapshotResponse(state)
        });
      }

      const prevAcct = normPrevEmail ? state.accounts.find(a => normalizeEmail(a.email) === normPrevEmail) : null;
      const effectivePrevRefreshHash = normalizeRefreshHash(prevRefreshHash) || prevAcct?.refreshHash || '';

      // Detect chimera credentials where OAuth updated refresh_token while leaving stale id_token_email === prevEmail,
      // or where UI switched to a new email while the keyring still carries prevEmail's refresh_token.
      if (cap.supported && activeInfo.exists && normPrevEmail && normEmail && normEmail !== normPrevEmail) {
        if (activeInfo.email && emailMatches(activeInfo.email, normPrevEmail)) {
          const prevSlot = prevAcct ? readSavedInfo(prevAcct.id) : { exists: false, refreshHash: '' };
          if (
            activeInfo.refreshHash &&
            effectivePrevRefreshHash &&
            activeInfo.refreshHash !== effectivePrevRefreshHash &&
            (!prevSlot.refreshHash || activeInfo.refreshHash !== prevSlot.refreshHash)
          ) {
            throw new Error(`检测到混合登录凭据（系统凭据仍标记为 ${activeInfo.email}，但刷新令牌已变化），为防止凭据串号已中止保存，请重启 Antigravity 后重新登录 ${cleanEmail}`);
          }
        } else if (activeInfo.refreshHash && effectivePrevRefreshHash && activeInfo.refreshHash === effectivePrevRefreshHash) {
          throw new Error(`检测到系统凭据仍使用原账号刷新令牌，未获取到 ${cleanEmail} 的独立凭据，请重启 Antigravity 后重新登录该账号`);
        }
      }

      // Slow-Redux fallback: OAuth wrote a new account credential to the OS keyring before UI capabilities().email caught up.
      const keyringChanged = !prevCredHash || Boolean(activeInfo.hash && activeInfo.hash !== prevCredHash);
      const keyringAheadOfUi = Boolean(
        cap.supported && activeInfo.exists && activeInfo.email && keyringChanged
        && (!normEmail || uiUnchanged)
        && (!normPrevEmail || activeInfo.email !== normPrevEmail)
      );
      const effectiveEmail = keyringAheadOfUi ? activeInfo.email : normEmail;
      if (cap.supported && strictIdentity && (!activeInfo.exists || !emailMatches(activeInfo.email, effectiveEmail))) {
        throw new Error('无法确认新账号的系统凭据，已取消保存，请重新登录');
      }
      let target = effectiveEmail
        ? state.accounts.find(a => normalizeEmail(a.email) === effectiveEmail)
        : state.accounts.find(a => a.id === state.activeId);

      if (!target && effectiveEmail && EMAIL_RE.test(effectiveEmail) && cap.supported && activeInfo.exists && identityOk(activeInfo.email, effectiveEmail)) {
        const appliedAlias = String(state.pendingAlias || '').trim().slice(0, 40);
        state.pendingAlias = '';
        const displayEmail = keyringAheadOfUi ? activeInfo.email : cleanEmail;
        target = {
          id: `acct-${randomUUID().slice(0, 8)}`,
          email: displayEmail,
          name: displayEmail.split('@')[0],
          alias: appliedAlias,
          avatarUrl: '',
          tier: { id: '', name: '' },
          groups: [],
          disabled: false,
          hasCredential: false,
          credHash: '',
          refreshHash: '',
          invalidCredHash: '',
          invalidRefreshHash: '',
          quarantined: false,
          onboardingAccepted: false,
          isGcpTos: null,
          loginMethod: 'oauth',
          syncedAtMs: null,
          lastUsedAtMs: ts
        };
        state.accounts.push(target);
      } else if (target && keyringAheadOfUi && state.pendingAlias && state.activeId !== target.id) {
        target.alias = String(state.pendingAlias).trim().slice(0, 40);
        state.pendingAlias = '';
      }

      if (!target) {
        return clone({
          ok: true,
          relaunching: false,
          manualRestartRequired: false,
          ...snapshotResponse(state)
        });
      }

      let targetSaved = cap.supported ? readSavedInfo(target.id) : { exists: false, hash: '', email: '', refreshHash: '' };

      if (cap.supported) {
        if (strictIdentity && (!activeInfo.exists || !emailMatches(activeInfo.email, target.email))) {
          throw new Error(`系统凭据仍指向 ${activeInfo.email || '未知账号'}，未检测到 ${target.email} 的有效凭据，请先重启 Antigravity 后再重新登录该账号`);
        }
        if (activeInfo.refreshHash) {
          const existingOwner = state.accounts.find(a =>
            a.id !== target.id && a.hasCredential && !a.quarantined && a.refreshHash && a.refreshHash === activeInfo.refreshHash
          );
          if (existingOwner) {
            const ownerSlot = readSavedInfo(existingOwner.id);
            if (!ownerSlot.exists || identityOk(ownerSlot.email, existingOwner.email)) {
              throw new Error(`检测到系统凭据刷新令牌与账号 ${existingOwner.email} 重复，为防止凭据串号已中止保存，请重启 Antigravity 后重新登录 ${target.email}`);
            }
          }
        }
        if (conflictingOwner(state, target, activeInfo)) {
          throw new Error('凭据所属账号不一致，请重新登录');
        }
        if (target.quarantined || !targetSaved.exists || (activeInfo.hash && targetSaved.hash !== activeInfo.hash) || isInvalidatedSlot(target, targetSaved)) {
          // Only an independently reported UI email matching target.email can authorize quarantine recovery.
          const uiConfirmed = emailMatches(normEmail, target.email);
          const saved = backupActive(state, target, activeInfo, uiConfirmed);
          if (!saved?.ok) {
            throw new Error('无法确认或保存新账号凭据，请重新登录');
          }
          target.hasCredential = true;
          target.loginMethod = 'oauth';
          const savedHash = typeof saved.hash === 'string' ? saved.hash : '';
          const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || activeInfo.refreshHash;
          if (savedHash) target.credHash = savedHash;
          if (savedRefreshHash) target.refreshHash = savedRefreshHash;
          if (savedHash || savedRefreshHash) {
            for (const other of state.accounts) {
              if (!other.quarantined && other.id !== target.id && hashesCollide(other.credHash, other.refreshHash, savedHash, savedRefreshHash)) {
                other.hasCredential = false;
                other.credHash = '';
                other.refreshHash = '';
              }
            }
          }
          targetSaved = {
            exists: true,
            hash: target.credHash,
            email: normalizeEmail(saved.email || activeInfo.email),
            refreshHash: target.refreshHash
          };
        }
      }

      const currentHash = activeInfo.hash || targetSaved.hash || target.credHash || '';
      const targetEmail = normalizeEmail(target.email);
      const accountChanged = Boolean(normPrevEmail && targetEmail && normPrevEmail !== targetEmail);
      const tokenRotated = Boolean(normPrevEmail && prevCredHash && currentHash && prevCredHash !== currentHash);
      const needsRelaunch = accountChanged || tokenRotated;

      if (!needsRelaunch) {
        writeState(state);
        return clone({
          ok: true,
          relaunching: false,
          manualRestartRequired: false,
          account: publicAccount(target),
          ...snapshotResponse(state)
        });
      }

      // Antigravity's language_server retains prior account TokenSources after an in-place OAuth login;
      // relaunch cleanly with pendingSwitch protection so background token refreshes cannot overwrite the new account.
      target.lastUsedAtMs = ts;
      if (!deferredRestore) state.activeId = target.id;
      if (targetSaved.hash) target.credHash = targetSaved.hash;
      state.pendingSwitch = buildPendingSwitch(target, ts, deferredRestore);
      writeState(state);

      const shouldSyncOnboarding = Boolean(target.onboardingAccepted || target.syncedAtMs != null || (Array.isArray(target.groups) && target.groups.length > 0));
      const onboardingSync = shouldSyncOnboarding
        ? { email: target.email, isGcpTos: typeof target.isGcpTos === 'boolean' ? target.isGcpTos : null }
        : null;
      const finish = ({ relaunching, manualRestartRequired, relaunchReason, relaunchError, manualCommand }) => clone({
        ok: true,
        accountChanged: true,
        relaunching,
        manualRestartRequired,
        ...(manualRestartRequired ? { relaunchReason, manualCommand } : {}),
        ...(relaunchError ? { relaunchError } : {}),
        account: publicAccount(target),
        ...snapshotResponse(state)
      });
      return scheduleDeferredOrImmediateRelaunch(state, target, triggerRelaunch, onboardingSync, deferredRestore, finish);
    },

    switchAccount(accountId, { auto = false, triggerRelaunch = true } = {}) {
      assertNoAsyncBackup();
      const state = loadState();
      const target = state.accounts.find(a => a.id === accountId);
      if (!target) throw new Error('账号不存在');
      const cap = vaultCapability();
      const deferredRestore = restoresAfterExit(cap);
      if (target.id === state.activeId && !state.pendingSwitch) {
        const verifyIdentity = deferredRestore || (cap.supported && strictIdentity);
        const activeInfo = cap.supported ? readActiveInfo() : null;
        const activeStale = Boolean(
          activeInfo && (
            !activeInfo.exists ||
            isInvalidatedSlot(target, activeInfo) ||
            (target.refreshHash && activeInfo.refreshHash && target.refreshHash !== activeInfo.refreshHash) ||
            (target.credHash && activeInfo.hash && target.credHash !== activeInfo.hash)
          )
        );
        if (!activeStale && (!verifyIdentity || (emailMatches(confirmedQuotaEmailValue, target.email) &&
            emailMatches(activeInfo.email, target.email)))) {
          return clone({ ok: true, unchanged: true, account: publicAccount(target), ...snapshotResponse(state) });
        }
      }
      confirmedQuotaEmailValue = '';
      const ts = now();
      if (target.disabled) {
        throw new Error('该账号已禁用，请先启用后再切换');
      }
      if (!cap.supported) throw new Error(cap.reason || '当前系统不支持凭据切换');
      const current = state.accounts.find(a => a.id === state.activeId);
      const hasLivePendingSwitch = deferredRestore ? hasLiveDeferredSwitch(state, ts)
        : Boolean(state.pendingSwitch && ts - state.pendingSwitch.atMs < PENDING_SWITCH_TTL_MS);
      if (deferredRestore && hasLivePendingSwitch) {
        throw new Error('正在切换账号，请稍候');
      }
      if (auto && state.lastAutoSwitchAtMs && ts - state.lastAutoSwitchAtMs < AUTO_SWITCH_COOLDOWN_MS) {
        throw new Error('自动切换冷却中');
      }
      if (target.quarantined) {
        throw new Error('已隔离该账号的本地凭据，请点击“添加账号”重新登录该账号');
      }
      if (current && current.id !== target.id && !hasLivePendingSwitch) {
        const backup = backupActive(state, current, readActiveInfo(), false);
        if (backup?.ok) {
          current.hasCredential = true;
          if (typeof backup.hash === 'string' && backup.hash) current.credHash = backup.hash;
          const backupRefreshHash = normalizeRefreshHash(backup.refreshHash);
          if (backupRefreshHash) current.refreshHash = backupRefreshHash;
        }
        // On mismatch, do NOT auto-backup into another account's slot (prevents chimera contamination).
      }
      const targetInfo = readSavedInfo(target.id);
      if (!targetInfo.exists) {
        target.hasCredential = false;
        target.credHash = '';
        target.refreshHash = '';
        writeState(state);
        throw new Error('该账号尚未保存有效凭证，请点击“添加账号”重新登录该账号');
      }
      if (isInvalidatedSlot(target, targetInfo)) {
        target.hasCredential = false;
        target.credHash = '';
        target.refreshHash = '';
        writeState(state);
        throw new Error('该账号的本地凭据已失效或曾导致串号，请点击“添加账号”重新登录该账号');
      }
      if (!identityOk(targetInfo.email, target.email) || conflictingOwner(state, target, targetInfo)) {
        target.hasCredential = false;
        target.credHash = '';
        target.refreshHash = '';
        writeState(state);
        throw new Error(`该账号的本地凭据属于 ${targetInfo.email || '未知账号'}，与当前账号不一致，请点击“添加账号”重新登录该账号`);
      }
      if (current && current.id !== target.id && hashesCollide(current.credHash, current.refreshHash, targetInfo.hash, targetInfo.refreshHash)) {
        target.hasCredential = false;
        target.credHash = '';
        target.refreshHash = '';
        writeState(state);
        throw new Error('该账号的本地凭据与当前账号重复，请点击“添加账号”重新登录该账号');
      }
      const collidingOther = state.accounts.find(a =>
        a.id !== target.id &&
        a.id !== current?.id &&
        a.hasCredential &&
        !a.quarantined &&
        hashesCollide(a.credHash, a.refreshHash, targetInfo.hash, targetInfo.refreshHash)
      );
      if (collidingOther) {
        target.hasCredential = false;
        target.credHash = '';
        target.refreshHash = '';
        writeState(state);
        throw new Error(`该账号的本地凭据与账号 ${collidingOther.email} 重复，请点击“添加账号”重新登录该账号`);
      }

      // On native Windows and macOS, old language servers may rewrite the active credential until they exit.
      // Never fall back to live restoreInPlace() while Antigravity/LS are still running.
      if (deferredRestore) {
        if (!/^[0-9a-f]{12}$/i.test(targetInfo.hash)) {
          throw new Error('无法校验目标账号凭据指纹，请重新登录该账号');
        }
        target.hasCredential = true;
        target.credHash = targetInfo.hash;
        if (targetInfo.refreshHash) target.refreshHash = targetInfo.refreshHash;
      } else {
        const restored = vault.restoreToActive(target.id, {
          expectedEmail: target.email,
          ...(targetInfo.hash ? { expectedHash: targetInfo.hash } : {})
        });
        if (!restored?.ok) {
          if (restored?.mismatch) {
            target.hasCredential = false;
            target.credHash = '';
            target.refreshHash = '';
            writeState(state);
            throw new Error(`该账号的本地凭据属于 ${restored.actualEmail || '其他账号'}，与当前账号不一致，请点击“添加账号”重新登录该账号`);
          }
          throw new Error(restored?.error || '写入目标账号凭证失败，请重试');
        }
        target.hasCredential = true;
        if (typeof restored.hash === 'string' && restored.hash) target.credHash = restored.hash;
        const restoredRefreshHash = normalizeRefreshHash(restored.refreshHash) || targetInfo.refreshHash;
        if (restoredRefreshHash) target.refreshHash = restoredRefreshHash;
      }

      target.lastUsedAtMs = ts;
      // Keep state.activeId on the current account until the relaunched session confirms.
      if (!deferredRestore) state.activeId = target.id;
      state.pendingSwitch = buildPendingSwitch(target, ts, deferredRestore);
      if (auto) state.lastAutoSwitchAtMs = ts;
      else state.pendingSwitch.manual = true;
      writeState(state);

      const shouldSyncOnboarding = Boolean(target.onboardingAccepted || target.syncedAtMs != null || (Array.isArray(target.groups) && target.groups.length > 0));
      const onboardingSync = shouldSyncOnboarding
        ? { email: target.email, isGcpTos: typeof target.isGcpTos === 'boolean' ? target.isGcpTos : null }
        : null;
      const finish = ({ relaunching, manualRestartRequired, relaunchReason, relaunchError, manualCommand }) => clone({
        ok: true,
        relaunching,
        manualRestartRequired,
        ...(manualRestartRequired ? { relaunchReason, manualCommand } : {}),
        ...(relaunchError ? { relaunchError } : {}),
        account: publicAccount(target),
        ...snapshotResponse(state)
      });
      return scheduleDeferredOrImmediateRelaunch(state, target, triggerRelaunch, onboardingSync, deferredRestore, finish);
    },

    async importRefreshToken({
      credentialInput = '',
      refreshToken = '',
      email = '',
      alias = '',
      switchNow = false,
      triggerRelaunch = true
    } = {}) {
      assertNoAsyncBackup();
      const rawInput = (typeof credentialInput === 'string' && credentialInput.trim())
        ? credentialInput
        : (typeof refreshToken === 'string' ? refreshToken : '');
      const parsed = parseRefreshTokenInput(rawInput);

      const userEmailRaw = String(email || '').trim();
      const userEmailNorm = userEmailRaw ? normalizeEmail(userEmailRaw) : '';
      if (userEmailRaw && !EMAIL_RE.test(userEmailRaw)) {
        throw new Error('请填写该 Refresh Token 对应的有效邮箱地址');
      }
      if (userEmailNorm && parsed.email && userEmailNorm !== parsed.email) {
        throw new Error(`填写的邮箱（${userEmailRaw}）与凭据内邮箱（${parsed.email}）不一致，请核对后重试`);
      }

      const ts = now();
      const parsedExpiryMs = parsed.expiry ? Date.parse(parsed.expiry) : NaN;
      const isRealAccessToken = Boolean(
        parsed.accessToken &&
        !parsed.accessToken.startsWith(PLACEHOLDER_AT_PREFIX) &&
        (!Number.isFinite(parsedExpiryMs) || parsedExpiryMs > ts + 60_000)
      );
      const hasValidFutureRealAt = Boolean(
        parsed.accessToken &&
        !parsed.accessToken.startsWith(PLACEHOLDER_AT_PREFIX) &&
        Number.isFinite(parsedExpiryMs) &&
        parsedExpiryMs > ts + 60_000
      );

      let probedEmail = '';
      let probedScopes = null;
      const needsProbe = (!userEmailNorm && !parsed.email) || !parsed.grantedScopes;
      const fetcher = tokenInfoFetcher !== undefined
        ? tokenInfoFetcher
        : (parsed.accessToken.startsWith('ya29.') && parsed.accessToken.length >= 40 ? defaultGoogleTokenInfoFetcher : null);
      if (needsProbe && isRealAccessToken && typeof fetcher === 'function') {
        try {
          const probeRes = await fetcher(parsed.accessToken);
          if (probeRes && typeof probeRes === 'object') {
            if (typeof probeRes.email === 'string' && EMAIL_RE.test(probeRes.email.trim())) {
              probedEmail = normalizeEmail(probeRes.email);
            }
            probedScopes = normalizeScopeList(probeRes.scopes || probeRes.scope);
          }
        } catch {}
      }

      const finalEmail = userEmailNorm || parsed.email || probedEmail;
      if (!finalEmail || !EMAIL_RE.test(finalEmail)) {
        throw new Error('请填写该 Refresh Token 对应的有效邮箱地址');
      }

      const effectiveScopes = parsed.grantedScopes || probedScopes || null;
      const missingAiCodeScope = parseMissingAiCodeScope(effectiveScopes);
      const scopeChecked = missingAiCodeScope !== null;

      const cap = vaultCapability();
      if (!cap.supported) {
        throw new Error(cap.reason || '当前系统不支持凭据库操作，无法导入账号凭据');
      }
      if (typeof vault.writeSavedEnvelope !== 'function') {
        throw new Error('当前凭据库后端不支持直接写入凭据槽位');
      }

      const state = loadState();
      const deferredRestore = restoresAfterExit(cap);
      if (deferredRestore && hasLiveDeferredSwitch(state, ts)) {
        throw new Error('正在切换账号，请稍候');
      }

      const incomingRefreshHash = hashRefreshTokenSecret(parsed.refreshToken);
      for (const other of state.accounts) {
        if (emailMatches(other.email, finalEmail) || !other.hasCredential || other.quarantined) continue;
        let otherRefresh = other.refreshHash;
        if (!otherRefresh) {
          const saved = readSavedInfo(other.id);
          if (saved.exists && identityOk(saved.email, other.email) && saved.refreshHash) {
            otherRefresh = saved.refreshHash;
          }
        }
        if (otherRefresh && otherRefresh === incomingRefreshHash) {
          const otherSlot = readSavedInfo(other.id);
          if (!otherSlot.exists || (identityOk(otherSlot.email, other.email) && (!otherSlot.refreshHash || otherSlot.refreshHash === incomingRefreshHash))) {
            throw new Error(`该 Refresh Token 已绑定到账号 ${other.email}，请勿重复导入到不同邮箱`);
          }
        }
      }

      const existing = state.accounts.find(a => emailMatches(a.email, finalEmail)) || null;
      const targetId = existing ? existing.id : `acct-${randomUUID().slice(0, 8)}`;

      // 核心防登出保障：token.access_token 绝不可为空字符串，缺失或过期时写入非空占位符与历史过期时间，触发静默 RT 刷新
      const envelopeObj = {
        token: {
          access_token: hasValidFutureRealAt ? parsed.accessToken : `${PLACEHOLDER_AT_PREFIX}${targetId}`,
          token_type: 'Bearer',
          refresh_token: parsed.refreshToken,
          expiry: hasValidFutureRealAt ? new Date(parsedExpiryMs).toISOString() : EXPIRED_PLACEHOLDER_ISO,
          expires_in: 3599
        },
        auth_method: 'consumer',
        id_token_email: finalEmail
      };

      const written = vault.writeSavedEnvelope(targetId, JSON.stringify(envelopeObj), { expectedEmail: finalEmail });
      if (!written?.ok) {
        throw new Error(written?.error || '写入凭据保险库失败');
      }

      const cleanAlias = String(alias || parsed.alias || '').trim().slice(0, 40);
      const savedHash = typeof written.hash === 'string' ? written.hash : '';
      const savedRefreshHash = normalizeRefreshHash(written.refreshHash) || incomingRefreshHash;
      let activeNeedsRelaunch = false;
      let target;

      if (existing) {
        target = existing;
        target.hasCredential = true;
        target.credHash = savedHash;
        target.refreshHash = savedRefreshHash;
        target.quarantined = false;
        target.invalidCredHash = '';
        target.invalidRefreshHash = '';
        target.onboardingAccepted = true;
        target.loginMethod = 'rt';
        if (typeof target.isGcpTos !== 'boolean') target.isGcpTos = false;
        if (cleanAlias) target.alias = cleanAlias;
        if (!target.name && parsed.name) target.name = parsed.name;
        if (missingAiCodeScope !== null) target.missingAiCodeScope = missingAiCodeScope;
        target.lastUsedAtMs = ts;

        if (target.id === state.activeId) {
          const activeInfo = readActiveInfo();
          const activeDiffers = Boolean(
            !activeInfo.exists ||
            (activeInfo.hash && savedHash && activeInfo.hash !== savedHash) ||
            (activeInfo.refreshHash && savedRefreshHash && activeInfo.refreshHash !== savedRefreshHash)
          );
          if (activeDiffers) {
            confirmedQuotaEmailValue = '';
            if (!switchNow) {
              if (activeInfo.hash && activeInfo.hash !== savedHash) target.invalidCredHash = activeInfo.hash;
              if (activeInfo.refreshHash && activeInfo.refreshHash !== savedRefreshHash) target.invalidRefreshHash = activeInfo.refreshHash;
              activeNeedsRelaunch = true;
            }
          }
        }
      } else {
        target = {
          id: targetId,
          email: finalEmail,
          name: parsed.name || finalEmail.split('@')[0],
          alias: cleanAlias,
          avatarUrl: '',
          tier: { id: '', name: '' },
          groups: [],
          disabled: false,
          hasCredential: true,
          credHash: savedHash,
          refreshHash: savedRefreshHash,
          invalidCredHash: '',
          invalidRefreshHash: '',
          quarantined: false,
          onboardingAccepted: true,
          isGcpTos: false,
          loginMethod: 'rt',
          ...(missingAiCodeScope !== null ? { missingAiCodeScope } : {}),
          syncedAtMs: null,
          lastUsedAtMs: ts
        };
        state.accounts.push(target);
      }

      writeState(state);

      if (switchNow === true) {
        const switchRes = await store.switchAccount(target.id, { triggerRelaunch });
        return clone({
          ...switchRes,
          ok: true,
          created: !existing,
          updated: Boolean(existing),
          switched: true,
          relaunching: Boolean(switchRes?.relaunching),
          manualRestartRequired: Boolean(switchRes?.manualRestartRequired),
          activeNeedsRelaunch: false,
          scopeChecked,
          missingAiCodeScope
        });
      }

      return clone({
        ok: true,
        created: !existing,
        updated: Boolean(existing),
        switched: false,
        relaunching: false,
        manualRestartRequired: false,
        activeNeedsRelaunch,
        scopeChecked,
        missingAiCodeScope,
        account: publicAccount(target),
        ...snapshotResponse(state)
      });
    },

    renameAccount(accountId, alias = '') {
      const state = loadState();
      const target = state.accounts.find(a => a.id === accountId);
      if (!target) throw new Error('账号不存在');
      target.alias = String(alias || '').trim().slice(0, 40);
      writeState(state);
      return clone({
        ok: true,
        account: publicAccount(target),
        ...snapshotResponse(state)
      });
    },

    setDisabled(accountId, disabled) {
      const state = loadState();
      const target = state.accounts.find(a => a.id === accountId);
      if (!target) throw new Error('账号不存在');
      target.disabled = Boolean(disabled);
      writeState(state);
      return clone({
        ok: true,
        account: publicAccount(target),
        ...snapshotResponse(state)
      });
    },

    reorderAccounts(orderedIds = []) {
      if (!Array.isArray(orderedIds)) throw new Error('排序参数无效');
      const state = loadState();
      const byId = new Map(state.accounts.map(a => [a.id, a]));
      const next = [];
      const seen = new Set();
      for (const id of orderedIds) {
        if (typeof id === 'string' && byId.has(id) && !seen.has(id)) {
          seen.add(id);
          next.push(byId.get(id));
        }
      }
      for (const acct of state.accounts) {
        if (!seen.has(acct.id)) next.push(acct);
      }
      state.accounts = next;
      writeState(state);
      return clone({
        ok: true,
        ...snapshotResponse(state)
      });
    },

    removeAccount(accountId) {
      assertNoAsyncBackup();
      const state = loadState();
      const index = state.accounts.findIndex(a => a.id === accountId);
      if (index < 0) throw new Error('账号不存在');
      if (state.accounts[index].id === state.activeId) {
        throw new Error('请先切换到其他账号后再移除');
      }
      try { vault?.removeSaved?.(accountId); } catch {}
      state.accounts.splice(index, 1);
      writeState(state);
      return clone({
        ok: true,
        ...snapshotResponse(state)
      });
    },

    *[refreshSteps]({ accountId = '' } = {}) {
      const state = loadState();
      const cap = vaultCapability();
      if (!cap.supported) throw new Error(cap.reason || '当前系统不支持凭据库校验');
      const ts = now();
      const hasLivePendingSwitch = Boolean(state.pendingSwitch && ts - state.pendingSwitch.atMs < PENDING_SWITCH_TTL_MS);
      const active = state.accounts.find(a => a.id === state.activeId);

      // Refresh active account's backup first when not mid-switch.
      if (active && !hasLivePendingSwitch && (!accountId || accountId === active.id)) {
        const saved = yield* backupActiveSteps(state, active, readActiveInfo(), false);
        if (saved?.ok) {
          active.hasCredential = true;
          if (typeof saved.hash === 'string' && saved.hash) active.credHash = saved.hash;
          const savedRefreshHash = normalizeRefreshHash(saved.refreshHash);
          if (savedRefreshHash) active.refreshHash = savedRefreshHash;
        } else {
          const info = readSavedInfo(active.id);
          const ownerOk = !active.quarantined && info.exists && identityOk(info.email, active.email) && !isInvalidatedSlot(active, info) && !conflictingOwner(state, active, info);
          active.hasCredential = ownerOk;
          if (!active.quarantined) {
            active.credHash = ownerOk ? (info.hash || '') : '';
            active.refreshHash = ownerOk ? (info.refreshHash || '') : '';
          }
        }
      }

      const targets = accountId
        ? state.accounts.filter(a => a.id === accountId)
        : state.accounts;
      if (accountId && targets.length === 0) throw new Error('账号不存在');

      const seenHashes = new Map();
      const seenRefreshHashes = new Map();
      if (active?.hasCredential && !active.quarantined) {
        if (active.credHash) seenHashes.set(active.credHash, active.id);
        if (active.refreshHash) seenRefreshHashes.set(active.refreshHash, active.id);
      }
      if (accountId) {
        for (const other of state.accounts) {
          if (other.id === accountId || other.id === active?.id || !other.hasCredential || other.quarantined) continue;
          if (other.credHash && !seenHashes.has(other.credHash)) seenHashes.set(other.credHash, other.id);
          if (other.refreshHash && !seenRefreshHashes.has(other.refreshHash)) seenRefreshHashes.set(other.refreshHash, other.id);
        }
      }

      let valid = 0, invalid = 0;
      for (const acct of targets) {
        if (acct.id === active?.id) {
          if (acct.hasCredential && !acct.quarantined) valid++; else invalid++;
          continue;
        }
        const info = readSavedInfo(acct.id);
        if (acct.quarantined || !info.exists || !identityOk(info.email, acct.email) || isInvalidatedSlot(acct, info) || conflictingOwner(state, acct, info)) {
          acct.hasCredential = false;
          if (!acct.quarantined) {
            acct.credHash = '';
            acct.refreshHash = '';
          }
          invalid++;
          continue;
        }
        if (
          (info.hash && seenHashes.has(info.hash) && seenHashes.get(info.hash) !== acct.id) ||
          (info.refreshHash && seenRefreshHashes.has(info.refreshHash) && seenRefreshHashes.get(info.refreshHash) !== acct.id)
        ) {
          acct.hasCredential = false;
          acct.credHash = '';
          acct.refreshHash = '';
          invalid++;
          continue;
        }
        acct.hasCredential = true;
        if (info.hash) {
          acct.credHash = info.hash;
          seenHashes.set(info.hash, acct.id);
        }
        if (info.refreshHash) {
          acct.refreshHash = info.refreshHash;
          seenRefreshHashes.set(info.refreshHash, acct.id);
        }
        valid++;
      }
      writeState(state);
      return clone({
        ok: true,
        checked: targets.length,
        valid,
        invalid,
        ...(accountId ? { account: publicAccount(targets[0]) } : {}),
        ...snapshotResponse(state)
      });
    },

    refreshLocalQuotas({ accountId = '' } = {}) {
      const state = loadState();
      const ts = now();
      const targets = accountId
        ? state.accounts.filter(a => a.id === accountId)
        : state.accounts;
      if (accountId && targets.length === 0) throw new Error('账号不存在');
      let updatedBuckets = 0;
      for (const acct of targets) {
        if (acct.id === state.activeId) continue;
        for (const group of acct.groups || []) {
          for (const bucket of group.buckets || []) {
            const snapshotAfterReset = Number.isFinite(acct.syncedAtMs) && Number.isFinite(bucket.resetTimeMs) && acct.syncedAtMs >= bucket.resetTimeMs;
            if (Number.isFinite(bucket.resetTimeMs) && !snapshotAfterReset && ts >= bucket.resetTimeMs && bucket.remainingFraction != null && bucket.remainingFraction < 1) {
              bucket.remainingFraction = 1;
              updatedBuckets++;
            }
          }
        }
      }
      writeState(state);
      return clone({
        ok: true,
        updatedBuckets,
        ...snapshotResponse(state)
      });
    },

    pickAutoSwitch(depletedGroupKey = '', { activeModel = '', autoSwitchQuotaGroup = 'any' } = {}) {
      const state = loadState();
      const ts = now();
      const elapsed = ts - (state.lastAutoSwitchAtMs || 0);
      const cooldownRemainingMs = elapsed < AUTO_SWITCH_COOLDOWN_MS ? AUTO_SWITCH_COOLDOWN_MS - elapsed : 0;
      const ranked = rankAutoSwitchCandidates(state.accounts, state.activeId, depletedGroupKey, ts, 0.05, { activeModel, autoSwitchQuotaGroup });
      const candidates = ranked.map(item => publicAccount(item.acct));
      const candidate = candidates[0] || null;
      return clone({ candidate, candidates, cooldownRemainingMs });
    }
  };
  return store;
}
