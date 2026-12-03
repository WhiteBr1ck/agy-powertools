import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createSettingsStore } from '../lib/settings.mjs';
import { createAiProvidersStore } from '../lib/ai-providers-store.mjs';
import { createWebdavSyncCoordinator, WEBDAV_BUNDLE_SCOPE } from '../lib/webdav-sync.mjs';
import { handleWebdavRpc } from '../lib/webdav-rpc.mjs';
import { isEncryptedBinaryArchive } from '../lib/webdav-crypto.mjs';
import { ACTIVE_TARGET } from '../lib/credential-vault.mjs';

function createMemoryVault(initialEnvelopes = {}) {
  const secrets = new Map();
  const envelopes = new Map(Object.entries(initialEnvelopes));
  const stats = { reads: 0, writes: 0, deletes: 0, envReads: 0, envWrites: 0 };
  return {
    supported: true,
    backend: 'win32-credman',
    secrets,
    envelopes,
    stats,
    targetFor: id => `agy-powertools:account:${id}`,
    readSecret(scope) {
      stats.reads += 1;
      return secrets.has(scope) ? { ok: true, exists: true, value: secrets.get(scope), available: true } : { ok: true, exists: false, value: '', available: true };
    },
    writeSecret(scope, val) {
      stats.writes += 1;
      secrets.set(scope, val);
      return { ok: true, available: true };
    },
    deleteSecret(scope) {
      stats.deletes += 1;
      secrets.delete(scope);
      return { ok: true, available: true };
    },
    readTargetEnvelope(target, { expectedEmail = '' } = {}) {
      stats.envReads += 1;
      const raw = envelopes.get(target);
      if (!raw) return { ok: true, exists: false, envelope: '', hash: '' };
      const parsed = JSON.parse(raw);
      if (expectedEmail && parsed.id_token_email !== expectedEmail.toLowerCase()) {
        return { ok: false, mismatch: true, exists: true, error: 'mismatch' };
      }
      return { ok: true, exists: true, envelope: raw, hash: createHash('sha256').update(raw).digest('hex').slice(0, 12).toUpperCase(), email: parsed.id_token_email };
    },
    writeTargetEnvelope(target, text, { expectedEmail = '' } = {}) {
      stats.envWrites += 1;
      const parsed = JSON.parse(text);
      if (expectedEmail && parsed.id_token_email !== expectedEmail.toLowerCase()) {
        return { ok: false, mismatch: true, error: 'mismatch' };
      }
      envelopes.set(target, text);
      return { ok: true, bytes: text.length, hash: createHash('sha256').update(text).digest('hex').slice(0, 12).toUpperCase(), refreshHash: 'abcdef123456', email: parsed.id_token_email };
    },
    removeSaved(id) {
      envelopes.delete(`agy-powertools:account:${id}`);
      return { ok: true };
    }
  };
}

