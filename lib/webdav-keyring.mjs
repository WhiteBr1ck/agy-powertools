import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWriteJson } from './atomic-fs.mjs';
import { SECRET_SERVICE, secretTargetFor } from './credential-vault.mjs';
import { appendWslEnv, isWslEnvironment, wslDistroName } from './wsl.mjs';

const execFileAsync = promisify(execFile);

export const WEBDAV_BUNDLE_SCOPE = 'webdav:bundle:v1';
export const WEBDAV_PASSWORD_SCOPE = 'webdav:password:v1';
export const WEBDAV_ORIGIN_HASH_SCOPE = 'webdav:origin-hash:v1';
export const WEBDAV_MASTER_PWD_SCOPE = 'webdav:master-password:v1';

const VAULT_FILE_NAME = 'webdav-vault.dat';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const KEYRING_OP_TIMEOUT_MS = 30_000;
const WIN32_POLICY_REASON = 'constrained-language';
const WIN32_POLICY_ERROR = 'Windows PowerShell 受限语言模式阻止了 DPAPI 凭据保护，已降级为会话内存模式';

// Uses built-in .NET System.Security ProtectedData (DPAPI) — ZERO C# Add-Type compilation!
const WIN32_DPAPI_SCRIPT = `
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -eq 'ConstrainedLanguage') {
  Write-Output '{"ok":false,"reason":"${WIN32_POLICY_REASON}"}'
  exit 1
}
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
$op = $env:AGY_DPAPI_OP
$raw = ([Console]::In.ReadToEnd()).Trim()
try {
  $inputBytes = [Convert]::FromBase64String($raw)
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($op -eq 'protect') {
    $out = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $null, $scope)
    Write-Output (ConvertTo-Json @{ ok = $true; data = [Convert]::ToBase64String($out) } -Compress)
    exit 0
  }
  if ($op -eq 'unprotect') {
    $out = [System.Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $null, $scope)
    Write-Output (ConvertTo-Json @{ ok = $true; data = [Convert]::ToBase64String($out) } -Compress)
    exit 0
  }
  throw "unknown op"
} catch {
  $msg = $_.Exception.Message -replace '[\\r\\n]+', ' '
  Write-Output (ConvertTo-Json @{ ok = $false; error = $msg } -Compress)
  exit 1
}
`;

function emptyBundle() {
  return { originHash: '', webdavPassword: '', masterPassword: '' };
}

function parseBundleJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return emptyBundle();
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return emptyBundle();
    return {
      originHash: typeof obj.originHash === 'string' ? obj.originHash : '',
      webdavPassword: typeof obj.webdavPassword === 'string' ? obj.webdavPassword : '',
      masterPassword: typeof obj.masterPassword === 'string' ? obj.masterPassword : ''
    };
  } catch {
    return emptyBundle();
  }
}

function encryptWithKey(keyBuf, payloadObj) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
  const plain = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ct.toString('base64')
  };
}

function decryptWithKey(keyBuf, record) {
  const iv = Buffer.from(String(record.iv || ''), 'base64');
  const tag = Buffer.from(String(record.tag || ''), 'base64');
  const ct = Buffer.from(String(record.ciphertext || ''), 'base64');
  if (iv.length !== IV_BYTES || tag.length !== 16 || !ct.length) {
    throw new Error('本地加密凭据库格式损坏');
  }
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return parseBundleJson(plain);
}

function spawnAsync(command, args, { env, stdinText = undefined, timeoutMs = KEYRING_OP_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env
    });
    const finish = out => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ status: -1, stdout, stderr, timedOut: true, error: new Error('OS keyring timeout') });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', error => finish({ status: -1, stdout, stderr, error }));
    child.on('close', status => finish({ status: status ?? -1, stdout, stderr }));
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }
  });
}

function detectPlatformBackend(platform, env) {
  if (platform === 'win32') return { backend: 'win32-dpapi', supported: true, wslMode: false, distro: '' };
  if (platform === 'darwin') return { backend: 'darwin-keychain', supported: true, wslMode: false, distro: '' };
  if (platform === 'linux') {
    if (isWslEnvironment({ platform, env })) {
      return { backend: 'wsl-dpapi', supported: true, wslMode: true, distro: wslDistroName({ env }) };
    }
    return { backend: 'linux-secret-service', supported: true, wslMode: false, distro: '' };
  }
  return { backend: 'unsupported', supported: false, wslMode: false, distro: '' };
}

