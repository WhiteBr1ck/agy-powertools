// Antigravity 页面适配器，连接原生会话、工作区及请求生命周期。
(() => {
  const version='2.20.0-beta.10';
  const bundleHash=typeof globalThis.__agyBundleHash==='string'?globalThis.__agyBundleHash:'';
  const hookNames=globalThis.__agyNativeBindings?.names||{resolve:'sjc',segment:'Yyc',menu:'lHc'};
  if(globalThis.__agyNativeAdapter?.version===version&&(!bundleHash||globalThis.__agyNativeAdapter?.bundleHash===bundleHash)&&globalThis.__agyNativeAdapter.active)return;
  globalThis.__agyNativeAdapter?.dispose?.();
  let disposed=false;
  const trackedSideQuestions = new Map();
  const storeListeners = new Set();
  const SIDE_QUESTION_PROBE_INTERVAL_MS = 4000;
  const SIDE_QUESTION_UNVERIFIED_TTL_MS = 60000;
  const currentConversationId = () => globalThis.location?.pathname?.match(/^\/c\/([^/]+)/)?.[1] || '';
  const fiber = element => element?.[Object.keys(element).find(key => key.startsWith('__reactFiber$'))];
  function providers(element) {
    const result = [];
    for (let node = fiber(element); node; node = node.return) {
      if (node.tag === 10 && node.memoizedProps?.value !== undefined) result.push({ type: node.type, value: node.memoizedProps.value });
    }
    return result;
  }
  function service(source) {
    const entry = providers(source || pageSource()).find(p => typeof p.value?.forkConversation === 'function');
    if (!entry) throw new Error('Antigravity conversation service is unavailable');
    return entry.value;
  }
  function wrap(child, element) {
    return providers(element).reduce((tree, p) => B.createElement(p.type, { value: p.value }, tree), child);
  }
  const pageSource = () => document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('a[href="/customizations"]') || document.querySelector('#root')?.firstElementChild || document.body?.firstElementChild;
  function browserPaneProvider() {
    const available = value => value?.isBrowserPaneAvailable === true && typeof value.openUrlInBrowserPane === 'function';
    const bar = document.querySelector('[data-testid="browser-url-bar"]');
    const nearest = providers(bar || pageSource()).find(({ value }) => available(value));
    if (nearest) return nearest.value;

    const container = document.querySelector('#root');
    const containerKey = Object.keys(container || {}).find(key => key.startsWith('__reactContainer$'));
    let root = container?.[containerKey] || fiber(container?.firstElementChild || document.body?.firstElementChild);
    if (!root) return null;
    while (root.return) root = root.return;
    const stack = [root.stateNode?.current || root];
    while (stack.length) {
      const node = stack.pop();
      const value = node.memoizedProps?.value;
      if (node.tag === 10 && available(value)) return value;
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
    return null;
  }
  const isBrowserPaneAvailable = () => !disposed && Boolean(browserPaneProvider());
  async function openUrlInBrowserPane(url) {
    const browser = !disposed && browserPaneProvider();
    if (!browser) return false;
    return (await browser.openUrlInBrowserPane(url)) !== false;
  }
  const store = () => providers(pageSource()).map(p=>p.value?.store).find(s=>s?.getState&&s?.dispatch);
  const router = () => providers(pageSource()).map(p=>p.value).find(v=>typeof v?.navigate==='function'&&typeof v?.buildRouteTree==='function');
  const overview = () => providers(pageSource()).map(p=>p.value).find(v=>v?.cascadeId&&typeof v.togglePanel==='function'&&typeof v.setOverlayOpen==='function');
  const authService = () => providers(pageSource()).find(p=>p.value?.core?.authService)?.value?.core?.authService || null;
  const projectService = () => providers(pageSource()).find(p=>p.value?.core?.projectManagementService)?.value?.core?.projectManagementService || null;
  const storageService = () => providers(pageSource()).find(p=>p.value?.core?.storageService)?.value?.core?.storageService || null;
  function pinProjectsInSidebar(projectIds = []) {
    const ids = Array.isArray(projectIds) ? projectIds.filter(id => typeof id === 'string' && id) : [];
    if (!ids.length) return false;
    const ss = storageService();
    if (!ss || typeof ss.store !== 'function') return false;
    let raw;
    try { raw = typeof ss.get === 'function' ? ss.get('pinnedProjectIds') : undefined; } catch {}
    const merged = typeof mergePinnedProjectIds === 'function'
      ? mergePinnedProjectIds(raw, ids)
      : (() => {
          let current = [];
          try {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : Array.isArray(raw) ? raw : [];
            if (Array.isArray(parsed)) current = parsed.filter(id => typeof id === 'string' && id);
          } catch {}
          const seen = new Set(current);
          const toPrepend = [];
          for (const id of ids) {
            if (!seen.has(id)) { seen.add(id); toPrepend.push(id); }
          }
          return { next: toPrepend.length ? [...toPrepend, ...current] : current, changed: toPrepend.length > 0 };
        })();
    if (merged.changed) {
      try { ss.store('pinnedProjectIds', JSON.stringify(merged.next)); } catch { return false; }
    }
    return true;
  }
  async function createProjectsFromDroppedEntries(entries = [], { pin = false } = {}) {
    if (disposed || globalThis.sshRemote?.kind === 'ssh' || /\(SSH:\s*[^)]+\)/i.test(globalThis.document?.title || '')) throw new Error('Folder drop requires a local window');
    if (typeof localPathToFileUri !== 'function' || typeof folderBaseName !== 'function' || typeof uniqueProjectName !== 'function' || typeof findExistingLocalProject !== 'function') {
      throw new Error('Sidebar folder drop helpers are unavailable');
    }
    const pms = projectService();
    if (!pms || typeof pms.createProject !== 'function') {
      throw new Error('Antigravity project service is unavailable');
    }
    const svc = (() => { try { return service(); } catch { return null; } })();
    const statUriFn = typeof svc?.statUri === 'function'
      ? uri => svc.statUri({ uri })
      : typeof pms.lsClient?.statUri === 'function'
        ? uri => pms.lsClient.statUri({ uri })
        : null;
    const knownProjects = [...(pms.projectsStateProvider?.getState?.() || [])];
    const created = [];
    const existingMatches = [];
    let skippedFiles = 0;

    for (const entry of entries || []) {
      const rawPath = String(entry?.path || '');
      if (!rawPath) continue;
      const uri = localPathToFileUri(rawPath);
      if (!uri) continue;

      if (entry.entryIsFile === true) {
        skippedFiles++;
        continue;
      }
      let isDir = false;
      if (statUriFn) {
        const st = await statUriFn(uri).catch(() => null);
        if (st?.fileType === 2) isDir = true;
        else if (st?.fileType === 3 && typeof pms.resolveFolderOrThrow === 'function') {
          isDir = await pms.resolveFolderOrThrow(uri).then(() => true, () => false);
        }
      } else if (typeof pms.statFolder === 'function') {
        isDir = Boolean(await pms.statFolder(uri).catch(() => false));
      }
      if (!isDir) {
        skippedFiles++;
        continue;
      }

      const existing = findExistingLocalProject(uri, knownProjects);
      if (existing?.project?.id) {
        if (existing.project.archived && typeof pms.updateProject === 'function') {
          const restored = Object.assign(Object.create(Object.getPrototypeOf(existing.project)), existing.project, { archived: false });
          await pms.updateProject(restored);
        }
        existingMatches.push({ id: existing.project.id, name: existing.project.name || folderBaseName(uri), uri });
        continue;
      }

      const resolved = typeof pms.resolveFolder === 'function'
        ? await pms.resolveFolder(uri).catch(() => ({ type: 0, uri }))
        : { type: 0, uri };
      let resource;
      if (resolved?.type === 1) {
        let defaultBranch = '';
        if (typeof pms.getRepoInfos === 'function') {
          try {
            const repos = await pms.getRepoInfos([uri]);
            const branches = Array.isArray(repos?.[0]?.branches) ? repos[0].branches.map(b => b?.name).filter(Boolean) : [];
            defaultBranch = branches.includes('main') ? 'main' : branches.includes('master') ? 'master' : '';
          } catch {}
        }
        resource = { type: { case: 'gitFolder', value: { folderUri: uri, defaultBranch } } };
      } else {
        resource = { type: { case: 'folderUri', value: uri } };
      }

      const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
      const name = uniqueProjectName(uri, knownProjects);
      const project = typeof createProjectMsg === 'function'
        ? createProjectMsg(name, id, [resource], false)
        : {
            id,
            name,
            projectResources: { resources: [resource] },
            isWorkspaceOnly: false,
            settings: { fileAccessPolicy: 0, internetPolicy: 0, autoExecutionPolicy: 0 }
          };

      await pms.createProject(project);
      if (!pms.projectsStateProvider?.getState?.()?.some(p => p?.project?.id === id)) {
        pms.addPlaceholderProject?.(project);
      }
      try { storageService()?.store?.('lastCreatedProjectId', id); } catch {}
      knownProjects.push({ project });
      created.push({ id, name, uri });
    }

    const target = created.at(-1) || existingMatches.at(-1) || null;
    const affectedIds = [...created, ...existingMatches].map(item => item.id).filter(Boolean);
    const pinned = pin && affectedIds.length ? pinProjectsInSidebar(affectedIds) : false;
    if (target?.id) {
      const r = router();
      if (typeof r?.navigate === 'function') {
        await r.navigate({
          to: '/',
          search: prev => {
            const next = { ...(prev && typeof prev === 'object' ? prev : {}) };
            delete next.cascadeId;
            delete next.focused;
            delete next.tab;
            delete next.q;
            delete next.ws;
            next.project = target.id;
            return next;
          }
        });
      }
    }
    return { created, existing: existingMatches, skippedFiles, pinned, target };
  }
  function capabilities() {
    const p=providers(pageSource()),s=store()?.getState(),context=p.find(p=>p.value?.cascadeContext)?.value;
    const model=context?.cascadeContext?.state?.selectedModel;
    return {email:s?.userStatus?.email||'',name:s?.userStatus?.name||'',avatarUrl:s?.userStatus?.profilePictureUrl||'',subscription:globalThis.__agyDashboard?.subscriptionIdentity(s?.userStatus?.userTier),plan:s?.userStatus?.userTier?.name||'',planId:s?.userStatus?.userTier?.id||'',models:s?.userStatus?.cascadeModelConfigData?.clientModelConfigs?.map(m=>({label:m.label,modelId:m.modelId}))||[],model:model?.label||'',contextOptions:model?.contextWindowOptions||[],
      contextSelectionEnabled:!!p.find(p=>p.value?.getCache&&p.value?.featureNames)?.value.get('contextWindowSelector')?.enabled};
  }
  function canUseAuthCodeLogin(auth) {
    return Boolean(typeof auth?.switchLoginToAuthCode === 'function' && typeof auth?.submitLoginAuthCode === 'function');
  }
  function normalizeLoginSession(snap, auth, alwaysEnumerable = false) {
    const canSwitchToAuthCode = canUseAuthCodeLogin(auth);
    const out = {
      active: Boolean(snap && typeof snap === 'object' && snap.active),
      authUrl: snap && typeof snap === 'object' && typeof snap.authUrl === 'string' ? snap.authUrl : '',
      mode: snap && typeof snap === 'object' && typeof snap.mode === 'string' ? snap.mode : 'none'
    };
    if (canSwitchToAuthCode || alwaysEnumerable) {
      out.canSwitchToAuthCode = canSwitchToAuthCode;
    } else {
      Object.defineProperty(out, 'canSwitchToAuthCode', { value: false, enumerable: false, configurable: true, writable: true });
    }
    return out;
  }
  function loginSession() {
    try {
      const auth = authService();
      const snap = auth?.getLoginSessionSnapshot?.();
      return normalizeLoginSession(snap, auth, false);
    } catch {}
    return normalizeLoginSession(null, null, false);
  }
  function onLoginSessionChange(cb) {
    if (typeof cb !== 'function') return () => {};
    try {
      const auth = authService();
      if (typeof auth?.onDidChangeLoginSession === 'function') {
        const sub = auth.onDidChangeLoginSession(snap => {
          cb(normalizeLoginSession(snap, authService() || auth, true));
        });
        return () => { try { sub?.dispose?.(); } catch {} };
      }
    } catch {}
    return () => {};
  }
  async function switchAccountLoginToAuthCode({ openBrowser = false } = {}) {
    const auth = authService();
    const snap = await auth?.switchLoginToAuthCode?.(Boolean(openBrowser));
    const resolved = snap && typeof snap === 'object' ? snap : auth?.getLoginSessionSnapshot?.();
    return normalizeLoginSession(resolved, auth, true);
  }
  function extractAuthCode(rawCode = '') {
    const trimmed = typeof rawCode === 'string' ? rawCode.trim() : String(rawCode ?? '').trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        if (typeof URL === 'function') {
          return (new URL(trimmed).searchParams.get('code') || trimmed).trim();
        }
        const qIdx = trimmed.indexOf('?');
        if (qIdx >= 0) {
          const query = trimmed.slice(qIdx + 1).split('#')[0];
          for (const part of query.split('&')) {
            if (!part) continue;
            const eq = part.indexOf('=');
            const k = decodeURIComponent((eq >= 0 ? part.slice(0, eq) : part).replace(/\+/g, ' '));
            if (k === 'code') {
              const v = decodeURIComponent((eq >= 0 ? part.slice(eq + 1) : '').replace(/\+/g, ' ')).trim();
              if (v) return v;
            }
          }
        }
      } catch {}
    }
    return trimmed;
  }
  async function submitAccountLoginAuthCode(rawCode = '') {
    const code = extractAuthCode(rawCode);
    if (!code) return { accepted: false, retryError: '请输入授权码' };
    const auth = authService();
    if (!auth || typeof auth.submitLoginAuthCode !== 'function') {
      return { accepted: false, retryError: '当前客户端不支持授权码登录' };
    }
    try {
      const res = await auth.submitLoginAuthCode(code);
      return {
        accepted: Boolean(res?.accepted),
        retryError: typeof res?.retryError === 'string' ? res.retryError : ''
      };
    } catch (err) {
      return {
        accepted: false,
        retryError: typeof err?.message === 'string' && err.message ? err.message : String(err || '')
      };
    }
  }
  async function cancelAccountLogin() {
    try {
      const auth = authService();
      await auth?.cancelLogin?.();
      try { await auth?.checkCurrentAuthStatus?.(); } catch {}
      try { await auth?.refreshUserStatus?.(); } catch {}
      return true;
    } catch {
      return false;
    }
  }
  async function startAccountLogin() {
    const auth=authService();
    if(!auth||typeof auth.loginWithRedirect!=='function')throw new Error('当前客户端不支持发起登录');
    await auth.loginWithRedirect({});
    await auth.refreshUserStatus?.().catch(()=>{});
    await auth.checkCurrentAuthStatus?.().catch(()=>{});
    const cap=capabilities();
    return {ok:true,email:cap.email,name:cap.name};
  }
  async function reconnectSshWindow(hostHint = '', { allowHostConnect = true } = {}) {
    const ssh = globalThis.sshRemote;
    if (ssh && typeof ssh === 'object') {
      for (const method of ['reconnect', 'restart', 'reload']) {
        if (typeof ssh[method] === 'function') {
          try {
            const result = await ssh[method]();
            if (result === false || result?.ok === false) continue;
            return { reconnected: true, method: `sshRemote.${method}` };
          } catch {}
        }
      }
      if (allowHostConnect && typeof ssh.connect === 'function') {
        let host = typeof hostHint === 'string' ? hostHint.trim() : '';
        if (!host && typeof ssh.getState === 'function') {
          try {
            const st = await ssh.getState();
            if (typeof st?.currentHost === 'string') host = st.currentHost.trim();
          } catch {}
        }
        if (host) {
          try {
            const result = await ssh.connect(host);
            if (result !== false && result?.ok !== false) return { reconnected: true, method: 'sshRemote.connect' };
          } catch {}
        }
      }
    }
    if (typeof globalThis.fetch === 'function' && typeof globalThis.location?.reload === 'function') {
      try {
        await new Promise(resolve => setTimeout(resolve, 600));
        const res = await globalThis.fetch('/main.js', { method: 'HEAD', cache: 'no-store' });
        if (res && res.ok) {
          globalThis.location.reload();
          return { reconnected: true, method: 'location.reload' };
        }
      } catch {}
    }
    return { reconnected: false, manualReconnectRequired: true };
  }
  const liveActivityByConv = new Map();
  function executionState(conversationId, activeChildren) {
    if(!conversationId||disposed)return null;
    const inputs=typeof document?.querySelectorAll==='function'?[...document.querySelectorAll('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]')]:[];
    let state=null;
    for(const el of inputs){
      const candidate=readAgentStateProvider(providers(el).find(p=>p.value?.cascadeContext)?.value?.cascadeContext?.state?.agentStateProvider);
      if(candidate?.conversationId===conversationId){state=candidate;break;}
    }
    if(!state){
      const fallback=readAgentStateProvider(providers(pageSource()).find(p=>p.value?.cascadeContext)?.value?.cascadeContext?.state?.agentStateProvider);
      if(fallback?.conversationId===conversationId)state=fallback;
    }
    const turnStartStepIndex=state?.turns?.at(-1)?.startStepIndex;
    if(!state||!Number.isInteger(turnStartStepIndex))return null;
    let live=null,isSystemTurn=false,userTurnStartStepIndex=null;
    try{
      const slice=state?.trajectorySlice;
      const steps=Array.isArray(slice?.stepsInSlice)?slice.stepsInSlice:null;
      if(steps&&steps.length){
        const baseIdx=Number(slice?.stepsSlice?.startIndex||0);
        const startStep=steps[turnStartStepIndex-baseIdx]||null;
        const startCase=String(startStep?.step?.case||'');
        if(startCase&&startCase!=='userInput')isSystemTurn=true;
        if(startCase==='userInput'){
          userTurnStartStepIndex=turnStartStepIndex;
        }else if(Array.isArray(state?.turns)){
          for(let i=state.turns.length-1;i>=0;i--){
            const idx=state.turns[i]?.startStepIndex;
            if(!Number.isInteger(idx))continue;
            const st=steps[idx-baseIdx];
            if(!st)break;
            if(st?.step?.case==='userInput'){userTurnStartStepIndex=idx;break;}
          }
        }
        const turnTail=steps.filter((_,idx)=>baseIdx+idx>=turnStartStepIndex);
        const last=turnTail.at(-1)||null;
        if(last){
          const waiting=turnTail.some(s=>s?.status===9);
          const lastCase=String(last?.step?.case||'');
          const lastStatus=Number(last?.status||0);
          const val=last?.step?.value||{};
          const toolCalls=Array.isArray(val.toolCalls)?val.toolCalls:[];
          const toolName=String(last?.metadata?.toolCall?.name||toolCalls.at(-1)?.name||'').trim();
          const errObj=lastCase==='errorMessage'?(val.error||val):null;
          const errorText=errObj?String(errObj.userErrorMessage||errObj.shortError||errObj.message||'').trim().slice(0,180):'';
          const gens=Array.isArray(slice?.generatorMetadatasInSlice)?slice.generatorMetadatasInSlice:[];
          const lastGen=gens.at(-1);
          const genError=lastGen?.error?String(lastGen.error).trim().slice(0,180):'';
          const thinkingLen=typeof val.thinking==='string'?val.thinking.length:0;
          const responseLen=typeof val.response==='string'?val.response.length:0;
          let lastActivityAtMs=null;
          if(state.status===2||state.status===4){
            const activitySig=`${turnStartStepIndex}|${steps.length}|${lastCase}|${lastStatus}|${thinkingLen}|${responseLen}|${toolCalls.length}`;
            const prevAct=liveActivityByConv.get(conversationId);
            const nowMs=Date.now();
            if(prevAct&&prevAct.sig===activitySig){
              lastActivityAtMs=prevAct.atMs;
            }else{
              lastActivityAtMs=nowMs;
              if(liveActivityByConv.size>=32){
                const oldestKey=liveActivityByConv.keys().next().value;
                if(oldestKey!==undefined)liveActivityByConv.delete(oldestKey);
              }
              liveActivityByConv.set(conversationId,{sig:activitySig,atMs:nowMs});
            }
          }else{
            liveActivityByConv.delete(conversationId);
          }
          live={
            waiting,
            lastCase,
            lastStatus,
            hasThinking:Boolean(typeof val.thinking==='string'&&val.thinking.trim()),
            hasResponse:Boolean(typeof val.response==='string'&&val.response.trim()),
            toolCallCount:toolCalls.length,
            toolName,
            errorText,
            genError,
            ...(Number.isFinite(lastActivityAtMs)?{lastActivityAtMs}:{})
          };
        }
      }
    }catch{}
    const storeState=store()?.getState?.();
    const resolvedChildren=activeChildren??collectActiveChildren(storeState,currentConversationId()).children;
    const summary=storeState?.trajectorySummaries?.summaries?.[conversationId];
    const notFullyIdle=Boolean(summary?.notFullyIdle);
    const activeSubagents=subagents(conversationId, resolvedChildren)
      .filter(s=>s.status==='running'||s.status==='stopping')
      .map(s=>({title:s.title,status:s.status,...(s.isSideQuestion?{isSideQuestion:true}:{})}));
    let hasAnonymousSideQuestion=false,hasAnonymousSubagent=false;
    if(resolvedChildren&&typeof resolvedChildren[Symbol.iterator]==='function'){
      for(const [,child] of resolvedChildren){
        if(child?.rootId!==conversationId||!child.anonymous)continue;
        if(child.isSideQuestion)hasAnonymousSideQuestion=true;
        else hasAnonymousSubagent=true;
      }
    }
    const hasRealActiveSubagent=hasAnonymousSubagent||activeSubagents.some(s=>!s.isSideQuestion);
    const hasActiveSideQuestion=hasAnonymousSideQuestion||activeSubagents.some(s=>Boolean(s.isSideQuestion));
    const hasOnlySideQuestions=hasActiveSideQuestion&&!hasRealActiveSubagent;
    return {
      conversationId,status:state.status,turnStartStepIndex,terminationReason:state.executorMetadata?.terminationReason,
      ...(isSystemTurn?{isSystemTurn:true}:{}),
      ...(Number.isInteger(userTurnStartStepIndex)&&userTurnStartStepIndex!==turnStartStepIndex?{userTurnStartStepIndex}:{}),
      ...(notFullyIdle?{notFullyIdle:true}:{}),
      ...(activeSubagents.length?{activeSubagents}:{}),
      ...(hasOnlySideQuestions?{hasOnlySideQuestions:true}:{}),
      ...(live?{live}:{})
    };
  }
  function isSideQuestionSummary(entry) {
    if (!entry) return false;
    const meta = entry.trajectoryMetadata || {};
    return entry.trajectoryType === 22 || meta.trajectoryType === 22
      || Boolean(entry.isSideQuestion || meta.isSideQuestion)
      || Boolean(
        entry.baseTrajectoryIdentifier?.identifier?.value
        || meta.baseTrajectoryIdentifier?.identifier?.value
        || entry.parentCascadeId
        || meta.parentCascadeId
      );
  }
  function parentIdOfSummary(entry) {
    if (!entry) return '';
    const meta = entry.trajectoryMetadata || {};
    return String(
      meta.parentConversationId
      || entry.parentConversationId
      || meta.parentCascadeId
      || entry.parentCascadeId
      || entry.baseTrajectoryIdentifier?.identifier?.value
      || meta.baseTrajectoryIdentifier?.identifier?.value
      || ''
    ).trim();
  }
  function isChildSummary(entry) {
    if (!entry) return false;
    const meta = entry.trajectoryMetadata || {};
    return Boolean(
      parentIdOfSummary(entry)
      || Number(entry.nestingDepth || meta.nestingDepth || 0) > 0
      || isSideQuestionSummary(entry)
    );
  }
  const isTerminalReason = reason => [1, 2, 3, 6, 11].includes(reason);
  function rootOfSummary(byId, id) {
    let cur = id;
    for (let depth = 0; depth < 8 && cur; depth++) {
      const item = byId.get(cur);
      const root = item?.trajectoryMetadata?.rootConversationId || item?.rootConversationId;
      if (root && root !== cur) return root;
      const parent = parentIdOfSummary(item);
      if (!parent || parent === cur) return cur;
      cur = parent;
    }
    return cur;
  }
  function inspectChildSummary(entry, waiting = Array.isArray(entry?.waitingSteps) && entry.waitingSteps.length > 0) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.killed) return { active: false };
    const status = Number(entry.status || 0);
    const reason = entry.executorMetadata?.terminationReason ?? entry.latestExecutorTerminationReason ?? entry.terminationReason;
    const active = status === 2 || status === 3 || status === 4 || waiting
      || (status === 1 && !isTerminalReason(reason) && Boolean(entry.notFullyIdle));
    return active || status === 1 || isTerminalReason(reason) ? { active, waiting, stopping: status === 3 } : null;
  }
  function inspectAgentState(state) {
    const steps = state?.trajectorySlice?.stepsInSlice;
    const turnStart = Array.isArray(state?.turns) ? state.turns.at(-1)?.startStepIndex : null;
    const start = Number(state?.trajectorySlice?.stepsSlice?.startIndex || 0);
    const waiting = (Array.isArray(state?.waitingSteps) && state.waitingSteps.length > 0)
      || (Array.isArray(steps) && Number.isInteger(turnStart)
        && steps.some((step, index) => start + index >= turnStart && step?.status === 9));
    return inspectChildSummary(state, waiting);
  }
  function readAgentStateProvider(provider) {
    try { return provider?.getState?.(); } catch { return null; }
  }
  function sideQuestionReduxStatus(state, byId, sqId, tracked) {
    const summary = byId.get(sqId) ?? state?.trajectorySummaries?.externalSummaries?.[sqId];
    const summaryStatus = inspectChildSummary(summary);
    if (summaryStatus) return summaryStatus;
    // Native side-question history is indexed by the owning conversation.
    const states = state?.sideQuestion?.states;
    const panel = states?.[tracked.parentId];
    const history = Array.isArray(panel?.history) ? panel.history.find(item => item?.cascadeId === sqId) : null;
    const question = states?.[sqId] ?? (panel?.cascadeId === sqId ? panel : history);
    return inspectChildSummary(question) ?? (question?.error ? { active: false } : null);
  }
  function probeSideQuestion(sqId, tracked, now) {
    if (tracked.pendingProbe || now - tracked.lastCheckedAt < SIDE_QUESTION_PROBE_INTERVAL_MS) return;
    tracked.lastCheckedAt = now;
    let svc;
    try { svc = service(); } catch { return; }
    const probe = typeof svc.getCascadeTrajectorySummary === 'function' ? svc.getCascadeTrajectorySummary : svc.getCascadeTrajectory;
    if (typeof probe !== 'function') return;
    const request = {};
    tracked.pendingProbe = request;
    const isCurrent = () => trackedSideQuestions.get(sqId) === tracked && tracked.pendingProbe === request;
    void (async () => {
      let status;
      try {
        const reply = await Promise.resolve().then(() => isCurrent() ? probe.call(svc, { cascadeId: sqId }) : null);
        status = inspectChildSummary(reply?.trajectorySummary ?? reply?.summary) ?? inspectChildSummary(reply);
      } catch (error) {
        if (error?.code === 5 || error?.status === 404) status = { active: false };
      }
      if (!isCurrent()) return;
      tracked.pendingProbe = null;
      if (!status) return;
      const previous = tracked.lastSummaryStatus;
      tracked.lastSummaryStatus = status;
      if (status.active) tracked.lastActiveAt = Date.now();
      if (previous?.active === status.active && previous.waiting === status.waiting && previous.stopping === status.stopping) return;
      for (const listener of storeListeners) {
        try { listener(); } catch {}
      }
    })();
  }
  function backgroundSideQuestionStatus(state, byId, sqId, tracked, now) {
    const reduxStatus = sideQuestionReduxStatus(state, byId, sqId, tracked);
    if (reduxStatus) {
      tracked.pendingProbe = null;
      tracked.lastSummaryStatus = reduxStatus;
      if (reduxStatus.active) tracked.lastActiveAt = now;
      return reduxStatus;
    }
    const snapshot = readAgentStateProvider(tracked.provider);
    // A shared provider can expose the focused tab's idle state with no conversation ID.
    const providerStatus = snapshot?.conversationId === sqId
      ? inspectAgentState(snapshot) : null;
    if (providerStatus?.active === false || tracked.lastSummaryStatus.active === false) return { active: false };
    // Detached providers can retain an active snapshot after they stop receiving updates.
    if (now - tracked.lastActiveAt >= SIDE_QUESTION_UNVERIFIED_TTL_MS) return { active: false };
    probeSideQuestion(sqId, tracked, now);
    return tracked.lastSummaryStatus;
  }
  function runningConversationIds() {
    const ids = new Set();
    const isActiveSummary = summary => {
      if (!summary || summary.killed) return false;
      const st = summary.status;
      if (st === 2 || st === 4) return true;
      if (st === 1 && !isTerminalReason(summary.terminationReason) && Boolean(summary.notFullyIdle)) return true;
      return false;
    };
    const isActiveExec = exec => {
      if (!exec) return false;
      if (exec.status === 2 || exec.status === 4) return true;
      if (exec.activeSubagents?.length) return true;
      if (exec.status === 1 && !isTerminalReason(exec.terminationReason) && Boolean(exec.notFullyIdle)) return true;
      return false;
    };
    const activeCid = currentConversationId();
    try {
      const { byId, children, knownSideQuestions } = collectActiveChildren(store()?.getState?.(), activeCid);
      for (const [cid, summary] of byId) {
        if (!knownSideQuestions.has(cid) && isActiveSummary(summary)) ids.add(cid);
      }
      for (const [cid, child] of children) {
        if (!child.anonymous) ids.add(cid);
        ids.add(child.rootId);
      }
      if (activeCid && isActiveExec(executionState(activeCid, children))) ids.add(activeCid);
    } catch {}
    return [...ids];
  }
  function collectActiveChildren(state, activeCid) {
    const summaries = state?.trajectorySummaries?.summaries;
    const byId = new Map(Object.entries(summaries || {}));
    const children = new Map();
    const knownSideQuestions = new Set(trackedSideQuestions.keys());
    if (disposed) return { byId, children, knownSideQuestions };
    const mounted = new Set();
    const now = Date.now();
    const record = (id, rootId, status, anonymous = false, isSideQuestion = false) => {
      if (!status?.active || !rootId || rootId === id) return;
      const entry = byId.get(id);
      const modifiedSec = Number(entry?.lastModifiedTime?.seconds || entry?.trajectoryMetadata?.createdAt?.seconds || entry?.createdTime?.seconds || 0);
      children.set(id, { rootId, waiting: status.waiting, stopping: status.stopping, modifiedSec, anonymous, isSideQuestion: Boolean(isSideQuestion) });
    };
    try {
      const inputs = typeof document?.querySelectorAll === 'function'
        ? [...document.querySelectorAll('[aria-label="Message input"],[data-agy-original-aria-label="Message input"],[data-testid="agent-input-box"]')]
        : [];
      const visitedEls = new Set();
      let domSeq = 0;
      for (const el of inputs) {
        if (!el || visitedEls.has(el)) continue;
        visitedEls.add(el);
        let isSideQuestion = Boolean(el.closest?.('[data-testid="side-question-tab-conversation"]'));
        let parentId = '';
        let sqId = '';
        let ancestorId = '';
        let agentState = null;
        let provider = null;
        let fiberActive = false;
        for (let node = fiber(el); node; node = node.return) {
          const p = node.memoizedProps;
          if (!p || typeof p !== 'object') continue;
          isSideQuestion ||= isSideQuestionSummary(p) || isSideQuestionSummary(p.value);
          if (!parentId) {
            const candParent = p.parentCascadeId || p.parentConversationId || p.value?.parentCascadeId || p.value?.parentConversationId || p.baseTrajectoryIdentifier?.identifier?.value || p.value?.baseTrajectoryIdentifier?.identifier?.value;
            if (typeof candParent === 'string' && candParent.trim()) parentId = candParent.trim();
          }
          const candId = p.conversationId || p.effectiveCascadeId || p.cascadeId || p.value?.cascadeId || p.value?.cascadeContext?.cascadeId || p.value?.cascadeContext?.state?.conversationId;
          if (typeof candId === 'string' && candId.trim()) {
            const trimmed = candId.trim();
            if (!sqId) sqId = trimmed;
            else if (!ancestorId && trimmed !== sqId) ancestorId = trimmed;
          }
          if (!agentState) {
            const candidate = p.value?.cascadeContext?.state?.agentStateProvider
              || p.value?.agentStateProvider || p.agentStateProvider
              || (sqId && typeof p.value?.getAgentStates === 'function' ? p.value.peek?.(sqId) : null);
            const snapshot = readAgentStateProvider(candidate);
            const st = snapshot || p.agentState;
            if (st && typeof st === 'object') {
              const stCid = typeof st.conversationId === 'string' ? st.conversationId.trim() : '';
              const matchesSelf = !sqId || !stCid || stCid === sqId;
              const matchesParentOnly = Boolean(stCid && parentId && stCid === parentId && parentId !== sqId);
              if (matchesSelf && !matchesParentOnly) {
                agentState = st;
                provider = snapshot ? candidate : null;
              }
            }
          }
          if (p.isRunning === true || p.isGenerating === true || p.isStreaming === true) fiberActive = true;
        }
        if (!sqId && typeof agentState?.conversationId === 'string' && agentState.conversationId.trim()) {
          sqId = agentState.conversationId.trim();
        }
        const sqSummary = byId.get(sqId);
        const tracked = trackedSideQuestions.get(sqId);
        isSideQuestion ||= Boolean(tracked) || isSideQuestionSummary(sqSummary);
        const resolvedParent = parentId || parentIdOfSummary(sqSummary)
          || tracked?.parentId
          || (isSideQuestion ? ancestorId || (activeCid !== sqId ? activeCid : '') : '');
        if (!resolvedParent || resolvedParent === sqId) continue;
        const rootId = trackedSideQuestions.get(resolvedParent)?.rootId || rootOfSummary(byId, resolvedParent);
        const liveState = inspectAgentState(agentState);
        const summaryState = inspectChildSummary(sqSummary);
        const status = liveState ?? (fiberActive && !summaryState?.active ? { active: true } : summaryState);
        if (isSideQuestion && sqId && rootId !== sqId) {
          mounted.add(sqId);
          knownSideQuestions.add(sqId);
          if (status?.active) {
            trackedSideQuestions.set(sqId, {
              rootId, parentId: resolvedParent, provider, lastActiveAt: now,
              lastCheckedAt: tracked?.lastCheckedAt ?? -Infinity, lastSummaryStatus: status, pendingProbe: null
            });
          } else {
            trackedSideQuestions.delete(sqId);
          }
        }
        record(sqId || `dom-sq:${rootId}:${++domSeq}`, rootId, status, !sqId, isSideQuestion);
      }
    } catch {}
    for (const [sqId, tracked] of trackedSideQuestions) {
      if (mounted.has(sqId)) continue;
      const status = backgroundSideQuestionStatus(state, byId, sqId, tracked, now);
      if (status.active) record(sqId, tracked.rootId, status, false, true);
      else trackedSideQuestions.delete(sqId);
    }
    for (const [id, entry] of byId) {
      const root = entry?.trajectoryMetadata?.rootConversationId || entry?.rootConversationId;
      if (knownSideQuestions.has(id) || (!isChildSummary(entry) && (!root || root === id))) continue;
      record(id, rootOfSummary(byId, id), inspectChildSummary(entry), false, isSideQuestionSummary(entry));
    }
    return { byId, children, knownSideQuestions };
  }
  function runningConversations() {
    const state = store()?.getState?.();
    const summaries = state?.trajectorySummaries?.summaries;
    const dir = conversationDirectory();
    const activeCid = currentConversationId();
    const { children, knownSideQuestions } = collectActiveChildren(state, activeCid);
    const activeExec = activeCid ? executionState(activeCid, children) : null;
    const activeChildrenByRoot = new Map();
    const childWaitingIds = new Set();
    const childRunningIds = new Set();
    const childStoppingIds = new Set();
    const childUpdatedSec = new Map();
    const recordActiveChild = (rootId, childKey, { waiting = false, stopping = false, modifiedSec = 0 } = {}) => {
      if (!rootId || rootId === childKey) return;
      let set = activeChildrenByRoot.get(rootId);
      if (!set) { set = new Set(); activeChildrenByRoot.set(rootId, set); }
      set.add(childKey);
      if (waiting) childWaitingIds.add(rootId);
      else if (stopping) childStoppingIds.add(rootId);
      else childRunningIds.add(rootId);
      if (modifiedSec > (childUpdatedSec.get(rootId) || 0)) childUpdatedSec.set(rootId, modifiedSec);
    };
    for (const [id, child] of children) recordActiveChild(child.rootId, id, child);
    const items = [];
    const seen = new Set();
    const addOrInspect = (id, summary) => {
      if (!id || seen.has(id)) return;
      const meta = summary?.trajectoryMetadata || {};
      const isSub = knownSideQuestions.has(id) || children.has(id) || isChildSummary(summary);
      if (isSub || summary?.annotations?.archived || summary?.killed) return;
      const st = Number(summary?.status || 0);
      const termReason = summary?.latestExecutorTerminationReason ?? summary?.terminationReason;
      const summaryWaiting = Array.isArray(summary?.waitingSteps) && summary.waitingSteps.length > 0;
      const subCount = activeChildrenByRoot.get(id)?.size || 0;
      const hasChildren = Boolean(summary?.hasRunningSubagents || summary?.hasActiveChildren);
      const isActiveFromSummary = st === 2 || st === 3 || st === 4 || summaryWaiting || hasChildren || subCount > 0 || (!isTerminalReason(termReason) && Boolean(summary?.notFullyIdle));
      const isActiveFromExec = Boolean(id === activeCid && activeExec && (
        activeExec.status === 2 || activeExec.status === 3 || activeExec.status === 4
        || Boolean(activeExec.activeSubagents?.length)
        || (activeExec.status === 1 && !isTerminalReason(activeExec.terminationReason) && Boolean(activeExec.notFullyIdle))
      ));
      if (!isActiveFromSummary && !isActiveFromExec) return;
      seen.add(id);
      const dirEntry = dir.byId?.[id] || null;
      const execWaiting = Boolean(id === activeCid && activeExec?.live?.waiting);
      const mainRunning = st === 2 || st === 4 || Boolean(id === activeCid && activeExec && (activeExec.status === 2 || activeExec.status === 4));
      const mainStopping = st === 3 || Boolean(id === activeCid && activeExec?.status === 3);
      const onlyChildStopping = !mainRunning && !mainStopping && childStoppingIds.has(id) && !childRunningIds.has(id) && !childWaitingIds.has(id);
      const resolvedStatus = (summaryWaiting || execWaiting || childWaitingIds.has(id))
        ? 'waiting'
        : (mainStopping || onlyChildStopping)
          ? 'stopping'
          : 'running';
      const totalSub = Math.max(subCount, id === activeCid ? (activeExec?.activeSubagents?.length || 0) : 0);
      const modifiedSec = Math.max(
        Number(summary?.lastModifiedTime?.seconds || meta.createdAt?.seconds || summary?.createdTime?.seconds || 0),
        childUpdatedSec.get(id) || 0
      );
      const updatedAtMs = dirEntry?.updatedAtMs || (modifiedSec > 0 ? modifiedSec * 1000 : 0);
      items.push({
        id,
        title: dirEntry?.title || String(summary?.annotations?.title || summary?.summary || '').trim() || id,
        projectId: dirEntry?.projectId || String(meta.projectId || summary?.projectId || '').trim(),
        projectName: dirEntry?.projectName || '',
        status: resolvedStatus,
        activeSubagents: totalSub,
        stepCount: Number(summary?.stepCount || 0),
        updatedAtMs,
        isCurrent: id === activeCid
      });
    };
    if (summaries && typeof summaries === 'object') {
      for (const [id, summary] of Object.entries(summaries)) addOrInspect(id, summary);
    }
    for (const rootId of activeChildrenByRoot.keys()) {
      if (!seen.has(rootId)) addOrInspect(rootId, summaries?.[rootId] || {});
    }
    if (activeCid && !seen.has(activeCid) && activeExec) {
      addOrInspect(activeCid, summaries?.[activeCid] || {});
    }
    const rank = status => status === 'waiting' ? 0 : status === 'running' ? 1 : 2;
    return items.sort((a, b) => (rank(a.status) - rank(b.status)) || ((b.updatedAtMs || 0) - (a.updatedAtMs || 0)) || a.id.localeCompare(b.id));
  }
  function subscribeStore(listener) {
    if (typeof listener !== 'function') return () => {};
    try {
      const s = store();
      if (typeof s?.subscribe === 'function') {
        const notify = () => { if (!disposed) listener(); };
        const unsubscribe = s.subscribe(notify);
        storeListeners.add(notify);
        return () => {
          storeListeners.delete(notify);
          unsubscribe?.();
        };
      }
    } catch {}
    return null;
  }
  function collectUnreadEntries(activeId='',focused=true,extraIds=null) {
    const s=store()?.getState?.();
    const summaries=s?.trajectorySummaries?.summaries;
    const hasSummaries=Boolean(summaries&&typeof summaries==='object');
    const localViewed=s?.conversation?.localLastViewedTimes||{};
    const extraSet=new Set();
    if(extraIds&&typeof extraIds!=='string'&&typeof extraIds[Symbol.iterator]==='function'){
      for(const rawId of extraIds){
        if(typeof rawId==='string'&&rawId.trim())extraSet.add(rawId.trim());
      }
    }
    if(!hasSummaries&&extraSet.size===0)return [];
    const activeRootIds=new Set();
    if(hasSummaries){
      const byId=new Map(Object.entries(summaries));
      const isTerminalReason=reason=>reason===2||[1,3,6,11].includes(reason);
      const rootOf=id=>{
        let cur=id;
        for(let depth=0;depth<8&&cur;depth++){
          const item=byId.get(cur);
          const meta=item?.trajectoryMetadata||{};
          const root=meta.rootConversationId||item?.rootConversationId||'';
          if(root&&root!==cur)return root;
          const parent=parentIdOfSummary(item);
          if(!parent||parent===cur)return cur;
          cur=parent;
        }
        return cur;
      };
      for(const [id,entry] of byId){
        if(!entry||entry.killed||!isChildSummary(entry))continue;
        const st=Number(entry.status||0);
        const waiting=Array.isArray(entry.waitingSteps)&&entry.waitingSteps.length>0;
        const termReason=entry.latestExecutorTerminationReason??entry.terminationReason;
        const active=st===2||st===3||st===4||waiting||(st===1&&!isTerminalReason(termReason)&&Boolean(entry.notFullyIdle));
        if(active){
          const rootId=rootOf(id);
          if(rootId&&rootId!==id)activeRootIds.add(rootId);
        }
      }
    }
    const entries=[];
    const seen=new Set();
    if(hasSummaries){
      for(const [id,summary] of Object.entries(summaries)){
        seen.add(id);
        if(!summary||summary.annotations?.archived||summary.killed||summary.notFullyIdle)continue;
        if(isChildSummary(summary))continue;
        const st=Number(summary.status||0);
        const waiting=Array.isArray(summary.waitingSteps)&&summary.waitingSteps.length>0;
        if(st===2||st===3||st===4||waiting||summary.hasRunningSubagents||summary.hasActiveChildren||activeRootIds.has(id))continue;
        const isManual=Boolean(summary.annotations?.markedAsUnread);
        const isExtra=extraSet.has(id);
        if(!isManual){
          if(id===activeId&&focused)continue;
          const modified=Number(summary.lastModifiedTime?.seconds||0);
          const viewed=Math.max(Number(summary.annotations?.lastUserViewTime?.seconds||0),Number(localViewed[id]||0));
          if(!isExtra&&!(modified>0&&viewed>0&&modified>viewed))continue;
        }
        entries.push({id,summary,isManual});
      }
    }
    for(const id of extraSet){
      if(seen.has(id))continue;
      if(id===activeId&&focused)continue;
      entries.push({id,summary:null,isManual:false});
    }
    return entries;
  }
  function unreadCount(activeId='',focused=true,extraIds=null) {
    return collectUnreadEntries(activeId,focused,extraIds).length;
  }
  function unreadConversations(activeId='',focused=true,extraIds=null) {
    const entries=collectUnreadEntries(activeId,focused,extraIds);
    if(!entries.length)return [];
    const dir=conversationDirectory();
    const items=entries.map(({id,summary,isManual})=>{
      const dirEntry=dir.byId?.[id]||null;
      const meta=summary?.trajectoryMetadata||{};
      const modifiedSec=Number(summary?.lastModifiedTime?.seconds||meta.createdAt?.seconds||summary?.createdTime?.seconds||0);
      const updatedAtMs=dirEntry?.updatedAtMs||(modifiedSec>0?modifiedSec*1000:0);
      return {
        id,
        title:dirEntry?.title||String(summary?.annotations?.title||summary?.summary||'').trim()||id,
        projectId:dirEntry?.projectId||String(meta.projectId||summary?.projectId||'').trim(),
        projectName:dirEntry?.projectName||'',
        status:'unread',
        activeSubagents:0,
        stepCount:Number(summary?.stepCount||0),
        updatedAtMs,
        isCurrent:Boolean(activeId&&id===activeId),
        markedAsUnread:isManual
      };
    });
    return items.sort((a,b)=>((b.updatedAtMs||0)-(a.updatedAtMs||0))||a.id.localeCompare(b.id));
  }
  function conversationSummary(id,activeId='',focused=true,extraIds=null) {
    if(!id||typeof id!=='string')return null;
    const running=runningConversations().find(item=>item.id===id);
    if(running)return running;
    const unread=unreadConversations(activeId,focused,extraIds).find(item=>item.id===id);
    if(unread)return unread;
    const s=store()?.getState?.();
    const summary=s?.trajectorySummaries?.summaries?.[id];
    const dir=conversationDirectory();
    const dirEntry=dir.byId?.[id]||null;
    if(!summary&&!dirEntry)return null;
    const meta=summary?.trajectoryMetadata||{};
    const modifiedSec=Number(summary?.lastModifiedTime?.seconds||meta.createdAt?.seconds||summary?.createdTime?.seconds||0);
    const updatedAtMs=dirEntry?.updatedAtMs||(modifiedSec>0?modifiedSec*1000:0);
    return {
      id,
      title:dirEntry?.title||String(summary?.annotations?.title||summary?.summary||'').trim()||id,
      projectId:dirEntry?.projectId||String(meta.projectId||summary?.projectId||'').trim(),
      projectName:dirEntry?.projectName||'',
      status:'idle',
      activeSubagents:0,
      stepCount:Number(summary?.stepCount||0),
      updatedAtMs,
      isCurrent:Boolean(activeId&&id===activeId)
    };
  }
  function extractWorkspaceUriFromSummary(summary) {
    const meta=summary?.trajectoryMetadata||summary||{};
    const ws=Array.isArray(meta.workspaces)?meta.workspaces[0]:null;
    const candidates=[
      ws?.workspaceFolderAbsoluteUri,
      ws?.gitRootAbsoluteUri,
      ws?.absoluteUri,
      meta.workspaceFolderAbsoluteUri,
      meta.cwdUri,
      meta.workingDirectoryUri,
      summary?.workspaceFolderAbsoluteUri
    ];
    for(const item of candidates){
      if(typeof item==='string'&&item.trim().startsWith('file://'))return item.trim();
    }
    return '';
  }
  function workspaceNameFromUri(uri) {
    if(!uri)return '';
    try{
      const clean=decodeURIComponent(String(uri).split('#')[0].split('?')[0]).replace(/[\\/]+$/,'');
      return clean.split(/[\\/]/).filter(Boolean).pop()||'';
    }catch{return '';}
  }
  function projectFolderUrisFromState(projectId) {
    if(!projectId)return [];
    const uris=[];
    try{
      const list=projectService()?.projectsStateProvider?.getState?.();
      if(!Array.isArray(list))return uris;
      const entry=list.find(p=>String(p?.project?.id||'').trim()===projectId);
      const resources=entry?.project?.projectResources?.resources;
      if(!Array.isArray(resources))return uris;
      for(const res of resources){
        const raw=res?.type?.case==='gitFolder'
          ? res?.type?.value?.folderUri
          : res?.type?.case==='folderUri'
            ? res?.type?.value
            : '';
        if(typeof raw==='string'&&raw.trim().startsWith('file://'))uris.push(raw.trim());
      }
    }catch{}
    return uris;
  }
  function workspaceUris(conversationId='') {
    const out=new Set();
    const s=store()?.getState?.();
    const summaries=s?.trajectorySummaries?.summaries;
    let cid=typeof conversationId==='string'?conversationId.trim():'';
    if(!cid&&typeof location!=='undefined'){
      const m=/^\/c\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})(?:\/|$)/.exec(String(location.pathname||''));
      if(m)cid=m[1];
    }
    if(!cid){
      try{const ovId=String(overview()?.cascadeId||'').trim();if(ovId)cid=ovId;}catch{}
    }
    const addProjectById=projId=>{
      if(!projId)return;
      const storeProjects=s?.projects?.projects||s?.workspaces?.workspaces||{};
      const proj=storeProjects?.[projId];
      const projUri=proj?.workspaceFolderAbsoluteUri||proj?.folderUri||proj?.uri||'';
      if(typeof projUri==='string'&&projUri.trim().startsWith('file://'))out.add(projUri.trim());
      for(const u of projectFolderUrisFromState(projId))out.add(u);
    };
    if(cid&&summaries?.[cid]){
      const found=extractWorkspaceUriFromSummary(summaries[cid]);
      if(found)out.add(found);
      const meta=summaries[cid]?.trajectoryMetadata||{};
      const projId=String(meta.projectId||summaries[cid]?.projectId||'').trim();
      addProjectById(projId);
    }
    if(typeof location!=='undefined'){
      try{
        const params=new URLSearchParams(String(location.search||''));
        const projId=String(params.get('project')||'').trim();
        if(projId){
          addProjectById(projId);
          if(!out.size&&summaries&&typeof summaries==='object'){
            let bestUri='',bestTs=-1;
            for(const summary of Object.values(summaries)){
              if(!summary)continue;
              const meta=summary.trajectoryMetadata||{};
              const pid=String(meta.projectId||summary.projectId||'').trim();
              if(pid!==projId)continue;
              const u=extractWorkspaceUriFromSummary(summary);
              if(!u)continue;
              const ts=Number(summary.lastModifiedTime?.seconds||meta.createdAt?.seconds||0);
              if(ts>=bestTs){bestTs=ts;bestUri=u;}
            }
            if(bestUri)out.add(bestUri);
          }
        }
      }catch{}
    }
    return [...out];
  }
  function workspaceUri(conversationId='') {
    return workspaceUris(conversationId)[0]||'';
  }
  function summaryProjectName(summary, projects, projectId) {
    const project=projectId?projects?.[projectId]:null;
    return String(project?.name||project?.title||workspaceNameFromUri(extractWorkspaceUriFromSummary(summary))||'').trim();
  }
  function sidebarTitlePrefixes(ids) {
    const state=store()?.getState?.();
    const summaries=state?.trajectorySummaries?.summaries;
    const projects=state?.projects?.projects||state?.workspaces?.workspaces;
    const prefixes=new Map();
    for(const id of new Set(ids||[])){
      const summary=summaries?.[id];
      const title=String(summary?.annotations?.title||summary?.summary||'').trim();
      if(!title||/^\d{2}-\d{2}\s/.test(title))continue;
      const meta=summary?.trajectoryMetadata;
      const seconds=Number(summary?.createdTime?.seconds||meta?.createdAt?.seconds||0);
      if(!(seconds>0))continue;
      const created=new Date(seconds*1000);
      if(!Number.isFinite(created.getTime()))continue;
      const month=String(created.getMonth()+1).padStart(2,'0');
      const day=String(created.getDate()).padStart(2,'0');
      const date=`${month}-${day}`;
      const projectId=String(meta?.projectId||summary?.projectId||'').trim();
      const rawProject=summaryProjectName(summary,projects,projectId);
      const titleProject=title.split(/[｜|]/,1)[0].trim();
      const project=rawProject&&titleProject!==rawProject?rawProject:'';
      prefixes.set(id,{date,project});
    }
    return prefixes;
  }
  function conversationDirectory() {
    const s=store()?.getState?.();
    const summaries=s?.trajectorySummaries?.summaries;
    if(!summaries||typeof summaries!=='object')return {projects:[],byId:{},subagentIds:[]};
    const storeProjects=s?.projects?.projects||s?.workspaces?.workspaces||{};
    const byId={},subagentIds=[];
    const projectBuckets=new Map();
    for(const [id,summary] of Object.entries(summaries)){
      if(!summary)continue;
      const meta=summary.trajectoryMetadata||{};
      const isSubagent=Boolean(summary.parentConversationId||meta.parentConversationId||Number(summary.nestingDepth||meta.nestingDepth||0)>0);
      if(isSubagent){subagentIds.push(id);continue;}
      const archived=Boolean(summary.annotations?.archived);
      const title=String(summary.annotations?.title||summary.summary||'').trim();
      const projectId=String(meta.projectId||summary.projectId||'').trim();
      const projectName=summaryProjectName(summary,storeProjects,projectId);
      const modifiedSec=Number(summary.lastModifiedTime?.seconds||meta.createdAt?.seconds||summary.createdTime?.seconds||0);
      const updatedAtMs=modifiedSec>0?modifiedSec*1000:0;
      byId[id]={id,title,projectId,projectName,archived,updatedAtMs};
      const pKey=projectId||(projectName?`name:${projectName}`:'');
      if(pKey&&projectName){
        let bucket=projectBuckets.get(pKey);
        if(!bucket){bucket={id:pKey,projectId,label:projectName,conversationIds:[],updatedAtMs:0};projectBuckets.set(pKey,bucket);}
        bucket.conversationIds.push(id);
        if(updatedAtMs>bucket.updatedAtMs)bucket.updatedAtMs=updatedAtMs;
      }
    }
    const projects=[...projectBuckets.values()].sort((a,b)=>(b.updatedAtMs-a.updatedAtMs)||a.label.localeCompare(b.label));
    return {projects,byId,subagentIds};
  }
  function subagents(conversationId='', activeChildren) {
    if(!conversationId||disposed)return [];
    const state=store()?.getState?.();
    const byId=new Map(Object.entries(state?.trajectorySummaries?.summaries||{}));
    const children=activeChildren??collectActiveChildren(state,currentConversationId()).children;
    const belongs=id=>{
      let cur=id;
      for(let depth=0;depth<8&&cur;depth++){
        const item=byId.get(cur);
        const meta=item?.trajectoryMetadata;
        const parent=parentIdOfSummary(item);
        const root=meta?.rootConversationId||item?.rootConversationId;
        if(parent===conversationId||root===conversationId)return true;
        if(!parent||parent===cur)break;
        cur=parent;
      }
      return false;
    };
    const out=[];
    for(const [id,child] of children){
      if(child.rootId===conversationId&&!child.anonymous&&!byId.get(id))byId.set(id,{});
    }
    for(const [id,entry] of byId){
      const child=children.get(id);
      if(!entry||id===conversationId||(child?.rootId!==conversationId&&!belongs(id)))continue;
      const meta=entry.trajectoryMetadata||{};
      const spec=meta.subagentSpec||{};
      const createdSec=Number(meta.createdAt?.seconds||entry.createdTime?.seconds||0);
      const modifiedSec=Number(entry.lastModifiedTime?.seconds||0);
      const status=entry.killed?'killed':child?.stopping?'stopping':child?'running':'done';
      const isSideQuestion=Boolean(child?.isSideQuestion||trackedSideQuestions.has(id)||isSideQuestionSummary(entry));
      out.push({
        id,
        parentId:parentIdOfSummary(entry)||child?.rootId||'',
        depth:Number(meta.nestingDepth||entry.nestingDepth||1),
        typeName:String(spec.typeName||'').trim(),
        role:String(spec.role||'').trim(),
        title:String(spec.role||entry.summary||spec.typeName||(isSideQuestion?'Side question':'Subagent')).trim(),
        status,
        ...(isSideQuestion?{isSideQuestion:true}:{}),
        stepCount:Number(entry.stepCount||0),
        createdAtMs:createdSec>0?createdSec*1000:null,
        lastModifiedAtMs:modifiedSec>0?modifiedSec*1000:null
      });
    }
    return out.sort((a,b)=>(a.depth-b.depth)||((a.createdAtMs||0)-(b.createdAtMs||0))||a.id.localeCompare(b.id));
  }
  function openSubagent(id='') {
    if(!id||typeof document==='undefined')return false;
    for(const node of document.querySelectorAll('[data-testid="subagent-node"][data-cascade-id]')){
      if(node.dataset?.cascadeId===id){node.click();return true;}
    }
    const r=router();
    if(r?.navigate){void r.navigate({to:`/c/${id}`});return true;}
    return false;
  }
  function composerCascadeId(element) {
    for(let n=fiber(element);n;n=n.return){
      const p=n.memoizedProps;
      const id=p?.conversationId||p?.effectiveCascadeId||p?.cascadeId||p?.value?.cascadeId||p?.value?.cascadeContext?.cascadeId||p?.value?.cascadeContext?.state?.conversationId;
      if(typeof id==='string'&&id)return id;
    }
    return '';
  }
  function fileTreeEntry(element) {
    const row=element?.closest?.('[role="treeitem"]');
    if(!row)return null;
    for(let node=fiber(row),depth=0;node&&depth<6;node=node.return,depth++){
      const entry=node.memoizedProps?.entry;
      if(entry&&typeof entry.uri==='string'&&entry.uri.startsWith('file://')){
        return {uri:entry.uri,isDirectory:entry.fileType===2};
      }
    }
    const iconEl=row.querySelector?.('[data-testid="file-tree-node-icon"]');
    if(iconEl){
      for(let node=fiber(iconEl)?.child,depth=0;node&&depth<6;node=node.child,depth++){
        const p=node.memoizedProps;
        if(p&&typeof p.uri==='string'&&p.uri.startsWith('file://')){
          return {uri:p.uri,isDirectory:Boolean(p.isDirectory)};
        }
      }
    }
    return null;
  }
  function findComposer(sourceEl) {
    const anchors=[];
    const directInput=sourceEl?.closest?.('[data-testid="agent-input-box"],[aria-label="Message input"],[data-agy-original-aria-label="Message input"]');
    if(directInput)anchors.push(directInput);
    if(sourceEl&&sourceEl!==directInput)anchors.push(sourceEl);
    const scopedView=sourceEl?.closest?.('[data-testid="conversation-view"]');
    const scopedInput=scopedView?.querySelector?.('[data-testid="agent-input-box"],[aria-label="Message input"],[data-agy-original-aria-label="Message input"]');
    if(scopedInput&&!anchors.includes(scopedInput))anchors.push(scopedInput);
    const activeEl=typeof document!=='undefined'?document.activeElement:null;
    const activeInput=activeEl?.closest?.('[data-testid="agent-input-box"]');
    if(activeInput&&!anchors.includes(activeInput))anchors.push(activeInput);
    const mainInput=typeof document!=='undefined'
      ?(document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]')
        ||document.querySelector('[data-testid="agent-input-box"]')
        ||pageSource())
      :null;
    if(mainInput&&!anchors.includes(mainInput))anchors.push(mainInput);
    for(const anchor of anchors){
      const list=providers(anchor);
      const ibCtx=list.find(p=>p.value?.inputBoxRef&&typeof p.value?.getLexicalEditor==='function')?.value;
      const chatCtx=list.find(p=>p.value?.inputBoxRef?.current)?.value;
      const box=ibCtx?.inputBoxRef?.current||chatCtx?.inputBoxRef?.current;
      const editor=box?.lexicalRef?.current||ibCtx?.getLexicalEditor?.();
      if(box||editor)return {box,editor};
    }
    return null;
  }
  function composerAttachments(sourceEl) {
    const target=findComposer(sourceEl);
    const list=target?.box?.getMediaAttachments?.();
    return Array.isArray(list)?[...list]:[];
  }
  function composerSupportsTextAttach(sourceEl) {
    const target=findComposer(sourceEl);
    if(!target?.box||typeof target.box.attachFiles!=='function')return false;
    const allowsPlainText=map=>{
      if(!map||typeof map!=='object')return true;
      if(typeof map.get==='function')return map.get('text/plain')!==false;
      if(Object.hasOwn(map,'text/plain'))return map['text/plain']!==false;
      return true;
    };
    if(!allowsPlainText(target.box.supportedMimeTypes))return false;
    try{
      const list=providers(sourceEl||pageSource());
      const model=list.find(p=>p.value?.cascadeContext?.state?.selectedModel)?.value?.cascadeContext?.state?.selectedModel;
      if(!allowsPlainText(model?.supportedMimeTypes))return false;
      for(const p of list){
        if(p.value?.supportedMimeTypes&&!allowsPlainText(p.value.supportedMimeTypes))return false;
      }
    }catch{}
    return true;
  }
  function canAttachMention(sourceEl) {
    const target=findComposer(sourceEl);
    return Boolean(target?.editor&&(typeof MUa==='function'||(typeof Gy==='function'&&typeof Shd==='function')));
  }
  async function attachFilesToComposer(files, sourceEl) {
    const list=Array.isArray(files)?files.filter(f=>f&&typeof f==='object'):[];
    if(!list.length)return {ok:true,count:0};
    const target=findComposer(sourceEl);
    if(!target?.box||typeof target.box.attachFiles!=='function')return {ok:false,count:0};
    await target.box.attachFiles(list);
    target.editor?.focus?.();
    target.box.getInputCardElement?.()?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
    return {ok:true,count:list.length};
  }
  async function attachFileToComposer(fileInfo, sourceEl) {
    if(!fileInfo||typeof fileInfo!=='object')throw new Error('文件信息无效');
    const target=findComposer(sourceEl);
    if(!target||(!target.box&&!target.editor))throw new Error('未找到可用的会话输入框');
    const {box,editor}=target;
    if(fileInfo.mode==='media'&&typeof box?.attachFiles==='function'&&typeof File==='function'){
      let file=fileInfo.file&&typeof fileInfo.file==='object'&&typeof fileInfo.file.size==='number'?fileInfo.file:null;
      if(!file&&fileInfo.base64){
        const raw=atob(fileInfo.base64);
        const bytes=new Uint8Array(raw.length);
        for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
        file=new File([bytes],fileInfo.name||'attachment',{type:fileInfo.mimeType||'application/octet-stream'});
      }
      if(file){
        await box.attachFiles([file]);
        editor?.focus?.();
        box.getInputCardElement?.()?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
        return {ok:true,mode:'media',name:fileInfo.name||file.name||''};
      }
    }
    const uri=String(fileInfo.uri||'').trim();
    const isDir=Boolean(fileInfo.isDirectory||fileInfo.kind==='directory');
    if(editor&&uri){
      if(isDir&&typeof Gy==='function'&&typeof Shd==='function'){
        Gy(editor,Shd('directory',uri));
        editor.focus?.();
        box?.getInputCardElement?.()?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
        return {ok:true,mode:'mention',kind:'directory',name:fileInfo.name||''};
      }
      if(!isDir&&typeof MUa==='function'){
        MUa(editor,uri);
        editor.focus?.();
        box?.getInputCardElement?.()?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
        return {ok:true,mode:'mention',kind:'file',name:fileInfo.name||''};
      }
      if(typeof Gy==='function'&&typeof Shd==='function'){
        Gy(editor,Shd(isDir?'directory':'file',uri));
        editor.focus?.();
        box?.getInputCardElement?.()?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
        return {ok:true,mode:'mention',kind:isDir?'directory':'file',name:fileInfo.name||''};
      }
    }
    throw new Error('当前输入框暂不支持直接引用该文件');
  }
  let originalSend,wrappedSend,sendService,originalResolve,originalSegmentRender,stageSegmentRender,originalSidebarItems,wrappedSidebarItems;
  let contextLimit=0,stageUpdatesEnabled=false,efficientIOEnabled=false,runtimeEnabled=true,sidebarProjectLimit=0;
  let pendingEdit=null;
  const editListeners=new Set(),notifyEdit=()=>{for(const listener of editListeners)listener(pendingEdit);};
  function onEditChange(listener){editListeners.add(listener);return()=>editListeners.delete(listener);}
  const EPHEMERAL_CASCADE_MAX=64,EPHEMERAL_CASCADE_TTL_MS=300000,COMMIT_CAPTURE_TIMEOUT_MS=1200,COMMIT_PARENT_TIMEOUT_MS=3500,COMMIT_SIGNAL_CORRELATION_MS=15000,COMMIT_EVENT_BUFFER_MAX=32,COMMIT_PARENT_CACHE_MAX=32;
  const PLUGIN_PROMPT_SECTION_TITLES=new Set(['powertools_stage_updates','powertools_efficient_io']);
  const ephemeralCascades=new Map();
  const commitParentCache=new Map();
  const commitParentInflight=new Map();
  const commitRequestListeners=new Set();
  const commitDebugListeners=new Set();
  const bufferedCommitEvents=[];
  const bufferedCommitDebugs=[];
  const wrappedRpcTargets=new Map();
  let lastCommitSignalAtMs=0;
  let lastCommitCorrelationId='';
  let commitDebugEnabled=false;
  function isSshSession(){return Boolean(globalThis.sshRemote?.kind==='ssh'||/\(SSH:\s*[^)]+\)/i.test(globalThis.document?.title||''));}
  function isCommitDebugEnabled(){return Boolean(commitDebugEnabled||globalThis.__agyCommitDebug===true||globalThis.__agyCommitDebugEnv===true);}
  function setCommitDebug(enabled){commitDebugEnabled=enabled===true;}
  function digestPromptText(text){
    if(typeof text!=='string'||!text)return null;
    let h1=0x811c9dc5,h2=0x9e3779b9;
    for(let i=0;i<text.length;i++){
      const code=text.charCodeAt(i);
      h1=Math.imul(h1^code,0x01000193)>>>0;
      h2=Math.imul(h2^((code<<5)|(code>>>11)),0x85ebca6b)>>>0;
    }
    return {len:text.length,h1,h2};
  }
  function samePromptDigest(a,b){
    if(!a||!b)return null;
    return a.len===b.len&&a.h1===b.h1&&a.h2===b.h2;
  }
  function normalizeWorkspaceUri(uri){
    if(typeof uri!=='string')return '';
    const trimmed=uri.trim();
    if(!trimmed)return '';
    let decoded=trimmed;
    try{decoded=decodeURIComponent(trimmed);}catch{}
    return decoded.replace(/^([a-zA-Z]+:\/\/\/)([A-Za-z]:)(?=\/|$)/,(_,p,d)=>`${p}${d.toLowerCase()}`).replace(/\/+$/,'');
  }
  function sameWorkspaceUriList(a,b){
    if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;
    return a.every((uri,idx)=>normalizeWorkspaceUri(uri)===normalizeWorkspaceUri(b[idx]));
  }
  function safeCloneForDebug(value,depth=0,seen=new WeakSet(),maxStr=32768){
    if(value==null)return value;
    const t=typeof value;
    if(t==='bigint')return value.toString();
    if(t==='number'||t==='boolean')return value;
    if(t==='string')return value.length>maxStr?`${value.slice(0,maxStr)}...[truncated ${value.length}]`:value;
    if(t==='function'||t==='symbol')return undefined;
    if(value instanceof Uint8Array)return {__bytes:value.byteLength};
    if(depth>=12)return '[max-depth]';
    if(t==='object'){
      if(seen.has(value))return '[circular]';
      seen.add(value);
      try{
        if(Array.isArray(value)){
          return value.slice(0,80).map(item=>safeCloneForDebug(item,depth+1,seen,maxStr));
        }
        const out={};
        const keys=Object.keys(value).slice(0,80);
        for(const k of keys){
          const v=safeCloneForDebug(value[k],depth+1,seen,maxStr);
          if(v!==undefined)out[k]=v;
        }
        return out;
      }finally{
        seen.delete(value);
      }
    }
    return undefined;
  }
  function emitCommitDebug(capture){
    if(!capture||disposed)return;
    if(!commitDebugListeners.size){
      bufferedCommitDebugs.push(capture);
      if(bufferedCommitDebugs.length>8)bufferedCommitDebugs.shift();
      return;
    }
    for(const listener of commitDebugListeners){
      try{listener(capture);}catch{}
    }
  }
  function onCommitDebug(listener){
    if(typeof listener!=='function')return()=>{};
    commitDebugListeners.add(listener);
    if(bufferedCommitDebugs.length){
      const queued=bufferedCommitDebugs.splice(0,bufferedCommitDebugs.length);
      for(const item of queued){try{listener(item);}catch{}}
    }
    return()=>commitDebugListeners.delete(listener);
  }
  function pruneEphemeralCascades(now=Date.now()){
    for(const [id,entry] of ephemeralCascades){
      if(now-(entry.updatedAtMs||entry.startedAtMs||0)>EPHEMERAL_CASCADE_TTL_MS)ephemeralCascades.delete(id);
    }
    while(ephemeralCascades.size>EPHEMERAL_CASCADE_MAX){
      const oldest=ephemeralCascades.keys().next().value;
      if(!oldest)break;
      ephemeralCascades.delete(oldest);
    }
  }
  function emitCommitRequest(event){
    if(!event||disposed)return;
    if(!commitRequestListeners.size){
      bufferedCommitEvents.push(event);
      if(bufferedCommitEvents.length>COMMIT_EVENT_BUFFER_MAX)bufferedCommitEvents.shift();
      return;
    }
    for(const listener of commitRequestListeners){
      try{listener(event);}catch{}
    }
  }
  function onCommitRequest(listener){
    if(typeof listener!=='function')return()=>{};
    commitRequestListeners.add(listener);
    if(bufferedCommitEvents.length){
      const queued=bufferedCommitEvents.splice(0,bufferedCommitEvents.length);
      for(const ev of queued){try{listener(ev);}catch{}}
    }
    return()=>commitRequestListeners.delete(listener);
  }
  function toNonNegInt(value){
    const n=Number(value);
    return Number.isFinite(n)&&n>0?Math.round(n):0;
  }
  function toPositiveInt(value){
    const n=Number(value);
    return Number.isInteger(n)&&n>0?n:null;
  }
  function pickNonEmptyString(...values){
    for(const v of values){
      if(typeof v==='string'&&v.trim())return v.trim();
    }
    return '';
  }
  function extractDurationMs(value){
    if(value==null)return null;
    if(typeof value==='number')return Number.isFinite(value)&&value>=0?Math.round(value):null;
    if(typeof value==='string'){
      const trimmed=value.trim();
      const secMatch=/^([0-9]+(?:\.[0-9]+)?)s$/i.exec(trimmed);
      if(secMatch)return Math.round(Number(secMatch[1])*1000);
      const num=Number(trimmed);
      return Number.isFinite(num)&&num>=0?Math.round(num):null;
    }
    if(typeof value==='object'){
      const sec=Number(value.seconds??0),nanos=Number(value.nanos??0);
      if(Number.isFinite(sec)&&Number.isFinite(nanos)&&(sec>0||nanos>0)){
        return Math.max(0,Math.round(sec*1000+nanos/1e6));
      }
    }
    return null;
  }
  function extractTimestampMs(value){
    if(value==null)return null;
    if(typeof value==='number')return Number.isFinite(value)&&value>0?(value<1e12?Math.round(value*1000):Math.round(value)):null;
    if(typeof value==='string'){
      const parsed=Date.parse(value);
      return Number.isFinite(parsed)&&parsed>0?parsed:null;
    }
    if(typeof value==='object'){
      const sec=Number(value.seconds??0),nanos=Number(value.nanos??0);
      if(Number.isFinite(sec)&&sec>0)return Math.round(sec*1000+(Number.isFinite(nanos)?nanos/1e6:0));
    }
    return null;
  }
  function resolveCatalogModelLabel(modelOrEnum){
    if(modelOrEnum==null||modelOrEnum==='')return '';
    const configs=store()?.getState?.()?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if(!Array.isArray(configs)||!configs.length)return '';
    const num=toPositiveInt(modelOrEnum);
    const str=typeof modelOrEnum==='string'?modelOrEnum.trim():'';
    for(const cfg of configs){
      if(!cfg||typeof cfg!=='object')continue;
      const candidates=[
        cfg.modelOrAlias?.value,
        cfg.modelOrAlias?.model,
        cfg.modelId,
        cfg.model,
        cfg.label
      ];
      if(num!=null&&candidates.some(c=>toPositiveInt(c)===num))return pickNonEmptyString(cfg.label,cfg.modelId);
      if(str&&candidates.some(c=>typeof c==='string'&&c.trim()===str))return pickNonEmptyString(cfg.label,cfg.modelId);
    }
    return '';
  }
  function extractRequestedModelInfo(cascadeConfig){
    const planner=cascadeConfig?.plannerConfig||cascadeConfig?.planner_config||{};
    const raw=planner.planModel??planner.plan_model??planner.requestedModel??planner.requested_model??cascadeConfig?.requestedModel??cascadeConfig?.requested_model??null;
    if(raw==null)return {model:'',modelEnum:null};
    if(typeof raw==='number'||typeof raw==='bigint')return {model:resolveCatalogModelLabel(raw),modelEnum:toPositiveInt(raw)};
    if(typeof raw==='string')return {model:resolveCatalogModelLabel(raw)||raw.trim(),modelEnum:null};
    if(typeof raw==='object'){
      const val=raw.value??raw.model??raw.modelId??raw.alias??raw.label;
      const modelEnum=toPositiveInt(val);
      const label=pickNonEmptyString(raw.label,resolveCatalogModelLabel(val),typeof val==='string'?val:'');
      return {model:label,modelEnum};
    }
    return {model:'',modelEnum:null};
  }
  function extractPromptTextFromItems(items){
    if(!Array.isArray(items))return '';
    const parts=[];
    for(const item of items){
      if(!item)continue;
      if(typeof item==='string'){parts.push(item);continue;}
      const val=item.item?.value??item.chunk?.value??item.text??item.content;
      if(typeof val==='string')parts.push(val);
      else if(val&&typeof val==='object'&&typeof val.text==='string')parts.push(val.text);
      if(parts.length>=16)break;
    }
    return parts.join('\n').slice(0,2000);
  }
  function isVisibleSidebarConversation(cascadeId){
    if(!cascadeId)return false;
    if(cascadeId===currentConversationId())return true;
    const summaries=store()?.getState?.()?.trajectorySummaries?.summaries;
    return Boolean(summaries&&Object.hasOwn(summaries,cascadeId));
  }
  function isCommitPromptText(text){
    if(!text)return false;
    const hasCommitIntent=/\b(commit\s+message|git\s+commit|conventional\s+commit)\b|提交信息|提交说明/i.test(text);
    if(!hasCommitIntent)return false;
    return /\b(generate|write|draft|summarize|create|diff|staged|changes|git)\b|生成|撰写|总结|变更|差异/i.test(text);
  }
  function isExplicitNonCommitType(req){
    const trajType=req?.trajectoryType??req?.trajectory_type;
    if(trajType==null||trajType==='')return false;
    const num=Number(trajType);
    return Number.isFinite(num)&&num>0&&num!==23;
  }
  function isCommitTypeOrMeta(req){
    const trajType=req?.trajectoryType??req?.trajectory_type;
    if(Number(trajType)===23)return true;
    const raw=[
      trajType,
      req?.source,
      req?.purpose,
      req?.metadata?.source,
      req?.metadata?.purpose,
      req?.metadata?.kind
    ].map(v=>typeof v==='string'?v:'').join(' ');
    return /commit/i.test(raw);
  }
  function extractWorkspaceUriFromObject(obj){
    if(!obj||typeof obj!=='object')return '';
    const direct=pickNonEmptyString(
      obj.workspaceUri,
      obj.workspace_uri,
      obj.workspaceFolderAbsoluteUri,
      obj.workspace_folder_absolute_uri
    );
    if(direct)return direct;
    const list=obj.workspaces||obj.workspaceUris||obj.workspace_uris;
    if(Array.isArray(list)){
      for(const item of list){
        if(typeof item==='string'&&item.trim())return item.trim();
        const u=pickNonEmptyString(item?.workspaceFolderAbsoluteUri,item?.workspace_folder_absolute_uri,item?.gitRootAbsoluteUri,item?.git_root_absolute_uri,item?.uri);
        if(u)return u;
      }
    }
    return '';
  }
  function ensureEphemeralEntry(cascadeId,patch={}){
    if(!cascadeId||typeof cascadeId!=='string')return null;
    const now=Date.now();
    pruneEphemeralCascades(now);
    const prev=ephemeralCascades.get(cascadeId)||{
      cascadeId,
      startedAtMs:now,
      updatedAtMs:now,
      isCommit:false,
      isEphemeral:false,
      isExplicitNonCommit:false,
      hasNonCommitPrompt:false,
      commitSignalHint:false,
      commitCorrelationId:'',
      captured:false,
      rpcStubCaptured:false,
      capturing:null,
      requestedModel:'',
      requestedModelEnum:null,
      workspaceUri:'',
      target:null
    };
    const next={
      ...prev,
      ...patch,
      updatedAtMs:now,
      isCommit:Boolean(prev.isCommit||patch.isCommit),
      isEphemeral:Boolean(prev.isEphemeral||patch.isEphemeral),
      isExplicitNonCommit:Boolean(prev.isExplicitNonCommit||patch.isExplicitNonCommit),
      hasNonCommitPrompt:Boolean(prev.hasNonCommitPrompt||patch.hasNonCommitPrompt),
      commitSignalHint:Boolean(prev.commitSignalHint||patch.commitSignalHint),
      commitCorrelationId:patch.commitCorrelationId||prev.commitCorrelationId,
      requestedModel:patch.requestedModel||prev.requestedModel,
      requestedModelEnum:patch.requestedModelEnum||prev.requestedModelEnum,
      workspaceUri:patch.workspaceUri||prev.workspaceUri,
      target:patch.target||prev.target
    };
    ephemeralCascades.set(cascadeId,next);
    return next;
  }
  function observeStartCascade(target,req,res){
    const cascadeId=pickNonEmptyString(req?.cascadeId,req?.cascade_id,res?.cascadeId,res?.cascade_id);
    if(!cascadeId)return null;
    const existing=ephemeralCascades.get(cascadeId);
    const visible=isVisibleSidebarConversation(cascadeId);
    const metaCommit=isCommitTypeOrMeta(req);
    const nonCommitType=!metaCommit&&isExplicitNonCommitType(req);
    if(visible&&!metaCommit)return null;
    const now=Date.now();
    const signalHint=!visible&&!nonCommitType&&now-lastCommitSignalAtMs<=COMMIT_SIGNAL_CORRELATION_MS;
    const debugOn=isCommitDebugEnabled();
    return ensureEphemeralEntry(cascadeId,{
      startedAtMs:existing?.startedAtMs||now,
      isEphemeral:!visible,
      isCommit:metaCommit,
      isExplicitNonCommit:nonCommitType,
      commitSignalHint:signalHint,
      commitCorrelationId:existing?.commitCorrelationId||(signalHint?lastCommitCorrelationId:''),
      trajectoryType:req?.trajectoryType??req?.trajectory_type??existing?.trajectoryType??null,
      workspaceUri:extractWorkspaceUriFromObject(req)||extractWorkspaceUriFromObject(req?.metadata)||existing?.workspaceUri||workspaceUri(),
      ...(debugOn?{startReq:safeCloneForDebug(req),...(res?{startRes:safeCloneForDebug(res)}:{})}:{}),
      target
    });
  }
  function observeForkCascade(target,req,res){
    const cascadeId=pickNonEmptyString(res?.newCascadeId,res?.new_cascade_id,res?.cascadeId);
    if(!cascadeId)return null;
    const visible=isVisibleSidebarConversation(cascadeId);
    if(visible)return null;
    const debugOn=isCommitDebugEnabled();
    return ensureEphemeralEntry(cascadeId,{
      startedAtMs:Date.now(),
      isEphemeral:true,
      ...(debugOn?{forkReq:safeCloneForDebug(req),forkRes:safeCloneForDebug(res)}:{}),
      workspaceUri:workspaceUri(),
      target
    });
  }
  function observeSendCascade(target,payload){
    const cascadeId=pickNonEmptyString(payload?.cascadeId,payload?.cascade_id);
    if(!cascadeId)return null;
    const existing=ephemeralCascades.get(cascadeId);
    const visible=isVisibleSidebarConversation(cascadeId);
    if(visible&&!existing?.isCommit&&!isCommitTypeOrMeta(payload))return null;
    const metaCommit=isCommitTypeOrMeta(payload);
    const nonCommitType=!metaCommit&&(Boolean(existing?.isExplicitNonCommit)||isExplicitNonCommitType(payload));
    const promptText=extractPromptTextFromItems(payload?.items);
    const promptCommit=!visible&&!nonCommitType&&isCommitPromptText(promptText);
    const hasNonCommitPrompt=!metaCommit&&!promptCommit&&Boolean(promptText.trim());
    const now=Date.now();
    const signalHint=!visible&&!nonCommitType&&!hasNonCommitPrompt&&(payload?.blocking===false||Boolean(existing?.isEphemeral))&&now-lastCommitSignalAtMs<=COMMIT_SIGNAL_CORRELATION_MS;
    const isEphemeral=!visible&&(payload?.blocking===false||Boolean(existing?.isEphemeral)||promptCommit||metaCommit||signalHint);
    if(!isEphemeral&&!existing)return null;
    const reqModel=extractRequestedModelInfo(payload?.cascadeConfig||payload?.cascade_config);
    const debugOn=isCommitDebugEnabled();
    return ensureEphemeralEntry(cascadeId,{
      startedAtMs:existing?.startedAtMs||now,
      isEphemeral,
      isCommit:Boolean(existing?.isCommit||promptCommit||metaCommit),
      isExplicitNonCommit:nonCommitType,
      hasNonCommitPrompt,
      commitSignalHint:signalHint,
      commitCorrelationId:existing?.commitCorrelationId||((promptCommit||metaCommit||signalHint)&&now-lastCommitSignalAtMs<=COMMIT_SIGNAL_CORRELATION_MS?lastCommitCorrelationId:''),
      requestedModel:reqModel.model,
      requestedModelEnum:reqModel.modelEnum,
      workspaceUri:extractWorkspaceUriFromObject(payload)||extractWorkspaceUriFromObject(payload?.metadata)||existing?.workspaceUri||workspaceUri(),
      ...(debugOn?{sendPayload:safeCloneForDebug(payload)}:{}),
      target
    });
  }
  function extractRequestIdFromGen(chat,usage,gen){
    const direct=pickNonEmptyString(
      chat?.customMetadata?.request_id,
      chat?.customMetadata?.requestId,
      chat?.custom_metadata?.request_id,
      chat?.requestId,
      chat?.request_id,
      usage?.requestId,
      usage?.request_id,
      usage?.responseId,
      usage?.messageId,
      gen?.requestId,
      gen?.request_id
    );
    if(direct)return direct;
    const headers=chat?.responseHeader||chat?.response_header||chat?.responseHeaders||chat?.response_headers;
    if(headers&&typeof headers==='object'){
      if(Array.isArray(headers)){
        for(const h of headers){
          const k=String(h?.key??h?.name??h?.[0]??'').toLowerCase();
          if(k==='request_id'||k==='x-request-id')return pickNonEmptyString(h?.value??h?.[1]);
        }
      }else{
        return pickNonEmptyString(headers.request_id,headers['x-request-id'],headers.requestId);
      }
    }
    return '';
  }
  function extractRetryErrorsFromChat(chat){
    const list=chat?.retryInfos||chat?.retry_infos||chat?.retryErrors||chat?.retry_errors;
    if(!Array.isArray(list))return [];
    const out=[];
    for(const item of list){
      const msg=typeof item==='string'?item.trim():pickNonEmptyString(item?.error,item?.message,item?.shortError);
      if(msg)out.push(msg.slice(0,256));
      if(out.length>=8)break;
    }
    return out;
  }
  function extractStepErrorFromSteps(steps){
    if(!Array.isArray(steps))return '';
    for(let i=steps.length-1;i>=0;i--){
      const st=steps[i];
      const err=st?.step?.case==='errorMessage'?(st.step.value?.error||st.step.value):st?.errorMessage?.error;
      const text=pickNonEmptyString(err?.userErrorMessage,err?.shortError,err?.message,typeof err==='string'?err:'');
      if(text)return text.slice(0,512);
    }
    return '';
  }
  function hasAssistantOutputInSteps(steps){
    if(!Array.isArray(steps))return false;
    for(const st of steps){
      const val=st?.step?.case==='plannerResponse'?st.step.value:(st?.plannerResponse||null);
      if(val&&typeof val.response==='string'&&val.response.trim())return true;
    }
    return false;
  }
  function extractStepTimestampMs(steps,stepIndices){
    if(!Array.isArray(steps)||!steps.length)return null;
    const indices=Array.isArray(stepIndices)&&stepIndices.length?stepIndices:steps.map((_,i)=>i);
    let earliest=null;
    for(const rawIdx of indices){
      const idx=Number(rawIdx);
      if(!Number.isInteger(idx)||idx<0||idx>=steps.length)continue;
      const st=steps[idx];
      const ts=extractTimestampMs(st?.metadata?.createdAt??st?.metadata?.created_at??st?.metadata?.startedAt??st?.metadata?.started_at);
      if(ts!=null&&(earliest==null||ts<earliest))earliest=ts;
    }
    return earliest;
  }
  function resolveChatModelObject(gen){
    if(!gen||typeof gen!=='object')return null;
    if(gen.chatModel&&typeof gen.chatModel==='object')return gen.chatModel;
    if(gen.chat_model&&typeof gen.chat_model==='object')return gen.chat_model;
    const meta=gen.metadata;
    if(meta&&typeof meta==='object'){
      if(meta.case==='chatModel'&&meta.value&&typeof meta.value==='object')return meta.value;
      if(meta.chatModel&&typeof meta.chatModel==='object')return meta.chatModel;
      if(meta.chat_model&&typeof meta.chat_model==='object')return meta.chat_model;
      if(meta.value&&typeof meta.value==='object'&&('usage' in meta.value||'timeToFirstToken' in meta.value||'streamingDuration' in meta.value||'model' in meta.value)){
        return meta.value;
      }
    }
    for(const val of Object.values(gen)){
      if(!val||typeof val!=='object'||Array.isArray(val))continue;
      const candidate=(typeof val.case==='string'&&val.value&&typeof val.value==='object')?val.value:val;
      if(candidate&&typeof candidate==='object'&&('usage' in candidate||'timeToFirstToken' in candidate||'time_to_first_token' in candidate||'streamingDuration' in candidate||'streaming_duration' in candidate)){
        return candidate;
      }
    }
    return gen;
  }
  function findCommitStartStepIndex(steps,startedAtMs){
    if(!Array.isArray(steps)||!steps.length||!Number.isFinite(startedAtMs)||startedAtMs<=0)return null;
    const cutoff=startedAtMs-1500;
    let lastUserIdx=null;
    let firstRecentIdx=null;
    for(let i=0;i<steps.length;i++){
      const st=steps[i];
      const ts=extractTimestampMs(st?.metadata?.createdAt??st?.metadata?.created_at??st?.metadata?.startedAt??st?.metadata?.started_at);
      if(ts==null||ts<cutoff)continue;
      if(firstRecentIdx===null)firstRecentIdx=i;
      if(st?.step?.case==='userInput'||st?.userInput)lastUserIdx=i;
    }
    return lastUserIdx!==null?lastUserIdx:firstRecentIdx;
  }
  function extractGeneratorMetadataArray(obj){
    if(!obj||typeof obj!=='object')return null;
    if(Array.isArray(obj.generatorMetadata))return obj.generatorMetadata;
    if(Array.isArray(obj.generatorMetadatas))return obj.generatorMetadatas;
    if(Array.isArray(obj.generator_metadata))return obj.generator_metadata;
    if(obj.trajectory&&typeof obj.trajectory==='object')return extractGeneratorMetadataArray(obj.trajectory);
    return null;
  }
  function extractChatModelIdentity(chat,usage={},fallback={}){
    const rawChatModel=chat?.model;
    const modelEnum=toPositiveInt(
      chat?.modelEnum??chat?.model_enum??
      (typeof rawChatModel==='number'||typeof rawChatModel==='bigint'?rawChatModel:null)??
      usage?.model
    )??fallback.modelEnum??null;
    const model=pickNonEmptyString(
      chat?.modelDisplayName,
      chat?.model_display_name,
      chat?.modelName,
      chat?.model_name,
      chat?.resolvedModelName,
      chat?.resolved_model_name,
      typeof rawChatModel==='string'?rawChatModel:'',
      resolveCatalogModelLabel(modelEnum),
      fallback.model||''
    );
    return {model,modelEnum};
  }
  function collectCommitWindow(reply,entry){
    const trajectory=reply?.trajectory||reply||{};
    const steps=Array.isArray(trajectory.steps)?trajectory.steps:(Array.isArray(reply?.steps)?reply.steps:[]);
    const rawGens=extractGeneratorMetadataArray(trajectory)||extractGeneratorMetadataArray(reply)||[];
    const startAnchorMs=Number.isFinite(entry.startedAtMs)&&entry.startedAtMs>0?entry.startedAtMs:null;
    const stepCutoffMs=startAnchorMs?startAnchorMs-1500:null;
    const commitStartStepIdx=findCommitStartStepIndex(steps,startAnchorMs);
    const commitSteps=commitStartStepIdx!==null
      ? steps.slice(commitStartStepIdx)
      : (stepCutoffMs!=null
        ? steps.filter(st=>{
            const ts=extractTimestampMs(st?.metadata?.createdAt??st?.metadata?.created_at??st?.metadata?.startedAt??st?.metadata?.started_at);
            return ts==null||ts>=stepCutoffMs;
          })
        : steps);
    const parentGenCount=Number.isInteger(entry?.commitParent?.genCount)&&entry.commitParent.genCount>0?entry.commitParent.genCount:0;
    const skipInheritedGenPrefix=parentGenCount>0&&rawGens.length>parentGenCount;
    const candidateGens=[];
    for(let i=0;i<rawGens.length;i++){
      if(skipInheritedGenPrefix&&i<parentGenCount)continue;
      const gen=rawGens[i];
      if(!gen||typeof gen!=='object')continue;
      const rawStepIndices=gen.stepIndices||gen.step_indices;
      const numIndices=Array.isArray(rawStepIndices)?rawStepIndices.map(Number).filter(n=>Number.isInteger(n)&&n>=0):[];
      const genStepTs=numIndices.length?extractStepTimestampMs(steps,numIndices):null;
      if(commitStartStepIdx!==null&&numIndices.length){
        if(Math.max(...numIndices)<commitStartStepIdx)continue;
      }else if(stepCutoffMs!=null&&genStepTs!=null&&genStepTs<stepCutoffMs){
        continue;
      }
      candidateGens.push({gen,index:i,genStepTs});
    }
    return {trajectory,steps,rawGens,startAnchorMs,commitStartStepIdx,commitSteps,candidateGens};
  }
  function computeCommitPromptParity(entry,candidateGens,events=[]){
    const parent=entry?.commitParent;
    if(!parent)return null;
    const child=resolveChatModelObject(candidateGens.at(-1)?.gen);
    const childUserInfo=child?.promptSections?.find(section=>section?.title==='user_information')?.content;
    const userInformationEqual=parent.userInformation&&childUserInfo?parent.userInformation===childUserInfo:null;
    let systemPromptEqual=null;
    if(parent.systemPrompt&&child?.systemPrompt){
      systemPromptEqual=parent.systemPrompt===child.systemPrompt;
    }else if(parent.systemPromptDigest&&child?.systemPrompt){
      systemPromptEqual=samePromptDigest(parent.systemPromptDigest,digestPromptText(child.systemPrompt));
    }
    const lastEv=events.at(-1);
    let modelEqual=null;
    if(parent.modelEnum&&lastEv?.modelEnum){
      modelEqual=parent.modelEnum===lastEv.modelEnum;
    }else if(parent.model&&lastEv?.model){
      modelEqual=parent.model===lastEv.model;
    }
    return {
      parentCascadeId:parent.cascadeId,
      userInformationEqual,
      systemPromptEqual,
      modelEqual
    };
  }
  function extractTrajectoryCommitEvents(reply,entry,{errorText='',completedAtMs=Date.now(),window=null}={}){
    const {trajectory,steps,startAnchorMs,commitSteps,candidateGens}=window||collectCommitWindow(reply,entry);
    const resolvedWorkspaceUri=extractWorkspaceUriFromObject(trajectory.metadata)||extractWorkspaceUriFromObject(trajectory)||entry.workspaceUri||entry.commitParent?.workspaceUris?.[0]||workspaceUri();
    const stepErr=extractStepErrorFromSteps(commitSteps);
    const hasOutput=hasAssistantOutputInSteps(commitSteps);
    const fallbackDuration=startAnchorMs?Math.max(0,completedAtMs-startAnchorMs):null;
    const events=[];

    for(let c=0;c<candidateGens.length;c++){
      const {gen,index:i,genStepTs}=candidateGens[c];
      const chat=resolveChatModelObject(gen)||gen;
      const usage=chat.usage||gen.usage||{};
      const {model,modelEnum}=extractChatModelIdentity(chat,usage,{model:entry.requestedModel,modelEnum:entry.requestedModelEnum});
      const inputTokens=toNonNegInt(usage.inputTokens??usage.input_tokens??usage.promptTokens??usage.prompt_tokens);
      const cacheReadTokens=toNonNegInt(usage.cacheReadTokens??usage.cache_read_tokens??usage.cachedContentTokenCount);
      const outputTokens=toNonNegInt(usage.outputTokens??usage.output_tokens??usage.candidatesTokenCount);
      const thinkingTokens=toNonNegInt(usage.thinkingOutputTokens??usage.thinking_output_tokens??usage.thinkingTokens??usage.thinking_tokens??usage.thoughtsTokenCount);
      const responseTokens=toNonNegInt(usage.responseOutputTokens??usage.response_output_tokens??usage.responseTokens??usage.response_tokens);
      const ttftMs=extractDurationMs(chat.timeToFirstToken??chat.time_to_first_token??chat.ttftMs);
      const streamingMs=extractDurationMs(chat.streamingDuration??chat.streaming_duration??chat.streamingMs);
      const durationMs=(ttftMs!=null&&streamingMs!=null)?(ttftMs+streamingMs):fallbackDuration;
      const requestId=extractRequestIdFromGen(chat,usage,gen);
      const retryErrors=extractRetryErrorsFromChat(chat);
      const retries=Math.max(toNonNegInt(chat.retryCount??chat.retry_count??chat.retries),retryErrors.length);
      const err=pickNonEmptyString(gen.error,chat.error,c===candidateGens.length-1?(stepErr||errorText):'');
      const timestampMs=genStepTs||startAnchorMs||completedAtMs;
      if(!model&&!modelEnum&&!err&&inputTokens===0&&outputTokens===0&&cacheReadTokens===0)continue;
      events.push({
        id:requestId||`commit:${entry.cascadeId}:${i}:${Math.floor(timestampMs)}`,
        requestId,
        conversationId:entry.cascadeId,
        workspaceUri:resolvedWorkspaceUri,
        timestampMs,
        model,
        modelEnum,
        kind:'commit',
        role:'commit',
        source:'app',
        captureSource:'trajectory',
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        responseTokens,
        ttftMs,
        streamingMs,
        durationMs,
        error:err,
        status:err?'error':(outputTokens>0||hasOutput?'success':'recorded'),
        retries,
        retryErrors
      });
    }

    if(!events.length&&commitSteps.length){
      for(let i=0;i<commitSteps.length;i++){
        const meta=commitSteps[i]?.metadata;
        const usage=meta?.chatModelUsage||meta?.chat_model_usage||meta?.usage;
        if(!usage||typeof usage!=='object')continue;
        const inputTokens=toNonNegInt(usage.inputTokens??usage.input_tokens);
        const cacheReadTokens=toNonNegInt(usage.cacheReadTokens??usage.cache_read_tokens);
        const outputTokens=toNonNegInt(usage.outputTokens??usage.output_tokens);
        const thinkingTokens=toNonNegInt(usage.thinkingTokens??usage.thinking_tokens);
        const responseTokens=toNonNegInt(usage.responseTokens??usage.response_tokens);
        if(inputTokens===0&&cacheReadTokens===0&&outputTokens===0)continue;
        const modelEnum=toPositiveInt(usage.model??meta?.modelEnum)??entry.requestedModelEnum;
        const model=pickNonEmptyString(usage.modelName,resolveCatalogModelLabel(modelEnum),entry.requestedModel);
        const requestId=pickNonEmptyString(usage.requestId,usage.request_id,meta?.requestId);
        const timestampMs=extractTimestampMs(meta?.createdAt??meta?.created_at)||startAnchorMs||completedAtMs;
        const err=pickNonEmptyString(stepErr,errorText);
        events.push({
          id:requestId||`commit:${entry.cascadeId}:step:${i}:${Math.floor(timestampMs)}`,
          requestId,
          conversationId:entry.cascadeId,
          workspaceUri:resolvedWorkspaceUri,
          timestampMs,
          model,
          modelEnum,
          kind:'commit',
          role:'commit',
          source:'app',
          captureSource:'trajectory',
          inputTokens,
          cacheReadTokens,
          outputTokens,
          thinkingTokens,
          responseTokens,
          ttftMs:null,
          streamingMs:null,
          durationMs:fallbackDuration,
          error:err,
          status:err?'error':(outputTokens>0||hasOutput?'success':'recorded'),
          retries:0,
          retryErrors:[]
        });
      }
    }

    if(!events.length){
      const err=pickNonEmptyString(stepErr,errorText);
      events.push({
        id:`commit:${entry.cascadeId}:${Math.floor(startAnchorMs||completedAtMs)}`,
        conversationId:entry.cascadeId,
        workspaceUri:resolvedWorkspaceUri,
        timestampMs:startAnchorMs||completedAtMs,
        model:entry.requestedModel||resolveCatalogModelLabel(entry.requestedModelEnum)||'',
        modelEnum:entry.requestedModelEnum,
        kind:'commit',
        role:'commit',
        source:'app',
        captureSource:'rpc',
        inputTokens:0,
        cacheReadTokens:0,
        outputTokens:0,
        thinkingTokens:0,
        responseTokens:0,
        ttftMs:null,
        streamingMs:null,
        durationMs:fallbackDuration,
        error:err,
        status:err?'error':(hasOutput?'success':'recorded'),
        retries:0,
        retryErrors:[]
      });
    }

    return events;
  }
  function buildCommitDebugCapture(reply,entry,{reason='',cancelMethod='',cancelReq=null,completedAtMs=Date.now(),window=null,parity=null}={}){
    const {trajectory,steps,rawGens,commitStartStepIdx,commitSteps,candidateGens}=window||collectCommitWindow(reply,entry);
    const newStepsRaw=commitStartStepIdx!==null?commitSteps:steps.slice(-6);
    const newGensRaw=candidateGens.map(({index,gen})=>({index,gen}));
    const computedParity=parity||computeCommitPromptParity(entry,candidateGens,[]);
    const build=maxStr=>({
      capturedAtMs:completedAtMs,
      cascadeId:entry.cascadeId,
      // 直接比较截断前的完整文本。null 表示缺少任一侧数据，不能认定匹配。
      parentPromptComparison:computedParity,
      startedAtMs:entry.startedAtMs,
      reason,
      cancelMethod,
      cancelReq:cancelReq?safeCloneForDebug(cancelReq,0,new WeakSet(),maxStr):null,
      startReq:entry.startReq||null,
      startRes:entry.startRes||null,
      forkReq:entry.forkReq||null,
      forkRes:entry.forkRes||null,
      sendPayload:entry.sendPayload||null,
      trajectorySummary:{
        totalSteps:steps.length,
        commitStartStepIdx,
        totalGeneratorMetadata:rawGens.length,
        newGeneratorMetadataCount:newGensRaw.length,
        metadata:safeCloneForDebug(trajectory.metadata,0,new WeakSet(),maxStr)
      },
      newSteps:safeCloneForDebug(newStepsRaw,0,new WeakSet(),maxStr),
      newGeneratorMetadata:safeCloneForDebug(newGensRaw,0,new WeakSet(),maxStr)
    });
    let cap=build(32768);
    try{
      if(JSON.stringify(cap).length>360000)cap=build(4096);
      if(JSON.stringify(cap).length>360000)cap=build(1024);
    }catch{}
    return cap;
  }
  async function captureCascadeBeforeTeardown(target,entry,{errorText='',reason='',cancelMethod='',cancelReq=null,completedAtMs=Date.now()}={}){
    const isTeardown=typeof reason==='string'&&reason.startsWith('rpc:');
    if(!entry||entry.captured)return [];
    if(!isTeardown&&entry.rpcStubCaptured)return [];
    if(entry.capturing){
      const prevEvents=await entry.capturing;
      if(entry.captured||!isTeardown)return prevEvents;
    }
    const task=(async()=>{
      let reply=null;
      let window=null;
      let rawEvents=null;
      const debugOn=isCommitDebugEnabled();
      const hasReader=obj=>Boolean(typeof obj?.getCascadeTrajectoryGeneratorMetadata==='function'||typeof obj?.getCascadeTrajectory==='function');
      const reader=hasReader(target)
        ? target
        : (hasReader(projectService()?.lsClient)?projectService().lsClient:(hasReader(sendService)?sendService:null));
      const callCaptureWithTimeout=fn=>{
        let timer;
        return Promise.race([
          Promise.resolve().then(fn),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),COMMIT_CAPTURE_TIMEOUT_MS);})
        ]).finally(()=>{if(timer)clearTimeout(timer);});
      };
      const parentGenCount=Number.isInteger(entry.commitParent?.genCount)&&entry.commitParent.genCount>0?entry.commitParent.genCount:0;
      if(!debugOn&&parentGenCount>0&&typeof reader?.getCascadeTrajectoryGeneratorMetadata==='function'){
        try{
          const metaReply=await callCaptureWithTimeout(()=>reader.getCascadeTrajectoryGeneratorMetadata({
            cascadeId:entry.cascadeId,
            generatorMetadataOffset:parentGenCount,
            includeMessages:false
          }));
          const deltaGens=extractGeneratorMetadataArray(metaReply);
          if(Array.isArray(deltaGens)&&deltaGens.length>0){
            const startAnchorMs=Number.isFinite(entry.startedAtMs)&&entry.startedAtMs>0?entry.startedAtMs:null;
            const candidateGens=deltaGens
              .map((gen,idx)=>(gen&&typeof gen==='object'?{gen,index:parentGenCount+idx,genStepTs:null}:null))
              .filter(Boolean);
            const deltaWindow={
              trajectory:{metadata:entry.commitParent?.workspaceUris?.length?{workspaceUris:entry.commitParent.workspaceUris}:{}},
              steps:[],
              rawGens:deltaGens,
              startAnchorMs,
              commitStartStepIdx:null,
              commitSteps:[],
              candidateGens
            };
            const deltaEvents=extractTrajectoryCommitEvents(null,entry,{errorText,completedAtMs,window:deltaWindow});
            if(deltaEvents.some(ev=>ev.captureSource==='trajectory')){
              window=deltaWindow;
              rawEvents=deltaEvents;
            }
          }
        }catch{}
      }
      if(!rawEvents){
        if(typeof reader?.getCascadeTrajectory==='function'){
          try{
            reply=await callCaptureWithTimeout(()=>reader.getCascadeTrajectory({cascadeId:entry.cascadeId}));
          }catch{
            reply=null;
          }
        }
        window=collectCommitWindow(reply,entry);
        rawEvents=extractTrajectoryCommitEvents(reply,entry,{errorText,completedAtMs,window});
      }
      const hasTrajectoryUsage=rawEvents.some(ev=>ev.captureSource==='trajectory');
      if(hasTrajectoryUsage||isTeardown){
        entry.captured=true;
      }else{
        entry.rpcStubCaptured=true;
      }
      entry.capturedAtMs=completedAtMs;
      const parity=computeCommitPromptParity(entry,window.candidateGens,rawEvents);
      const parityFlags=parity?{
        ...(typeof parity.userInformationEqual==='boolean'?{userInformationEqual:parity.userInformationEqual}:{}),
        ...(typeof parity.systemPromptEqual==='boolean'?{systemPromptEqual:parity.systemPromptEqual}:{}),
        ...(typeof parity.modelEqual==='boolean'?{modelEqual:parity.modelEqual}:{})
      }:{};
      const events=rawEvents.map(ev=>({
        ...ev,
        ...(entry.commitCorrelationId?{correlationId:entry.commitCorrelationId}:{}),
        ...parityFlags
      }));
      for(const ev of events)emitCommitRequest(ev);
      if(debugOn){
        try{emitCommitDebug(buildCommitDebugCapture(reply,entry,{reason,cancelMethod,cancelReq,completedAtMs,window,parity}));}catch{}
      }
      return events;
    })().finally(()=>{
      if(entry.capturing===task)entry.capturing=null;
    });
    entry.capturing=task;
    return task;
  }
  function shouldCaptureEphemeralEntry(entry,now=Date.now(),{teardown=false}={}){
    if(!entry||entry.captured)return false;
    if(!teardown&&entry.rpcStubCaptured)return false;
    if(isSshSession()&&!isCommitDebugEnabled())return false;
    if(entry.isCommit)return true;
    if(entry.isExplicitNonCommit||entry.hasNonCommitPrompt)return false;
    return Boolean(entry.isEphemeral&&now-lastCommitSignalAtMs<=COMMIT_SIGNAL_CORRELATION_MS);
  }
  function readParentSummaryInfo(cascadeId){
    const trajSummaries=store()?.getState?.()?.trajectorySummaries;
    const summary=trajSummaries?.summaries?.[cascadeId]||trajSummaries?.externalSummaries?.[cascadeId];
    if(!summary||typeof summary!=='object')return {workspaceUris:[],stepCount:null,lastModifiedMs:null,summaryStamp:''};
    const meta=summary.trajectoryMetadata||summary.trajectory_metadata;
    const direct=Array.isArray(meta?.workspaceUris)&&meta.workspaceUris.length?meta.workspaceUris:null;
    const wsList=Array.isArray(summary.workspaces)&&summary.workspaces.length
      ? summary.workspaces
      : (Array.isArray(meta?.workspaces)?meta.workspaces:[]);
    const fromWorkspaces=wsList.map(w=>pickNonEmptyString(w?.workspaceFolderAbsoluteUri,w?.workspace_folder_absolute_uri,w?.gitRootAbsoluteUri,w?.git_root_absolute_uri,w?.absoluteUri,w?.uri)).filter(Boolean);
    const workspaceUris=direct?[...direct]:fromWorkspaces;
    const rawStepCount=summary.stepCount??summary.step_count;
    const stepCount=Number.isInteger(Number(rawStepCount))?Number(rawStepCount):null;
    const lastModifiedMs=extractTimestampMs(summary.lastModifiedTime??summary.last_modified_time);
    const summaryStamp=(stepCount!=null||lastModifiedMs!=null)?`${stepCount??''}:${lastModifiedMs??''}`:'';
    return {workspaceUris,stepCount,lastModifiedMs,summaryStamp};
  }
  function cacheCommitParentSnapshot(cascadeId,snapshot){
    if(!cascadeId||!snapshot?.userInformation)return;
    if(commitParentCache.has(cascadeId))commitParentCache.delete(cascadeId);
    commitParentCache.set(cascadeId,snapshot);
    while(commitParentCache.size>COMMIT_PARENT_CACHE_MAX){
      const oldest=commitParentCache.keys().next().value;
      if(!oldest)break;
      commitParentCache.delete(oldest);
    }
  }
  function getReusableCachedCommitParent(cascadeId,summaryInfo){
    const cached=commitParentCache.get(cascadeId);
    if(!cached||!cached.userInformation)return null;
    if(!summaryInfo?.summaryStamp||cached.summaryStamp!==summaryInfo.summaryStamp)return null;
    if(isCommitDebugEnabled()&&!cached.systemPrompt)return null;
    return cached;
  }
  function extractParentSnapshot(cascadeId,workspaceUris,rawGens,{summaryStamp='',stepCount=null,genCount=0,includeFullSystemPrompt=false}={}){
    if(!Array.isArray(rawGens)||!rawGens.length)return null;
    let generation=rawGens.findLast(item=>{
      const chat=resolveChatModelObject(item);
      return Boolean(chat?.systemPrompt&&chat?.promptSections?.some(s=>s?.title==='user_information'&&typeof s.content==='string'&&s.content));
    });
    if(!generation){
      generation=rawGens.findLast(item=>{
        const chat=resolveChatModelObject(item);
        return Boolean(chat?.promptSections?.some(s=>s?.title==='user_information'&&typeof s.content==='string'&&s.content));
      });
    }
    const lastChat=resolveChatModelObject(generation);
    if(!lastChat)return null;
    const sections=Array.isArray(lastChat.promptSections)?lastChat.promptSections:[];
    const userInfoSection=sections.find(item=>item?.title==='user_information');
    const pluginSections=sections
      .filter(item=>PLUGIN_PROMPT_SECTION_TITLES.has(item?.title)&&typeof item.content==='string'&&item.content)
      .map(item=>({title:item.title,content:item.content}));
    const {model,modelEnum}=extractChatModelIdentity(lastChat,lastChat.usage||{});
    const sysPrompt=typeof lastChat.systemPrompt==='string'?lastChat.systemPrompt:'';
    return {
      cascadeId,
      workspaceUris:[...(workspaceUris||[])],
      userInformation:userInfoSection?.content||'',
      pluginSections,
      hasStageUpdates:pluginSections.some(item=>item.title==='powertools_stage_updates'),
      hasEfficientIO:pluginSections.some(item=>item.title==='powertools_efficient_io'),
      model,
      modelEnum,
      systemPromptDigest:digestPromptText(sysPrompt),
      ...(includeFullSystemPrompt?{systemPrompt:sysPrompt}:{}),
      summaryStamp,
      stepCount,
      genCount
    };
  }
  /**
   * 从本次派生指定的父轨迹读取工作区和最近一次聊天实际使用的提示词。
   * @param {object} reader 当前窗口的会话 RPC 服务。
   * @param {string} cascadeId 父对话 ID。
   * @returns {Promise<object|null>} 用于创建和核对 commit 的快照；读取失败时返回空。
   */
  async function readCommitParent(reader,cascadeId,{summaryInfo=null}={}){
    if(!cascadeId)return null;
    const summary=summaryInfo||readParentSummaryInfo(cascadeId);
    const needFull=isCommitDebugEnabled();
    const reusable=getReusableCachedCommitParent(cascadeId,summary);
    if(reusable)return reusable;
    const inflight=commitParentInflight.get(cascadeId);
    if(inflight&&(!needFull||inflight.needFull))return inflight.promise;
    const loader=(async()=>{
      const cached=commitParentCache.get(cascadeId)||null;
      const canUseMeta=typeof reader?.getCascadeTrajectoryGeneratorMetadata==='function';
      const canUseFull=typeof reader?.getCascadeTrajectory==='function';
      if(!canUseMeta&&!canUseFull)return null;
      const callWithTimeout=fn=>{
        let timer;
        return Promise.race([
          Promise.resolve().then(fn),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),COMMIT_PARENT_TIMEOUT_MS);})
        ]).finally(()=>{if(timer)clearTimeout(timer);});
      };
      const canDelta=Boolean(cached&&cached.genCount>0&&cached.userInformation&&(!needFull||cached.systemPrompt)&&(summary.stepCount==null||cached.stepCount==null||summary.stepCount>=cached.stepCount));
      const canResolveWorkspacesFromMeta=Boolean(canDelta||summary.workspaceUris.length||!canUseFull);
      if(canUseMeta&&canResolveWorkspacesFromMeta){
        try{
          const offset=canDelta?cached.genCount:0;
          const metaReply=await callWithTimeout(()=>reader.getCascadeTrajectoryGeneratorMetadata({cascadeId,generatorMetadataOffset:offset,includeMessages:false},{timeoutMs:COMMIT_PARENT_TIMEOUT_MS}));
          const gens=extractGeneratorMetadataArray(metaReply);
          if(Array.isArray(gens)){
            const metaWorkspaceUris=summary.workspaceUris.length?summary.workspaceUris:(cached?.workspaceUris||[]);
            if(canDelta){
              if(gens.length>0){
                const deltaSnap=extractParentSnapshot(cascadeId,metaWorkspaceUris,gens,{
                  summaryStamp:summary.summaryStamp,
                  stepCount:summary.stepCount,
                  genCount:offset+gens.length,
                  includeFullSystemPrompt:needFull
                });
                if(deltaSnap?.userInformation){
                  cacheCommitParentSnapshot(cascadeId,deltaSnap);
                  return deltaSnap;
                }
                const updated={...cached,workspaceUris:[...metaWorkspaceUris],summaryStamp:summary.summaryStamp,stepCount:summary.stepCount,genCount:offset+gens.length};
                cacheCommitParentSnapshot(cascadeId,updated);
                return updated;
              }
              if(summary.summaryStamp&&cached.summaryStamp&&summary.summaryStamp!==cached.summaryStamp){
                const resetReply=await callWithTimeout(()=>reader.getCascadeTrajectoryGeneratorMetadata({cascadeId,generatorMetadataOffset:0,includeMessages:false},{timeoutMs:COMMIT_PARENT_TIMEOUT_MS}));
                const resetGens=extractGeneratorMetadataArray(resetReply);
                if(Array.isArray(resetGens)&&resetGens.length>0){
                  const resetSnap=extractParentSnapshot(cascadeId,metaWorkspaceUris,resetGens,{
                    summaryStamp:summary.summaryStamp,
                    stepCount:summary.stepCount,
                    genCount:resetGens.length,
                    includeFullSystemPrompt:needFull
                  });
                  if(resetSnap?.userInformation){
                    cacheCommitParentSnapshot(cascadeId,resetSnap);
                    return resetSnap;
                  }
                }
              }
              const updated={...cached,workspaceUris:[...metaWorkspaceUris],summaryStamp:summary.summaryStamp,stepCount:summary.stepCount};
              cacheCommitParentSnapshot(cascadeId,updated);
              return updated;
            }
            if(gens.length>0){
              const snap=extractParentSnapshot(cascadeId,summary.workspaceUris,gens,{
                summaryStamp:summary.summaryStamp,
                stepCount:summary.stepCount,
                genCount:gens.length,
                includeFullSystemPrompt:needFull
              });
              if(snap?.userInformation&&(snap.workspaceUris.length||!canUseFull)){
                cacheCommitParentSnapshot(cascadeId,snap);
                return snap;
              }
            }
          }
        }catch{}
      }
      if(!canUseFull)return null;
      try{
        const reply=await callWithTimeout(()=>reader.getCascadeTrajectory({cascadeId},{timeoutMs:COMMIT_PARENT_TIMEOUT_MS}));
        const trajectory=reply?.trajectory;
        if(!trajectory)return null;
        const meta=trajectory.metadata;
        const trajWorkspaceUris=meta?.workspaceUris?.length?meta.workspaceUris:
          (meta?.workspaces||[]).map(workspace=>workspace.workspaceFolderAbsoluteUri).filter(Boolean);
        const workspaceUris=trajWorkspaceUris.length?trajWorkspaceUris:summary.workspaceUris;
        const rawGens=extractGeneratorMetadataArray(trajectory)||[];
        const snap=extractParentSnapshot(cascadeId,workspaceUris,rawGens,{
          summaryStamp:summary.summaryStamp,
          stepCount:Array.isArray(trajectory.steps)?trajectory.steps.length:summary.stepCount,
          genCount:rawGens.length,
          includeFullSystemPrompt:needFull
        });
        if(snap?.userInformation){
          cacheCommitParentSnapshot(cascadeId,snap);
          return snap;
        }
        return workspaceUris.length?{
          cascadeId,workspaceUris,userInformation:'',pluginSections:[],hasStageUpdates:false,hasEfficientIO:false,
          model:'',modelEnum:null,systemPromptDigest:null
        }:null;
      }catch{return null;}
    })();
    const holder={promise:loader,needFull};
    commitParentInflight.set(cascadeId,holder);
    loader.finally(()=>{
      if(commitParentInflight.get(cascadeId)===holder)commitParentInflight.delete(cascadeId);
    });
    return loader;
  }

  /**
   * 用父会话的原文与插件提示段对齐已禁用工具的原生 commit 请求，保留模型与工具限制。
   * @param {object} payload 原生发送载荷。
   * @param {object|null} entry 本次临时轨迹的记录。
   * @returns {object} 独立的发送载荷，无法核对父子关系时返回原载荷。
   */
  function applyCommitParentPrompt(payload,entry){
    const parent=entry?.commitParent;
    if(!parent?.userInformation)return payload;
    const planner=payload.cascadeConfig?.plannerConfig;
    if(planner?.toolConfig?.forceDisableToolCalling!==true||
       planner.plannerTypeConfig?.value?.overrideCascadeIdForPrompt!==parent.cascadeId)return payload;
    if(typeof I==='undefined'||!I?.PromptSectionSchema||!I.PromptSectionCustomizationConfigSchema||typeof Wb!=='function')return payload;
    const prompts=planner.promptSectionCustomizationConfig||Wb(I.PromptSectionCustomizationConfigSchema,{});
    const title='user_information';
    const replacements=(prompts.replacePromptSections||[]).filter(section=>section.title!==title);
    const baseAppends=(prompts.appendPromptSections||[]).filter(section=>!PLUGIN_PROMPT_SECTION_TITLES.has(section.title));
    const parentAppends=(parent.pluginSections||[]).map(section=>Wb(I.PromptSectionSchema,{title:section.title,content:section.content}));
    const nextPlanner={
      ...planner,
      ...(parent.hasStageUpdates?{noToolExplanation:false,noToolSummary:false}:{}),
      promptSectionCustomizationConfig:{
        ...prompts,
        appendPromptSections:[...baseAppends,...parentAppends],
        replacePromptSections:[
          ...replacements,Wb(I.PromptSectionSchema,{title,content:parent.userInformation})
        ]
      }
    };
    return {...payload,cascadeConfig:{...payload.cascadeConfig,plannerConfig:nextPlanner}};
  }

  async function prepareCommitSendPayload(payload,entry,{activeConfigOverride=false}={}){
    if(!entry?.isCommit){
      return activeConfigOverride
        ? {...payload,cascadeConfig:configureRequest(Wb(I.CascadeConfigSchema,payload.cascadeConfig||{}))}
        : payload;
    }
    if(!entry.commitParent&&!entry.commitParentPromise){
      const planner=payload?.cascadeConfig?.plannerConfig;
      const overrideId=planner?.toolConfig?.forceDisableToolCalling===true
        ? planner?.plannerTypeConfig?.value?.overrideCascadeIdForPrompt
        : '';
      if(typeof overrideId==='string'&&overrideId){
        const fallbackReader=(typeof entry.target?.getCascadeTrajectory==='function'||typeof entry.target?.getCascadeTrajectoryGeneratorMetadata==='function')
          ? entry.target
          : (projectService()?.lsClient||sendService);
        entry.commitParentBaseId=overrideId;
        entry.commitParentPromise=readCommitParent(fallbackReader,overrideId);
      }
    }
    if(!entry.commitParent&&entry.commitParentPromise){
      let timer;
      try{
        const resolved=await Promise.race([
          entry.commitParentPromise,
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),COMMIT_PARENT_TIMEOUT_MS);})
        ]);
        if(resolved&&(!entry.expectedWorkspaceUris?.length||sameWorkspaceUriList(entry.expectedWorkspaceUris,resolved.workspaceUris))){
          entry.commitParent=resolved;
        }
      }catch{}finally{
        if(timer)clearTimeout(timer);
      }
    }
    if(entry.commitParent?.userInformation){
      return applyCommitParentPrompt(payload,entry);
    }
    if(activeConfigOverride&&(stageUpdatesEnabled||efficientIOEnabled)&&
       typeof I==='object'&&I?.CascadeConfigSchema&&typeof tc==='function'&&typeof Wb==='function'){
      try{
        const baseCfg=payload?.cascadeConfig?.$typeName?payload.cascadeConfig:Wb(I.CascadeConfigSchema,payload?.cascadeConfig||{});
        return {...payload,cascadeConfig:configureRequest(baseCfg,{includeContextLimit:false})};
      }catch{}
    }
    return payload;
  }

  const commitParentByStart=new WeakMap();
  function wrapCommitRpcTarget(target,{wrapSend=true}={}){
    if(!target||typeof target!=='object'||wrappedRpcTargets.has(target))return;
    const saved={};
    let hooked=false;
    if(typeof target.startCascade==='function'){
      const orig=target.startCascade;
      saved.startCascade=orig;
      target.startCascade=async function(req,...args){
        const base=req?.baseTrajectoryIdentifier?.identifier;
        let parent=null;
        let parentPromise=null;
        let expectedWorkspaceUris=[];
        let start=req;
        if(runtimeEnabled&&!disposed&&req?.trajectoryType===23&&base?.case==='cascadeId'&&base.value){
          const reader=(typeof target.getCascadeTrajectory==='function'||typeof target.getCascadeTrajectoryGeneratorMetadata==='function')
            ? target
            : (projectService()?.lsClient||sendService);
          const summaryInfo=readParentSummaryInfo(base.value);
          const explicit=req.overrideWorkspaceUris?.length?req.overrideWorkspaceUris:req.workspaceUris;
          expectedWorkspaceUris=Array.isArray(explicit)&&explicit.length?[...explicit]:[];
          const childId=pickNonEmptyString(req?.cascadeId,req?.cascade_id);
          const existingEntry=childId?ephemeralCascades.get(childId):null;
          const forwarded=commitParentByStart.get(req)||(existingEntry?.commitParentBaseId===base.value?existingEntry:null);
          if(forwarded?.commitParent){
            parent=forwarded.commitParent;
          }else if(forwarded?.commitParentPromise){
            parentPromise=forwarded.commitParentPromise;
          }else{
            const cached=getReusableCachedCommitParent(base.value,summaryInfo);
            if(cached){
              parent=cached;
            }else if(expectedWorkspaceUris.length||summaryInfo.workspaceUris.length){
              if(!expectedWorkspaceUris.length&&summaryInfo.workspaceUris.length){
                start={...req,workspaceUris:[...summaryInfo.workspaceUris]};
              }
              parentPromise=readCommitParent(reader,base.value,{summaryInfo});
            }else{
              parent=await readCommitParent(reader,base.value,{summaryInfo});
            }
          }
          if(!runtimeEnabled||disposed)return orig.call(this,req,...args);
          if(parent){
            if(expectedWorkspaceUris.length&&!sameWorkspaceUriList(expectedWorkspaceUris,parent.workspaceUris)){
              parent=null;
            }else if(parent.workspaceUris.length&&!expectedWorkspaceUris.length){
              start={...req,workspaceUris:[...parent.workspaceUris]};
            }
          }
          if(start&&typeof start==='object')commitParentByStart.set(start,{commitParent:parent,commitParentPromise:parentPromise});
        }
        const preEntry=runtimeEnabled&&!disposed?observeStartCascade(target,start,null):null;
        if(preEntry&&base?.value){
          preEntry.commitParentBaseId=base.value;
          if(parent)preEntry.commitParent=parent;
          if(parentPromise){
            preEntry.commitParentPromise=parentPromise;
            if(expectedWorkspaceUris.length)preEntry.expectedWorkspaceUris=expectedWorkspaceUris;
          }
        }
        let res;
        try{res=await orig.call(this,start,...args);}
        finally{if(start&&typeof start==='object')commitParentByStart.delete(start);}
        if(runtimeEnabled&&!disposed){
          try{
            const entry=observeStartCascade(target,start,res);
            if(entry&&base?.value){
              entry.commitParentBaseId=base.value;
              if(parent)entry.commitParent=parent;
              if(parentPromise){
                entry.commitParentPromise=parentPromise;
                if(expectedWorkspaceUris.length)entry.expectedWorkspaceUris=expectedWorkspaceUris;
              }
            }
          }catch{}
        }
        return res;
      };
      hooked=true;
    }
    if(typeof target.forkConversation==='function'){
      const orig=target.forkConversation;
      saved.forkConversation=orig;
      target.forkConversation=async function(req,...args){
        const res=await orig.call(this,req,...args);
        if(runtimeEnabled&&!disposed){
          try{observeForkCascade(target,req,res);}catch{}
        }
        return res;
      };
      hooked=true;
    }
    if(wrapSend&&typeof target.sendUserCascadeMessage==='function'){
      const orig=target.sendUserCascadeMessage;
      saved.sendUserCascadeMessage=orig;
      target.sendUserCascadeMessage=async function(payload,...args){
        let observed=null;
        if(runtimeEnabled&&!disposed){
          try{observed=observeSendCascade(target,payload);}catch{}
        }
        const activeConfigOverride=runtimeEnabled&&!disposed&&(contextLimit>0||stageUpdatesEnabled||efficientIOEnabled);
        const nextPayload=(runtimeEnabled&&!disposed&&observed?.isCommit)
          ? await prepareCommitSendPayload(payload,observed,{activeConfigOverride})
          : payload;
        if(observed&&isCommitDebugEnabled())observed.sendPayload=safeCloneForDebug(nextPayload);
        return orig.call(this,nextPayload,...args);
      };
      hooked=true;
    }
    for(const methodName of ['cancelCascadeInvocation','deleteCascadeTrajectory']){
      if(typeof target[methodName]==='function'){
        const orig=target[methodName];
        saved[methodName]=orig;
        target[methodName]=async function(req,...args){
          if(runtimeEnabled&&!disposed){
            const cascadeId=typeof req==='string'?req.trim():pickNonEmptyString(req?.cascadeId,req?.conversationId);
            const entry=cascadeId?ephemeralCascades.get(cascadeId):null;
            if(shouldCaptureEphemeralEntry(entry,Date.now(),{teardown:true})){
              try{await captureCascadeBeforeTeardown(target,entry,{reason:`rpc:${methodName}`,cancelMethod:methodName,cancelReq:req,completedAtMs:Date.now()});}catch{}
            }
          }
          return orig.call(this,req,...args);
        };
        hooked=true;
      }
    }
    if(hooked)wrappedRpcTargets.set(target,saved);
  }
  function restoreWrappedRpcTargets(){
    for(const [target,saved] of wrappedRpcTargets){
      for(const [key,orig] of Object.entries(saved)){
        try{target[key]=orig;}catch{}
      }
    }
    wrappedRpcTargets.clear();
  }
  async function markCommitSignal(phase,meta={}){
    const now=Number.isFinite(meta?.atMs)?meta.atMs:Date.now();
    const correlationId=typeof meta?.correlationId==='string'?meta.correlationId.trim():'';
    lastCommitSignalAtMs=now;
    if(correlationId)lastCommitCorrelationId=correlationId;
    pruneEphemeralCascades(now);
    if(phase==='start'){
      for(const entry of ephemeralCascades.values()){
        if(!entry.captured&&entry.isEphemeral&&!entry.isExplicitNonCommit&&!entry.hasNonCommitPrompt&&now-entry.startedAtMs<=3000){
          entry.commitSignalHint=true;
          if(correlationId&&!entry.commitCorrelationId)entry.commitCorrelationId=correlationId;
        }
      }
      return {ok:true,captured:false};
    }
    if(phase==='done'||phase==='error'){
      const candidates=[...ephemeralCascades.values()]
        .filter(e=>now-e.startedAtMs<=120000)
        .sort((a,b)=>(b.startedAtMs||0)-(a.startedAtMs||0));
      const already=candidates.find(e=>(e.captured||e.rpcStubCaptured)&&(e.isCommit||e.commitSignalHint)&&now-(e.capturedAtMs||0)<=COMMIT_SIGNAL_CORRELATION_MS);
      const pending=candidates.find(e=>!e.captured&&!e.rpcStubCaptured&&e.isCommit)
        || candidates.find(e=>!e.captured&&!e.rpcStubCaptured&&e.isEphemeral&&!e.isExplicitNonCommit&&!e.hasNonCommitPrompt&&(e.commitSignalHint||now-e.startedAtMs<=COMMIT_SIGNAL_CORRELATION_MS));
      if(pending){
        if(isSshSession()&&!isCommitDebugEnabled())return {ok:true,captured:false,alreadyCaptured:false,events:[]};
        if(correlationId&&!pending.commitCorrelationId)pending.commitCorrelationId=correlationId;
        const events=await captureCascadeBeforeTeardown(pending.target||sendService,pending,{
          errorText:typeof meta?.errorText==='string'?meta.errorText:'',
          completedAtMs:now
        });
        return {ok:true,captured:true,alreadyCaptured:false,events,accountEmail:capabilities()?.email||''};
      }
      if(already){
        return {ok:true,captured:true,alreadyCaptured:true,events:[]};
      }
      return {
        ok:true,
        captured:false,
        alreadyCaptured:false,
        workspaceUri:workspaceUri(),
        accountEmail:capabilities()?.email||''
      };
    }
    return {ok:true,captured:false};
  }
  const stageUpdateRule='During this task, communicate brief visible progress updates in the user-facing response alongside tool calls. Before the first substantial tool action, write one concise sentence explaining the immediate next action and its purpose. After a meaningful finding, change of direction, or a few execution steps, write one or two concise sentences stating the result and next action. These are intermediate updates, not final answers: continue executing the task after each update. Do not narrate every command. Do not put updates only in private thinking, tool summaries, task artifacts, or notify_user. Use the user language. Never invent progress or expose private reasoning.';
  const efficientIORule='Reduce unnecessary model round trips while respecting the task and platform permissions. Locate relevant files and symbols with available purpose-built search tools first; otherwise prefer rg when available, respect ignore rules, and use commands appropriate to the operating system. Batch already-known, independent searches and file reads in the same tool round when supported. Keep dependent operations sequential and honor any user-requested sequence. Read sufficient surrounding code once; read small relevant files whole and bounded regions of large files. Reuse unchanged information. Prefer focused edits that preserve unrelated work. Run the checks appropriate to the change and avoid redundant checks after they pass. Report meaningful milestones rather than narrating every command. Lead the final response with the result; keep detail proportional to the task and honor explicit requests for detailed explanations. Do not assume any fixed command allowlist or promised performance gain.';
  function configureRequest(base,{includeContextLimit=true}={}) {
    const config=tc(I.CascadeConfigSchema,base);
    if(includeContextLimit&&contextLimit>0)config.checkpointConfig=Wb(I.CheckpointConfigSchema,{...config.checkpointConfig,maxTokenLimit:contextLimit,tokenThreshold:contextLimit});
    if(stageUpdatesEnabled){
      config.plannerConfig ||= Wb(I.CascadePlannerConfigSchema,{});
      config.plannerConfig.noToolExplanation=false;
      config.plannerConfig.noToolSummary=false;
    }
    if(stageUpdatesEnabled||efficientIOEnabled){
      config.plannerConfig ||= Wb(I.CascadePlannerConfigSchema,{});
      const prompts=config.plannerConfig.promptSectionCustomizationConfig||Wb(I.PromptSectionCustomizationConfigSchema,{});
      const names=['powertools_stage_updates','powertools_efficient_io'];
      prompts.appendPromptSections=[...(prompts.appendPromptSections||[]).filter(p=>!names.includes(p.title)),
        ...(stageUpdatesEnabled?[Wb(I.PromptSectionSchema,{title:names[0],content:stageUpdateRule})]:[]),
        ...(efficientIOEnabled?[Wb(I.PromptSectionSchema,{title:names[1],content:efficientIORule})]:[])];
      config.plannerConfig.promptSectionCustomizationConfig=prompts;
    }
    return config;
  }
  function installRequestOverrides(source){
    if (!sendService) {
      try {
        const resolved = service(source);
        sendService = resolved;
        originalSend = resolved.sendUserCascadeMessage;
      } catch { /* Conversation service may not be mounted yet during early boot (e.g. SSH window). */ }
    }
    const hasConfigOverride=contextLimit>0||stageUpdatesEnabled||efficientIOEnabled;
    if(typeof globalThis[hookNames.resolve]==='function'){
      originalResolve ||= globalThis[hookNames.resolve];
      globalThis[hookNames.resolve]=runtimeEnabled&&hasConfigOverride?function(...args){
        const resolved=originalResolve(...args);
        const planner=resolved?.plannerConfig;
        if(planner?.toolConfig?.forceDisableToolCalling===true||planner?.plannerTypeConfig?.value?.overrideCascadeIdForPrompt)return resolved;
        return configureRequest(resolved);
      }:originalResolve;
    }
    if(originalSend){
      wrappedSend ||= async function(payload,...args){
        const edit=runtimeEnabled&&pendingEdit&&payload?.cascadeId===pendingEdit.cascadeId?pendingEdit:null;
        let observedCommit=null;
        if(!edit&&runtimeEnabled&&!disposed){
          try{observedCommit=observeSendCascade(sendService,payload);}catch{}
        }
        const activeConfigOverride=runtimeEnabled&&(contextLimit>0||stageUpdatesEnabled||efficientIOEnabled);
        if(edit){
          pendingEdit=null;suspendedEdits.delete(edit.cascadeId);restoreComposerHome(edit);installRequestOverrides();notifyEdit();
          const optimisticRevert=edit.optimistic?.applyOptimisticRevert?.(edit.cascadeId,edit.stepIndex-1);
          try{
            await (sendService||service()).cancelCascadeInvocation?.({cascadeId:edit.cascadeId}).catch(()=>{});
            await edit.stepHandler.revertToIndex(edit.cascadeId,edit.stepIndex-1,{conversationOnly:true});
            commitParentCache.delete(edit.cascadeId);
            const nextPayload={
              ...payload,
              ...(payload.artifactComments?.length?{}:{artifactComments:edit.comments.artifactComments}),
              ...(payload.fileDiffComments?.length?{}:{fileDiffComments:edit.comments.fileDiffComments}),
              ...(payload.fileComments?.length?{}:{fileComments:edit.comments.fileComments}),
              cascadeConfig:activeConfigOverride?configureRequest(Wb(I.CascadeConfigSchema,payload.cascadeConfig||{})):payload.cascadeConfig
            };
            delete nextPayload.deliveryStrategy;
            return await originalSend.call(this,nextPayload,...args);
          }catch(error){
            throw error;
          }finally{optimisticRevert?.dispose?.();}
        }
        const nextPayload=await prepareCommitSendPayload(payload,observedCommit,{activeConfigOverride});
        if(observedCommit&&isCommitDebugEnabled())observedCommit.sendPayload=safeCloneForDebug(nextPayload);
        return originalSend.call(this,nextPayload,...args);
      };
      sendService.sendUserCascadeMessage=runtimeEnabled?wrappedSend:originalSend;
    }
    if(runtimeEnabled){
      if(sendService){
        wrapCommitRpcTarget(sendService,{wrapSend:false});
        for(const nested of [sendService.lsClient,sendService.client,sendService._client]){
          if(nested&&nested!==sendService)wrapCommitRpcTarget(nested,{wrapSend:true});
        }
      }
      try{
        const pmsClient=projectService()?.lsClient;
        if(pmsClient&&pmsClient!==sendService)wrapCommitRpcTarget(pmsClient,{wrapSend:true});
      }catch{}
    }else{
      restoreWrappedRpcTargets();
    }
  }
  function ensureRequestHook(source){
    if(!runtimeEnabled)return;
    try{installRequestOverrides(source);}catch{}
  }
  function setContextLimit(limit) {
    if (![0,256000,500000,1000000].includes(limit)) throw new Error('不支持的上下文上限');
    contextLimit=limit;installRequestOverrides();
  }
  function setEfficientIO(enabled){efficientIOEnabled=enabled===true;installRequestOverrides();}
  function refreshSidebarList(){
    try{
      const nav=document.querySelector('[role="navigation"][aria-label="Sidebar"]');
      if(!nav)return;
      const root=fiber(nav);
      if(!root)return;
      const seen=new Set(),stack=[root];
      while(stack.length){
        const node=stack.pop();
        if(!node||seen.has(node))continue;
        seen.add(node);
        for(let h=node.memoizedState;h&&typeof h==='object';h=h.next){
          if(h.memoizedState&&typeof h.memoizedState==='object'&&'onlyShowFirstFewConvos' in h.memoizedState&&typeof h.queue?.dispatch==='function'){
            h.queue.dispatch(prev=>prev?{...prev}:{onlyShowFirstFewConvos:{}});
            return;
          }
        }
        if(node.child)stack.push(node.child);
        if(node.sibling)stack.push(node.sibling);
      }
    }catch{/* Best effort refresh. */}
  }
  function setSidebarProjectLimit(limit){
    const next=[0,1,2,3,4,5,10,-1].includes(limit)?limit:0;
    const changed=sidebarProjectLimit!==next;
    sidebarProjectLimit=next;
    const name=hookNames.sidebarItems;
    if(name&&typeof globalThis[name]==='function'){
      originalSidebarItems ||= globalThis[name];
      wrappedSidebarItems ||= function(args){
        if(!runtimeEnabled||sidebarProjectLimit===0||!args||args.groupBy==='none'||!Array.isArray(args.groups))return originalSidebarItems(args);
        const origFlags=args.onlyShowFirstFewConvos||{};
        const allExpanded={...origFlags};
        for(const g of args.groups)if(g?.id&&g.id!=='standalone')allExpanded[g.id]=false;
        const full=originalSidebarItems({...args,onlyShowFirstFewConvos:allExpanded});
        const totals=new Map();
        for(const g of args.groups)if(g?.id&&g.id!=='standalone')totals.set(g.id,Array.isArray(g.items)?g.items.length:0);
        if(!Array.isArray(full))return full;
        if(sidebarProjectLimit===-1)return full.filter(item=>!(item?.type==='show-more'&&totals.has(item.groupId)));
        const out=[],seen=new Map();
        for(let i=0;i<full.length;i++){
          const item=full[i];
          if(item?.type==='show-more'&&totals.has(item.groupId))continue;
          if(item?.type==='row'&&item.isIndented&&totals.has(item.groupId)){
            const gid=item.groupId,total=totals.get(gid),collapsed=origFlags[gid]??true;
            const idx=seen.get(gid)||0;seen.set(gid,idx+1);
            if(!collapsed||idx<sidebarProjectLimit)out.push(item);
            const nextItem=full[i+1];
            const isLastOfGroup=!nextItem||nextItem.type!=='row'||!nextItem.isIndented||nextItem.groupId!==gid;
            if(isLastOfGroup&&total>sidebarProjectLimit){
              out.push({type:'show-more',id:`show-more-${gid}`,label:collapsed?`See all (${total})`:'See less',groupId:gid,isIndented:true});
            }
            continue;
          }
          out.push(item);
        }
        return out;
      };
      globalThis[name]=runtimeEnabled&&sidebarProjectLimit!==0?wrappedSidebarItems:originalSidebarItems;
    }
    if(changed)refreshSidebarList();
  }
  function setEnabled(enabled){const prev=runtimeEnabled;runtimeEnabled=enabled!==false;if(!runtimeEnabled){cancelEdit();suspendedEdits.clear();}setStageUpdates(stageUpdatesEnabled);setSidebarProjectLimit(sidebarProjectLimit);if(prev!==runtimeEnabled)refreshSidebarList();}
  function setStageUpdates(enabled){
    stageUpdatesEnabled=enabled===true;installRequestOverrides();
    if(typeof globalThis[hookNames.segment]==='function'){
      originalSegmentRender ||= globalThis[hookNames.segment];
      stageSegmentRender ||= function(...args){
        const result=originalSegmentRender(...args);
        if(!runtimeEnabled||!stageUpdatesEnabled||result?.body?.type!=='collapsible')return result;
        const groups=result.body.content?.groups||[];
        const isUpdate=g=>g.type==='step'&&g.step?.step?.case==='plannerResponse'&&g.step.step.value?.response?.trim();
        const leading=result.leadingSteps||[],updates=leading.filter(isUpdate);
        if(!updates.length&&!groups.some(isUpdate))return result;
        // While running, retain native text/tool order without the outer fold.
        // On completion, move the leading updates into that fold as well.
        // The native tail contains the final answer and stays outside it.
        const active=result.body.isActive||args[0]?.isRunning&&args[0]?.isLastTurn&&args[0]?.segment?.isLatest;
        if(active)return{...result,body:{type:'inline',content:result.body.content}};
        return{...result,leadingSteps:leading.filter(g=>!isUpdate(g)),body:{...result.body,
          defaultExpanded:false,isActive:false,triggerVisible:true,
          content:{...result.body.content,groups:[...updates,...groups]}}};
      };
      globalThis[hookNames.segment]=runtimeEnabled&&stageUpdatesEnabled?stageSegmentRender:originalSegmentRender;
    }
  }
  function installPage(component) {
    const r=router(); if (!r || typeof VD!=='function') return false;
    const existing=r.routesById?.['/manager-layout/manager-landing-layout/powertools'];
    if (existing) {
      existing.update({component});
      if(location.pathname==='/powertools')void r.navigate({to:'/customizations',replace:true}).then(()=>r.navigate({to:'/powertools',replace:true}));
      return true;
    }
    const parent=r.routesById?.['/manager-layout/manager-landing-layout'];
    if (!parent) return false;
    const pending=parent.children.find(route=>route.options.path==='/powertools');
    if(pending)pending.update({component});else parent.addChildren([...parent.children,VD({getParentRoute:()=>parent,path:'/powertools',component})]);
    r.routeTree = null;
    r.update({routeTree:r.options.routeTree});
    if(location.pathname==='/powertools')void r.load();
    return true;
  }
  function extractFinalResponseFromSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) return { finalText: '', hasIntermediate: false };
    let trailing = [];
    let lastPlannerText = '';
    let hasIntermediate = false;
    let seenAnswerCount = 0;
    for (const item of steps) {
      const c = item?.step?.case;
      const v = item?.step?.value;
      if (!c || c === 'userInput' || c === 'systemMessage' || c === 'checkpoint' || c === 'ephemeralMessage') continue;
      if (c === 'plannerResponse') {
        const text = String(v?.modifiedResponse || v?.response || '').trim();
        const hasTools = Array.isArray(v?.toolCalls) && v.toolCalls.length > 0;
        if (text) {
          lastPlannerText = text;
          seenAnswerCount++;
        }
        if (hasTools) {
          hasIntermediate = true;
          trailing = [];
        } else if (text) {
          if (seenAnswerCount > 1) hasIntermediate = true;
          trailing.push(text);
        }
      } else if (c === 'notifyUser') {
        const text = String(v?.message || '').trim();
        if (text) {
          lastPlannerText = text;
          seenAnswerCount++;
          trailing.push(text);
        }
      } else {
        hasIntermediate = true;
        trailing = [];
      }
    }
    const finalText = (trailing.length ? trailing.join('\n\n') : lastPlannerText).trim();
    return { finalText, hasIntermediate };
  }
  function finalResponseText(element) {
    for (let node = fiber(element); node; node = node.return) {
      const steps = node.memoizedProps?.steps;
      if (Array.isArray(steps) && steps.length) {
        return extractFinalResponseFromSteps(steps);
      }
    }
    return { finalText: '', hasIntermediate: false };
  }
  function userMessage(element) {
    for (let node = fiber(element); node; node = node.return) {
      const props = node.memoizedProps;
      if (props?.step?.items && props.metadata && props.cascadeId) return props;
    }
    return null;
  }
  function navigateTurn(turn) {
    const source=document.querySelector('[data-testid="user-input-step"],[data-testid="agent-response"]');
    const nav=providers(source).find(p=>typeof p.value?.jumpTo==='function'&&Array.isArray(p.value.turns))?.value;
    const index=nav?.turns.findIndex(item=>item.startStepIndex===turn.stepIndexStart)??-1;
    if(index>=0){nav.jumpTo(index);return true;}
    for(const element of document.querySelectorAll('[data-testid="user-input-step"]')){
      const message=userMessage(element);
      if(message&&HU(message.metadata)===turn.stepIndexStart){element.scrollIntoView({behavior:'smooth',block:'start'});return true;}
    }
    return false;
  }
  function replaceText(items, text) {
    let inserted = false;
    const result = items.flatMap(item => {
      if (item.chunk?.case !== 'text') return [item];
      if (inserted) return [];
      inserted = true;
      return [{ ...item, chunk: { case: 'text', value: text } }];
    });
    if (!inserted) result.unshift({ chunk: { case: 'text', value: text } });
    return result;
  }
  async function editAndResend(element, text) {
    if (!text.trim()) throw new Error('请输入消息');
    const message = userMessage(element);
    const context = providers(element).find(p => typeof p.value?.sendMessage === 'function' && p.value?.stepHandler)?.value;
    if (!message || !context?.stepHandler?.revertToIndex) throw new Error('当前消息不支持编辑');
    const stepIndex = HU(message.metadata);
    const items = replaceText(message.step.items, text);
    let reverted = false;
    try {
      // This option explicitly preserves workspace files.
      await context.stepHandler.revertToIndex(message.cascadeId, stepIndex - 1, { conversationOnly: true });
      reverted = true;
      await context.sendMessage({ type: 1, cascadeId: message.cascadeId, items, media: message.step.media || [], resend: 'edit',
        commentOverrides: { artifactComments: message.step.artifactComments || [], fileDiffComments: message.step.fileDiffComments || [], fileComments: message.step.fileComments || [] } });
      return { conversationId: message.cascadeId, replacedStepIndex: stepIndex };
    } catch (error) {
      if (reverted) {
        const box = context.inputBoxRef?.current;
        const editor = box?.lexicalRef?.current;
        if (editor && typeof IJ === 'function' && typeof LN === 'function') {
          editor.setEditorState(IJ(editor, LN(items)));
          box.setMediaAttachments?.(message.step.media || []);
        }
      }
      throw error;
    }
  }
  async function forkPoint(conversationId, stepIndex) {
    if (stepIndex === -1) return -1;
    const data = await service().getCascadeTrajectory({ cascadeId: conversationId });
    const steps = data.trajectory.steps;
    const next = steps.find(step => HU(step.metadata) > stepIndex && step.step?.case === 'userInput');
    return next ? HU(next.metadata) - 1 : -1;
  }
  function defaultBranchTitle() {
    const lang = globalThis.__agyLocalization?.language || globalThis.__agyInitialSettings?.language || 'en';
    const resolved = globalThis.__agyI18n?.uiText?.('分支会话', 'Fork conversation', lang)
      || globalThis.__agyI18n?.t?.('分支会话', lang);
    if (resolved) return resolved;
    if (lang === 'zh-TW') return typeof globalThis.__agyToZhTw === 'function' ? globalThis.__agyToZhTw('分支会话') : '分支會話';
    return lang.startsWith('zh-') ? '分支会话' : 'Fork conversation';
  }
  function nextBranchTitle(sourceTitle, existingTitles = []) {
    const base = String(sourceTitle || '').trim().replace(/\s*\(\d+\)$/, '').trim() || defaultBranchTitle();
    const taken = new Set((existingTitles || []).map(item => String(item || '').trim()).filter(Boolean));
    let index = 1;
    while (taken.has(`${base} (${index})`)) index++;
    return `${base} (${index})`;
  }
  async function renameForkedConversation(sourceId, newId, fallbackTitle = '') {
    if (!sourceId || !newId || sourceId === newId) return null;
    const svc = service();
    if (typeof svc.updateConversationAnnotations !== 'function') return null;
    const map = store()?.getState()?.trajectorySummaries?.summaries || {};
    const sourceEntry = map[sourceId];
    const domSourceTitle = typeof document !== 'undefined'
      ? document.querySelector?.(`a[href="/c/${sourceId}"],a[href^="/c/${sourceId}?"]`)?.textContent?.trim()
      : '';
    const sourceTitle = (sourceEntry?.annotations?.title || sourceEntry?.summary || domSourceTitle || fallbackTitle || '').trim();
    const summaryTitles = Object.values(map).map(entry => (entry?.annotations?.title || entry?.summary || '').trim());
    const domTitles = typeof document !== 'undefined'
      ? [...(document.querySelectorAll?.('a[href^="/c/"]') || [])].map(el => el.textContent?.trim())
      : [];
    const title = nextBranchTitle(sourceTitle, [...summaryTitles, ...domTitles]);
    const annotations = typeof YF === 'object' && YF?.ConversationAnnotationsSchema && typeof Wb === 'function'
      ? Wb(YF.ConversationAnnotationsSchema, { title })
      : { title };
    const apply = () => svc.updateConversationAnnotations([newId], annotations, true);
    try { await apply(); } catch {}
    if (typeof setTimeout === 'function') setTimeout(() => { void Promise.resolve(apply()).catch(() => {}); }, 450);
    return title;
  }
  function isSubagentForkError(error) {
    return /invoked subagents/i.test(String(error?.message || error || ''));
  }
  async function forkViaSideQuestion(conversationId, targetStepIndex = -1) {
    const svc = service();
    if (typeof svc.startCascade !== 'function' || typeof svc.forkConversation !== 'function') {
      throw new Error('Side question fork promotion is unavailable');
    }
    const sqId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
    const baseTrajectoryIdentifier = typeof I === 'object' && I?.BaseTrajectoryIdentifierSchema && typeof Wb === 'function'
      ? Wb(I.BaseTrajectoryIdentifierSchema, { identifier: { case: 'cascadeId', value: conversationId } })
      : { identifier: { case: 'cascadeId', value: conversationId } };
    let started = false;
    try {
      await svc.startCascade({
        cascadeId: sqId,
        trajectoryType: 22,
        source: 1,
        baseTrajectoryIdentifier
      });
      started = true;
      return await svc.forkConversation({
        sourceCascadeId: sqId,
        forkAtStepIndex: targetStepIndex,
        targetForkWorkspace: 1
      });
    } finally {
      if (started && typeof svc.deleteCascadeTrajectory === 'function') {
        try { await svc.deleteCascadeTrajectory(sqId); } catch {}
      }
    }
  }
  async function fork(conversationId, stepIndex = -1, { exact = false, autoRename = true, allowSideQuestionFallback = true } = {}) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(conversationId || '') || !Number.isInteger(stepIndex) || stepIndex < -1) throw new Error('Invalid fork point');
    if (!exact) stepIndex = await forkPoint(conversationId, stepIndex);
    const svc = service();
    let response, promotedViaSideQuestion = false;
    try {
      response = await svc.forkConversation({ sourceCascadeId: conversationId, forkAtStepIndex: stepIndex, targetForkWorkspace: 1 });
    } catch (error) {
      if (!allowSideQuestionFallback || !isSubagentForkError(error) || typeof svc.startCascade !== 'function') throw error;
      response = await forkViaSideQuestion(conversationId, stepIndex);
      promotedViaSideQuestion = true;
    }
    if (!response?.newCascadeId) throw new Error('Antigravity returned no forked conversation');
    if (autoRename) await renameForkedConversation(conversationId, response.newCascadeId);
    return { conversationId: response.newCascadeId, projectId: response.newProjectId || '', forkedAtStepIndex: response.forkedAtStepIndex, warnings: response.warnings || [], promotedViaSideQuestion };
  }
  async function hydrateMedia(media,stepHandler){
    return (await Promise.all((media||[]).map(async item=>{
      if(item?.uri&&!(item.payload?.case==='inlineData'&&item.payload.value?.length>0)){
        const url=stepHandler?.resolveArtifactUrl?.(item.uri);
        if(url&&typeof fetch==='function'){
          try{const res=await fetch(url);if(res.ok){const bytes=new Uint8Array(await res.arrayBuffer());return{...item,uri:'',payload:{case:'inlineData',value:bytes}};}}catch{}
        }
      }
      return item;
    }))).filter(Boolean);
  }
  const suspendedEdits=new Map();
  function snapshotEditorState(editor){
    const state=editor?.getEditorState?.();
    let json=null;
    try{const raw=state?.toJSON?.();if(raw&&typeof raw==='object')json=JSON.stringify(raw);}catch{}
    return{state,json};
  }
  function applyEditorSnapshot(editor,snapshot){
    if(!editor?.setEditorState||!snapshot||typeof snapshot!=='object')return false;
    try{
      if(typeof snapshot.json==='string'&&snapshot.json&&typeof IJ==='function'){
        const parsed=IJ(editor,snapshot.json);
        if(parsed!==undefined&&parsed!==null&&editor.setEditorState(parsed)!==false)return true;
      }
    }catch{}
    try{
      if(snapshot.state!==undefined&&snapshot.state!==null&&editor.setEditorState(snapshot.state)!==false)return true;
    }catch{}
    return false;
  }
  function resolveLexicalEditor(source){
    if(source&&typeof source==='object'&&(typeof source.setEditorState==='function'||typeof source.getEditorState==='function'))return source;
    return findComposer(source)?.editor||null;
  }
  function extractEditorPlainText(editor){
    const st=editor?.getEditorState?.();
    if(!st||typeof st.toJSON!=='function')return null;
    const json=st.toJSON();
    if(!json||typeof json!=='object'||!json.root)return null;
    const collect=node=>{
      if(!node||typeof node!=='object')return '';
      if(node.type==='linebreak')return '\n';
      if(typeof node.text==='string')return node.text;
      if(typeof node.mentionName==='string'&&node.mentionName)return `@${node.mentionName}`;
      if(Array.isArray(node.children)){
        const sep=node.type==='root'?'\n':'';
        return node.children.map(collect).join(sep);
      }
      return '';
    };
    return collect(json.root);
  }
  function readComposerDraft(source){
    const lexEditor=resolveLexicalEditor(source);
    if(lexEditor){
      try{
        const snapshot=snapshotEditorState(lexEditor);
        const extracted=extractEditorPlainText(lexEditor);
        if(typeof extracted==='string')return {text:extracted,snapshot};
        const ce=(source&&typeof source.closest==='function'?(source.matches?.('[contenteditable="true"]')?source:source.querySelector?.('[contenteditable="true"]')):null)
          ||(typeof document!=='undefined'?document.querySelector?.('[data-testid="conversation-view"] [data-testid="agent-input-box"] [contenteditable="true"],[data-testid="agent-input-box"] [contenteditable="true"]'):null);
        return {text:String(ce?.innerText??ce?.textContent??''),snapshot};
      }catch{}
    }
    const ce=source&&typeof source==='object'&&('innerText' in source||'textContent' in source)?source:null;
    return {text:ce?String(ce.innerText??ce.textContent??''):'',snapshot:null};
  }
  function replaceComposerText(text,source){
    if(typeof text!=='string')return false;
    const lexEditor=resolveLexicalEditor(source);
    if(!lexEditor||typeof lexEditor.setEditorState!=='function'||typeof IJ!=='function'||typeof LN!=='function')return false;
    try{
      const payload=LN([{chunk:{case:'text',value:text}}]);
      if(payload===undefined||payload===null)return false;
      const nextState=IJ(lexEditor,payload);
      if(nextState===undefined||nextState===null)return false;
      if(lexEditor.setEditorState(nextState)===false)return false;
      try{lexEditor.focus?.();}catch{}
      return true;
    }catch{
      return false;
    }
  }
  function restoreComposerSnapshot(snapshot,source){
    const lexEditor=resolveLexicalEditor(source);
    if(!lexEditor||typeof lexEditor.setEditorState!=='function'||!snapshot||typeof snapshot!=='object')return false;
    if(typeof snapshot.json==='string'&&snapshot.json.length>0&&typeof IJ==='function'){
      try{
        const parsed=IJ(lexEditor,snapshot.json);
        if(parsed===undefined||parsed===null)return false;
        if(lexEditor.setEditorState(parsed)===false)return false;
        try{lexEditor.focus?.();}catch{}
        return true;
      }catch{
        return false;
      }
    }
    if(snapshot.state!==undefined&&snapshot.state!==null){
      try{
        if(lexEditor.setEditorState(snapshot.state)===false)return false;
        try{lexEditor.focus?.();}catch{}
        return true;
      }catch{
        return false;
      }
    }
    return false;
  }
  function restoreComposerHome(record){
    if(!record)return;
    try{
      if(record.inputBox&&record.homeParent&&record.homeParent.isConnected!==false){
        const refNode=record.homeNext?.parentNode===record.homeParent?record.homeNext:null;
        if(record.inputBox.parentNode!==record.homeParent||record.inputBox.nextSibling!==refNode){
          record.homeParent.insertBefore(record.inputBox,refNode);
        }
      }
      record.inlineHost?.remove?.();
      record.element?.removeAttribute?.('data-agy-editing-target');
    }catch{}
  }
  function extractInlineEditText(edit) {
    try {
      const editor = edit?.editor;
      const st = editor?.getEditorState?.();
      if (st && typeof st.toJSON === 'function') {
        const json = st.toJSON();
        const collect = node => {
          if (!node || typeof node !== 'object') return '';
          if (typeof node.text === 'string') return node.text;
          if (Array.isArray(node.children)) {
            const sep = node.type === 'root' ? '\n' : '';
            return node.children.map(collect).join(sep);
          }
          return '';
        };
        const t = collect(json?.root).trim();
        if (t) return t;
      }
    } catch {}
    try {
      const ce = edit?.inlineHost?.querySelector?.('[contenteditable="true"]') || edit?.inputBox?.querySelector?.('[contenteditable="true"]');
      const t = String(ce?.innerText ?? ce?.textContent ?? '').trim();
      if (t) return t;
    } catch {}
    return '';
  }
  async function submitPendingEditDirectly(edit) {
    if (!edit || edit.submitting || pendingEdit !== edit) return false;
    const text = extractInlineEditText(edit);
    const media = [...(edit.box?.getMediaAttachments?.() || [])];
    if (!text && !media.length) return false;
    edit.submitting = true;
    pendingEdit = null;
    suspendedEdits.delete(edit.cascadeId);
    const origItems = Array.isArray(edit.messageItems) ? edit.messageItems : [];
    const nextItems = replaceText(origItems, text);
    restoreComposerHome(edit);
    applyEditorSnapshot(edit.editor, edit.savedSnapshot);
    try { edit.box?.setMediaAttachments?.(edit.savedMedia || []); } catch {}
    installRequestOverrides();
    notifyEdit();
    const optimisticRevert = edit.optimistic?.applyOptimisticRevert?.(edit.cascadeId, edit.stepIndex - 1);
    let reverted = false;
    try {
      try { await (sendService || service(edit.element)).cancelCascadeInvocation?.({ cascadeId: edit.cascadeId }); } catch {}
      await edit.stepHandler.revertToIndex(edit.cascadeId, edit.stepIndex - 1, { conversationOnly: true });
      reverted = true;
      const sendFn = edit.sendMessage;
      if (typeof sendFn === 'function') {
        await sendFn({
          type: 1,
          cascadeId: edit.cascadeId,
          items: nextItems,
          media,
          resend: 'edit',
          commentOverrides: edit.comments
        });
      } else {
        throw new Error('当前会话发送控制器不可用');
      }
      return true;
    } catch (error) {
      if (reverted && edit.editor && typeof IJ === 'function' && typeof LN === 'function') {
        try {
          edit.editor.setEditorState(IJ(edit.editor, LN(nextItems)));
          edit.box?.setMediaAttachments?.(media);
        } catch {}
      }
      throw error;
    } finally {
      optimisticRevert?.dispose?.();
    }
  }
  function mountInlineEdit({element,cascadeId,stepIndex,messageItems,chatCtx,optCtx,box,editor,inputBox,homeParent,homeNext,savedSnapshot,savedMedia,comments,label,cancelLabel}){
    let inlineHost=null;
    if(inputBox&&homeParent&&typeof document.createElement==='function'){
      inlineHost=document.createElement('div');
      inlineHost.dataset.agyEditorSlot='';
      inlineHost.dataset.testid='agy-inline-edit-host';
      inlineHost.className='w-full flex flex-col gap-1.5';
      const header=document.createElement('div');
      header.dataset.testid='agy-edit-banner';
      header.className='flex items-center justify-between gap-2 px-2 py-1 rounded-lg border border-border bg-secondary/70 text-sm text-secondary-foreground select-none';
      const title=document.createElement('span');
      title.className='truncate';
      title.textContent=label;
      const cancelButton=document.createElement('button');
      cancelButton.type='button';
      cancelButton.dataset.testid='agy-edit-cancel';
      cancelButton.className='shrink-0 px-2 py-0.5 rounded-md border border-border bg-card text-foreground hover:bg-secondary transition-colors cursor-pointer';
      cancelButton.textContent=cancelLabel;
      cancelButton.addEventListener('click',event=>{event.stopPropagation();cancelEdit();});
      header.append(title,cancelButton);
      inlineHost.append(header);
      const hasOpenPopup = () => Boolean(document.querySelector?.('[role="listbox"],[role="menu"],[data-select-popup],[data-testid="agy-context-popup"],[data-testid="agy-stats-popup"]'));
      const requiresModEnter = target => {
        for (const el of [target, inputBox]) {
          for (let node = fiber(el); node; node = node.return) {
            const props = node.memoizedProps;
            if (!props || typeof props !== 'object') continue;
            if (typeof props.sendWithModEnter === 'boolean') return props.sendWithModEnter;
            if (typeof props.sendWithEnter === 'boolean') return !props.sendWithEnter;
          }
        }
        return false;
      };
      inlineHost.addEventListener('keydown',event=>{
        if(event.key==='Escape'&&!event.defaultPrevented&&!hasOpenPopup()){
          event.preventDefault();event.stopPropagation();cancelEdit();
          return;
        }
        // Issues #58 & #70: capture submit Enter while inline edit is active, respecting Antigravity's
        // sendWithModEnter preference so plain Enter still inserts newlines when mod+Enter send is enabled.
        const hasMod = Boolean(event.ctrlKey) !== Boolean(event.metaKey);
        const plainEnter = !event.ctrlKey && !event.metaKey;
        const modRequired = requiresModEnter(event.target);
        const isSubmitCombo = !event.shiftKey && !event.altKey && (hasMod || (!modRequired && plainEnter));
        if(event.key==='Enter'&&isSubmitCombo&&!event.isComposing&&event.keyCode!==229&&!hasOpenPopup()&&pendingEdit&&pendingEdit.inlineHost===inlineHost){
          const inEditor = Boolean(event.target?.closest?.('[contenteditable="true"]'));
          if(inEditor && typeof pendingEdit.sendMessage === 'function'){
            event.preventDefault();
            event.stopImmediatePropagation?.();
            event.stopPropagation();
            void submitPendingEditDirectly(pendingEdit).catch(()=>{});
          }
        }
      }, true);
      inlineHost.addEventListener('click',event=>{
        if(!pendingEdit||pendingEdit.inlineHost!==inlineHost||typeof pendingEdit.sendMessage!=='function')return;
        if(event.target?.closest?.('[data-testid="agy-edit-cancel"]'))return;
        const sendBtn=event.target?.closest?.('[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="傳送訊息"]');
        if(sendBtn&&!sendBtn.disabled){
          event.preventDefault();
          event.stopImmediatePropagation?.();
          event.stopPropagation();
          void submitPendingEditDirectly(pendingEdit).catch(()=>{});
        }
      }, true);
      element.setAttribute?.('data-agy-editing-target','');
      if(element.prepend)element.prepend(inlineHost);else element.insertBefore?.(inlineHost,element.firstChild||null);
      inlineHost.append(inputBox);
    }
    pendingEdit={cascadeId,stepIndex,messageItems:Array.isArray(messageItems)?messageItems:[],element,box,editor,inputBox,homeParent,homeNext,inlineHost,stepHandler:chatCtx.stepHandler,sendMessage:chatCtx.sendMessage,optimistic:optCtx,savedEditorState:savedSnapshot?.state,savedSnapshot,savedMedia,comments,label,cancelLabel};
    installRequestOverrides(element);notifyEdit();
    editor.focus?.();(inlineHost||box.getInputCardElement?.())?.scrollIntoView?.({behavior:'smooth',block:'nearest'});
    return pendingEdit;
  }
  function suspendEdit(){
    if(!pendingEdit)return null;
    const current=pendingEdit;pendingEdit=null;
    const editSnapshot=snapshotEditorState(current.editor);
    const editMedia=[...(current.box?.getMediaAttachments?.()||[])];
    const record={
      cascadeId:current.cascadeId,
      stepIndex:current.stepIndex,
      messageItems:current.messageItems,
      editSnapshot,
      editMedia,
      savedSnapshot:current.savedSnapshot,
      savedMedia:current.savedMedia,
      comments:current.comments,
      label:current.label,
      cancelLabel:current.cancelLabel
    };
    suspendedEdits.set(current.cascadeId,record);
    restoreComposerHome(current);
    applyEditorSnapshot(current.editor,current.savedSnapshot);
    try{current.box?.setMediaAttachments?.(current.savedMedia||[]);}catch{}
    installRequestOverrides();notifyEdit();
    return record;
  }
  function getSuspendedEdit(cascadeId){return cascadeId?suspendedEdits.get(cascadeId)||null:null;}
  function clearSuspendedEdits(cascadeId){if(cascadeId)suspendedEdits.delete(cascadeId);else suspendedEdits.clear();}
  function cancelEdit({restoreDraft=true}={}){
    if(!pendingEdit)return false;
    const current=pendingEdit;pendingEdit=null;suspendedEdits.delete(current.cascadeId);restoreComposerHome(current);installRequestOverrides();
    if(restoreDraft){
      applyEditorSnapshot(current.editor,current.savedSnapshot);
      try{current.box?.setMediaAttachments?.(current.savedMedia||[]);}catch{}
    }
    notifyEdit();return true;
  }
  async function beginEdit(element,{label='正在编辑此条消息（发送后将从此处重新生成）',cancelLabel='取消'}={}){
    const message=userMessage(element);
    const list=providers(element);
    const chatCtx=list.find(p=>p.value?.stepHandler?.revertToIndex)?.value;
    const ibCtx=list.find(p=>p.value?.inputBoxRef&&typeof p.value?.getLexicalEditor==='function')?.value;
    const optCtx=list.find(p=>typeof p.value?.applyOptimisticRevert==='function')?.value;
    const box=ibCtx?.inputBoxRef?.current||chatCtx?.inputBoxRef?.current;
    const editor=box?.lexicalRef?.current||ibCtx?.getLexicalEditor?.();
    if(!message||!chatCtx?.stepHandler?.revertToIndex||!box||!editor||typeof IJ!=='function'||typeof LN!=='function')throw new Error('当前消息不支持编辑');
    const stepIndex=HU(message.metadata);
    const view=element.closest?.('[data-testid="conversation-view"]');
    const inputBox=view?.querySelector?.('[data-testid="agent-input-box"]')||box.getInputCardElement?.()?.closest?.('[data-testid="agent-input-box"]')||null;
    const sameConvo=pendingEdit?.cascadeId===message.cascadeId;
    const priorSuspended=!sameConvo?suspendedEdits.get(message.cascadeId):null;
    suspendedEdits.delete(message.cascadeId);
    const savedSnapshot=sameConvo?pendingEdit.savedSnapshot:priorSuspended?priorSuspended.savedSnapshot:snapshotEditorState(editor);
    const savedMedia=sameConvo?pendingEdit.savedMedia:priorSuspended?priorSuspended.savedMedia:[...(box.getMediaAttachments?.()||[])];
    const homeParent=sameConvo&&pendingEdit.homeParent?pendingEdit.homeParent:inputBox?.parentElement||null;
    const homeNext=sameConvo&&pendingEdit.homeParent?pendingEdit.homeNext:inputBox?.nextSibling||null;
    if(pendingEdit){
      if(pendingEdit.cascadeId!==message.cascadeId)suspendEdit();
      else{pendingEdit.inlineHost?.remove?.();pendingEdit.element?.removeAttribute?.('data-agy-editing-target');}
    }
    editor.setEditorState(IJ(editor,LN(message.step.items||[])));
    const media=await hydrateMedia(message.step.media,chatCtx.stepHandler);
    box.setMediaAttachments?.(media);
    chatCtx.restoreReviewComments?.({cascadeId:message.cascadeId,comments:message.step});
    return mountInlineEdit({
      element,cascadeId:message.cascadeId,stepIndex,messageItems:message.step.items||[],chatCtx,optCtx,box,editor,inputBox,homeParent,homeNext,savedSnapshot,savedMedia,
      comments:{artifactComments:message.step.artifactComments||[],fileDiffComments:message.step.fileDiffComments||[],fileComments:message.step.fileComments||[]},
      label,cancelLabel
    });
  }
  function resumeEdit(element){
    if(pendingEdit||!element)return null;
    const message=userMessage(element);
    if(!message)return null;
    const suspended=suspendedEdits.get(message.cascadeId);
    if(!suspended||HU(message.metadata)!==suspended.stepIndex)return null;
    const list=providers(element);
    const chatCtx=list.find(p=>p.value?.stepHandler?.revertToIndex)?.value;
    const ibCtx=list.find(p=>p.value?.inputBoxRef&&typeof p.value?.getLexicalEditor==='function')?.value;
    const optCtx=list.find(p=>typeof p.value?.applyOptimisticRevert==='function')?.value;
    const box=ibCtx?.inputBoxRef?.current||chatCtx?.inputBoxRef?.current;
    const editor=box?.lexicalRef?.current||ibCtx?.getLexicalEditor?.();
    const view=element.closest?.('[data-testid="conversation-view"]');
    const inputBox=view?.querySelector?.('[data-testid="agent-input-box"]')||box?.getInputCardElement?.()?.closest?.('[data-testid="agent-input-box"]')||null;
    const homeParent=inputBox?.parentElement||null;
    const homeNext=inputBox?.nextSibling||null;
    if(!chatCtx?.stepHandler?.revertToIndex||!box||!editor||!inputBox||!homeParent)return null;
    suspendedEdits.delete(message.cascadeId);
    applyEditorSnapshot(editor,suspended.editSnapshot);
    try{box.setMediaAttachments?.(suspended.editMedia||[]);}catch{}
    return mountInlineEdit({
      element,cascadeId:suspended.cascadeId,stepIndex:suspended.stepIndex,messageItems:suspended.messageItems||message.step.items||[],chatCtx,optCtx,box,editor,inputBox,homeParent,homeNext,
      savedSnapshot:suspended.savedSnapshot,savedMedia:suspended.savedMedia,comments:suspended.comments,
      label:suspended.label,cancelLabel:suspended.cancelLabel
    });
  }
  globalThis.__agyNativeAdapter = { version,bundleHash,get active(){return !disposed;},get stageUpdates(){return runtimeEnabled&&stageUpdatesEnabled;},get commitDebug(){return isCommitDebugEnabled();},get pendingEdit(){return pendingEdit;},onEditChange,onCommitRequest,onCommitDebug,markCommitSignal,setCommitDebug,beginEdit,suspendEdit,resumeEdit,getSuspendedEdit,clearSuspendedEdits,cancelEdit,ensureRequestHook,fiber, providers, isBrowserPaneAvailable, openUrlInBrowserPane, service, authService, projectService, pinProjectsInSidebar, createProjectsFromDroppedEntries, loginSession, onLoginSessionChange, switchAccountLoginToAuthCode, submitAccountLoginAuthCode, cancelAccountLogin, startAccountLogin, reconnectSshWindow, wrap, store, subscribeStore, router, overview, capabilities, executionState, runningConversationIds, runningConversations, unreadCount, unreadConversations, conversationSummary, conversationDirectory, sidebarTitlePrefixes, workspaceUri, workspaceUris, subagents, openSubagent, composerCascadeId, fileTreeEntry, findComposer, readComposerDraft, replaceComposerText, restoreComposerSnapshot, composerAttachments, composerSupportsTextAttach, canAttachMention, attachFilesToComposer, attachFileToComposer, setEnabled, setContextLimit, setStageUpdates, setEfficientIO, setSidebarProjectLimit, installPage, fork, forkViaSideQuestion, forkPoint, nextBranchTitle, renameForkedConversation, userMessage, extractFinalResponseFromSteps, finalResponseText, navigateTurn, replaceText, editAndResend,
    dispose(){disposed=true;liveActivityByConv.clear();trackedSideQuestions.clear();storeListeners.clear();suspendedEdits.clear();ephemeralCascades.clear();commitParentCache.clear();commitParentInflight.clear();commitRequestListeners.clear();commitDebugListeners.clear();bufferedCommitEvents.length=0;bufferedCommitDebugs.length=0;restoreWrappedRpcTargets();cancelEdit({restoreDraft:false});editListeners.clear();if(sendService&&originalSend)sendService.sendUserCascadeMessage=originalSend;if(originalResolve)globalThis[hookNames.resolve]=originalResolve;if(originalSegmentRender&&globalThis[hookNames.segment]===stageSegmentRender)globalThis[hookNames.segment]=originalSegmentRender;if(originalSidebarItems&&hookNames.sidebarItems&&globalThis[hookNames.sidebarItems]===wrappedSidebarItems){globalThis[hookNames.sidebarItems]=originalSidebarItems;refreshSidebarList();}} };
  try { if (pageSource()) installRequestOverrides(); } catch {}
})();