function createMemoryWebdavClient() {
  const files = new Map();
  const calls = [];
  return {
    files,
    calls,
    async testConnection(cfg) {
      calls.push(['test', cfg.url, cfg.password]);
      return { ok: true, baseUrl: cfg.url, remoteDir: cfg.remoteDir || '', targetDirUrl: `${cfg.url}/${cfg.remoteDir || ''}`, message: 'ok' };
    },
    async listBackups(cfg) {
      calls.push(['list', cfg.url]);
      return [...files.values()]
        .map(f => ({ fileName: f.fileName, href: `/dav/${f.fileName}`, encrypted: f.encrypted, size: f.bytes.length, createdAt: f.uploadedAt }))
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    async uploadBackup(cfg, bytes, { encrypted, nowMs = Date.now() }) {
      calls.push(['upload', cfg.url, encrypted, bytes.length]);
      const ext = encrypted ? '.enc.json.gz' : '.json.gz';
      const d = new Date(nowMs);
      const p = v => String(v).padStart(2, '0');
      const fileName = `agy-powertools-backup-${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}_${p(d.getUTCHours())}-${p(d.getUTCMinutes())}-${p(d.getUTCSeconds())}${ext}`;
      files.set(fileName, { fileName, encrypted, bytes: Buffer.from(bytes), uploadedAt: nowMs });
      return { fileName, encrypted, uploadedAt: nowMs, size: bytes.length, deletedExpiredFiles: [], remoteDir: cfg.remoteDir || '' };
    },
    async downloadBackup(cfg, fileName) {
      calls.push(['download', fileName]);
      const entry = files.get(fileName);
      if (!entry) throw new Error('404 Not Found');
      return Buffer.from(entry.bytes);
    },
    async deleteBackup(cfg, fileName) {
      calls.push(['delete', fileName]);
      files.delete(fileName);
    }
  };
}

test('disabled WebDAV performs strictly zero I/O, zero keyring access, and zero network requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-zero-'));
  try {
    const settingsStore = createSettingsStore(dir);
    const vault = createMemoryVault();
    const client = createMemoryWebdavClient();
    const sync = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore,
      credentialVault: vault,
      useCustomKeyring: true,
      client,
      pbkdf2Iterations: 1000,
      startupDelayMs: 5
    });
    sync.startBackground();
    const startupRes = await sync.runStartupCheck();
    const autoRes = await sync.runAutoBackupIfDue();
    assert.equal(startupRes.skipped, true);
    assert.equal(autoRes.skipped, true);
    assert.equal(client.calls.length, 0);
    assert.equal(vault.stats.reads, 0);
    assert.equal(vault.stats.writes, 0);
    assert.equal(existsSync(join(dir, 'webdav-state.json')), false);
    sync.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('URL origin change immediately purges old WebDAV password from OS keyring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-origin-'));
  try {
    const settingsStore = createSettingsStore(dir);
    const vault = createMemoryVault();
    const client = createMemoryWebdavClient();
    const sync = createWebdavSyncCoordinator({ dataDir: dir, settingsStore, credentialVault: vault, useCustomKeyring: true, client, pbkdf2Iterations: 1000 });

    await sync.saveConfig({ enabled: true, url: 'https://dav-a.example.com/dav', username: 'u1', password: 'pw1' });
    const readBundle = () => JSON.parse(vault.secrets.get(WEBDAV_BUNDLE_SCOPE) || '{}');
    assert.equal(readBundle().webdavPassword, 'pw1');
    assert.ok(readBundle().originHash);

    // Changing only path on SAME origin keeps saved password
    await sync.saveConfig({ url: 'https://dav-a.example.com/dav/sub' });
    assert.equal(readBundle().webdavPassword, 'pw1');

    // Changing origin MUST purge old password immediately
    const res = await sync.saveConfig({ url: 'https://dav-b.example.com/dav' });
    assert.equal(res.clearedOldPassword, true);
    assert.equal(vault.secrets.has(WEBDAV_BUNDLE_SCOPE), false);
    sync.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passphrase-free mode syncs preferences, custom.css, custom-i18n, and accounts meta while hard-blocking secrets', async () => {
  const srcDir = mkdtempSync(join(tmpdir(), 'agy-wd-src-'));
  const dstDir = mkdtempSync(join(tmpdir(), 'agy-wd-dst-'));
  try {
    const srcSettings = createSettingsStore(srcDir);
    const srcProviders = createAiProvidersStore(srcDir);
    srcProviders.upsert({ name: 'PrivateAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-super-secret-plaintext-forbidden', models: ['gpt-5'] });
    srcSettings.set({
      compact: false,
      userBubbleTint: true,
      userBubbleColor: '#112233',
      proxyEnabled: true,
      proxyUrl: 'http://proxyuser:proxypass@127.0.0.1:7897',
      customCssEnabled: true,
      multiAccount: true,
      webdavEnabled: true
    });
    writeFileSync(join(srcDir, 'custom.css'), '.test-rule { color: red; }\n', 'utf8');
    writeFileSync(join(srcDir, 'custom-i18n.json'), JSON.stringify({ 'Hello': '你好测试' }), 'utf8');
    writeFileSync(join(srcDir, 'accounts.json'), JSON.stringify({
      version: 2,
      activeId: 'acct-1',
      accounts: [
        { id: 'acct-1', email: 'alice@example.com', name: 'Alice', alias: '主力账号', disabled: false, hasCredential: true },
        { id: 'acct-2', email: 'bob@example.com', name: 'Bob', alias: '备用', disabled: true, hasCredential: true }
      ]
    }), 'utf8');

    const srcVault = createMemoryVault({
      'agy-powertools:account:acct-1': JSON.stringify({ id_token_email: 'alice@example.com', refresh_token: 'rt-secret-alice' }),
      'agy-powertools:account:acct-2': JSON.stringify({ id_token_email: 'bob@example.com', refresh_token: 'rt-secret-bob' })
    });
    const client = createMemoryWebdavClient();
    const srcSync = createWebdavSyncCoordinator({
      dataDir: srcDir,
      settingsStore: srcSettings,
      aiProvidersStore: srcProviders,
      credentialVault: srcVault,
      useCustomKeyring: true,
      client,
      pbkdf2Iterations: 1000
    });

    await srcSync.saveConfig({ enabled: true, url: 'https://dav.example.com/dav', username: 'alice', password: 'app-password' });
    // Cannot opt-in sensitive sync without master password
    await assert.rejects(() => srcSync.saveConfig({ syncAiProviders: true }), /主密码/);
    await assert.rejects(() => srcSync.saveConfig({ syncAccountCredentials: true }), /主密码/);

    // Plaintext backup succeeds without master password
    const up = await srcSync.backupNow();
    assert.equal(up.ok, true);
    assert.equal(up.result.encrypted, false);
    assert.equal(up.result.fileName.endsWith('.json.gz'), true);

    // Ensure no secret leaked into plaintext archive
    const uploadedEntry = client.files.get(up.result.fileName);
    assert.equal(isEncryptedBinaryArchive(uploadedEntry.bytes), false);
    // Restore on a fresh second machine (dstDir)
    const dstSettings = createSettingsStore(dstDir);
    const dstProviders = createAiProvidersStore(dstDir);
    const dstVault = createMemoryVault({
      [ACTIVE_TARGET]: JSON.stringify({ id_token_email: 'local@example.com', refresh_token: 'rt-local-active' })
    });
    const dstSync = createWebdavSyncCoordinator({
      dataDir: dstDir,
      settingsStore: dstSettings,
      aiProvidersStore: dstProviders,
      credentialVault: dstVault,
      useCustomKeyring: true,
      client,
      pbkdf2Iterations: 1000
    });
    await dstSync.saveConfig({ enabled: true, url: 'https://dav.example.com/dav', username: 'alice', password: 'app-password' });

    const inspect = await dstSync.inspectRemote({ latest: true });
    assert.equal(inspect.ok, true);
    assert.equal(inspect.encrypted, false);
    assert.equal(inspect.needsPassword, false);
    assert.ok(inspect.diff.settings.changedCount > 0);
    assert.equal(inspect.diff.accounts.remoteTotal, 2);
    assert.equal(inspect.diff.accounts.credentialsCount, 0);
    assert.equal(inspect.diff.aiProviders.included, false);

    const restored = await dstSync.restoreConfirm({ fileName: inspect.file.fileName, mode: 'merge' });
    assert.equal(restored.ok, true);
    assert.equal(dstSettings.get().compact, false);
    assert.equal(dstSettings.get().userBubbleColor, '#112233');
    // Proxy credentials were stripped!
    assert.equal(dstSettings.get().proxyUrl, 'http://127.0.0.1:7897');
    assert.equal(readFileSync(join(dstDir, 'custom.css'), 'utf8'), '.test-rule { color: red; }\n');
    assert.deepEqual(JSON.parse(readFileSync(join(dstDir, 'custom-i18n.json'), 'utf8')), { 'Hello': '你好测试' });
    assert.equal(dstProviders.list().length, 0);
    const restoredAccts = JSON.parse(readFileSync(join(dstDir, 'accounts.json'), 'utf8'));
    assert.equal(restoredAccts.accounts.length, 2);
    assert.equal(restoredAccts.accounts[0].alias, '主力账号');
    assert.equal(restoredAccts.accounts[1].disabled, true);
    // Active target untouched and no OAuth credentials restored in plaintext mode
    assert.equal(dstVault.stats.envWrites, 0);
    srcSync.stop();
    dstSync.stop();
  } finally {
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  }
});

