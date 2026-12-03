import { homedir, hostname } from 'node:os';
import { resolve } from 'node:path';
import { createCredentialVault } from './credential-vault.mjs';
import {
  decryptBinaryArchive,
  DEFAULT_PBKDF2_ITERATIONS,
  encryptBinaryArchive,
  inspectEncryptedBinaryArchive,
  isEncryptedBinaryArchive
} from './webdav-crypto.mjs';
import {
  createWebdavClient,
  formatWebdavError,
  isBackupFileName,
  normalizeRemoteDir,
  normalizeWebdavBaseUrl
} from './webdav-client.mjs';
import {
  buildWebdavSnapshot,
  computeSnapshotDiff,
  computeSnapshotFingerprint,
  decodeSnapshotGzip,
  encodeSnapshotGzip,
  readRawAccountsState,
  summarizeSnapshot
} from './webdav-snapshot.mjs';
import { applyWebdavSnapshotRestore } from './webdav-restore.mjs';
import { readAccountCredentialsAsync, removeAccountCredentialsAsync, writeAccountCredentialsAsync } from './webdav-oauth-async.mjs';
import {
  createWebdavKeyring,
  WEBDAV_BUNDLE_SCOPE,
  WEBDAV_MASTER_PWD_SCOPE,
  WEBDAV_ORIGIN_HASH_SCOPE,
  WEBDAV_PASSWORD_SCOPE
} from './webdav-keyring.mjs';
import {
  createWebdavStateStore,
  detectNewerRemoteBackup,
  REMOTE_NEWER_CLOCK_TOLERANCE_MS,
  safeOriginOf
} from './webdav-state.mjs';
import { createWebdavMasterVault } from './webdav-master-vault.mjs';

export {
  detectNewerRemoteBackup,
  REMOTE_NEWER_CLOCK_TOLERANCE_MS,
  WEBDAV_BUNDLE_SCOPE,
  WEBDAV_MASTER_PWD_SCOPE,
  WEBDAV_ORIGIN_HASH_SCOPE,
  WEBDAV_PASSWORD_SCOPE
};

export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUTO_BACKUP_POLL_INTERVAL_MS = 60 * 60 * 1000;
export const STARTUP_CHECK_DELAY_MS = 8_000;
const STAGED_RESTORE_TTL_MS = 10 * 60 * 1000;

