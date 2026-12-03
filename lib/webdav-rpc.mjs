export async function handleWebdavRpc(request, { webdavSync, isSshWindow = false } = {}) {
  if (isSshWindow) {
    throw new Error('SSH 远端窗口暂不支持配置 WebDAV 同步');
  }
  if (!webdavSync) {
    throw new Error('WebDAV 同步服务未就绪');
  }
  const method = String(request?.method || '');
  switch (method) {
    case 'webdav.status':
      return webdavSync.status({ probeKeyring: request.probeKeyring !== false });
    case 'webdav.saveConfig':
      return webdavSync.saveConfig(request.config && typeof request.config === 'object' ? request.config : request);
    case 'webdav.test':
      return webdavSync.testConnection(request.config && typeof request.config === 'object' ? request.config : request);
    case 'webdav.list':
      return webdavSync.listBackups();
    case 'webdav.backupNow':
      return webdavSync.backupNow({
        trigger: 'manual',
        passwordOverride: typeof request.password === 'string' ? request.password : ''
      });
    case 'webdav.inspectRemote':
      return webdavSync.inspectRemote({
        fileName: typeof request.fileName === 'string' ? request.fileName : '',
        latest: request.latest === true,
        decryptPassword: typeof request.decryptPassword === 'string' ? request.decryptPassword : ''
      });
    case 'webdav.restoreConfirm':
      return webdavSync.restoreConfirm({
        fileName: typeof request.fileName === 'string' ? request.fileName : '',
        mode: request.mode === 'replace' ? 'replace' : 'merge',
        decryptPassword: typeof request.decryptPassword === 'string' ? request.decryptPassword : ''
      });
    case 'webdav.deleteBackup':
      return webdavSync.deleteBackup(typeof request.fileName === 'string' ? request.fileName : '');
    case 'webdav.dismissNotice':
      return webdavSync.dismissNotice(typeof request.fileName === 'string' ? request.fileName : '');
    case 'webdav.masterEnable':
      return webdavSync.enableMasterPassword({
        password: typeof request.password === 'string' ? request.password : '',
        hint: typeof request.hint === 'string' ? request.hint : '',
        ...(typeof request.rememberInKeyring === 'boolean' ? { rememberInKeyring: request.rememberInKeyring } : {})
      });
    case 'webdav.masterUnlock':
      return webdavSync.unlockMasterPassword({
        password: typeof request.password === 'string' ? request.password : '',
        ...(typeof request.rememberInKeyring === 'boolean' ? { rememberInKeyring: request.rememberInKeyring } : {})
      });
    case 'webdav.masterLock':
      return webdavSync.lockMasterPassword();
    case 'webdav.masterChange':
      return webdavSync.changeMasterPassword({
        currentPassword: typeof request.currentPassword === 'string' ? request.currentPassword : '',
        newPassword: typeof request.newPassword === 'string' ? request.newPassword : ''
      });
    case 'webdav.masterRecover':
      return webdavSync.recoverMasterPassword({
        recoveryKey: typeof request.recoveryKey === 'string' ? request.recoveryKey : '',
        newPassword: typeof request.newPassword === 'string' ? request.newPassword : '',
        ...(typeof request.rememberInKeyring === 'boolean' ? { rememberInKeyring: request.rememberInKeyring } : {})
      });
    case 'webdav.masterRegenerateRecovery':
      return webdavSync.regenerateRecoveryKey({
        currentPassword: typeof request.currentPassword === 'string' ? request.currentPassword : ''
      });
    case 'webdav.masterUpdateHint':
      return webdavSync.updatePasswordHint({
        hint: typeof request.hint === 'string' ? request.hint : ''
      });
    case 'webdav.masterSetRemember':
      return webdavSync.setRememberMasterPassword({
        remember: Boolean(request.remember)
      });
    case 'webdav.masterDisable':
      return webdavSync.disableMasterPassword({
        currentPassword: typeof request.currentPassword === 'string' ? request.currentPassword : '',
        recoveryKey: typeof request.recoveryKey === 'string' ? request.recoveryKey : ''
      });
    case 'webdav.exportDecryptor':
      return webdavSync.exportOfflineDecryptor();
    default:
      throw new Error(`不支持的 WebDAV 操作: ${method}`);
  }
}