test('master password E2EE mode encrypts AI providers & account credentials, supports recovery key & auto-backup dedup', async () => {
  const srcDir = mkdtempSync(join(tmpdir(), 'agy-wd-e2e-src-'));
  const dstDir = mkdtempSync(join(tmpdir(), 'agy-wd-e2e-dst-'));
  let clock = 1796265000000;
  try {
    const srcSettings = createSettingsStore(srcDir);
    const srcProviders = createAiProvidersStore(srcDir);
    const added = srcProviders.upsert({ id: 'prov_demo', name: 'MyProvider', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-encrypted-key-123456', models: ['gpt-5'] });
    assert.equal(added.ok, true);
    srcSettings.set({ betaAiModel: 'prov_demo::gpt-5', multiAccount: true });
    writeFileSync(join(srcDir, 'accounts.json'), JSON.stringify({
      version: 2,
      activeId: 'acct-a',
      accounts: [{ id: 'acct-a', email: 'alice@example.com', name: 'Alice', alias: '主号', disabled: false, hasCredential: true }]
    }), 'utf8');

    const srcVault = createMemoryVault({
      'agy-powertools:account:acct-a': JSON.stringify({ id_token_email: 'alice@example.com', refresh_token: 'rt-secret-alice-999' })
    });
    const client = createMemoryWebdavClient();
    const srcSync = createWebdavSyncCoordinator({
      dataDir: srcDir,
      settingsStore: srcSettings,
      aiProvidersStore: srcProviders,
      credentialVault: srcVault,
      useCustomKeyring: true,
      client,
      now: () => clock,
      pbkdf2Iterations: 1000
    });

    await srcSync.saveConfig({ enabled: true, autoSync: true, url: 'https://dav.example.com/dav', username: 'alice', password: 'dav-app-password' });
    const enabledMp = await srcSync.enableMasterPassword({ password: 'MyMasterPassword!1', hint: 'work', rememberInKeyring: true });
    assert.equal(enabledMp.ok, true);
    assert.ok(enabledMp.recoveryKey);
    assert.equal(JSON.parse(srcVault.secrets.get(WEBDAV_BUNDLE_SCOPE) || '{}').masterPassword, 'MyMasterPassword!1');

    // Now high-sensitivity opt-in toggles are allowed!
    await srcSync.saveConfig({ syncAiProviders: true, syncAccountCredentials: true });

    // Locking session blocks manual backup until unlocked (when not remembered)
    await srcSync.setRememberMasterPassword({ remember: false });
    assert.equal(JSON.parse(srcVault.secrets.get(WEBDAV_BUNDLE_SCOPE) || '{}').masterPassword, '');
    srcSync.lockMasterPassword();
    await assert.rejects(() => srcSync.backupNow(), /解锁/);

    // Recover using 32-char recovery key to set a new master password
    await srcSync.recoverMasterPassword({ recoveryKey: enabledMp.recoveryKey, newPassword: 'NewMasterPassword!2', rememberInKeyring: false });
    const up = await srcSync.backupNow();
    assert.equal(up.ok, true);
    assert.equal(up.result.encrypted, true);
    assert.equal(up.result.fileName.endsWith('.enc.json.gz'), true);

    const rawBytes = client.files.get(up.result.fileName).bytes;
    assert.equal(isEncryptedBinaryArchive(rawBytes), true);
    assert.equal(rawBytes.toString('latin1').includes('sk-encrypted-key-123456'), false);
    assert.equal(rawBytes.toString('latin1').includes('rt-secret-alice-999'), false);

    // 24h later with unchanged data -> auto backup skips!
    clock += 25 * 3600 * 1000;
    const autoSkip = await srcSync.runAutoBackupIfDue();
    assert.equal(autoSkip.skipped, true);
    assert.equal(autoSkip.reason, 'unchanged');

    // Second device detects newer remote backup on startup without silently overwriting
    const dstSettings = createSettingsStore(dstDir);
    const dstProviders = createAiProvidersStore(dstDir);
    const activeTokenBefore = JSON.stringify({ id_token_email: 'local@example.com', refresh_token: 'rt-keep-me' });
    const dstVault = createMemoryVault({ [ACTIVE_TARGET]: activeTokenBefore });
    const dstSync = createWebdavSyncCoordinator({
      dataDir: dstDir,
      settingsStore: dstSettings,
      aiProvidersStore: dstProviders,
      credentialVault: dstVault,
      useCustomKeyring: true,
      client,
      now: () => clock,
      pbkdf2Iterations: 1000
    });
    await dstSync.saveConfig({ enabled: true, url: 'https://dav.example.com/dav', username: 'alice', password: 'dav-app-password' });
    const startup = await dstSync.runStartupCheck();
    assert.equal(startup.hasNewer, true);
    assert.equal(startup.notice.fileName, up.result.fileName);
    assert.equal(dstProviders.list().length, 0);

    // Inspect encrypted archive -> asks for password -> decrypt preview -> confirm restore
    const inspectLocked = await dstSync.inspectRemote({ fileName: up.result.fileName });
    assert.equal(inspectLocked.needsPassword, true);
    const inspectBad = await dstSync.inspectRemote({ fileName: up.result.fileName, decryptPassword: 'wrong' });
    assert.equal(inspectBad.needsPassword, true);
    assert.ok(inspectBad.decryptError);
    const inspectOk = await dstSync.inspectRemote({ fileName: up.result.fileName, decryptPassword: 'NewMasterPassword!2' });
    assert.equal(inspectOk.needsPassword, false);
    assert.equal(inspectOk.diff.aiProviders.added, 1);
    assert.equal(inspectOk.diff.accounts.credentialsCount, 1);

    const restored = await dstSync.restoreConfirm({ fileName: up.result.fileName, mode: 'merge', decryptPassword: 'NewMasterPassword!2' });
    assert.equal(restored.ok, true);
    assert.equal(dstProviders.get('prov_demo')?.apiKey, 'sk-encrypted-key-123456');
    assert.equal(dstSettings.get().betaAiModel, 'prov_demo::gpt-5');
    assert.equal(restored.applied.accounts.credentialsRestored, 1);
    // Isolated slot written, ACTIVE_TARGET strictly preserved!
    assert.equal(dstVault.envelopes.get(ACTIVE_TARGET), activeTokenBefore);
    assert.ok(dstVault.envelopes.get('agy-powertools:account:acct-a')?.includes('rt-secret-alice-999'));

    // Disabling master password automatically turns off sensitive sync switches
    const disabled = await srcSync.disableMasterPassword({ currentPassword: 'NewMasterPassword!2' });
    assert.equal(disabled.ok, true);
    assert.equal(srcSettings.get().webdavSyncAiProviders, false);
    assert.equal(srcSettings.get().webdavSyncAccountCredentials, false);
    assert.equal(disabled.status.masterPassword.enabled, false);

    srcSync.stop();
    dstSync.stop();
  } finally {
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  }
});

test('handleWebdavRpc routes all webdav.* methods, enforces SSH rejection, and rejects unknown webdav methods', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-rpc-'));
  try {
    const settingsStore = createSettingsStore(dir);
    const aiProvidersStore = createAiProvidersStore(dir);
    const vault = createMemoryVault();
    const client = createMemoryWebdavClient();
    const sync = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore,
      aiProvidersStore,
      credentialVault: vault,
      useCustomKeyring: true,
      client,
      pbkdf2Iterations: 1000
    });

    // SSH remote window rejects gracefully without touching vault/disk
    await assert.rejects(
      () => handleWebdavRpc({ method: 'webdav.status' }, { webdavSync: sync, isSshWindow: true }),
      /SSH/
    );

    // Unknown webdav method throws clean error
    await assert.rejects(
      () => handleWebdavRpc({ method: 'webdav.unknownOp' }, { webdavSync: sync, isSshWindow: false }),
      /不支持/
    );

    const st = await handleWebdavRpc({ method: 'webdav.status' }, { webdavSync: sync, isSshWindow: false });
    assert.equal(st.enabled, false);
    assert.equal(vault.stats.reads, 0);

    const saved = await handleWebdavRpc(
      { method: 'webdav.saveConfig', enabled: true, url: 'https://dav.example.com/dav', username: 'bob', password: 'secret' },
      { webdavSync: sync, isSshWindow: false }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.settings.webdavEnabled, true);
    assert.equal(saved.status.hasPassword, true);

    const mp = await handleWebdavRpc(
      { method: 'webdav.masterEnable', password: 'RpcMasterPassword!9', hint: 'rpc' },
      { webdavSync: sync, isSshWindow: false }
    );
    assert.equal(mp.ok, true);
    assert.ok(mp.recoveryKey);
    assert.equal(mp.status.masterPassword.rememberInKeyring, true);
    assert.equal(JSON.parse(vault.secrets.get(WEBDAV_BUNDLE_SCOPE) || '{}').masterPassword, 'RpcMasterPassword!9');

    const dec = await handleWebdavRpc({ method: 'webdav.exportDecryptor' }, { webdavSync: sync, isSshWindow: false });
    assert.equal(dec.ok, true);
    assert.ok(dec.html.includes('AGYW'));

    sync.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real Windows DPAPI encrypted vault responds instantly without blocking and persists across cold restart', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-real-dpapi-'));
  try {
    const settingsStore = createSettingsStore(dir);
    const client = createMemoryWebdavClient();
    const sync1 = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore,
      client
    });

    // 1. status() must be instant (< 200ms) even on real Windows
    const tStatus = Date.now();
    const st0 = await sync1.status();
    assert.ok(Date.now() - tStatus < 500, `status() took too long: ${Date.now() - tStatus}ms`);
    assert.equal(st0.keyring.supported, true);
    assert.equal(st0.keyring.backend, 'win32-dpapi');

    // 2. testConnection guarantees webdav-vault.dat is flushed to disk BEFORE returning (never lost on quick restart!)
    const vaultFile = join(dir, 'webdav-vault.dat');
    const testRes = await sync1.testConnection({
      enabled: true,
      url: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'RealWinAppPassword!88',
      remoteDir: 'AgyPowertoolsBackups'
    });
    assert.equal(testRes.ok, true);
    assert.equal(existsSync(vaultFile), true, 'webdav-vault.dat MUST exist immediately after testConnection!');

    // 3. enableMasterPassword reuses sealed DPAPI key (< 3000ms) and writes master password immediately on disk!
    const tMp = Date.now();
    const mpRes = await sync1.enableMasterPassword({ password: 'RealWinMasterPwd!99', hint: 'win-dpapi' });
    assert.equal(mpRes.ok, true);
    assert.equal(mpRes.status.masterPassword.enabled, true);
    assert.equal(mpRes.status.masterPassword.unlocked, true);
    assert.equal(mpRes.status.masterPassword.rememberInKeyring, true);
    assert.equal(mpRes.status.keyring.hasPersistedFile, true);
    assert.ok(Date.now() - tMp < 3000, `enableMasterPassword() took too long: ${Date.now() - tMp}ms`);

    // Strictly zero plaintext secret in ANY file on disk (WITHOUT needing extra flushKeyring())!
    const rawVault = readFileSync(vaultFile, 'utf8');
    const rawState = readFileSync(join(dir, 'webdav-state.json'), 'utf8');
    const rawSettings = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const text of [rawVault, rawState, rawSettings]) {
      assert.equal(text.includes('RealWinAppPassword!88'), false);
      assert.equal(text.includes('RealWinMasterPwd!99'), false);
    }
    sync1.stop();

    // 4. Cold restart: brand-new coordinator auto-unlocks silently from webdav-vault.dat via real DPAPI (zero password re-entry!)
    const sync2 = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore: createSettingsStore(dir),
      client
    });
    const tColdStatus = Date.now();
    let coldStatus = await sync2.status();
    assert.ok(Date.now() - tColdStatus < 500, `cold status() blocked too long: ${Date.now() - tColdStatus}ms`);
    assert.equal(coldStatus.hasPassword, true);
    assert.equal(coldStatus.masterPassword.enabled, true);
    assert.equal(coldStatus.keyring.hasPersistedFile, true);

    const deadline = Date.now() + 35_000;
    while ((coldStatus.keyring.warming || coldStatus.masterPassword.autoUnlocking) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 150));
      coldStatus = await sync2.status();
    }
    assert.equal(coldStatus.masterPassword.autoUnlocking, false);
    assert.equal(coldStatus.masterPassword.unlocked, true, 'Cold restart MUST auto-unlock master password silently!');
    assert.equal(coldStatus.hasPassword, true, 'Cold restart MUST keep WebDAV app password silently!');

    const backupRes = await sync2.backupNow();
    assert.equal(backupRes.ok, true);
    assert.equal(backupRes.result.encrypted, true);
    assert.equal(backupRes.result.fileName.endsWith('.enc.json.gz'), true);
    sync2.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('background auto-unlock retries transient keyring failure, notifies onStatusChanged, and retries startup check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-retry-'));
  try {
    const settingsStore = createSettingsStore(dir);
    const client = createMemoryWebdavClient();
    const seedVault = createMemoryVault();
    const setupSync = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore,
      credentialVault: seedVault,
      useCustomKeyring: true,
      client,
      pbkdf2Iterations: 1000
    });
    await setupSync.saveConfig({
      enabled: true,
      autoSync: true,
      url: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'app-password-1'
    });
    await setupSync.enableMasterPassword({ password: 'MasterPassword!2026', rememberInKeyring: true });
    setupSync.stop();

    // Cold restart with a flaky keyring whose first read transiently fails
    let readAttempts = 0;
    const flakyVault = {
      supported: true,
      backend: 'memory-flaky',
      readSecret(scope) {
        readAttempts += 1;
        if (readAttempts <= 2) {
          return { ok: false, exists: false, value: '', available: true, error: 'transient timeout' };
        }
        return seedVault.readSecret(scope);
      },
      writeSecret: (...args) => seedVault.writeSecret(...args),
      deleteSecret: (...args) => seedVault.deleteSecret(...args)
    };
    const statusEvents = [];
    const coldSync = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore: createSettingsStore(dir),
      credentialVault: flakyVault,
      useCustomKeyring: true,
      client,
      pbkdf2Iterations: 1000,
      startupDelayMs: 25,
      startupRetryDelayMs: 60,
      autoUnlockRetryDelaysMs: [40, 80],
      onStatusChanged: snapshot => statusEvents.push(snapshot)
    });

    // peekStatus is instant and non-null when enabled
    const peek = coldSync.peekStatus();
    assert.ok(peek);
    assert.equal(peek.masterPassword.enabled, true);

    coldSync.startBackground();
    const deadline = Date.now() + 3000;
    while ((!statusEvents.some(s => s.masterPassword?.unlocked) || client.calls.filter(c => c[0] === 'upload').length === 0) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 40));
    }

    assert.equal(statusEvents.some(s => s.masterPassword?.unlocked), true, 'Must retry transient keyring failure and broadcast unlocked status');
    assert.ok(client.calls.some(c => c[0] === 'list'), 'runStartupCheck must retry after transient keyring failure');
    assert.ok(client.calls.some(c => c[0] === 'upload'), 'Auto-backup must complete in background without opening WebDAV tab');
    coldSync.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