export function createWebdavKeyring({
  dataDir = '',
  credentialVault = null,
  useCustomVault = false,
  platform = process.platform,
  env = process.env
} = {}) {
  const customMode = Boolean(useCustomVault && credentialVault && typeof credentialVault.readSecret === 'function');
  const detected = customMode
    ? {
        backend: credentialVault.backend || 'custom',
        supported: Boolean(credentialVault.supported),
        wslMode: false,
        distro: ''
      }
    : detectPlatformBackend(platform, env);

  const isWinDpapi = !customMode && (detected.backend === 'win32-dpapi' || detected.backend === 'wsl-dpapi');
  const vaultFilePath = dataDir ? join(dataDir, VAULT_FILE_NAME) : '';
  const bundleTarget = secretTargetFor(WEBDAV_BUNDLE_SCOPE, { wslDistro: detected.distro });
  const bundleAccount = bundleTarget.slice(`${SECRET_SERVICE}:`.length);

  let available = detected.supported;
  let loaded = false;
  let warming = false;
  let loadPromise = null;
  let sealPromise = null;
  let writePromise = null;
  let writePending = false;
  let lastError = '';
  let touchedWebdav = false;
  let touchedMaster = false;
  let cache = emptyBundle();
  let winVaultKey = null;
  let winWrappedKeyB64 = '';

  function readVaultDiskRecord() {
    if (!vaultFilePath || !existsSync(vaultFilePath)) return null;
    try {
      const st = lstatSync(vaultFilePath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const parsed = JSON.parse(readFileSync(vaultFilePath, 'utf8'));
      if (!parsed || parsed.v !== 1 || typeof parsed.wrappedKey !== 'string' || !parsed.wrappedKey) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function removeVaultDiskRecord() {
    if (!vaultFilePath) return;
    try { rmSync(vaultFilePath, { force: true }); } catch {}
  }

  function writeWinVaultSync() {
    if (!vaultFilePath || !winVaultKey || !winWrappedKeyB64) return false;
    const isEmpty = !cache.webdavPassword && !cache.masterPassword;
    if (isEmpty) {
      removeVaultDiskRecord();
      return true;
    }
    const enc = encryptWithKey(winVaultKey, {
      v: 1,
      originHash: cache.originHash || '',
      webdavPassword: cache.webdavPassword || '',
      masterPassword: cache.masterPassword || ''
    });
    atomicWriteJson(vaultFilePath, {
      v: 1,
      backend: detected.backend,
      wrappedKey: winWrappedKeyB64,
      ...enc
    }, { mode: 0o600, dirMode: 0o700 });
    return true;
  }

  async function runWinDpapi(op, base64Input) {
    const extraEnv = { AGY_DPAPI_OP: op };
    const baseEnv = { ...env, ...extraEnv };
    const finalEnv = detected.wslMode ? appendWslEnv(baseEnv, Object.keys(extraEnv)) : baseEnv;
    const res = await spawnAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WIN32_DPAPI_SCRIPT],
      { env: finalEnv, stdinText: base64Input }
    );
    const line = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
    let parsed = null;
    try { parsed = JSON.parse(line); } catch {}
    if (res.status === 0 && parsed?.ok && typeof parsed.data === 'string' && parsed.data) {
      return { ok: true, data: parsed.data };
    }
    if (parsed?.reason === WIN32_POLICY_REASON) {
      available = false;
      return { ok: false, policyBlocked: true, error: WIN32_POLICY_ERROR };
    }
    return {
      ok: false,
      error: parsed?.error || (res.timedOut ? 'Windows DPAPI 凭据操作超时' : 'Windows DPAPI 凭据操作失败')
    };
  }

  function prepareWinKey() {
    if (!isWinDpapi || !vaultFilePath || winVaultKey || winWrappedKeyB64 || sealPromise || readVaultDiskRecord()) return;
    winVaultKey = randomBytes(KEY_BYTES);
    const keySnapshot = Buffer.from(winVaultKey);
    sealPromise = (async () => {
      try {
        const res = await runWinDpapi('protect', keySnapshot.toString('base64'));
        if (res.ok) {
          winWrappedKeyB64 = res.data;
          loaded = true;
          lastError = '';
          if (cache.webdavPassword || cache.masterPassword) writeWinVaultSync();
        } else {
          lastError = res.error || '封装本地凭据密钥失败';
        }
      } catch (err) {
        lastError = err?.message || '封装本地凭据密钥失败';
      } finally {
        keySnapshot.fill(0);
        sealPromise = null;
      }
    })();
  }

  function scheduleWinSeal() {
    if (!isWinDpapi || !vaultFilePath) return;
    if (winVaultKey && winWrappedKeyB64) {
      try {
        writeWinVaultSync();
        lastError = '';
      } catch (err) {
        lastError = err?.message || '写入本地加密凭据失败';
      }
      return;
    }
    if (sealPromise) return;
    sealPromise = (async () => {
      try {
        if (!winVaultKey && readVaultDiskRecord()) {
          await ensureLoaded();
          if (winVaultKey && winWrappedKeyB64) {
            writeWinVaultSync();
            lastError = '';
            return;
          }
        }
        if (!winVaultKey) winVaultKey = randomBytes(KEY_BYTES);
        const keySnapshot = Buffer.from(winVaultKey);
        try {
          const res = await runWinDpapi('protect', keySnapshot.toString('base64'));
          if (res.ok) {
            winWrappedKeyB64 = res.data;
            loaded = true;
            lastError = '';
            writeWinVaultSync();
          } else {
            lastError = res.error || '封装本地凭据密钥失败';
          }
        } finally {
          keySnapshot.fill(0);
        }
      } catch (err) {
        lastError = err?.message || '封装本地凭据密钥失败';
      } finally {
        sealPromise = null;
      }
    })();
  }

  async function readPosixOsBundle() {
    if (detected.backend === 'darwin-keychain') {
      try {
        const { stdout } = await execFileAsync('/usr/bin/security', ['find-generic-password', '-s', SECRET_SERVICE, '-a', bundleAccount, '-w'], { timeout: 10_000 });
        const raw = String(stdout || '').trim();
        const decoded = /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0 && !raw.startsWith('{')
          ? Buffer.from(raw, 'hex').toString('utf8')
          : raw;
        return { ok: true, available: true, bundle: parseBundleJson(decoded) };
      } catch (err) {
        const msg = `${err?.message || ''} ${err?.stderr || ''}`;
        if (/could not be found|44/i.test(msg)) return { ok: true, available: true, bundle: emptyBundle() };
        return { ok: false, available: !/-25308|-25293|interaction not allowed/i.test(msg), bundle: emptyBundle(), error: '读取 macOS 钥匙串失败' };
      }
    }
    if (detected.backend === 'linux-secret-service') {
      const res = await spawnAsync('secret-tool', ['lookup', 'service', SECRET_SERVICE, 'account', bundleAccount], { env, timeoutMs: 10_000 });
      if (res.status === 0) return { ok: true, available: true, bundle: parseBundleJson(res.stdout) };
      const msg = `${res.stderr || ''} ${res.error?.message || ''}`;
      if (!msg.trim() && res.status === 1) return { ok: true, available: true, bundle: emptyBundle() };
      return { ok: false, available: !/dbus|secret|locked|enoent/i.test(msg), bundle: emptyBundle(), error: '读取 Linux 系统密钥环失败' };
    }
    return { ok: false, available: false, bundle: emptyBundle(), error: '系统凭据库不可用' };
  }

  async function writePosixOsBundle(snapshot) {
    const isEmpty = !snapshot.webdavPassword && !snapshot.masterPassword;
    const payload = isEmpty ? '' : JSON.stringify({
      v: 1,
      originHash: snapshot.originHash || '',
      webdavPassword: snapshot.webdavPassword || '',
      masterPassword: snapshot.masterPassword || ''
    });
    if (detected.backend === 'darwin-keychain') {
      if (isEmpty) {
        await execFileAsync('/usr/bin/security', ['delete-generic-password', '-s', SECRET_SERVICE, '-a', bundleAccount], { timeout: 10_000 }).catch(() => {});
        return { ok: true };
      }
      const hex = Buffer.from(payload, 'utf8').toString('hex');
      const cmd = `add-generic-password -U -s ${SECRET_SERVICE} -a ${bundleAccount} -X ${hex}\n`;
      const res = await spawnAsync('/usr/bin/security', ['-i'], { env, stdinText: cmd, timeoutMs: 10_000 });
      return res.status === 0 ? { ok: true } : { ok: false, error: '写入 macOS 钥匙串失败' };
    }
    if (detected.backend === 'linux-secret-service') {
      if (isEmpty) {
        await spawnAsync('secret-tool', ['clear', 'service', SECRET_SERVICE, 'account', bundleAccount], { env, timeoutMs: 10_000 });
        return { ok: true };
      }
      const res = await spawnAsync(
        'secret-tool',
        ['store', '--label', 'Agy Powertools WebDAV', 'service', SECRET_SERVICE, 'account', bundleAccount],
        { env, stdinText: payload, timeoutMs: 10_000 }
      );
      return res.status === 0 ? { ok: true } : { ok: false, error: '写入 Linux 系统密钥环失败' };
    }
    return { ok: false, error: '系统凭据库不可用' };
  }

  function schedulePosixFlush() {
    if (!detected.supported || customMode || isWinDpapi) return;
    writePending = true;
    if (writePromise) return;
    writePromise = (async () => {
      try {
        while (writePending) {
          writePending = false;
          if (!loaded && !(touchedWebdav && touchedMaster)) await ensureLoaded();
          const res = await writePosixOsBundle({ ...cache });
          lastError = res.ok ? '' : (res.error || '写入系统凭据库失败');
        }
      } finally {
        writePromise = null;
      }
    })();
  }

  function persistMutation() {
    if (!detected.supported) return;
    if (customMode) {
      const isEmpty = !cache.webdavPassword && !cache.masterPassword;
      if (isEmpty) {
        try { credentialVault.deleteSecret(WEBDAV_BUNDLE_SCOPE); } catch {}
        try { credentialVault.deleteSecret(WEBDAV_PASSWORD_SCOPE); } catch {}
        try { credentialVault.deleteSecret(WEBDAV_ORIGIN_HASH_SCOPE); } catch {}
        try { credentialVault.deleteSecret(WEBDAV_MASTER_PWD_SCOPE); } catch {}
      } else {
        const res = credentialVault.writeSecret(WEBDAV_BUNDLE_SCOPE, JSON.stringify({
          v: 1,
          originHash: cache.originHash,
          webdavPassword: cache.webdavPassword,
          masterPassword: cache.masterPassword
        }), { userName: 'agy-powertools-webdav' });
        if (!res?.ok) throw new Error(res?.error || '无法保存到系统凭据库');
      }
      loaded = true;
      return;
    }
    if (isWinDpapi) {
      if (!cache.webdavPassword && !cache.masterPassword) {
        removeVaultDiskRecord();
        loaded = true;
        return;
      }
      scheduleWinSeal();
      return;
    }
    schedulePosixFlush();
  }

  async function ensureLoaded() {
    if (loaded) return { ok: true, available, bundle: { ...cache } };
    if (loadPromise) return loadPromise;
    if (!detected.supported) {
      loaded = true;
      return { ok: false, available: false, bundle: { ...cache }, error: '系统凭据库不可用' };
    }

    if (customMode) {
      const bRes = credentialVault.readSecret(WEBDAV_BUNDLE_SCOPE);
      if (!bRes?.ok) {
        available = bRes?.available !== false;
        lastError = bRes?.error || '读取系统凭据库失败';
        return { ok: false, available, bundle: { ...cache }, error: lastError };
      }
      let nextBundle = emptyBundle();
      if (bRes.exists && bRes.value) {
        nextBundle = parseBundleJson(bRes.value);
      } else {
        const pRes = credentialVault.readSecret(WEBDAV_PASSWORD_SCOPE);
        const hRes = credentialVault.readSecret(WEBDAV_ORIGIN_HASH_SCOPE);
        const mRes = credentialVault.readSecret(WEBDAV_MASTER_PWD_SCOPE);
        nextBundle = {
          originHash: hRes?.ok && hRes.exists ? (hRes.value || '') : '',
          webdavPassword: pRes?.ok && pRes.exists ? (pRes.value || '') : '',
          masterPassword: mRes?.ok && mRes.exists ? (mRes.value || '') : ''
        };
      }
      if (!touchedWebdav) {
        cache.originHash = nextBundle.originHash;
        cache.webdavPassword = nextBundle.webdavPassword;
      }
      if (!touchedMaster) {
        cache.masterPassword = nextBundle.masterPassword;
      }
      loaded = true;
      return { ok: true, available: true, bundle: { ...cache } };
    }

    if (isWinDpapi) {
      const diskRecord = readVaultDiskRecord();
      if (!diskRecord) {
        loaded = true;
        return { ok: true, available, bundle: { ...cache } };
      }
      warming = true;
      loadPromise = (async () => {
        try {
          const res = await runWinDpapi('unprotect', diskRecord.wrappedKey);
          if (!res.ok) {
            lastError = res.error || '解封本地凭据密钥失败';
            return { ok: false, available, bundle: { ...cache }, error: lastError };
          }
          const keyBuf = Buffer.from(res.data, 'base64');
          if (keyBuf.length !== KEY_BYTES) {
            lastError = '本地凭据密钥长度无效';
            return { ok: false, available, bundle: { ...cache }, error: lastError };
          }
          winVaultKey = keyBuf;
          winWrappedKeyB64 = diskRecord.wrappedKey;
          const decrypted = decryptWithKey(keyBuf, diskRecord);
          if (!touchedWebdav) {
            cache.originHash = decrypted.originHash;
            cache.webdavPassword = decrypted.webdavPassword;
          }
          if (!touchedMaster) {
            cache.masterPassword = decrypted.masterPassword;
          }
          loaded = true;
          lastError = '';
          if (touchedWebdav || touchedMaster) writeWinVaultSync();
          return { ok: true, available: true, bundle: { ...cache } };
        } catch (err) {
          lastError = err?.message || '读取本地加密凭据失败';
          return { ok: false, available, bundle: { ...cache }, error: lastError };
        } finally {
          warming = false;
          loadPromise = null;
        }
      })();
      return loadPromise;
    }

    warming = true;
    loadPromise = (async () => {
      try {
        const res = await readPosixOsBundle();
        available = res.available !== false;
        if (res.ok) {
          lastError = '';
          if (!touchedWebdav) {
            cache.originHash = res.bundle.originHash;
            cache.webdavPassword = res.bundle.webdavPassword;
          }
          if (!touchedMaster) {
            cache.masterPassword = res.bundle.masterPassword;
          }
          loaded = true;
          return { ok: true, available: true, bundle: { ...cache } };
        }
        lastError = res.error || '';
        return { ok: false, available, bundle: { ...cache }, error: lastError };
      } finally {
        warming = false;
        loadPromise = null;
      }
    })();
    return loadPromise;
  }

  return {
    supported: detected.supported,
    backend: detected.backend,

    info() {
      return {
        supported: detected.supported,
        available,
        backend: detected.backend,
        loaded,
        warming,
        lastError
      };
    },

    warm(onLoaded) {
      if (!detected.supported || loaded || loadPromise) return;
      if (isWinDpapi && !readVaultDiskRecord()) {
        loaded = true;
        return;
      }
      void ensureLoaded().then(res => {
        if (res?.ok && typeof onLoaded === 'function') onLoaded(res.bundle);
      }).catch(() => {});
    },

    prepareKey: prepareWinKey,
    hasPersistedFile: () => (isWinDpapi ? Boolean(readVaultDiskRecord()) : true),

    ensureLoaded,

    peekCache() {
      return { loaded, ...cache };
    },

    setWebdavPassword(originHash, password) {
      touchedWebdav = true;
      cache.originHash = String(originHash || '');
      cache.webdavPassword = String(password || '');
      persistMutation();
    },

    clearWebdavPassword() {
      touchedWebdav = true;
      cache.originHash = '';
      cache.webdavPassword = '';
      persistMutation();
    },

    setMasterPassword(password) {
      touchedMaster = true;
      cache.masterPassword = String(password || '');
      persistMutation();
    },

    clearMasterPassword() {
      touchedMaster = true;
      cache.masterPassword = '';
      persistMutation();
    },

    async flush() {
      if (loadPromise) await loadPromise.catch(() => {});
      if (sealPromise) await sealPromise.catch(() => {});
      if (writePromise) await writePromise.catch(() => {});
    },

    clearMemoryOnly() {
      cache = emptyBundle();
      if (winVaultKey) {
        try { winVaultKey.fill(0); } catch {}
        winVaultKey = null;
      }
      winWrappedKeyB64 = '';
      loaded = false;
      touchedWebdav = false;
      touchedMaster = false;
    }
  };
}