export function createWebdavSyncCoordinator({
  dataDir,
  settingsStore,
  aiProvidersStore = null,
  credentialVault = null,
  oauthVault = null,
  useCustomKeyring = false,
  pluginVersion = '',
  fetcher = null,
  client: providedClient = null,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  now = () => Date.now(),
  pbkdf2Iterations = DEFAULT_PBKDF2_ITERATIONS,
  startupDelayMs = STARTUP_CHECK_DELAY_MS,
  startupRetryDelayMs = 15_000,
  autoUnlockRetryDelaysMs = [5_000, 15_000, 30_000],
  autoBackupPollMs = AUTO_BACKUP_POLL_INTERVAL_MS,
  onAfterRestore = null,
  onStatusChanged = null
}) {
  const resolvedDataDir = resolve(dataDir);
  const customKeyring = Boolean(useCustomKeyring && credentialVault && typeof credentialVault.readSecret === 'function');
  let lazyOAuthVault = oauthVault || credentialVault;
  const getOAuthVault = () => {
    if (!lazyOAuthVault) lazyOAuthVault = createCredentialVault({ platform, env, home });
    return lazyOAuthVault;
  };
  let lazyClient = providedClient;
  const getClient = () => {
    if (!lazyClient) lazyClient = createWebdavClient({ fetcher, home, env });
    return lazyClient;
  };

  const keyring = createWebdavKeyring({
    dataDir: resolvedDataDir,
    credentialVault: customKeyring ? credentialVault : null,
    useCustomVault: customKeyring,
    platform,
    env
  });
  const stateStore = createWebdavStateStore({ dataDir: resolvedDataDir, keyring });

  let busyOp = '';
  let activeAbort = null;
  let remoteBackupNotice = null;
  let stagedRestore = null;
  let startupTimer = null;
  let startupRetryTimer = null;
  let startupRetries = 0;
  let autoTimer = null;
  let autoUnlockRetryTimer = null;
  let autoUnlockFailures = 0;
  let startupChecked = false;
  let stopped = false;
  let autoUnlockPromise = null;

  let masterVault = null;

  function notifyStatusChanged() {
    if (stopped || typeof onStatusChanged !== 'function') return;
    try {
      onStatusChanged(buildStatusSnapshot());
    } catch {}
  }

  function clearAutoUnlockRetry() {
    if (autoUnlockRetryTimer) {
      clearTimeout(autoUnlockRetryTimer);
      autoUnlockRetryTimer = null;
    }
  }

  function clearStartupRetry() {
    if (startupRetryTimer) {
      clearTimeout(startupRetryTimer);
      startupRetryTimer = null;
    }
  }

  function buildStatusSnapshot() {
    const cur = settingsStore.get();
    const state = stateStore.loadState();
    const krInfo = keyring.info();
    const urlStr = cur.webdavUrl || '';
    const isPlainHttp = Boolean(urlStr && /^http:\/\//i.test(urlStr.trim()));
    const pwdMeta = cur.webdavEnabled && urlStr
      ? stateStore.peekBoundWebdavPassword(urlStr, state)
      : { exists: false, mismatch: false };

    return {
      enabled: Boolean(cur.webdavEnabled),
      autoSync: Boolean(cur.webdavAutoSync),
      url: urlStr,
      username: cur.webdavUsername || '',
      remoteDir: cur.webdavRemoteDir || 'AgyPowertoolsBackups',
      retentionDays: Number.isInteger(cur.webdavRetentionDays) ? cur.webdavRetentionDays : 30,
      isPlainHttp,
      hasPassword: Boolean(pwdMeta.exists),
      passwordOriginMismatch: Boolean(pwdMeta.mismatch),
      keyring: {
        supported: Boolean(krInfo.supported),
        available: Boolean(krInfo.available),
        backend: krInfo.backend || 'unsupported',
        warming: Boolean(krInfo.warming),
        hasPersistedFile: Boolean(keyring.hasPersistedFile?.()),
        lastError: krInfo.lastError || ''
      },
      scope: {
        settings: cur.webdavSyncSettings !== false,
        customCss: cur.webdavSyncCustomCss !== false,
        customI18n: cur.webdavSyncCustomI18n !== false,
        accountsMeta: cur.webdavSyncAccountsMeta !== false,
        accountsCredentials: Boolean(state.masterPassword.enabled && cur.webdavSyncAccountCredentials),
        aiProviders: Boolean(state.masterPassword.enabled && cur.webdavSyncAiProviders)
      },
      lastSyncAt: state.lastSyncAt,
      lastSyncStatus: state.lastSyncStatus,
      lastSyncError: state.lastSyncError,
      lastUploadFileName: state.lastUploadFileName,
      lastAutoSkipAt: state.lastAutoSkipAt,
      lastRestoreAt: state.lastRestoreAt,
      lastRestoreFileName: state.lastRestoreFileName,
      remoteBackupNotice,
      busyOp,
      masterPassword: {
        enabled: Boolean(state.masterPassword.enabled),
        unlocked: Boolean(state.masterPassword.enabled && masterVault?.isUnlocked()),
        autoUnlocking: Boolean(autoUnlockPromise && state.masterPassword.enabled && !masterVault?.isUnlocked()),
        rememberInKeyring: Boolean(state.masterPassword.enabled && state.masterPassword.rememberInKeyring),
        passwordHint: state.masterPassword.enabled ? state.masterPassword.passwordHint : '',
        recoveryKeyCreatedAt: state.masterPassword.enabled ? state.masterPassword.recoveryKeyCreatedAt : 0
      }
    };
  }

  masterVault = createWebdavMasterVault({
    stateStore,
    settingsStore,
    keyring,
    now,
    pbkdf2Iterations,
    buildStatusSnapshot
  });

  function warmKeyringIfActive({ prepareForWrite = false } = {}) {
    if (stopped) return;
    const cur = settingsStore.get();
    if (cur.enabled === false) return;
    const state = stateStore.loadState();
    const hasFile = Boolean(keyring.hasPersistedFile?.());
    const needsMasterUnlock = Boolean(
      state.masterPassword.enabled &&
      state.masterPassword.rememberInKeyring &&
      !masterVault.isUnlocked() &&
      !masterVault.isManuallyLocked?.()
    );
    const needsWebdavPwd = Boolean(cur.webdavEnabled && state.hasSavedPassword);
    if (hasFile && (needsMasterUnlock || needsWebdavPwd)) {
      if (needsMasterUnlock && !autoUnlockPromise) {
        clearAutoUnlockRetry();
        autoUnlockPromise = (async () => {
          let unlockedNow = false;
          try {
            const res = await keyring.ensureLoaded();
            if (stopped) return;
            if (res?.ok && res.bundle?.masterPassword) {
              const latest = stateStore.loadState();
              if (latest.masterPassword.enabled && latest.masterPassword.rememberInKeyring && !masterVault.isUnlocked() && !masterVault.isManuallyLocked?.()) {
                unlockedNow = await masterVault.unlockFromBundleSecret(latest, res.bundle.masterPassword);
              }
            }
          } catch {}
          finally { autoUnlockPromise = null; }
          if (stopped) return;
          if (unlockedNow || masterVault.isUnlocked()) {
            autoUnlockFailures = 0;
            clearAutoUnlockRetry();
            notifyStatusChanged();
            return;
          }
          const latest = stateStore.loadState();
          const kr = keyring.info();
          if (
            latest.masterPassword.enabled &&
            latest.masterPassword.rememberInKeyring &&
            !masterVault.isManuallyLocked?.() &&
            kr.available &&
            Array.isArray(autoUnlockRetryDelaysMs) &&
            autoUnlockFailures < autoUnlockRetryDelaysMs.length
          ) {
            const delayMs = autoUnlockRetryDelaysMs[autoUnlockFailures];
            autoUnlockFailures += 1;
            if (Number.isFinite(delayMs) && delayMs >= 0) {
              clearAutoUnlockRetry();
              autoUnlockRetryTimer = setTimeout(() => {
                autoUnlockRetryTimer = null;
                warmKeyringIfActive();
              }, delayMs);
              autoUnlockRetryTimer.unref?.();
            }
          }
          notifyStatusChanged();
        })();
      } else if (!autoUnlockPromise) {
        keyring.warm(() => notifyStatusChanged());
      }
    } else if (prepareForWrite && !hasFile && (cur.webdavEnabled || state.masterPassword.enabled)) {
      keyring.prepareKey?.();
    }
  }

  function getStagedRestore(fileName) {
    if (!stagedRestore) return null;
    if (now() - stagedRestore.stagedAt > STAGED_RESTORE_TTL_MS) {
      stagedRestore = null;
      return null;
    }
    if (fileName && stagedRestore.fileName !== fileName) return null;
    return stagedRestore;
  }

  async function withOp(opName, fn, { allowPreemptChecking = true } = {}) {
    if (busyOp === 'checking' && opName !== 'checking' && allowPreemptChecking) {
      abortActiveRequest();
      busyOp = '';
    }
    if (busyOp) throw new Error(`另一项 WebDAV 操作正在进行中（${busyOp}），请稍候重试`);
    busyOp = opName;
    const controller = new AbortController();
    activeAbort = controller;
    try { return await fn(controller.signal); }
    finally {
      if (activeAbort === controller) activeAbort = null;
      if (busyOp === opName) busyOp = '';
    }
  }

  async function resolveConnectionConfig(override = {}) {
    const cur = settingsStore.get();
    const url = typeof override.url === 'string' ? override.url.trim() : (cur.webdavUrl || '');
    const username = typeof override.username === 'string' ? override.username.trim() : (cur.webdavUsername || '');
    const remoteDir = typeof override.remoteDir === 'string' ? override.remoteDir.trim() : (cur.webdavRemoteDir || '');
    const retentionDays = Number.isInteger(override.retentionDays) ? override.retentionDays : cur.webdavRetentionDays;
    normalizeWebdavBaseUrl(url);
    normalizeRemoteDir(remoteDir);

    let password = '';
    if (typeof override.password === 'string' && override.password.length > 0) {
      password = override.password;
    } else {
      const bound = await stateStore.readBoundWebdavPasswordAsync(url);
      if (bound.mismatch) {
        throw new Error('已保存的 WebDAV 密码与当前服务地址不匹配，请重新输入应用专用密码');
      }
      if (!bound.ok) throw new Error(bound.error || '无法读取本地加密凭据库中的 WebDAV 密码');
      password = bound.value || '';
    }
    return { url, username, password, remoteDir, retentionDays };
  }

  function clearBackgroundTimers() {
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
    clearStartupRetry();
    clearAutoUnlockRetry();
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  }

  function abortActiveRequest() {
    if (activeAbort) {
      try { activeAbort.abort(new Error('WebDAV 同步已停止')); } catch {}
      activeAbort = null;
    }
  }

  function scheduleBackground() {
    clearBackgroundTimers();
    if (stopped) return;
    const cur = settingsStore.get();
    if (cur.enabled === false) return;
    warmKeyringIfActive();
    if (cur.webdavEnabled !== true) return;
    if (!startupChecked && startupDelayMs >= 0) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        void runStartupCheck();
      }, startupDelayMs);
      startupTimer.unref?.();
    }
    if (cur.webdavAutoSync === true && autoBackupPollMs > 0) {
      autoTimer = setInterval(() => {
        void runAutoBackupIfDue();
      }, autoBackupPollMs);
      autoTimer.unref?.();
    }
  }

  async function runStartupCheck() {
    if (stopped || busyOp) return { ok: false, skipped: true };
    const cur = settingsStore.get();
    if (cur.enabled === false || cur.webdavEnabled !== true) return { ok: false, skipped: true };
    if (!cur.webdavUrl || !cur.webdavUsername) return { ok: false, skipped: true };
    clearStartupRetry();
    if (autoUnlockPromise) {
      await autoUnlockPromise.catch(() => {});
      if (stopped || busyOp) return { ok: false, skipped: true };
    }
    try {
      const cfg = await resolveConnectionConfig();
      if (!cfg.password) {
        startupChecked = true;
        startupRetries = 0;
        return { ok: false, skipped: true };
      }
      const backups = await withOp('checking', signal => getClient().listBackups(cfg, { signal }));
      startupChecked = true;
      startupRetries = 0;
      const state = stateStore.loadState();
      const notice = detectNewerRemoteBackup(backups, state, cfg.remoteDir);
      const prevNoticeName = remoteBackupNotice?.fileName || '';
      remoteBackupNotice = notice;
      if ((notice?.fileName || '') !== prevNoticeName) notifyStatusChanged();
      if (!notice && cur.webdavAutoSync) {
        await runAutoBackupIfDue();
      }
      return { ok: true, hasNewer: Boolean(notice), notice };
    } catch {
      if (!stopped && startupRetries < 2 && Number.isFinite(startupRetryDelayMs) && startupRetryDelayMs > 0) {
        startupRetries += 1;
        startupRetryTimer = setTimeout(() => {
          startupRetryTimer = null;
          void runStartupCheck();
        }, startupRetryDelayMs);
        startupRetryTimer.unref?.();
      }
      return { ok: false, skipped: true };
    }
  }

  async function runAutoBackupIfDue() {
    if (stopped || busyOp) return { ok: false, skipped: true };
    const cur = settingsStore.get();
    if (cur.enabled === false || cur.webdavEnabled !== true || cur.webdavAutoSync !== true) {
      return { ok: false, skipped: true };
    }
    if (!cur.webdavUrl || !cur.webdavUsername) return { ok: false, skipped: true };

    const state = stateStore.loadState();
    const nowMs = now();
    if (state.lastSyncAt && nowMs - state.lastSyncAt < AUTO_BACKUP_INTERVAL_MS) {
      return { ok: false, skipped: true, reason: 'not-due' };
    }
    if (state.masterPassword.enabled) {
      if (autoUnlockPromise) await autoUnlockPromise.catch(() => {});
      const unlocked = masterVault.isUnlocked() || await masterVault.trySilentUnlockFromKeyring(state);
      if (!unlocked) return { ok: false, skipped: true, reason: 'locked' };
    }
    try {
      const res = await backupNow({ trigger: 'auto' });
      notifyStatusChanged();
      return res;
    } catch (err) {
      const latest = stateStore.loadState();
      stateStore.saveState({
        ...latest,
        lastSyncStatus: 'error',
        lastSyncError: formatWebdavError(err)
      });
      notifyStatusChanged();
      return { ok: false, error: formatWebdavError(err) };
    }
  }

  async function backupNow({ trigger = 'manual', passwordOverride = '' } = {}) {
    const cur = settingsStore.get();
    const state = stateStore.loadState();
    const cfg = await resolveConnectionConfig();
    if (!cfg.username || !cfg.password) {
      throw new Error('请先填写 WebDAV 账号与应用专用密码');
    }

    let encryptionPassword = '';
    if (state.masterPassword.enabled) {
      if (passwordOverride) {
        await masterVault.verifyAndCacheSessionPassword(state, passwordOverride);
      } else if (!masterVault.isUnlocked()) {
        if (autoUnlockPromise) await autoUnlockPromise.catch(() => {});
        if (!masterVault.isUnlocked()) await masterVault.trySilentUnlockFromKeyring(state);
      }
      if (!masterVault.isUnlocked()) throw new Error('已开启同步主密码保护，请先在下方解锁同步主密码后再执行加密备份');
      encryptionPassword = masterVault.getSessionPassword();
    }

    const encrypted = Boolean(state.masterPassword.enabled && encryptionPassword);
    const nowMs = now();
    let localDeviceName = '';
    try { localDeviceName = cur.syncDeviceName || hostname(); } catch {}

    let preloadedCredentials = null;
    if (encrypted && cur.webdavSyncAccountCredentials) {
      const rawAccts = readRawAccountsState(resolvedDataDir);
      preloadedCredentials = await readAccountCredentialsAsync({
        accounts: rawAccts.accounts || [],
        activeId: rawAccts.activeId || '',
        oauthVault: getOAuthVault(),
        useCustomVault: customKeyring,
        platform,
        env
      });
    }

    const snapshot = buildWebdavSnapshot({
      dataDir: resolvedDataDir,
      settingsObj: cur,
      aiProvidersStore,
      credentialVault: getOAuthVault(),
      preloadedCredentials,
      pluginVersion,
      deviceName: localDeviceName,
      encrypted,
      now: nowMs
    });
    const fingerprint = computeSnapshotFingerprint(snapshot);

    if (trigger === 'auto' && state.lastUploadedFingerprint && state.lastUploadedFingerprint === fingerprint) {
      stateStore.saveState({ ...state, lastAutoSkipAt: nowMs });
      return { ok: true, skipped: true, reason: 'unchanged', status: buildStatusSnapshot() };
    }

    const gzipBytes = encodeSnapshotGzip(snapshot);
    const payloadBytes = encrypted
      ? await encryptBinaryArchive(gzipBytes, encryptionPassword, { iterations: state.masterPassword.iterations, createdAt: nowMs })
      : gzipBytes;

    try {
      const uploadRes = await withOp('uploading', signal =>
        getClient().uploadBackup(cfg, payloadBytes, { encrypted, nowMs, signal })
      );
      if (uploadRes.remoteDir && uploadRes.remoteDir !== cur.webdavRemoteDir) {
        try { settingsStore.set({ webdavRemoteDir: uploadRes.remoteDir }); } catch {}
      }
      const nextState = stateStore.saveState({
        ...stateStore.loadState(),
        lastSyncAt: uploadRes.uploadedAt,
        lastSyncStatus: 'success',
        lastSyncError: '',
        lastUploadFileName: uploadRes.fileName,
        lastUploadedFingerprint: fingerprint,
        lastAutoSkipAt: 0
      });
      if (remoteBackupNotice?.fileName === uploadRes.fileName) remoteBackupNotice = null;
      return {
        ok: true,
        skipped: false,
        result: uploadRes,
        summary: summarizeSnapshot(snapshot),
        state: nextState,
        status: buildStatusSnapshot()
      };
    } catch (err) {
      const message = formatWebdavError(err, cfg.password);
      stateStore.saveState({
        ...stateStore.loadState(),
        lastSyncStatus: 'error',
        lastSyncError: message
      });
      throw new Error(message);
    }
  }

  return {
    startBackground() {
      scheduleBackground();
    },

    stop() {
      stopped = true;
      clearBackgroundTimers();
      abortActiveRequest();
      stagedRestore = null;
      masterVault.clearSession();
      void keyring.flush().finally(() => keyring.clearMemoryOnly());
    },

    onSettingsChanged(prevSettings, nextSettings) {
      const prevOrigin = safeOriginOf(prevSettings?.webdavUrl || '');
      const nextOrigin = safeOriginOf(nextSettings?.webdavUrl || '');
      if (prevOrigin && prevOrigin !== nextOrigin) {
        stateStore.clearBoundWebdavPassword();
      }
      if (nextSettings?.enabled === false || nextSettings?.webdavEnabled !== true) {
        clearBackgroundTimers();
        abortActiveRequest();
        stagedRestore = null;
        remoteBackupNotice = null;
        startupChecked = false;
        return;
      }
      scheduleBackground();
    },

    peekStatus() {
      const cur = settingsStore.get();
      if (cur.enabled === false) return null;
      if (cur.webdavEnabled !== true && !stateStore.hasStateFile?.()) return null;
      return buildStatusSnapshot();
    },

    async status() {
      // Strictly non-blocking (< 2ms): reads local metadata + RAM cache only.
      // Starts background DPAPI unseal/pre-seal without blocking RPC.
      warmKeyringIfActive({ prepareForWrite: true });
      const state = stateStore.loadState();
      if (
        !autoUnlockPromise &&
        state.masterPassword.enabled &&
        state.masterPassword.rememberInKeyring &&
        !masterVault.isUnlocked() &&
        !masterVault.isManuallyLocked?.()
      ) {
        const cached = keyring.peekCache();
        if (cached.masterPassword) {
          await masterVault.unlockFromBundleSecret(state, cached.masterPassword).catch(() => {});
        }
      }
      return buildStatusSnapshot();
    },

    async saveConfig(input = {}) {
      const prev = settingsStore.get();
      const state = stateStore.loadState();
      const patch = {};
      if (typeof input.enabled === 'boolean') patch.webdavEnabled = input.enabled;
      if (typeof input.autoSync === 'boolean') patch.webdavAutoSync = input.autoSync;
      if (typeof input.url === 'string') {
        const trimmed = input.url.trim();
        if (trimmed) normalizeWebdavBaseUrl(trimmed);
        patch.webdavUrl = trimmed;
      }
      if (typeof input.username === 'string') patch.webdavUsername = input.username.trim();
      if (typeof input.remoteDir === 'string') {
        patch.webdavRemoteDir = normalizeRemoteDir(input.remoteDir);
      }
      if (input.retentionDays !== undefined) {
        const days = Number(input.retentionDays);
        if (!Number.isInteger(days) || days < 0 || days > 3650) {
          throw new Error('云端备份保留天数必须为 0 到 3650 之间的整数');
        }
        patch.webdavRetentionDays = days;
      }
      if (typeof input.syncSettings === 'boolean') patch.webdavSyncSettings = input.syncSettings;
      if (typeof input.syncCustomCss === 'boolean') patch.webdavSyncCustomCss = input.syncCustomCss;
      if (typeof input.syncCustomI18n === 'boolean') patch.webdavSyncCustomI18n = input.syncCustomI18n;
      if (typeof input.syncAccountsMeta === 'boolean') patch.webdavSyncAccountsMeta = input.syncAccountsMeta;
      if (typeof input.syncAccountCredentials === 'boolean') {
        if (input.syncAccountCredentials && !state.masterPassword.enabled) {
          throw new Error('同步多账号登录凭据属于高敏操作，必须先开启同步主密码端到端加密');
        }
        patch.webdavSyncAccountCredentials = input.syncAccountCredentials;
      }
      if (typeof input.syncAiProviders === 'boolean') {
        if (input.syncAiProviders && !state.masterPassword.enabled) {
          throw new Error('同步自定义 AI 供应商 API Key 属于高敏操作，必须先开启同步主密码端到端加密');
        }
        patch.webdavSyncAiProviders = input.syncAiProviders;
      }

      const nextSettings = Object.keys(patch).length > 0 ? settingsStore.set(patch) : prev;
      const prevOrigin = safeOriginOf(prev.webdavUrl || '');
      const nextOrigin = safeOriginOf(nextSettings.webdavUrl || '');
      let clearedOldPassword = false;
      let secretMutated = false;
      if (prevOrigin && prevOrigin !== nextOrigin) {
        stateStore.clearBoundWebdavPassword();
        clearedOldPassword = true;
        secretMutated = true;
      }
      if (input.clearPassword === true) {
        stateStore.clearBoundWebdavPassword();
        clearedOldPassword = true;
        secretMutated = true;
      } else if (typeof input.password === 'string' && input.password.length > 0) {
        stateStore.writeBoundWebdavPassword(nextSettings.webdavUrl || '', input.password);
        clearedOldPassword = false;
        secretMutated = true;
      }
      if (secretMutated) {
        await keyring.flush();
      }

      if (nextSettings.enabled === false || nextSettings.webdavEnabled !== true) {
        clearBackgroundTimers();
        abortActiveRequest();
        stagedRestore = null;
        remoteBackupNotice = null;
        startupChecked = false;
      } else {
        scheduleBackground();
      }
      return {
        ok: true,
        clearedOldPassword,
        settings: nextSettings,
        status: buildStatusSnapshot()
      };
    },

    async testConnection(draft = {}) {
      if (draft.saveDraft !== false && (draft.url !== undefined || draft.username !== undefined || draft.password !== undefined || draft.remoteDir !== undefined || draft.retentionDays !== undefined)) {
        await this.saveConfig(draft);
      }
      const cfg = await resolveConnectionConfig(draft);
      if (!cfg.username || !cfg.password) {
        throw new Error('请先填写 WebDAV 账号与应用专用密码');
      }
      const res = await withOp('testing', signal => getClient().testConnection(cfg, { signal }));
      const cur = settingsStore.get();
      if (res.remoteDir && res.remoteDir !== cur.webdavRemoteDir) {
        try { settingsStore.set({ webdavRemoteDir: res.remoteDir }); } catch {}
      }
      return {
        ...res,
        settings: settingsStore.get(),
        status: buildStatusSnapshot()
      };
    },

    async listBackups() {
      const cfg = await resolveConnectionConfig();
      if (!cfg.username || !cfg.password) {
        throw new Error('请先填写 WebDAV 账号与应用专用密码');
      }
      const backups = await withOp('listing', signal => getClient().listBackups(cfg, { signal }));
      return {
        ok: true,
        backups,
        status: buildStatusSnapshot()
      };
    },

    backupNow,

    async inspectRemote({ fileName = '', latest = false, decryptPassword = '' } = {}) {
      const state = stateStore.loadState();
      if (state.masterPassword.enabled && !masterVault.isUnlocked() && state.masterPassword.rememberInKeyring) {
        if (autoUnlockPromise) await autoUnlockPromise.catch(() => {});
        if (!masterVault.isUnlocked()) await masterVault.trySilentUnlockFromKeyring(state);
      }
      let target = getStagedRestore(fileName);
      if (!target || latest) {
        const cfg = await resolveConnectionConfig();
        let targetFile = null;
        if (latest || !fileName) {
          const list = await withOp('listing', signal => getClient().listBackups(cfg, { signal }));
          if (!list.length) throw new Error('远端目录中暂无可恢复的备份文件');
          targetFile = list[0];
        } else {
          if (!isBackupFileName(fileName)) throw new Error(`非法的备份文件名: ${fileName}`);
          targetFile = { fileName, encrypted: fileName.endsWith('.enc.json.gz'), size: 0 };
        }
        const bytes = await withOp('inspecting', signal => getClient().downloadBackup(cfg, targetFile.fileName, { signal }));
        const encrypted = isEncryptedBinaryArchive(bytes);
        target = {
          fileName: targetFile.fileName,
          file: { ...targetFile, encrypted, size: targetFile.size || bytes.byteLength },
          bytes,
          encrypted,
          stagedAt: now()
        };
        stagedRestore = target;
      }

      const buildPreview = snapshot => {
        const localSnap = buildWebdavSnapshot({
          dataDir: resolvedDataDir,
          settingsObj: settingsStore.get(),
          aiProvidersStore,
          credentialVault: getOAuthVault(),
          encrypted: Boolean(snapshot?.included?.aiProviders || snapshot?.included?.accountsCredentials),
          scope: {
            settings: true,
            customCss: true,
            customI18n: true,
            accountsMeta: true,
            accountsCredentials: false,
            aiProviders: Boolean(snapshot?.included?.aiProviders)
          }
        });
        return {
          summary: summarizeSnapshot(snapshot),
          diff: computeSnapshotDiff(localSnap, snapshot)
        };
      };

      if (!target.encrypted) {
        const snapshot = decodeSnapshotGzip(target.bytes);
        const { summary, diff } = buildPreview(snapshot);
        return {
          ok: true,
          file: target.file,
          encrypted: false,
          needsPassword: false,
          autoUnlockedWithSession: false,
          summary,
          diff
        };
      }

      const inspected = inspectEncryptedBinaryArchive(target.bytes);
      if (!inspected.valid) throw new Error(inspected.error);
      const sessionPwd = masterVault.getSessionPassword();
      const tryPwd = typeof decryptPassword === 'string' && decryptPassword ? decryptPassword : sessionPwd;
      if (!tryPwd) {
        return {
          ok: true,
          file: target.file,
          encrypted: true,
          needsPassword: true,
          autoUnlockedWithSession: false,
          header: inspected.header
        };
      }
      try {
        const { plainBytes } = await decryptBinaryArchive(target.bytes, tryPwd);
        const snapshot = decodeSnapshotGzip(plainBytes);
        const { summary, diff } = buildPreview(snapshot);
        return {
          ok: true,
          file: target.file,
          encrypted: true,
          needsPassword: false,
          autoUnlockedWithSession: !decryptPassword && Boolean(sessionPwd),
          header: inspected.header,
          summary,
          diff
        };
      } catch (err) {
        return {
          ok: true,
          file: target.file,
          encrypted: true,
          needsPassword: true,
          autoUnlockedWithSession: false,
          header: inspected.header,
          decryptError: decryptPassword ? (err?.message || '解密失败：主密码不正确') : ''
        };
      }
    },

    async restoreConfirm({ fileName = '', mode = 'merge', decryptPassword = '' } = {}) {
      let target = getStagedRestore(fileName);
      if (!target) {
        if (!fileName || !isBackupFileName(fileName)) throw new Error('请先选择需要恢复的备份文件');
        const cfg = await resolveConnectionConfig();
        const bytes = await withOp('restoring', signal => getClient().downloadBackup(cfg, fileName, { signal }));
        target = {
          fileName,
          file: { fileName, encrypted: isEncryptedBinaryArchive(bytes), size: bytes.byteLength },
          bytes,
          encrypted: isEncryptedBinaryArchive(bytes),
          stagedAt: now()
        };
      }

      let plainGzip = target.bytes;
      if (target.encrypted) {
        const pwd = typeof decryptPassword === 'string' && decryptPassword ? decryptPassword : masterVault.getSessionPassword();
        if (!pwd) throw new Error('此备份已加密，请输入解密主密码');
        const dec = await decryptBinaryArchive(target.bytes, pwd);
        plainGzip = dec.plainBytes;
      }

      const snapshot = decodeSnapshotGzip(plainGzip);
      const applied = await applyWebdavSnapshotRestore({
        snapshot,
        mode: mode === 'replace' ? 'replace' : 'merge',
        dataDir: resolvedDataDir,
        settingsStore,
        aiProvidersStore,
        credentialVault: getOAuthVault(),
        writeCredentialsBatch: items => writeAccountCredentialsAsync({
          items, oauthVault: getOAuthVault(), useCustomVault: customKeyring, platform, env
        }),
        removeCredentialsBatch: accountIds => removeAccountCredentialsAsync({
          accountIds, oauthVault: getOAuthVault(), useCustomVault: customKeyring, platform, env
        })
      });

      const restoredAt = now();
      stateStore.saveState({
        ...stateStore.loadState(),
        lastRestoreAt: restoredAt,
        lastRestoreFileName: target.fileName
      });
      stagedRestore = null;
      remoteBackupNotice = null;
      try { await onAfterRestore?.(applied); } catch {}
      return {
        ok: true,
        fileName: target.fileName,
        applied,
        settings: applied.settings,
        status: buildStatusSnapshot()
      };
    },

    async deleteBackup(fileName) {
      if (!isBackupFileName(fileName)) throw new Error(`非法的备份文件名: ${fileName}`);
      const cfg = await resolveConnectionConfig();
      await withOp('deleting', signal => getClient().deleteBackup(cfg, fileName, { signal }));
      if (stagedRestore?.fileName === fileName) stagedRestore = null;
      if (remoteBackupNotice?.fileName === fileName) remoteBackupNotice = null;
      return { ok: true, fileName, status: buildStatusSnapshot() };
    },

    dismissNotice(fileName = '') {
      const target = fileName || remoteBackupNotice?.fileName || '';
      if (target && isBackupFileName(target)) {
        stateStore.saveState({ ...stateStore.loadState(), dismissedRemoteFileName: target });
      }
      remoteBackupNotice = null;
      return { ok: true, status: buildStatusSnapshot() };
    },

    enableMasterPassword: async opts => {
      const res = await masterVault.enableMasterPassword(opts);
      autoUnlockFailures = 0;
      clearAutoUnlockRetry();
      return res;
    },
    unlockMasterPassword: async opts => {
      const res = await masterVault.unlockMasterPassword(opts);
      autoUnlockFailures = 0;
      clearAutoUnlockRetry();
      return res;
    },
    lockMasterPassword: () => {
      autoUnlockFailures = 0;
      clearAutoUnlockRetry();
      return masterVault.lockMasterPassword();
    },
    changeMasterPassword: opts => masterVault.changeMasterPassword(opts),
    recoverMasterPassword: async opts => {
      const res = await masterVault.recoverMasterPassword(opts);
      autoUnlockFailures = 0;
      clearAutoUnlockRetry();
      return res;
    },
    regenerateRecoveryKey: opts => masterVault.regenerateRecoveryKey(opts),
    updatePasswordHint: opts => masterVault.updatePasswordHint(opts),
    setRememberMasterPassword: opts => masterVault.setRememberMasterPassword(opts),
    disableMasterPassword: async opts => {
      const res = await masterVault.disableMasterPassword(opts);
      autoUnlockFailures = 0;
      clearAutoUnlockRetry();
      return res;
    },
    exportOfflineDecryptor: () => masterVault.exportOfflineDecryptor(),
    flushKeyring: () => keyring.flush(),

    runStartupCheck,
    runAutoBackupIfDue
  };
}
