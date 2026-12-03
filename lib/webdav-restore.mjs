import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile, atomicWriteJson } from './atomic-fs.mjs';
import { DEFAULT_SETTINGS, normalizeSettings, stripProxyUrlCredentials } from './settings.mjs';
import {
  ACCOUNT_CONTROL_SETTING_KEYS,
  AI_MODEL_SETTING_KEYS,
  CUSTOM_CSS_MAX_BYTES,
  CUSTOM_I18N_MAX_BYTES,
  WEBDAV_NEVER_SYNC_SETTING_KEYS,
  normalizeEmail,
  readRawAccountsState,
  sanitizeAccountMeta,
  validateWebdavSnapshot
} from './webdav-snapshot.mjs';

function writeSafeTextFile(filePath, content, maxBytes) {
  if (typeof content !== 'string') throw new TypeError('文件内容必须为字符串');
  if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new Error('文件内容超出大小上限');
  if (lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('目标文件不能为符号链接');
  }
  atomicWriteFile(filePath, content, { encoding: 'utf8' });
}

function buildSettingsPatchFromRemote(remoteSettings, { allowAiModels, allowAccountControls }) {
  if (!remoteSettings || typeof remoteSettings !== 'object' || Array.isArray(remoteSettings)) return {};
  const candidate = {};
  for (const [key, rawVal] of Object.entries(remoteSettings)) {
    if (WEBDAV_NEVER_SYNC_SETTING_KEYS.has(key) || !Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
    if (!allowAiModels && AI_MODEL_SETTING_KEYS.has(key)) continue;
    if (!allowAccountControls && ACCOUNT_CONTROL_SETTING_KEYS.has(key)) continue;
    candidate[key] = key === 'proxyUrl' && typeof rawVal === 'string'
      ? (stripProxyUrlCredentials(rawVal).url || '')
      : rawVal;
  }
  const normalized = normalizeSettings(candidate);
  const patch = {};
  for (const key of Object.keys(candidate)) {
    patch[key] = normalized[key];
  }
  return patch;
}

async function restoreAccountsFromSnapshot({ dataDir, remoteAccounts, mode, credentialVault, writeCredentialsBatch = null, removeCredentialsBatch = null }) {
  const localState = readRawAccountsState(dataDir);
  const localList = Array.isArray(localState.accounts) ? localState.accounts : [];
  const localByEmail = new Map();
  const usedIds = new Set();
  for (const item of localList) {
    const email = normalizeEmail(item?.email);
    if (email && !localByEmail.has(email)) localByEmail.set(email, item);
    if (typeof item?.id === 'string' && item.id) usedIds.add(item.id);
  }

  const remoteMeta = Array.isArray(remoteAccounts?.meta) ? remoteAccounts.meta : [];
  const remoteCredsByEmail = new Map();
  if (Array.isArray(remoteAccounts?.credentials)) {
    for (const c of remoteAccounts.credentials) {
      const email = normalizeEmail(c?.email);
      if (email && typeof c?.envelope === 'string' && c.envelope) {
        remoteCredsByEmail.set(email, c.envelope);
      }
    }
  }

  const nextAccounts = [];
  const handledEmails = new Set();
  const pendingWrites = [];
  const targetById = new Map();
  let added = 0;
  let updated = 0;
  let credentialsRestored = 0;
  let credentialsFailed = 0;

  for (const rawRemote of remoteMeta) {
    const r = sanitizeAccountMeta(rawRemote);
    if (!r || handledEmails.has(r.email)) continue;
    handledEmails.add(r.email);
    const existing = localByEmail.get(r.email);
    let target;
    if (existing) {
      updated += 1;
      target = {
        ...existing,
        email: r.email,
        name: r.name || existing.name || '',
        alias: r.alias,
        avatarUrl: r.avatarUrl || existing.avatarUrl || '',
        tier: (r.tier?.id || r.tier?.name) ? r.tier : (existing.tier || { id: '', name: '' }),
        disabled: r.disabled,
        onboardingAccepted: r.onboardingAccepted || Boolean(existing.onboardingAccepted),
        isGcpTos: typeof r.isGcpTos === 'boolean' ? r.isGcpTos : (typeof existing.isGcpTos === 'boolean' ? existing.isGcpTos : null)
      };
    } else {
      added += 1;
      let nextId = r.id;
      if (usedIds.has(nextId)) {
        do { nextId = `acct-${randomUUID().slice(0, 12)}`; } while (usedIds.has(nextId));
      }
      usedIds.add(nextId);
      target = {
        id: nextId,
        email: r.email,
        name: r.name,
        alias: r.alias,
        avatarUrl: r.avatarUrl,
        tier: r.tier,
        groups: [],
        disabled: r.disabled,
        hasCredential: false,
        credHash: '',
        refreshHash: '',
        invalidCredHash: '',
        invalidRefreshHash: '',
        quarantined: false,
        onboardingAccepted: r.onboardingAccepted,
        isGcpTos: r.isGcpTos,
        syncedAtMs: null,
        lastUsedAtMs: null
      };
    }

    const credEnvelope = remoteCredsByEmail.get(r.email);
    if (credEnvelope) {
      pendingWrites.push({ id: target.id, email: target.email, envelope: credEnvelope });
      targetById.set(target.id, target);
    }
    nextAccounts.push(target);
  }

  if (pendingWrites.length > 0) {
    if (typeof writeCredentialsBatch === 'function') {
      const resMap = await writeCredentialsBatch(pendingWrites);
      for (const item of pendingWrites) {
        const target = targetById.get(item.id);
        const written = resMap?.get?.(item.id);
        if (target && written?.ok) {
          target.hasCredential = true;
          if (written.hash) target.credHash = written.hash;
          if (written.refreshHash) target.refreshHash = written.refreshHash;
          target.quarantined = false;
          target.invalidCredHash = '';
          target.invalidRefreshHash = '';
          credentialsRestored += 1;
        } else {
          credentialsFailed += 1;
        }
      }
    } else if (credentialVault && typeof credentialVault.writeTargetEnvelope === 'function') {
      for (const item of pendingWrites) {
        const target = targetById.get(item.id);
        try {
          const written = credentialVault.writeTargetEnvelope(credentialVault.targetFor(item.id), item.envelope, {
            expectedEmail: item.email
          });
          if (target && written?.ok) {
            target.hasCredential = true;
            if (written.hash) target.credHash = written.hash;
            if (written.refreshHash) target.refreshHash = written.refreshHash;
            target.quarantined = false;
            target.invalidCredHash = '';
            target.invalidRefreshHash = '';
            credentialsRestored += 1;
          } else {
            credentialsFailed += 1;
          }
        } catch {
          credentialsFailed += 1;
        }
      }
    }
  }

  const removeIds = [];
  for (const localItem of localList) {
    const email = normalizeEmail(localItem?.email);
    if (!email || handledEmails.has(email)) continue;
    const isActive = localState.activeId && localItem.id === localState.activeId;
    if (mode === 'merge' || isActive) {
      nextAccounts.push(localItem);
    } else if (localItem.id) {
      removeIds.push(localItem.id);
    }
  }
  if (removeIds.length > 0) {
    if (typeof removeCredentialsBatch === 'function') {
      try { await removeCredentialsBatch(removeIds); } catch {}
    } else {
      for (const id of removeIds) {
        try { credentialVault?.removeSaved?.(id); } catch {}
      }
    }
  }

  const nextActiveId = nextAccounts.some(a => a.id === localState.activeId)
    ? localState.activeId
    : (nextAccounts[0]?.id || '');

  atomicWriteJson(join(dataDir, 'accounts.json'), {
    version: 2,
    activeId: nextActiveId,
    pendingAlias: localState.pendingAlias || '',
    pendingSwitch: localState.pendingSwitch || null,
    lastAutoSwitchAtMs: Number.isFinite(localState.lastAutoSwitchAtMs) ? localState.lastAutoSwitchAtMs : 0,
    accounts: nextAccounts
  }, { mode: 0o600 });

  return { applied: true, total: nextAccounts.length, added, updated, credentialsRestored, credentialsFailed };
}

function restoreAiProvidersFromSnapshot({ aiProvidersStore, remoteAiProviders, mode }) {
  if (!aiProvidersStore || typeof aiProvidersStore.list !== 'function') {
    return { applied: false, total: 0, added: 0, updated: 0 };
  }
  const remoteList = Array.isArray(remoteAiProviders?.providers) ? remoteAiProviders.providers : [];
  const localList = aiProvidersStore.list();
  const localById = new Map(localList.map(p => [p.id, p]));
  const remoteIds = new Set();
  let added = 0;
  let updated = 0;

  for (const rawProv of remoteList) {
    if (!rawProv || typeof rawProv !== 'object') continue;
    const existing = rawProv.id ? localById.get(rawProv.id) : null;
    if (existing && mode === 'merge') {
      const localUpdated = Number(existing.updatedAt) || 0;
      const remoteUpdated = Number(rawProv.updatedAt) || 0;
      if (localUpdated > remoteUpdated) {
        remoteIds.add(existing.id);
        continue;
      }
    }
    const res = aiProvidersStore.upsert(rawProv);
    if (res?.ok) {
      remoteIds.add(res.provider.id);
      if (existing) updated += 1;
      else added += 1;
    }
  }

  if (mode === 'replace') {
    for (const localProv of localList) {
      if (!remoteIds.has(localProv.id)) {
        aiProvidersStore.remove(localProv.id);
      }
    }
  }

  const finalProviders = aiProvidersStore.list();
  return { applied: true, total: finalProviders.length, added, updated, validProviderIds: new Set(finalProviders.map(p => p.id)) };
}

export async function applyWebdavSnapshotRestore({
  snapshot,
  mode = 'merge',
  dataDir,
  settingsStore,
  aiProvidersStore,
  credentialVault,
  writeCredentialsBatch = null,
  removeCredentialsBatch = null
}) {
  validateWebdavSnapshot(snapshot);
  const effectiveMode = mode === 'replace' ? 'replace' : 'merge';
  const inc = snapshot.included || {};
  const result = {
    mode: effectiveMode,
    settingsAppliedCount: 0,
    customCssApplied: false,
    customI18nApplied: false,
    accounts: { applied: false, total: 0, added: 0, updated: 0, credentialsRestored: 0, credentialsFailed: 0 },
    aiProviders: { applied: false, total: 0, added: 0, updated: 0 }
  };

  let aiRestoreValidIds = null;
  if (inc.aiProviders && snapshot.aiProviders) {
    const aiRes = restoreAiProvidersFromSnapshot({
      aiProvidersStore,
      remoteAiProviders: snapshot.aiProviders,
      mode: effectiveMode
    });
    aiRestoreValidIds = aiRes.validProviderIds || null;
    result.aiProviders = {
      applied: aiRes.applied,
      total: aiRes.total,
      added: aiRes.added,
      updated: aiRes.updated
    };
  }

  const settingsPatch = {};
  if (inc.settings && snapshot.settings) {
    Object.assign(settingsPatch, buildSettingsPatchFromRemote(snapshot.settings, {
      allowAiModels: Boolean(inc.aiProviders),
      allowAccountControls: Boolean(inc.accountsMeta)
    }));
  }
  if (inc.aiProviders && snapshot.aiProviders?.modelAssignments && typeof snapshot.aiProviders.modelAssignments === 'object') {
    const assignPatch = buildSettingsPatchFromRemote(snapshot.aiProviders.modelAssignments, {
      allowAiModels: true,
      allowAccountControls: false
    });
    Object.assign(settingsPatch, assignPatch);
  }
  if (aiRestoreValidIds) {
    for (const key of AI_MODEL_SETTING_KEYS) {
      const ref = settingsPatch[key];
      if (typeof ref === 'string' && ref.includes('::')) {
        const providerId = ref.slice(0, ref.indexOf('::')).trim();
        if (providerId && !aiRestoreValidIds.has(providerId)) settingsPatch[key] = '';
      }
    }
  }
  if (Object.keys(settingsPatch).length > 0) {
    settingsStore.set(settingsPatch);
    result.settingsAppliedCount = Object.keys(settingsPatch).length;
  }

  if (inc.customCss && snapshot.customCss && typeof snapshot.customCss === 'object') {
    const cssPath = join(dataDir, 'custom.css');
    if (snapshot.customCss.exists) {
      writeSafeTextFile(cssPath, String(snapshot.customCss.content || ''), CUSTOM_CSS_MAX_BYTES);
      result.customCssApplied = true;
    } else if (effectiveMode === 'replace') {
      writeSafeTextFile(cssPath, '', CUSTOM_CSS_MAX_BYTES);
      result.customCssApplied = true;
    }
  }

  if (inc.customI18n && snapshot.customI18n && typeof snapshot.customI18n === 'object') {
    const i18nPath = join(dataDir, 'custom-i18n.json');
    if (snapshot.customI18n.exists) {
      const rawContent = String(snapshot.customI18n.content || '');
      if (rawContent.trim()) {
        JSON.parse(rawContent);
        writeSafeTextFile(i18nPath, rawContent, CUSTOM_I18N_MAX_BYTES);
        result.customI18nApplied = true;
      }
    } else if (effectiveMode === 'replace' && existsSync(i18nPath)) {
      writeSafeTextFile(i18nPath, '{}\n', CUSTOM_I18N_MAX_BYTES);
      result.customI18nApplied = true;
    }
  }

  if ((inc.accountsMeta || inc.accountsCredentials) && snapshot.accounts) {
    result.accounts = await restoreAccountsFromSnapshot({
      dataDir,
      remoteAccounts: snapshot.accounts,
      mode: effectiveMode,
      credentialVault,
      writeCredentialsBatch,
      removeCredentialsBatch
    });
  }

  return {
    ...result,
    settings: settingsStore.get()
  };
}
