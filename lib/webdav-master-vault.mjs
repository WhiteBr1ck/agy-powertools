import {
  buildOfflineDecryptorHtml,
  buildRecoveryKeyFileContent,
  DEFAULT_PBKDF2_ITERATIONS,
  generateDataEncryptionKey,
  generateRecoveryKey,
  normalizeRecoveryKey,
  unwrapDekWithSecret,
  wrapDekWithSecret
} from './webdav-crypto.mjs';
import { defaultState, MAX_PASSWORD_HINT_LEN } from './webdav-state.mjs';

const MIN_MASTER_PASSWORD_LEN = 4;
const MAX_MASTER_PASSWORD_LEN = 256;

export function createWebdavMasterVault({
  stateStore,
  settingsStore,
  keyring,
  now = () => Date.now(),
  pbkdf2Iterations = DEFAULT_PBKDF2_ITERATIONS,
  buildStatusSnapshot
}) {
  let sessionMasterPassword = '';
  let sessionDek = '';
  let manuallyLocked = false;

  function clearSession({ manual = false } = {}) {
    sessionMasterPassword = '';
    sessionDek = '';
    if (manual) manuallyLocked = true;
  }

  function getSessionPassword() {
    return sessionMasterPassword;
  }

  async function verifyAndCacheSessionPassword(state, password) {
    const dek = await unwrapDekWithSecret(state.masterPassword.wrappedDekByPassword, password);
    sessionMasterPassword = password;
    sessionDek = dek;
    manuallyLocked = false;
    return true;
  }

  async function unlockFromBundleSecret(state, candidatePwd) {
    if (manuallyLocked) return false;
    if (sessionMasterPassword || !candidatePwd || !state.masterPassword.enabled || !state.masterPassword.rememberInKeyring) {
      return Boolean(sessionMasterPassword);
    }
    try {
      const dek = await unwrapDekWithSecret(state.masterPassword.wrappedDekByPassword, candidatePwd);
      sessionMasterPassword = candidatePwd;
      sessionDek = dek;
      return true;
    } catch {
      return false;
    }
  }

  async function trySilentUnlockFromKeyring(state) {
    if (manuallyLocked) return false;
    if (sessionMasterPassword) return true;
    if (!state.masterPassword.enabled || !state.masterPassword.rememberInKeyring) return false;
    const cached = keyring.peekCache();
    if (cached.masterPassword) {
      return unlockFromBundleSecret(state, cached.masterPassword);
    }
    try {
      const res = await keyring.ensureLoaded();
      if (!res?.ok || !res.bundle?.masterPassword) return false;
      return unlockFromBundleSecret(state, res.bundle.masterPassword);
    } catch {
      return false;
    }
  }

  return {
    clearSession,
    getSessionPassword,
    isUnlocked: () => Boolean(sessionMasterPassword),
    isManuallyLocked: () => manuallyLocked,
    verifyAndCacheSessionPassword,
    unlockFromBundleSecret,
    trySilentUnlockFromKeyring,

    async enableMasterPassword({ password, hint = '', rememberInKeyring } = {}) {
      if (typeof password !== 'string' || password.length < MIN_MASTER_PASSWORD_LEN || password.length > MAX_MASTER_PASSWORD_LEN) {
        throw new Error(`同步主密码长度需为 ${MIN_MASTER_PASSWORD_LEN} 到 ${MAX_MASTER_PASSWORD_LEN} 个字符`);
      }
      const curState = stateStore.loadState();
      if (curState.masterPassword.enabled) {
        throw new Error('同步主密码已开启，如需修改请使用修改主密码功能');
      }
      const dek = generateDataEncryptionKey();
      const recoveryKey = generateRecoveryKey();
      const normalizedRecovery = normalizeRecoveryKey(recoveryKey);
      const [wrappedDekByPassword, wrappedDekByRecovery] = await Promise.all([
        wrapDekWithSecret(dek, password, pbkdf2Iterations),
        wrapDekWithSecret(dek, normalizedRecovery, pbkdf2Iterations)
      ]);
      const createdAt = now();

      const wantRemember = typeof rememberInKeyring === 'boolean' ? rememberInKeyring : Boolean(keyring.supported);
      let remembered = false;
      if (wantRemember && keyring.supported) {
        keyring.setMasterPassword(password);
        await keyring.flush();
        remembered = true;
      } else if (rememberInKeyring === true && !keyring.supported) {
        throw new Error('当前系统不支持系统凭据库');
      }

      stateStore.saveState({
        ...curState,
        masterPassword: {
          version: 1,
          enabled: true,
          kdf: 'PBKDF2-SHA256',
          iterations: pbkdf2Iterations,
          wrappedDekByPassword,
          wrappedDekByRecovery,
          passwordHint: String(hint || '').trim().slice(0, MAX_PASSWORD_HINT_LEN),
          recoveryKeyCreatedAt: createdAt,
          rememberInKeyring: remembered
        }
      });
      sessionMasterPassword = password;
      sessionDek = dek;
      manuallyLocked = false;
      return {
        ok: true,
        recoveryKey,
        recoveryKeyText: buildRecoveryKeyFileContent(recoveryKey, createdAt),
        status: buildStatusSnapshot()
      };
    },

    async unlockMasterPassword({ password, rememberInKeyring } = {}) {
      if (typeof password !== 'string' || !password) throw new Error('请输入同步主密码');
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) throw new Error('当前未开启同步主密码');
      const dek = await unwrapDekWithSecret(curState.masterPassword.wrappedDekByPassword, password);
      sessionMasterPassword = password;
      sessionDek = dek;
      manuallyLocked = false;
      if (typeof rememberInKeyring === 'boolean') {
        if (rememberInKeyring) {
          if (!keyring.supported) throw new Error('当前系统不支持系统凭据库');
          keyring.setMasterPassword(password);
          await keyring.flush();
        } else {
          keyring.clearMasterPassword();
          await keyring.flush();
        }
        if (rememberInKeyring !== curState.masterPassword.rememberInKeyring) {
          stateStore.saveState({
            ...curState,
            masterPassword: { ...curState.masterPassword, rememberInKeyring }
          });
        }
      } else if (curState.masterPassword.rememberInKeyring && keyring.supported) {
        keyring.setMasterPassword(password);
        await keyring.flush();
      }
      return { ok: true, status: buildStatusSnapshot() };
    },

    lockMasterPassword() {
      clearSession({ manual: true });
      return { ok: true, status: buildStatusSnapshot() };
    },

    async changeMasterPassword({ currentPassword, newPassword } = {}) {
      if (typeof currentPassword !== 'string' || !currentPassword) throw new Error('请输入当前主密码');
      if (typeof newPassword !== 'string' || newPassword.length < MIN_MASTER_PASSWORD_LEN || newPassword.length > MAX_MASTER_PASSWORD_LEN) {
        throw new Error(`新主密码长度需为 ${MIN_MASTER_PASSWORD_LEN} 到 ${MAX_MASTER_PASSWORD_LEN} 个字符`);
      }
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) throw new Error('当前未开启同步主密码');
      const dek = await unwrapDekWithSecret(curState.masterPassword.wrappedDekByPassword, currentPassword);
      const wrappedDekByPassword = await wrapDekWithSecret(dek, newPassword, curState.masterPassword.iterations);
      if (curState.masterPassword.rememberInKeyring && keyring.supported) {
        keyring.setMasterPassword(newPassword);
        await keyring.flush();
      }
      stateStore.saveState({
        ...curState,
        masterPassword: { ...curState.masterPassword, wrappedDekByPassword }
      });
      sessionMasterPassword = newPassword;
      sessionDek = dek;
      manuallyLocked = false;
      return { ok: true, status: buildStatusSnapshot() };
    },

    async recoverMasterPassword({ recoveryKey, newPassword, rememberInKeyring } = {}) {
      const normalized = normalizeRecoveryKey(recoveryKey);
      if (!normalized) throw new Error('恢复密钥格式无效');
      if (typeof newPassword !== 'string' || newPassword.length < MIN_MASTER_PASSWORD_LEN || newPassword.length > MAX_MASTER_PASSWORD_LEN) {
        throw new Error(`新主密码长度需为 ${MIN_MASTER_PASSWORD_LEN} 到 ${MAX_MASTER_PASSWORD_LEN} 个字符`);
      }
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) throw new Error('当前未开启同步主密码');
      const dek = await unwrapDekWithSecret(curState.masterPassword.wrappedDekByRecovery, normalized);
      const wrappedDekByPassword = await wrapDekWithSecret(dek, newPassword, curState.masterPassword.iterations);
      const nextRemember = typeof rememberInKeyring === 'boolean' ? rememberInKeyring : curState.masterPassword.rememberInKeyring;
      if (nextRemember && keyring.supported) {
        keyring.setMasterPassword(newPassword);
        await keyring.flush();
      } else {
        keyring.clearMasterPassword();
        await keyring.flush();
      }
      stateStore.saveState({
        ...curState,
        masterPassword: {
          ...curState.masterPassword,
          wrappedDekByPassword,
          rememberInKeyring: Boolean(nextRemember && keyring.supported)
        }
      });
      sessionMasterPassword = newPassword;
      sessionDek = dek;
      manuallyLocked = false;
      return { ok: true, status: buildStatusSnapshot() };
    },

    async regenerateRecoveryKey({ currentPassword } = {}) {
      if (typeof currentPassword !== 'string' || !currentPassword) throw new Error('请输入当前主密码以重新生成恢复密钥');
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) throw new Error('当前未开启同步主密码');
      const dek = await unwrapDekWithSecret(curState.masterPassword.wrappedDekByPassword, currentPassword);
      const recoveryKey = generateRecoveryKey();
      const wrappedDekByRecovery = await wrapDekWithSecret(dek, normalizeRecoveryKey(recoveryKey), curState.masterPassword.iterations);
      const createdAt = now();
      stateStore.saveState({
        ...curState,
        masterPassword: {
          ...curState.masterPassword,
          wrappedDekByRecovery,
          recoveryKeyCreatedAt: createdAt
        }
      });
      return {
        ok: true,
        recoveryKey,
        recoveryKeyText: buildRecoveryKeyFileContent(recoveryKey, createdAt),
        status: buildStatusSnapshot()
      };
    },

    updatePasswordHint({ hint = '' } = {}) {
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) throw new Error('当前未开启同步主密码');
      stateStore.saveState({
        ...curState,
        masterPassword: {
          ...curState.masterPassword,
          passwordHint: String(hint || '').trim().slice(0, MAX_PASSWORD_HINT_LEN)
        }
      });
      return { ok: true, status: buildStatusSnapshot() };
    },

    async setRememberMasterPassword({ remember = false } = {}) {
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) throw new Error('当前未开启同步主密码');
      if (remember) {
        if (!sessionMasterPassword) throw new Error('请先解锁同步主密码后再开启记住到系统凭据库');
        if (!keyring.supported) throw new Error('当前系统不支持系统凭据库');
        keyring.setMasterPassword(sessionMasterPassword);
        await keyring.flush();
      } else {
        keyring.clearMasterPassword();
        await keyring.flush();
      }
      stateStore.saveState({
        ...curState,
        masterPassword: { ...curState.masterPassword, rememberInKeyring: Boolean(remember) }
      });
      return { ok: true, status: buildStatusSnapshot() };
    },

    async disableMasterPassword({ currentPassword = '', recoveryKey = '' } = {}) {
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) {
        return { ok: true, settings: settingsStore.get(), status: buildStatusSnapshot() };
      }
      if (currentPassword) {
        await unwrapDekWithSecret(curState.masterPassword.wrappedDekByPassword, currentPassword);
      } else if (recoveryKey) {
        const normalized = normalizeRecoveryKey(recoveryKey);
        if (!normalized) throw new Error('恢复密钥格式无效');
        await unwrapDekWithSecret(curState.masterPassword.wrappedDekByRecovery, normalized);
      } else {
        throw new Error('请输入当前同步主密码以关闭保护');
      }
      keyring.clearMasterPassword();
      clearSession();
      manuallyLocked = false;
      stateStore.saveState({
        ...curState,
        masterPassword: defaultState().masterPassword
      });
      const nextSettings = settingsStore.set({
        webdavSyncAiProviders: false,
        webdavSyncAccountCredentials: false
      });
      return {
        ok: true,
        settings: nextSettings,
        status: buildStatusSnapshot()
      };
    },

    exportOfflineDecryptor() {
      const curState = stateStore.loadState();
      if (!curState.masterPassword.enabled) {
        throw new Error('请先开启同步主密码后再导出离线解密器');
      }
      return {
        ok: true,
        fileName: 'agy-powertools-offline-decryptor.html',
        html: buildOfflineDecryptorHtml()
      };
    }
  };
}
