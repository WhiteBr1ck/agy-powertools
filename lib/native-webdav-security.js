(() => {
  function downloadTextFile(fileName, content, mimeType) {
    try {
      const hasBlob = typeof globalThis.Blob === 'function' && typeof globalThis.URL?.createObjectURL === 'function';
      const url = hasBlob
        ? globalThis.URL.createObjectURL(new globalThis.Blob([content], { type: mimeType }))
        : `data:${mimeType},${encodeURIComponent(content)}`;
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      if (link.style) link.style.display = 'none';
      if (document.body?.appendChild) document.body.appendChild(link);
      else document.body?.append?.(link);
      link.click?.();
      link.remove?.();
      if (url.startsWith('blob:')) setTimeout(() => { try { globalThis.URL.revokeObjectURL(url); } catch {} }, 1500);
      return true;
    } catch {
      return false;
    }
  }

  function keyringBackendLabel(backend, text) {
    if (backend === 'win32-dpapi' || backend === 'wsl-dpapi') return text('Windows DPAPI 加密凭据库', 'Windows DPAPI encrypted vault');
    if (backend === 'win32-credman' || backend === 'wsl-wincred') return text('Windows 凭据管理器', 'Windows Credential Manager');
    if (backend === 'darwin-keychain') return text('macOS 钥匙串', 'macOS Keychain');
    if (backend === 'linux-secret-service') return text('Linux 系统密钥环', 'Linux Secret Service');
    if (backend === 'loading') return text('正在检测…', 'Detecting…');
    return text('系统凭据库不可用', 'OS keyring unavailable');
  }

  const fallbackStores = new WeakMap();
  function defaultUiState() {
    return {
      status: null,
      backups: [],
      backupsOpen: false,
      issuedRecovery: null,
      feedback: null,
      masterFeedback: null,
      restoreCard: null,
      restoreMode: 'merge',
      manageOpen: false,
      op: '',
      listLoading: false,
      masterBusy: false
    };
  }
  function getUiStore(env) {
    if (typeof env?.webdav?.getUiState === 'function' && typeof env?.webdav?.setUiState === 'function') {
      return { get: env.webdav.getUiState, set: env.webdav.setUiState };
    }
    const key = env && typeof env === 'object' ? env : globalThis;
    let entry = fallbackStores.get(key);
    if (!entry) {
      let state = defaultUiState();
      entry = {
        get: () => state,
        set: patch => { state = typeof patch === 'function' ? patch(state) : { ...state, ...patch }; return state; }
      };
      fallbackStores.set(key, entry);
    }
    return entry;
  }

  globalThis.__agyWebdavSecurity = {
    downloadTextFile,
    keyringBackendLabel,
    getUiStore,
    createComponent({ R, h, text, icon, UP, XP, TP, VP, Uy, env }) {
      return function WebdavMasterPasswordSection({ status, inputRef, onStatusUpdate, onRefreshStatus }) {
        const uiStore = getUiStore(env);
        const [, bump] = R.useState(0);
        const ui = uiStore.get();
        const patchUi = patch => { uiStore.set(patch); bump(n => n + 1); };
        const effectiveStatus = status || ui.status;
        const mp = effectiveStatus?.masterPassword || { enabled: false, unlocked: false, rememberInKeyring: false, passwordHint: '', recoveryKeyCreatedAt: 0 };
        const keyring = effectiveStatus?.keyring || { supported: false, available: false, backend: effectiveStatus ? 'unsupported' : 'loading' };
        const busy = Boolean(ui.masterBusy);
        const feedback = ui.masterFeedback;
        const manageOpen = Boolean(ui.manageOpen);
        const issuedRecovery = ui.issuedRecovery;
        const setBusy = val => patchUi({ masterBusy: Boolean(val) });
        const setFeedback = val => patchUi({ masterFeedback: val });
        const setManageOpen = val => patchUi(prev => ({ ...prev, manageOpen: typeof val === 'function' ? Boolean(val(prev.manageOpen)) : Boolean(val) }));
        const setIssuedRecovery = val => patchUi({ issuedRecovery: val });
        const [newPwd, setNewPwd] = R.useState('');
        const [confirmPwd, setConfirmPwd] = R.useState('');
        const [hintDraft, setHintDraft] = R.useState(mp.passwordHint || '');
        const [rememberDraft, setRememberDraft] = R.useState(true);
        const [unlockPwd, setUnlockPwd] = R.useState('');
        const [unlockRemember, setUnlockRemember] = R.useState(Boolean(mp.rememberInKeyring));
        const [showRecover, setShowRecover] = R.useState(false);
        const [recoverKeyDraft, setRecoverKeyDraft] = R.useState('');
        const [recoverNewPwd, setRecoverNewPwd] = R.useState('');
        const [recoverConfirmPwd, setRecoverConfirmPwd] = R.useState('');
        const [curPwd, setCurPwd] = R.useState('');
        const [changeNewPwd, setChangeNewPwd] = R.useState('');
        const [changeConfirmPwd, setChangeConfirmPwd] = R.useState('');
        const [regenPwd, setRegenPwd] = R.useState('');
        const [disablePwd, setDisablePwd] = R.useState('');
        const [copiedRecovery, setCopiedRecovery] = R.useState(false);
        const [manualOverride, setManualOverride] = R.useState(false);

        R.useEffect(() => { setHintDraft(mp.passwordHint || ''); }, [mp.passwordHint]);
        R.useEffect(() => { setUnlockRemember(Boolean(mp.rememberInKeyring)); }, [mp.rememberInKeyring]);
        R.useEffect(() => { if (!mp.enabled || mp.unlocked || !mp.autoUnlocking) setManualOverride(false); }, [mp.enabled, mp.unlocked, mp.autoUnlocking]);

        const api = env.webdav || {};
        const runTask = async fn => {
          if (uiStore.get().masterBusy) return;
          setBusy(true);
          setFeedback(null);
          try { await fn(); }
          catch (err) {
            const msg = err?.message || text('操作失败，请重试', 'Operation failed');
            setFeedback({ tone: 'error', text: msg });
            if (/已开启|未开启/.test(msg)) void onRefreshStatus?.();
          }
          finally { setBusy(false); }
        };

        const handleEnable = async e => {
          e?.preventDefault?.();
          if (newPwd.length < 4) { setFeedback({ tone: 'error', text: text('主密码长度至少 4 位（建议 8 位以上）', 'Password must be at least 4 characters (8+ recommended)') }); return; }
          if (newPwd !== confirmPwd) { setFeedback({ tone: 'error', text: text('两次输入的主密码不一致', 'Passwords do not match') }); return; }
          await runTask(async () => {
            const res = await api.masterEnable?.({ password: newPwd, hint: hintDraft, rememberInKeyring: Boolean(keyring.supported && rememberDraft) });
            setNewPwd(''); setConfirmPwd('');
            if (res?.recoveryKey) setIssuedRecovery({ key: res.recoveryKey, text: res.recoveryKeyText || '' });
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('已开启同步主密码保护，请务必妥善保存下方 32 位应急恢复密钥', 'Sync master password enabled. Save the 32-char recovery key below.') });
          });
        };

        const handleUnlock = async e => {
          e?.preventDefault?.();
          if (!unlockPwd) { setFeedback({ tone: 'error', text: text('请输入同步主密码', 'Enter sync master password') }); return; }
          await runTask(async () => {
            const res = await api.masterUnlock?.({ password: unlockPwd, rememberInKeyring: unlockRemember });
            setUnlockPwd('');
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('当前会话同步加密已解锁', 'Sync encryption unlocked for this session') });
          });
        };

        const handleLock = async () => {
          await runTask(async () => {
            const res = await api.masterLock?.();
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('已锁定当前会话的同步主密码', 'Sync master password locked for this session') });
          });
        };

        const handleRecover = async e => {
          e?.preventDefault?.();
          if (!recoverKeyDraft.trim()) { setFeedback({ tone: 'error', text: text('请输入 32 位应急恢复密钥', 'Enter the 32-char recovery key') }); return; }
          if (recoverNewPwd.length < 4) { setFeedback({ tone: 'error', text: text('新主密码长度至少 4 位', 'New password must be at least 4 characters') }); return; }
          if (recoverNewPwd !== recoverConfirmPwd) { setFeedback({ tone: 'error', text: text('两次输入的新主密码不一致', 'New passwords do not match') }); return; }
          await runTask(async () => {
            const res = await api.masterRecover?.({ recoveryKey: recoverKeyDraft.trim(), newPassword: recoverNewPwd, rememberInKeyring: unlockRemember });
            setRecoverKeyDraft(''); setRecoverNewPwd(''); setRecoverConfirmPwd(''); setShowRecover(false);
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('已通过恢复密钥重设同步主密码并解锁当前会话', 'Master password reset via recovery key and session unlocked') });
          });
        };

        const handleSaveHint = async e => {
          e?.preventDefault?.();
          await runTask(async () => {
            const res = await api.masterUpdateHint?.({ hint: hintDraft });
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: hintDraft.trim() ? text('密码提示已更新', 'Password hint updated') : text('密码提示已清空', 'Password hint cleared') });
          });
        };

        const handleChangePassword = async e => {
          e?.preventDefault?.();
          if (!curPwd || !changeNewPwd) { setFeedback({ tone: 'error', text: text('请填写当前主密码与新主密码', 'Enter current and new master password') }); return; }
          if (changeNewPwd.length < 4) { setFeedback({ tone: 'error', text: text('新主密码长度至少 4 位', 'New password must be at least 4 characters') }); return; }
          if (changeNewPwd !== changeConfirmPwd) { setFeedback({ tone: 'error', text: text('两次输入的新主密码不一致', 'New passwords do not match') }); return; }
          await runTask(async () => {
            const res = await api.masterChange?.({ currentPassword: curPwd, newPassword: changeNewPwd });
            setCurPwd(''); setChangeNewPwd(''); setChangeConfirmPwd('');
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('同步主密码已更新（原有恢复密钥继续有效）', 'Sync master password updated (existing recovery key remains valid)') });
          });
        };

        const handleRegenerateRecovery = async e => {
          e?.preventDefault?.();
          if (!regenPwd) { setFeedback({ tone: 'error', text: text('请输入当前主密码以重新生成恢复密钥', 'Enter current password to regenerate recovery key') }); return; }
          await runTask(async () => {
            const res = await api.masterRegenerateRecovery?.({ currentPassword: regenPwd });
            setRegenPwd('');
            if (res?.recoveryKey) setIssuedRecovery({ key: res.recoveryKey, text: res.recoveryKeyText || '' });
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('已生成新的恢复密钥，旧密钥已失效', 'New recovery key generated; previous key invalidated') });
          });
        };

        const handleToggleRemember = async nextVal => {
          await runTask(async () => {
            const res = await api.masterSetRemember?.({ remember: Boolean(nextVal) });
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({
              tone: 'ok',
              text: nextVal
                ? text('已将同步主密码存入系统凭据库，跨重启可自动加密备份', 'Sync master password saved to OS keyring for automatic encrypted backups')
                : text('已从系统凭据库移除同步主密码，改为仅当前进程内存持有', 'Removed sync master password from OS keyring (session memory only)')
            });
          });
        };

        const handleDisable = async e => {
          e?.preventDefault?.();
          if (!disablePwd) { setFeedback({ tone: 'error', text: text('请输入当前主密码以关闭加密保护', 'Enter current password to disable encryption') }); return; }
          await runTask(async () => {
            const res = await api.masterDisable?.({ currentPassword: disablePwd });
            setDisablePwd(''); setIssuedRecovery(null); setManageOpen(false);
            if (res?.status) onStatusUpdate?.(res.status);
            setFeedback({ tone: 'ok', text: text('已关闭同步主密码，切换为免密模式（AI 供应商与多账号凭据同步已自动关闭）', 'Sync master password disabled; switched to passphrase-free mode (AI providers and account credentials sync turned off)') });
          });
        };

        const handleExportDecryptor = async () => {
          await runTask(async () => {
            const res = await api.exportDecryptor?.();
            if (!res?.html) throw new Error(text('生成离线解密器失败', 'Failed to generate offline decryptor'));
            downloadTextFile(res.fileName || 'agy-powertools-offline-decryptor.html', res.html, 'text/html;charset=utf-8');
            setFeedback({ tone: 'ok', text: text('已导出单文件离线解密器（.html），双击浏览器即可离线解密 .enc.json.gz', 'Exported standalone offline decryptor (.html)') });
          });
        };

        const copyRecoveryKey = async () => {
          if (!issuedRecovery?.key) return;
          try {
            await navigator.clipboard.writeText(issuedRecovery.key);
            setCopiedRecovery(true);
            setTimeout(() => setCopiedRecovery(false), 1800);
          } catch {
            setFeedback({ tone: 'error', text: text('复制失败，请手动选中复制或下载 .txt', 'Copy failed. Select manually or download .txt') });
          }
        };

        const statusReady = Boolean(effectiveStatus);
        const isAutoUnlocking = Boolean(statusReady && mp.enabled && !mp.unlocked && mp.autoUnlocking && !manualOverride);
        const badgeText = !statusReady
          ? text('读取中…', 'Loading…')
          : !mp.enabled
            ? text('未设置 (免密模式)', 'Not set (Passphrase-free)')
            : mp.unlocked
              ? text('已开启 (当前会话已解锁)', 'Enabled (Unlocked)')
              : isAutoUnlocking
                ? text('自动解锁中…', 'Auto-unlocking…')
                : text('已开启 (待解锁)', 'Enabled (Locked)');
        const badgeTone = !statusReady ? '' : !mp.enabled ? '' : mp.unlocked ? 'ok' : isAutoUnlocking ? '' : 'warning';

        return h(VP, { title: text('同步主密码与端到端加密', 'Sync master password & E2EE') }, h(TP, null,
          h(UP, {
            label: text('同步主密码保护（可选）', 'Sync master password (optional)'),
            description: !statusReady
              ? text('正在读取本地加密凭据库与同步主密码状态…', 'Loading local encrypted vault and sync master password status…')
              : mp.enabled
                ? text('采用 PBKDF2-SHA256 (60万次) + AES-256-GCM 端到端加密所有 WebDAV 快照；主密码永不明文写入配置文件。', 'Encrypts all WebDAV snapshots with PBKDF2-SHA256 (600k) + AES-256-GCM; master password is never stored in plaintext config.')
                : text('不设置密码也可直接同步基础配置、样式与词典；开启主密码后全部云端备份自动升级为 AES-256-GCM 密文，并解锁自定义 AI 供应商与多账号登录凭据加密同步。', 'Sync works without a password for preferences, CSS, and custom i18n. Setting a master password upgrades backups to AES-256-GCM and unlocks encrypted AI providers and multi-account credential sync.'),
            'data-testid': 'agy-webdav-master-header',
            rightElement: h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { className: 'pt-proxy-cand-tag', 'data-tone': badgeTone || undefined, 'data-testid': 'agy-webdav-master-badge' }, badgeText),
              statusReady && mp.enabled && mp.unlocked && h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy, 'data-testid': 'agy-webdav-master-lock-btn', onClick: () => { void handleLock(); } }, text('锁定会话', 'Lock session')))
          }),

          !statusReady && h('div', { className: 'pt-proxy-fields', 'data-testid': 'agy-webdav-master-loading' },
            h('div', { className: 'pt-muted' }, text('正在读取同步安全状态…', 'Loading sync security status…'))),

          issuedRecovery && h('div', { className: 'pt-wd-recovery-banner', role: 'status', 'data-testid': 'agy-webdav-recovery-banner' },
            h('div', { className: 'pt-wd-banner-title' }, text('请立即保存 32 位应急恢复密钥（仅展示一次）', 'Save your 32-char recovery key now (shown once)')),
            h('code', { className: 'pt-wd-recovery-code', 'data-testid': 'agy-webdav-recovery-code' }, issuedRecovery.key),
            h('div', { className: 'pt-muted' }, text('修改主密码后该恢复密钥仍保持有效；请注意历史云端 .enc.json.gz 归档仍需对应备份时的主密码解密。', 'Remains valid after changing password; note that historical .enc.json.gz backups still require the password active when they were uploaded.')),
            h('div', { className: 'pt-wd-inline-actions' },
              h(Uy, { variant: 'secondary', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-copy-recovery-btn', onClick: () => { void copyRecoveryKey(); } }, copiedRecovery ? text('已复制', 'Copied') : text('复制密钥', 'Copy key')),
              h(Uy, { variant: 'secondary', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-download-recovery-btn', onClick: () => { downloadTextFile('agy-powertools-recovery-key.txt', issuedRecovery.text || issuedRecovery.key, 'text/plain;charset=utf-8'); } }, text('下载备份 (.txt)', 'Download (.txt)')),
              h(Uy, { variant: 'ghost', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-dismiss-recovery-btn', onClick: () => setIssuedRecovery(null) }, text('我已妥善保存', 'I saved it')))),

          statusReady && !mp.enabled && h('form', { className: 'pt-proxy-fields', onSubmit: handleEnable, 'data-testid': 'agy-webdav-master-enable-form' },
            h('div', { className: 'pt-wd-grid-2' },
              h('label', { className: 'pt-proxy-field' },
                h('span', { className: 'pt-proxy-field-label' }, text('设置同步主密码', 'Set master password')),
                h('input', { ref: inputRef, className: 'pt-acct-input', type: 'password', autoComplete: 'new-password', maxLength: 256, placeholder: text('至少 4 位，建议 8 位以上', 'At least 4 chars (8+ recommended)'), value: newPwd, onChange: e => setNewPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-master-new-input' })),
              h('label', { className: 'pt-proxy-field' },
                h('span', { className: 'pt-proxy-field-label' }, text('确认同步主密码', 'Confirm master password')),
                h('input', { className: 'pt-acct-input', type: 'password', autoComplete: 'new-password', maxLength: 256, placeholder: text('再次输入主密码', 'Re-enter master password'), value: confirmPwd, onChange: e => setConfirmPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-master-confirm-input' }))),
            h('label', { className: 'pt-proxy-field' },
              h('span', { className: 'pt-proxy-field-label' }, text('密码提示（选填，切勿填密码本身）', 'Password hint (optional, never the password itself)')),
              h('input', { className: 'pt-acct-input', type: 'text', maxLength: 64, placeholder: text('例如：常用工作密码前缀', 'e.g. work vault prefix'), value: hintDraft, onChange: e => setHintDraft(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-master-hint-input' })),
            h('label', { className: 'pt-wd-check-row' },
              h('input', { type: 'checkbox', checked: Boolean(keyring.supported && rememberDraft), disabled: busy || !keyring.supported, onChange: e => setRememberDraft(e.target.checked), 'data-testid': 'agy-webdav-master-remember-init' }),
              h('span', null, text('记住同步主密码到系统凭据库（默认开启，跨重启自动加密备份，永不写明文文件）', 'Remember master password in OS keyring (on by default for automatic encrypted backups after restart, never written to plaintext)'))),
            h('div', { className: 'pt-proxy-actions' },
              h(Uy, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy || !newPwd || !confirmPwd, 'data-testid': 'agy-webdav-master-enable-btn' }, busy ? text('处理中…', 'Working…') : text('开启同步主密码', 'Enable master password')),
              h('span', { className: 'pt-muted' }, `${text('系统凭据后端', 'Keyring backend')}: ${keyringBackendLabel(keyring.backend, text)}`))),

          isAutoUnlocking && h('div', { className: 'pt-proxy-fields', 'data-testid': 'agy-webdav-master-autounlocking' },
            h('div', { className: 'pt-proxy-actions' },
              h('span', { className: 'pt-muted' }, text('正在从系统凭据库自动解锁同步主密码，请稍候…', 'Auto-unlocking sync master password from OS keyring…')),
              h(Uy, { variant: 'ghost', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-master-manual-override-btn', onClick: () => setManualOverride(true) }, text('手动输入主密码', 'Enter manually')))),

          statusReady && mp.enabled && !mp.unlocked && !isAutoUnlocking && h('div', { className: 'pt-proxy-fields', 'data-testid': 'agy-webdav-master-unlock-box' },
            !showRecover
              ? h('form', { className: 'pt-wd-stack-sm', onSubmit: handleUnlock },
                  h('div', { className: 'pt-proxy-field-head' },
                    h('span', { className: 'pt-proxy-field-label' }, text('解锁当前会话同步加密', 'Unlock sync encryption for this session')),
                    mp.passwordHint && h('span', { className: 'pt-muted' }, `${text('密码提示', 'Hint')}: ${mp.passwordHint}`)),
                  mp.rememberInKeyring && keyring.supported && effectiveStatus?.keyring?.hasPersistedFile === false && h('div', { className: 'pt-muted', 'data-testid': 'agy-webdav-master-first-persist-hint' },
                    text('解锁一次后将写入本地 DPAPI 加密库，后续重启自动免输密码。', 'Unlock once to save into the local DPAPI vault; future restarts will auto-unlock without prompting.')),
                  h('div', { className: 'pt-wd-inline-row' },
                    h('input', { ref: inputRef, className: 'pt-acct-input', type: 'password', autoComplete: 'current-password', placeholder: text('输入同步主密码解锁…', 'Enter sync master password…'), value: unlockPwd, onChange: e => setUnlockPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-master-unlock-input' }),
                    h(Uy, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy || !unlockPwd, 'data-testid': 'agy-webdav-master-unlock-btn' }, busy ? text('验证中…', 'Verifying…') : text('解锁', 'Unlock'))),
                  h('div', { className: 'pt-proxy-actions' },
                    h('label', { className: 'pt-wd-check-row' },
                      h('input', { type: 'checkbox', checked: unlockRemember, disabled: busy || !keyring.supported, onChange: e => setUnlockRemember(e.target.checked), 'data-testid': 'agy-webdav-master-unlock-remember' }),
                      h('span', null, text('解锁后记住到系统凭据库', 'Remember in OS keyring after unlock'))),
                    h(Uy, { variant: 'ghost', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-master-show-recover-btn', onClick: () => { setShowRecover(true); setFeedback(null); } }, text('忘记主密码？用恢复密钥重设', 'Forgot password? Reset with recovery key'))))
              : h('form', { className: 'pt-wd-stack-sm', onSubmit: handleRecover, 'data-testid': 'agy-webdav-master-recover-form' },
                  h('span', { className: 'pt-proxy-field-label' }, text('使用 32 位恢复密钥重设同步主密码', 'Reset master password using 32-char recovery key')),
                  h('input', { className: 'pt-acct-input', type: 'text', placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX', value: recoverKeyDraft, onChange: e => setRecoverKeyDraft(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-recover-key-input' }),
                  h('div', { className: 'pt-wd-grid-2' },
                    h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('新同步主密码', 'New master password'), value: recoverNewPwd, onChange: e => setRecoverNewPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-recover-new-input' }),
                    h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('确认新主密码', 'Confirm new password'), value: recoverConfirmPwd, onChange: e => setRecoverConfirmPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-recover-confirm-input' })),
                  h('div', { className: 'pt-wd-inline-actions' },
                    h(Uy, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy, 'data-testid': 'agy-webdav-recover-submit-btn' }, text('验证并重设主密码', 'Verify & reset password')),
                    h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: () => setShowRecover(false) }, text('返回密码解锁', 'Back to password unlock'))))),

          mp.enabled && h(UP, {
            label: text('记住同步主密码到系统凭据库', 'Remember master password in OS keyring'),
            description: `${text('系统凭据库可用时默认开启，存入', 'On by default when OS keyring is available. Stored in ')}${keyringBackendLabel(keyring.backend, text)}${text('以支持重启后无感自动加密备份；关闭后仅当前进程内存持有。', ' for automatic encrypted backups after restart; when off, kept in session memory only.')}`,
            'data-testid': 'agy-webdav-master-remember-row',
            rightElement: h(XP, {
              checked: Boolean(mp.rememberInKeyring),
              disabled: busy || !keyring.supported || (!mp.rememberInKeyring && !mp.unlocked),
              onCheckedChange: val => { void handleToggleRemember(val); },
              'aria-label': text('记住同步主密码到系统凭据库', 'Remember master password in OS keyring'),
              'data-testid': 'agy-webdav-master-remember-toggle'
            })
          }),

          mp.enabled && h(UP, {
            label: text('导出独立离线解密器 (.html)', 'Export standalone offline decryptor (.html)'),
            description: text('生成零外部依赖单文件网页工具，换设备不装插件也能双击凭主密码离线还原 .enc.json.gz 备份为可读 JSON。', 'Generates a zero-dependency single HTML file to decrypt .enc.json.gz archives into readable JSON in any browser.'),
            'data-testid': 'agy-webdav-decryptor-row',
            rightElement: h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy, 'data-testid': 'agy-webdav-export-decryptor-btn', onClick: () => { void handleExportDecryptor(); } }, text('导出离线解密器', 'Export decryptor'))
          }),

          mp.enabled && h('div', { className: 'pt-wd-manage-wrap' },
            h('button', {
              type: 'button',
              className: 'pt-wd-collapse-head',
              'aria-expanded': manageOpen,
              'data-testid': 'agy-webdav-master-manage-toggle',
              onClick: () => setManageOpen(v => !v)
            },
              h('span', null, text('管理主密码、密码提示与恢复密钥', 'Manage password, hint & recovery key')),
              icon('expand_more', 16, { style: { transform: manageOpen ? 'rotate(180deg)' : 'none', transition: 'transform 140ms ease' } })),
            manageOpen && h('div', { className: 'pt-proxy-fields', 'data-testid': 'agy-webdav-master-manage-body' },
              h('form', { className: 'pt-wd-inline-row', onSubmit: handleSaveHint },
                h('input', { className: 'pt-acct-input', type: 'text', maxLength: 64, placeholder: text('密码提示（选填）', 'Password hint (optional)'), value: hintDraft, onChange: e => setHintDraft(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-hint-edit-input' }),
                h(Uy, { variant: 'secondary', size: 'sm', type: 'submit', disabled: busy, 'data-testid': 'agy-webdav-hint-save-btn' }, text('保存提示', 'Save hint'))),
              h('form', { className: 'pt-wd-grid-change', onSubmit: handleChangePassword },
                h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('当前主密码', 'Current password'), value: curPwd, onChange: e => setCurPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-change-cur-input' }),
                h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('新主密码', 'New password'), value: changeNewPwd, onChange: e => setChangeNewPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-change-new-input' }),
                h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('确认新主密码', 'Confirm new'), value: changeConfirmPwd, onChange: e => setChangeConfirmPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-change-confirm-input' }),
                h(Uy, { variant: 'secondary', size: 'sm', type: 'submit', disabled: busy, 'data-testid': 'agy-webdav-change-submit-btn' }, text('修改主密码', 'Change password'))),
              h('form', { className: 'pt-wd-inline-row', onSubmit: handleRegenerateRecovery },
                h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('输入当前主密码以重新生成恢复密钥', 'Current password to regenerate recovery key'), value: regenPwd, onChange: e => setRegenPwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-regen-pwd-input' }),
                h(Uy, { variant: 'secondary', size: 'sm', type: 'submit', disabled: busy || !regenPwd, 'data-testid': 'agy-webdav-regen-submit-btn' }, text('重新生成恢复密钥', 'Regenerate key'))),
              h('form', { className: 'pt-wd-inline-row', onSubmit: handleDisable },
                h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('输入当前主密码以关闭保护（将自动停用高敏项同步）', 'Current password to disable (turns off sensitive sync)'), value: disablePwd, onChange: e => setDisablePwd(e.target.value), disabled: busy, 'data-testid': 'agy-webdav-disable-pwd-input' }),
                h(Uy, { variant: 'secondary', size: 'sm', type: 'submit', disabled: busy || !disablePwd, className: 'pt-wd-danger-btn', 'data-testid': 'agy-webdav-disable-submit-btn' }, text('关闭主密码', 'Disable'))))),

          feedback && h('div', { className: 'pt-proxy-feedback-row' },
            h('div', { className: 'pt-proxy-feedback', 'data-tone': feedback.tone, role: feedback.tone === 'error' ? 'alert' : 'status', 'data-testid': 'agy-webdav-master-feedback' },
              h('span', { style: { flex: 1, minWidth: 0 } }, feedback.text)))));
      };
    }
  };
})();
