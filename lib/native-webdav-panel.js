(() => {
  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(2)} MB`;
  }

  function fmtDateTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      if (!Number.isFinite(d.getTime())) return '';
      const p = v => String(v).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    } catch { return ''; }
  }

  globalThis.__agyWebdavPanel = {
    createComponent(deps) {
      const { R, h, text, icon, UP, XP, TP, VP, Uy, env } = deps;
      const secMod = globalThis.__agyWebdavSecurity;
      const MasterSection = secMod?.createComponent?.(deps) || (() => null);

      return function WebdavSyncTab({ options }) {
        const api = env.webdav || {};
        const isSshRemote = Boolean(typeof env.isRemoteSsh === 'function' ? env.isRemoteSsh() : env.isRemoteSsh);
        const masterInputRef = R.useRef ? R.useRef(null) : R.useState(() => ({ current: null }))[0];
        const blurTimerRef = R.useRef ? R.useRef(null) : R.useState(() => ({ current: null }))[0];
        const cancelPendingBlurSave = () => {
          if (blurTimerRef.current) {
            clearTimeout(blurTimerRef.current);
            blurTimerRef.current = null;
          }
        };
        const uiStore = secMod?.getUiStore?.(env) || { get: () => ({}), set: () => {} };
        const [, bump] = R.useState(0);
        const ui = uiStore.get();
        const patchUi = patch => { uiStore.set(patch); bump(n => n + 1); };

        const status = ui.status;
        const setStatus = next => patchUi({ status: next });
        const op = ui.op || '';
        const setOp = next => patchUi({ op: next || '' });
        const feedback = ui.feedback || null;
        const setFeedback = next => patchUi({ feedback: next });
        const backupsOpen = Boolean(ui.backupsOpen);
        const setBackupsOpen = val => patchUi(prev => ({ ...prev, backupsOpen: typeof val === 'function' ? Boolean(val(prev.backupsOpen)) : Boolean(val) }));
        const backups = Array.isArray(ui.backups) ? ui.backups : [];
        const setBackups = val => patchUi(prev => ({ ...prev, backups: typeof val === 'function' ? val(Array.isArray(prev.backups) ? prev.backups : []) : val }));
        const listLoading = Boolean(ui.listLoading);
        const setListLoading = val => patchUi({ listLoading: Boolean(val) });
        const restoreCard = ui.restoreCard || null;
        const setRestoreCard = val => patchUi({ restoreCard: val });
        const restoreMode = ui.restoreMode === 'replace' ? 'replace' : 'merge';
        const setRestoreMode = val => patchUi({ restoreMode: val === 'replace' ? 'replace' : 'merge' });

        const [urlDraft, setUrlDraft] = R.useState(() => options.webdavUrl || '');
        const [usernameDraft, setUsernameDraft] = R.useState(() => options.webdavUsername || '');
        const [passwordDraft, setPasswordDraft] = R.useState('');
        const [remoteDirDraft, setRemoteDirDraft] = R.useState(() => options.webdavRemoteDir || 'AgyPowertoolsBackups');
        const [retentionDraft, setRetentionDraft] = R.useState(() => String(options.webdavRetentionDays ?? 30));
        const [confirmDelFile, setConfirmDelFile] = R.useState('');
        const [decryptPwd, setDecryptPwd] = R.useState('');
        const [customDecrypt, setCustomDecrypt] = R.useState(false);
        const [restoreErr, setRestoreErr] = R.useState('');

        const refreshStatus = async () => {
          if (isSshRemote || typeof api.status !== 'function') return null;
          try {
            const next = await api.status();
            if (next && typeof next === 'object') setStatus(next);
            return next;
          } catch { return null; }
        };

        R.useEffect(() => {
          if (isSshRemote) return;
          let cancelled = false;
          let pollTimer = null;
          let polls = 0;
          const loadStatus = () => {
            void api.status?.().then(next => {
              if (!next || typeof next !== 'object') return;
              uiStore.set({ status: next });
              if (!cancelled) bump(n => n + 1);
              const live = uiStore.get().status || next;
              if (!cancelled && (live.keyring?.warming || live.masterPassword?.autoUnlocking) && polls < 45) {
                polls += 1;
                pollTimer = setTimeout(loadStatus, 800);
              }
            }).catch(err => {
              if (!cancelled && !uiStore.get().status) {
                setFeedback({ tone: 'error', text: err?.message || text('读取 WebDAV 状态失败，请重试', 'Failed to load WebDAV status') });
              }
            });
          };
          loadStatus();
          return () => {
            cancelled = true;
            if (pollTimer) clearTimeout(pollTimer);
          };
        }, [isSshRemote, options.webdavEnabled]);

        R.useEffect(() => () => { cancelPendingBlurSave(); }, []);

        R.useEffect(() => { setUrlDraft(options.webdavUrl || ''); }, [options.webdavUrl]);
        R.useEffect(() => { setUsernameDraft(options.webdavUsername || ''); }, [options.webdavUsername]);
        R.useEffect(() => { setRemoteDirDraft(options.webdavRemoteDir || 'AgyPowertoolsBackups'); }, [options.webdavRemoteDir]);
        R.useEffect(() => { setRetentionDraft(String(options.webdavRetentionDays ?? 30)); }, [options.webdavRetentionDays]);

        const busy = Boolean(op);
        const mp = status?.masterPassword || { enabled: false, unlocked: false };
        const hasPassword = Boolean(status?.hasPassword);
        const isPlainHttp = /^http:\/\//i.test(urlDraft.trim());
        const keyringLabel = secMod?.keyringBackendLabel?.(status?.keyring?.backend, text) || '';

        const jumpToMaster = () => {
          try { masterInputRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' }); } catch {}
          try { masterInputRef.current?.focus?.(); } catch {}
        };

        const parseRetention = () => {
          const n = Number(retentionDraft);
          return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : 30;
        };

        const hasDirtyDraft = () => (
          urlDraft.trim() !== (options.webdavUrl || '') ||
          usernameDraft.trim() !== (options.webdavUsername || '') ||
          Boolean(passwordDraft) ||
          remoteDirDraft.trim() !== (options.webdavRemoteDir || 'AgyPowertoolsBackups') ||
          parseRetention() !== (options.webdavRetentionDays ?? 30)
        );

        const saveConfigDraft = async (extra = {}) => {
          const payload = {
            url: urlDraft.trim(),
            username: usernameDraft.trim(),
            remoteDir: remoteDirDraft.trim(),
            retentionDays: parseRetention(),
            ...(passwordDraft ? { password: passwordDraft } : {}),
            ...extra
          };
          const res = await api.saveConfig?.(payload);
          if (res?.status) setStatus(res.status);
          if (passwordDraft) setPasswordDraft('');
          return res;
        };

        const flushDraftQuietly = async () => {
          if (uiStore.get().op || !hasDirtyDraft() || typeof api.saveConfig !== 'function') return;
          const cleanUrl = urlDraft.trim();
          const cleanUser = usernameDraft.trim();
          const cleanDir = remoteDirDraft.trim();
          const cleanRet = parseRetention();
          const looksLikeUrl = !cleanUrl || /^https?:\/\/[^/\s@]+/i.test(cleanUrl);
          const patch = {};
          if (cleanUrl !== (options.webdavUrl || '') && looksLikeUrl) patch.url = cleanUrl;
          if (cleanUser !== (options.webdavUsername || '')) patch.username = cleanUser;
          if (cleanDir !== (options.webdavRemoteDir || 'AgyPowertoolsBackups')) patch.remoteDir = cleanDir;
          if (cleanRet !== (options.webdavRetentionDays ?? 30)) patch.retentionDays = cleanRet;
          const effectiveUrl = cleanUrl || options.webdavUrl || '';
          const savingPwd = Boolean(passwordDraft && /^https?:\/\/[^/\s@]+/i.test(effectiveUrl));
          if (savingPwd) patch.password = passwordDraft;
          if (!Object.keys(patch).length) return;
          try {
            const res = await api.saveConfig(patch);
            if (res?.status) setStatus(res.status);
            if (savingPwd) setPasswordDraft('');
          } catch { /* Quietly ignore partial-input validation on blur. */ }
        };

        const handleDraftBlur = () => {
          cancelPendingBlurSave();
          if (busy || !hasDirtyDraft()) return;
          blurTimerRef.current = setTimeout(() => {
            blurTimerRef.current = null;
            void flushDraftQuietly();
          }, 150);
        };

        const handleToggleEnabled = async checked => {
          setFeedback(null);
          if (!checked) setRestoreCard(null);
          try {
            const res = await api.saveConfig?.({ enabled: Boolean(checked) });
            if (res?.status) setStatus(res.status);
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('保存设置失败', 'Failed to save setting') });
          }
        };

        const handleToggleScope = async (field, checked) => {
          setFeedback(null);
          try {
            const res = await api.saveConfig?.({ [field]: Boolean(checked) });
            if (res?.status) setStatus(res.status);
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('保存同步项失败', 'Failed to update sync item') });
          }
        };

        const handleClearPassword = async () => {
          cancelPendingBlurSave();
          if (busy) return;
          setOp('saving'); setFeedback(null);
          try {
            const res = await api.saveConfig?.({ clearPassword: true });
            setPasswordDraft('');
            if (res?.status) setStatus(res.status);
            setFeedback({ tone: 'ok', text: text('已从系统凭据库清除 WebDAV 密码', 'WebDAV password cleared from OS keyring') });
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('清除密码失败', 'Failed to clear password') });
          } finally { setOp(''); }
        };

        const handleTest = async () => {
          cancelPendingBlurSave();
          if (busy) return;
          const cleanUrl = urlDraft.trim();
          const cleanUser = usernameDraft.trim();
          if (!cleanUrl) { setFeedback({ tone: 'error', text: text('请先填写 WebDAV 服务地址', 'Enter WebDAV server URL first') }); return; }
          if (!cleanUser) { setFeedback({ tone: 'error', text: text('请先填写 WebDAV 用户名', 'Enter WebDAV username first') }); return; }
          if (!passwordDraft && !hasPassword && !status?.keyring?.warming) { setFeedback({ tone: 'error', text: text('请先填写 WebDAV 应用专用密码', 'Enter WebDAV app password first') }); return; }
          setOp('testing'); setFeedback(null);
          try {
            const res = await api.test?.({
              url: cleanUrl,
              username: cleanUser,
              ...(passwordDraft ? { password: passwordDraft } : {}),
              remoteDir: remoteDirDraft.trim(),
              retentionDays: parseRetention(),
              saveDraft: true
            });
            setPasswordDraft('');
            if (res?.status) setStatus(res.status);
            if (res?.remoteDir !== undefined) setRemoteDirDraft(res.remoteDir);
            setFeedback({ tone: 'ok', text: res?.message || text('WebDAV 连接测试成功', 'WebDAV connection test succeeded') });
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('连接测试失败', 'Connection test failed') });
          } finally { setOp(''); }
        };

        const fetchBackupList = async ({ silent = false, force = false } = {}) => {
          if (listLoading || (!force && busy)) return;
          setListLoading(true);
          if (!silent) setFeedback(null);
          try {
            const res = await api.list?.();
            setBackups(Array.isArray(res?.backups) ? res.backups : []);
            if (res?.status) setStatus(res.status);
          } catch (err) {
            if (!silent) setFeedback({ tone: 'error', text: err?.message || text('获取远端备份列表失败', 'Failed to list remote backups') });
          } finally { setListLoading(false); }
        };

        const handleBackupNow = async () => {
          cancelPendingBlurSave();
          if (busy) return;
          const cleanUrl = urlDraft.trim();
          const cleanUser = usernameDraft.trim();
          if (!cleanUrl) { setFeedback({ tone: 'error', text: text('请先填写 WebDAV 服务地址', 'Enter WebDAV server URL first') }); return; }
          if (!cleanUser) { setFeedback({ tone: 'error', text: text('请先填写 WebDAV 用户名', 'Enter WebDAV username first') }); return; }
          if (!passwordDraft && !hasPassword && !status?.keyring?.warming) { setFeedback({ tone: 'error', text: text('请先填写 WebDAV 应用专用密码', 'Enter WebDAV app password first') }); return; }
          setOp('uploading'); setFeedback(null);
          try {
            if (hasDirtyDraft()) await saveConfigDraft();
            const res = await api.backupNow?.({});
            if (res?.status) setStatus(res.status);
            const fname = res?.result?.fileName || '';
            const deletedCount = Array.isArray(res?.result?.deletedExpiredFiles) ? res.result.deletedExpiredFiles.length : 0;
            const cleanHint = deletedCount > 0 ? text(`，已清理 ${deletedCount} 份过期备份`, `, cleaned ${deletedCount} expired backups`) : '';
            setFeedback({ tone: 'ok', text: `${text('备份上传成功', 'Backup uploaded')}: ${fname}${cleanHint}` });
            setBackupsOpen(true);
            void fetchBackupList({ silent: true, force: true });
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('上传备份失败', 'Backup upload failed') });
            void refreshStatus();
          } finally { setOp(''); }
        };

        const openRestoreInspect = async ({ fileName = '', latest = false } = {}) => {
          cancelPendingBlurSave();
          if (busy) return;
          setOp('inspecting'); setFeedback(null); setRestoreErr('');
          try {
            if (hasDirtyDraft()) {
              await saveConfigDraft();
            }
            const res = await api.inspectRemote?.({ fileName, latest });
            setRestoreMode('merge');
            setDecryptPwd('');
            setCustomDecrypt(false);
            setRestoreCard(res);
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('拉取远端备份失败', 'Failed to download remote backup') });
          } finally { setOp(''); }
        };

        const handlePreviewDecrypt = async () => {
          if (!restoreCard?.file?.fileName || !decryptPwd || busy) return;
          setOp('previewing'); setRestoreErr('');
          try {
            const res = await api.inspectRemote?.({ fileName: restoreCard.file.fileName, decryptPassword: decryptPwd });
            setRestoreCard(res);
            if (res?.decryptError) setRestoreErr(res.decryptError);
          } catch (err) {
            setRestoreErr(err?.message || text('解密预览失败', 'Decrypt preview failed'));
          } finally { setOp(''); }
        };

        const handleConfirmRestore = async e => {
          e?.preventDefault?.();
          if (!restoreCard?.file?.fileName || busy) return;
          const needsPwdInput = restoreCard.encrypted && (!restoreCard.autoUnlockedWithSession || customDecrypt);
          if (needsPwdInput && !decryptPwd) {
            setRestoreErr(text('请输入解密该备份所用的同步主密码', 'Enter the sync master password to decrypt this backup'));
            return;
          }
          setOp('restoring'); setRestoreErr(''); setFeedback(null);
          try {
            const res = await api.restoreConfirm?.({
              fileName: restoreCard.file.fileName,
              mode: restoreMode,
              decryptPassword: needsPwdInput ? decryptPwd : ''
            });
            setRestoreCard(null);
            setDecryptPwd('');
            if (res?.status) setStatus(res.status);
            const app = res?.applied || {};
            const parts = [];
            if (app.settingsAppliedCount > 0) parts.push(text(`设置 ${app.settingsAppliedCount} 项`, `${app.settingsAppliedCount} settings`));
            if (app.customCssApplied) parts.push('custom.css');
            if (app.customI18nApplied) parts.push('custom-i18n.json');
            if (app.accounts?.applied) parts.push(text(`账号 ${app.accounts.total} 个`, `${app.accounts.total} accounts`));
            if (app.aiProviders?.applied) parts.push(text(`供应商 ${app.aiProviders.total} 个`, `${app.aiProviders.total} providers`));
            setFeedback({ tone: 'ok', text: `${text('云端恢复完成', 'Cloud restore completed')}${parts.length ? ` (${parts.join(', ')})` : ''}` });
          } catch (err) {
            setRestoreErr(err?.message || text('恢复失败，请重试', 'Restore failed'));
          } finally { setOp(''); }
        };

        const handleDeleteItem = async item => {
          if (busy) return;
          if (confirmDelFile !== item.fileName) { setConfirmDelFile(item.fileName); return; }
          setConfirmDelFile('');
          setOp('deleting'); setFeedback(null);
          try {
            const res = await api.deleteBackup?.(item.fileName);
            setBackups(prev => prev.filter(b => b.fileName !== item.fileName));
            if (restoreCard?.file?.fileName === item.fileName) setRestoreCard(null);
            if (res?.status) setStatus(res.status);
            setFeedback({ tone: 'ok', text: `${text('已删除远端备份', 'Deleted remote backup')}: ${item.fileName}` });
          } catch (err) {
            setFeedback({ tone: 'error', text: err?.message || text('删除远端备份失败', 'Failed to delete remote backup') });
          } finally { setOp(''); }
        };

        const handleDismissNotice = async () => {
          const fname = status?.remoteBackupNotice?.fileName || '';
          try {
            const res = await api.dismissNotice?.(fname);
            if (res?.status) setStatus(res.status);
          } catch {}
        };

        const renderDiffSummary = diff => {
          if (!diff) return null;
          const rows = [];
          if (diff.settings?.included) {
            rows.push(diff.settings.changedCount > 0
              ? text(`偏好设置: ${diff.settings.changedCount} 项有变更 (${diff.settings.changedKeys.slice(0, 5).join(', ')}${diff.settings.changedCount > 5 ? '...' : ''})`, `Settings: ${diff.settings.changedCount} changes`)
              : text('偏好设置: 与本地一致', 'Settings: unchanged'));
          }
          if (diff.customCss && diff.customCss.status !== 'excluded') {
            rows.push(`custom.css: ${diff.customCss.status === 'unchanged' ? text('无变更', 'unchanged') : `${text('变更', 'changed')} (${fmtBytes(diff.customCss.remoteBytes)})`}`);
          }
          if (diff.customI18n && diff.customI18n.status !== 'excluded') {
            rows.push(`custom-i18n.json: ${diff.customI18n.status === 'unchanged' ? text('无变更', 'unchanged') : `${text('变更', 'changed')} (${fmtBytes(diff.customI18n.remoteBytes)})`}`);
          }
          if (diff.accounts?.included) {
            rows.push(text(`多账号: 共 ${diff.accounts.remoteTotal} 个 (新增 ${diff.accounts.added}, 更新 ${diff.accounts.updated}${diff.accounts.credentialsCount ? `, 含登录凭据 ${diff.accounts.credentialsCount} 份` : ''})`, `Accounts: ${diff.accounts.remoteTotal} total (${diff.accounts.added} new, ${diff.accounts.updated} updated${diff.accounts.credentialsCount ? `, ${diff.accounts.credentialsCount} credentials` : ''})`));
          }
          if (diff.aiProviders?.included) {
            rows.push(text(`自定义 AI 供应商: 共 ${diff.aiProviders.remoteTotal} 个 (新增 ${diff.aiProviders.added}, 更新 ${diff.aiProviders.updated})`, `AI providers: ${diff.aiProviders.remoteTotal} total (${diff.aiProviders.added} new, ${diff.aiProviders.updated} updated)`));
          }
          if (!rows.length) return null;
          return h('div', { className: 'pt-wd-diff-box', 'data-testid': 'agy-webdav-diff-preview' },
            h('div', { className: 'pt-proxy-field-label' }, text('恢复差异预览', 'Restore diff preview')),
            ...rows.map((line, i) => h('div', { key: i, className: 'pt-muted' }, line)));
        };

        const renderScopeCheck = (field, checked, label, desc, locked = false) => {
          const waitStatus = !status && (field === 'syncAccountCredentials' || field === 'syncAiProviders');
          return h('label', { className: 'pt-wd-scope-item', 'data-locked': locked ? 'true' : undefined, 'data-testid': `agy-webdav-scope-${field}` },
            h('input', {
              type: 'checkbox',
              checked: locked ? false : Boolean(checked),
              disabled: busy || locked || waitStatus,
              onChange: e => { void handleToggleScope(field, e.target.checked); }
            }),
            h('div', { className: 'pt-wd-scope-meta' },
              h('div', { className: 'pt-wd-scope-title' }, label, locked && h('span', { className: 'pt-proxy-cand-tag', 'data-tone': 'warning' }, text('需主密码', 'Requires password'))),
              h('div', { className: 'pt-muted' }, desc)));
        };

        const notice = status?.remoteBackupNotice || null;

        if (isSshRemote) {
          return h('div', { className: 'pt-stack', 'data-testid': 'agy-webdav-ssh-unsupported' },
            h(VP, { title: text('WebDAV 同步', 'WebDAV Sync') }, h(TP, null,
              h(UP, {
                label: text('SSH 远端窗口暂不支持 WebDAV 同步', 'WebDAV sync is unavailable in SSH remote windows'),
                description: text('请在本地桌面端窗口配置 WebDAV 同步与同步主密码。', 'Configure WebDAV sync and master password in a local desktop window.')
              }))));
        }

        return h('div', { className: 'pt-stack', 'data-testid': 'agy-webdav-panel' },
          h(VP, { title: text('WebDAV 云同步', 'WebDAV Cloud Sync') }, h(TP, null,
            h(UP, {
              label: text('启用 WebDAV 同步', 'Enable WebDAV sync'),
              description: text('默认关闭（关闭态零网络与磁盘扫描）。仅同步用户手动配置、样式、词典与多账号信息，不同步庞大的用量流水记录。', 'Off by default (zero I/O when disabled). Syncs manual settings, CSS, custom i18n, and multi-account data without bulky usage logs.'),
              descriptionId: 'agy-setting-description-webdavEnabled',
              'data-testid': 'agy-setting-row-webdavEnabled',
              rightElement: h(XP, {
                checked: Boolean(options.webdavEnabled),
                onCheckedChange: val => { void handleToggleEnabled(val); },
                'aria-label': text('启用 WebDAV 同步', 'Enable WebDAV sync'),
                'aria-describedby': 'agy-setting-description-webdavEnabled',
                'data-testid': 'agy-setting-webdavEnabled'
              })
            }),

            h('div', { className: 'pt-proxy-banner', 'data-state': !status ? 'idle' : (mp.enabled ? (mp.unlocked ? 'active' : (mp.autoUnlocking ? 'idle' : 'mismatch')) : 'idle'), 'data-testid': 'agy-webdav-mode-banner' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 } },
                h('span', { className: 'pt-proxy-dot', 'data-state': !status ? 'idle' : (mp.enabled ? (mp.unlocked ? 'active' : (mp.autoUnlocking ? 'idle' : 'mismatch')) : 'idle') }),
                h('span', { style: { lineHeight: 1.45 } },
                  !status
                    ? text('正在读取 WebDAV 同步与加密状态…', 'Loading WebDAV sync and encryption status…')
                    : !mp.enabled
                      ? text('免密模式：不设密码也可同步基础配置与样式（.json.gz）；如需同步 AI 供应商 API Key 或多账号登录凭据，请在下方开启同步主密码。', 'Passphrase-free mode: sync preferences and CSS (.json.gz) without a password. Set a master password below for encrypted AI providers and account credentials.')
                      : mp.unlocked
                        ? text('端到端加密模式：已开启同步主密码，全部上传快照自动采用 AES-256-GCM 加密（.enc.json.gz）。', 'E2EE mode: master password active and unlocked. All uploads are encrypted with AES-256-GCM (.enc.json.gz).')
                        : mp.autoUnlocking
                          ? text('端到端加密模式：正在从系统凭据库自动解锁同步主密码…', 'E2EE mode: auto-unlocking sync master password from OS keyring…')
                          : text('端到端加密模式（待解锁）：请先在下方解锁同步主密码后再执行加密备份。', 'E2EE mode (Locked): unlock your sync master password below before running encrypted backups.'))),
              status && (!mp.enabled || (!mp.unlocked && !mp.autoUnlocking)) && h(Uy, { variant: 'secondary', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-jump-master-btn', onClick: jumpToMaster }, !mp.enabled ? text('设置主密码', 'Set password') : text('去解锁', 'Unlock'))),

            notice && options.webdavEnabled && h('div', { className: 'pt-proxy-feedback-row', 'data-testid': 'agy-webdav-remote-notice' },
              h('div', { className: 'pt-proxy-feedback', 'data-tone': 'warning', role: 'status' },
                h('span', { style: { flex: 1, minWidth: 0 } },
                  `${text('检测到更新的云端备份', 'Newer cloud backup detected')}: ${notice.fileName} (${fmtDateTime(notice.createdAt)} / ${fmtBytes(notice.size)})`),
                h(Uy, { variant: 'primary', size: 'sm', type: 'button', disabled: busy, 'data-testid': 'agy-webdav-notice-restore-btn', onClick: () => { void openRestoreInspect({ fileName: notice.fileName }); } }, text('查看并恢复', 'Inspect & restore')),
                h(Uy, { variant: 'ghost', size: 'sm', type: 'button', 'data-testid': 'agy-webdav-notice-dismiss-btn', onClick: () => { void handleDismissNotice(); } }, text('忽略', 'Dismiss')))),

            options.webdavEnabled && h('div', { className: 'pt-proxy-fields', 'data-testid': 'agy-webdav-config-fields' },
              h('label', { className: 'pt-proxy-field' },
                h('div', { className: 'pt-proxy-field-head' },
                  h('span', { className: 'pt-proxy-field-label' }, text('WebDAV 服务地址', 'WebDAV server URL')),
                  h('span', { className: 'pt-muted' }, text('支持 https://（坚果云/Nextcloud）及局域网 NAS，禁止 URL 内嵌账密', 'Supports https:// (Nutstore/Nextcloud) and LAN NAS; no embedded credentials'))),
                h('input', { className: 'pt-acct-input', type: 'url', maxLength: 512, placeholder: 'https://dav.jianguoyun.com/dav/', value: urlDraft, onChange: e => { setUrlDraft(e.target.value); setFeedback(null); }, onBlur: () => { void handleDraftBlur(); }, 'data-testid': 'agy-webdav-url-input' })),

              isPlainHttp && h('div', { className: 'pt-proxy-feedback', 'data-tone': 'warning', role: 'status', 'data-testid': 'agy-webdav-http-warning' },
                h('span', { style: { flex: 1, minWidth: 0 } }, text('当前为 HTTP 明文地址，建议仅在可信局域网 NAS 使用，并尽量开启下方同步主密码端到端加密。', 'Plain HTTP detected. Use only on trusted LAN NAS and consider enabling sync master password encryption below.'))),

              h('div', { className: 'pt-wd-grid-2' },
                h('label', { className: 'pt-proxy-field' },
                  h('span', { className: 'pt-proxy-field-label' }, text('账号 / 用户名', 'Username')),
                  h('input', { className: 'pt-acct-input', type: 'text', maxLength: 128, placeholder: 'name@example.com', value: usernameDraft, onChange: e => { setUsernameDraft(e.target.value); setFeedback(null); }, onBlur: () => { void handleDraftBlur(); }, 'data-testid': 'agy-webdav-username-input' })),
                h('label', { className: 'pt-proxy-field' },
                  h('div', { className: 'pt-proxy-field-head' },
                    h('span', { className: 'pt-proxy-field-label' }, text('应用专用密码', 'App password')),
                    h('span', { className: 'pt-muted', 'data-testid': 'agy-webdav-pwd-status' },
                      hasPassword && !passwordDraft
                        ? `${text('已保存', 'Saved')} (${keyringLabel})`
                        : text('存入系统凭据库且绑定域名', 'Saved to OS keyring bound to origin'))),
                  h('div', { className: 'pt-wd-inline-row' },
                    h('input', { className: 'pt-acct-input', type: 'password', autoComplete: 'off', placeholder: hasPassword ? text('已保存，留空保持不变', 'Saved; leave blank to keep') : text('输入 WebDAV 应用专用密码', 'Enter WebDAV app password'), value: passwordDraft, onChange: e => { setPasswordDraft(e.target.value); setFeedback(null); }, onBlur: () => { void handleDraftBlur(); }, 'data-testid': 'agy-webdav-password-input' }),
                    hasPassword && h(Uy, { variant: 'ghost', size: 'sm', type: 'button', disabled: busy, 'data-testid': 'agy-webdav-clear-pwd-btn', onClick: () => { void handleClearPassword(); } }, text('清除', 'Clear'))))),

              h('div', { className: 'pt-wd-grid-2' },
                h('label', { className: 'pt-proxy-field' },
                  h('span', { className: 'pt-proxy-field-label' }, text('远端目录路径', 'Remote directory')),
                  h('input', { className: 'pt-acct-input', type: 'text', maxLength: 256, placeholder: 'AgyPowertoolsBackups', value: remoteDirDraft, onChange: e => { setRemoteDirDraft(e.target.value); setFeedback(null); }, onBlur: () => { void handleDraftBlur(); }, 'data-testid': 'agy-webdav-dir-input' })),
                h('label', { className: 'pt-proxy-field' },
                  h('span', { className: 'pt-proxy-field-label' }, text('云端备份保留天数（0 不自动清理）', 'Retention days (0 = keep all)')),
                  h('input', { className: 'pt-acct-input tabular-nums', type: 'number', min: 0, max: 3650, value: retentionDraft, onChange: e => setRetentionDraft(e.target.value), onBlur: () => { void handleDraftBlur(); }, 'data-testid': 'agy-webdav-retention-input' }))),

              h('div', { className: 'pt-wd-sub-switch', 'data-testid': 'agy-setting-row-webdavAutoSync' },
                h('div', { className: 'pt-bubble-meta' },
                  h('div', { className: 'pt-bubble-title' }, text('开启 24 小时自动云备份', 'Enable 24-hour automatic backup')),
                  h('div', { className: 'pt-muted' }, text('完全在后台异步执行，数据指纹未变化时自动跳过，不阻塞界面。', 'Runs asynchronously in the background and skips automatically when content is unchanged.'))),
                h(XP, {
                  checked: Boolean(options.webdavAutoSync),
                  onCheckedChange: val => { void handleToggleScope('autoSync', val); },
                  'aria-label': text('开启 24 小时自动云备份', 'Enable 24-hour automatic backup'),
                  'data-testid': 'agy-setting-webdavAutoSync'
                })),

              h('div', { className: 'pt-wd-scope-group', 'data-testid': 'agy-webdav-scope-group' },
                h('div', { className: 'pt-proxy-field-label' }, text('同步内容范围（仅手动配置，不同步庞大用量记录）', 'Sync scope (manual configuration only, excludes usage history)')),
                h('div', { className: 'pt-wd-scope-grid' },
                  renderScopeCheck('syncSettings', options.webdavSyncSettings !== false, text('偏好与功能设置', 'Preferences & settings'), text('外观、动效、统计偏好、代理非敏配置与高级开关（自动剥离代理账密）', 'UI, beams, telemetry prefs, proxy host/rules (credentials stripped)')),
                  renderScopeCheck('syncCustomCss', options.webdavSyncCustomCss !== false, text('自定义样式 (custom.css)', 'Custom CSS (custom.css)'), text('恢复后自动热广播至所有已打开窗口', 'Hot-broadcasts to all open windows after restore')),
                  renderScopeCheck('syncCustomI18n', options.webdavSyncCustomI18n !== false, text('自定义词典 (custom-i18n.json)', 'Custom i18n (custom-i18n.json)'), text('恢复后自动重新扫描并更新界面文案', 'Rescans UI translations immediately after restore')),
                  renderScopeCheck('syncAccountsMeta', options.webdavSyncAccountsMeta !== false, text('多账号列表与备注排序', 'Multi-account list, aliases & order'), text('同步账号备注、拖拽顺序、禁用态与切换开关（不含 OAuth 凭据）', 'Syncs aliases, order, disabled flags and switcher settings (no tokens)')),
                  renderScopeCheck('syncAccountCredentials', options.webdavSyncAccountCredentials, text('多账号登录凭据 (OAuth)', 'Multi-account OAuth credentials'), text('仅恢复至隔离槽位并校验邮箱，不覆盖当前活跃登录态', 'Restores to isolated vault slots with email check; never overwrites active login'), Boolean(status && !mp.enabled)),
                  renderScopeCheck('syncAiProviders', options.webdavSyncAiProviders, text('自定义 AI 供应商与 API Key', 'Custom AI providers & API keys'), text('同步 ai-providers.json 供应商列表、密钥与模型分配', 'Syncs ai-providers.json endpoints, API keys, and model assignments'), Boolean(status && !mp.enabled)))),

              (status?.lastSyncAt || status?.lastAutoSkipAt || status?.lastRestoreAt) && h('div', { className: 'pt-wd-status-summary', 'data-testid': 'agy-webdav-status-summary' },
                status.lastSyncAt > 0 && h('div', null, `${text('上次同步', 'Last sync')}: ${fmtDateTime(status.lastSyncAt)} (${status.lastSyncStatus === 'error' ? `${text('失败', 'Failed')}: ${status.lastSyncError || text('未知错误', 'Unknown error')}` : text('成功', 'Success')})`),
                status.lastAutoSkipAt > 0 && h('div', null, `${text('上次自动检测', 'Last auto-check')}: ${fmtDateTime(status.lastAutoSkipAt)} (${text('内容无变更，已跳过', 'Unchanged, skipped')})`),
                status.lastRestoreAt > 0 && h('div', null, `${text('上次恢复', 'Last restore')}: ${fmtDateTime(status.lastRestoreAt)}`)),

              h('div', { className: 'pt-proxy-actions' },
                h('div', { className: 'pt-wd-inline-actions' },
                  h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy || !urlDraft.trim(), 'data-testid': 'agy-webdav-test-btn', onClick: () => { void handleTest(); } }, op === 'testing' ? text('测试中…', 'Testing…') : text('保存并测试', 'Save & test')),
                  h(Uy, { variant: 'primary', size: 'sm', type: 'button', disabled: busy || !urlDraft.trim(), 'data-testid': 'agy-webdav-backup-btn', onClick: () => { void handleBackupNow(); } }, op === 'uploading' ? text('上传中…', 'Uploading…') : text('立即备份', 'Backup now')),
                  h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy || !urlDraft.trim(), 'data-testid': 'agy-webdav-restore-latest-btn', onClick: () => { void openRestoreInspect({ latest: true }); } }, op === 'inspecting' ? text('拉取中…', 'Fetching…') : text('恢复最新备份', 'Restore latest')))),

              feedback && h('div', { className: 'pt-proxy-feedback', 'data-tone': feedback.tone, role: feedback.tone === 'error' ? 'alert' : 'status', 'data-testid': 'agy-webdav-feedback' },
                h('span', { style: { flex: 1, minWidth: 0 } }, feedback.text)),

              restoreCard && h('form', { className: 'pt-wd-restore-card', role: 'alertdialog', 'aria-label': text('确认从云端备份恢复', 'Confirm cloud restore'), onSubmit: handleConfirmRestore, 'data-testid': 'agy-webdav-restore-card' },
                h('div', { className: 'pt-wd-banner-title' }, text('确认从云端备份恢复（已完成下载校验）', 'Confirm restore from cloud backup (verified)')),
                h('div', { className: 'pt-wd-meta-grid' },
                  h('div', null, h('div', { className: 'pt-muted' }, text('备份文件名', 'File')), h('div', { className: 'pt-wd-mono' }, restoreCard.file?.fileName || '')),
                  h('div', null, h('div', { className: 'pt-muted' }, text('大小与格式', 'Size & format')), h('div', null, `${fmtBytes(restoreCard.file?.size || 0)} / ${restoreCard.encrypted ? text('AES-256-GCM 密文 (.enc.json.gz)', 'AES-256-GCM (.enc.json.gz)') : text('标准 Gzip JSON (.json.gz)', 'Standard Gzip JSON (.json.gz)')}`))),
                renderDiffSummary(restoreCard.diff),
                h('div', { className: 'pt-wd-grid-2' },
                  h('label', { className: 'pt-wd-radio-card', 'data-selected': restoreMode === 'merge' ? 'true' : undefined },
                    h('input', { type: 'radio', name: 'agy-webdav-restore-mode', checked: restoreMode === 'merge', onChange: () => setRestoreMode('merge'), 'data-testid': 'agy-webdav-mode-merge' }),
                    h('div', null, h('div', { className: 'pt-wd-scope-title' }, text('智能合并（推荐）', 'Smart merge (recommended)')), h('div', { className: 'pt-muted' }, text('保留本地独有账号与供应商，合并远端配置与备注', 'Keeps local-only accounts/providers while merging remote changes')))),
                  h('label', { className: 'pt-wd-radio-card', 'data-selected': restoreMode === 'replace' ? 'true' : undefined },
                    h('input', { type: 'radio', name: 'agy-webdav-restore-mode', checked: restoreMode === 'replace', onChange: () => setRestoreMode('replace'), 'data-testid': 'agy-webdav-mode-replace' }),
                    h('div', null, h('div', { className: 'pt-wd-scope-title', style: { color: 'var(--pt-error-text,var(--error))' } }, text('完整覆盖', 'Full replace')), h('div', { className: 'pt-muted' }, text('按远端快照覆盖对应配置域（保留当前活跃登录态）', 'Replaces included domains from remote (preserves active login)'))))),
                restoreCard.encrypted && restoreCard.autoUnlockedWithSession && !customDecrypt && h('div', { className: 'pt-proxy-feedback', 'data-tone': 'ok', role: 'status' },
                  h('span', { style: { flex: 1, minWidth: 0 } }, text('已使用当前会话主密码自动完成校验与差异预览', 'Verified automatically with active session master password')),
                  h(Uy, { variant: 'ghost', size: 'sm', type: 'button', onClick: () => setCustomDecrypt(true) }, text('改用其他密码', 'Use another password'))),
                restoreCard.encrypted && (!restoreCard.autoUnlockedWithSession || customDecrypt) && h('div', { className: 'pt-proxy-field' },
                  h('span', { className: 'pt-proxy-field-label' }, text('输入加密该备份时所用的同步主密码', 'Enter master password used for this backup')),
                  h('div', { className: 'pt-wd-inline-row' },
                    h('input', { className: 'pt-acct-input', type: 'password', placeholder: text('输入解密主密码…', 'Enter decrypt password…'), value: decryptPwd, onChange: e => { setDecryptPwd(e.target.value); setRestoreErr(''); }, 'data-testid': 'agy-webdav-restore-pwd-input' }),
                    h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy || !decryptPwd, 'data-testid': 'agy-webdav-preview-decrypt-btn', onClick: () => { void handlePreviewDecrypt(); } }, op === 'previewing' ? text('预览中…', 'Decrypting…') : text('解密预览差异', 'Preview diff')))),
                restoreErr && h('div', { className: 'pt-proxy-feedback', 'data-tone': 'error', role: 'alert', 'data-testid': 'agy-webdav-restore-error' }, restoreErr),
                h('div', { className: 'pt-wd-inline-actions', style: { justifyContent: 'flex-end' } },
                  h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy, 'data-testid': 'agy-webdav-restore-cancel-btn', onClick: () => { setRestoreCard(null); setRestoreErr(''); } }, text('取消', 'Cancel')),
                  h(Uy, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy, 'data-testid': 'agy-webdav-restore-confirm-btn' }, op === 'restoring' ? text('恢复中…', 'Restoring…') : restoreMode === 'replace' ? text('确认完整覆盖恢复', 'Confirm replace restore') : text('确认智能合并恢复', 'Confirm merge restore')))),

              h('div', { className: 'pt-wd-history-box', 'data-testid': 'agy-webdav-history-box' },
                h('div', { className: 'pt-wd-history-head' },
                  h('button', {
                    type: 'button',
                    className: 'pt-wd-collapse-head',
                    'aria-expanded': backupsOpen,
                    'data-testid': 'agy-webdav-history-toggle',
                    onClick: () => {
                      const next = !backupsOpen;
                      setBackupsOpen(next);
                      if (next && backups.length === 0) void fetchBackupList({ silent: true });
                    }
                  },
                    h('span', null, `${text('远端备份列表', 'Remote backups')} (${backups.length})`),
                    icon('expand_more', 16, { style: { transform: backupsOpen ? 'rotate(180deg)' : 'none', transition: 'transform 140ms ease' } })),
                  h(Uy, { variant: 'ghost', size: 'sm', type: 'button', disabled: busy || listLoading || !urlDraft.trim(), 'data-testid': 'agy-webdav-history-refresh', onClick: () => { setBackupsOpen(true); void fetchBackupList(); } }, listLoading ? text('刷新中…', 'Loading…') : text('刷新列表', 'Refresh'))),
                backupsOpen && h('div', { className: 'pt-wd-history-list' },
                  backups.length === 0
                    ? h('div', { className: 'pt-muted', style: { padding: '12px 4px', textAlign: 'center' } }, text('远端目录中暂无备份记录', 'No remote backups found'))
                    : backups.map(item => {
                        const isConfirm = confirmDelFile === item.fileName;
                        return h('div', { key: item.fileName, className: 'pt-wd-history-row', 'data-testid': `agy-webdav-backup-row-${item.fileName}` },
                          h('div', { style: { minWidth: 0, flex: 1 } },
                            h('div', { className: 'pt-wd-history-name-line' },
                              h('span', { className: 'pt-wd-mono' }, item.fileName),
                              h('span', { className: 'pt-proxy-cand-tag', 'data-tone': item.encrypted ? 'ok' : undefined }, item.encrypted ? text('AES-256-GCM 密文', 'AES-256-GCM') : text('标准 Gzip JSON', 'Gzip JSON'))),
                            h('div', { className: 'pt-muted' }, `${fmtDateTime(item.createdAt || item.lastModified)} / ${fmtBytes(item.size)}`)),
                          h('div', { className: 'pt-wd-inline-actions' },
                            h(Uy, { variant: 'secondary', size: 'sm', type: 'button', disabled: busy, 'data-testid': `agy-webdav-restore-item-${item.fileName}`, onClick: () => { void openRestoreInspect({ fileName: item.fileName }); } }, text('恢复', 'Restore')),
                            h(Uy, {
                              variant: isConfirm ? 'primary' : 'ghost',
                              size: 'sm',
                              type: 'button',
                              disabled: busy,
                              className: isConfirm ? 'pt-wd-danger-confirm' : 'pt-wd-danger-btn',
                              'data-testid': `agy-webdav-delete-item-${item.fileName}`,
                              onMouseLeave: () => { if (isConfirm) setConfirmDelFile(''); },
                              onBlur: () => { if (isConfirm) setConfirmDelFile(''); },
                              onClick: () => { void handleDeleteItem(item); }
                            }, isConfirm ? text('确认删除', 'Confirm delete') : text('删除', 'Delete'))));
                      })))))),

          h(MasterSection, { status, inputRef: masterInputRef, onStatusUpdate: next => setStatus(next), onRefreshStatus: refreshStatus }));
      };
    }
  };
})();
