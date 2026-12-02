// 验证侧边栏生成提交信息时的原生请求、父会话提示词复用和用量统计。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  createEphemeralRequestStore,
  EPHEMERAL_RETENTION_MS,
  normalizeEphemeralRequest,
  readEphemeralRequests
} from '../lib/ephemeral-requests.mjs';
import { invalidateUsageDashboardCache, usageDashboard } from '../lib/analytics.mjs';
import { annotateCacheAnomalies, dateRange, summarizeRequests } from '../lib/dashboard.mjs';
import { preparePeerRequests, sanitizePeerRequest } from '../lib/usage-sync.mjs';
import { nativeSource, parseCommitConsoleEvent, startNativeIntegration } from '../lib/native-host.mjs';

const nativeClientSource = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');

test('commit 在关闭提示词增强时仍复用指定父会话，保留工具限制并核对实际渲染结果', async () => {
  const parentId='parent-A';
  const childId='commit-A';
  const info='<user_information>\n'+'父工作区'.repeat(500)+'\n</user_information>';
  const system='固定前缀\n'+info;
  const reads=[], starts=[], sends=[], captures=[];
  const usage={inputTokens:100,outputTokens:20};
  const rpc={
    async getCascadeTrajectory({cascadeId}){
      reads.push(cascadeId);
      if(cascadeId==='unavailable')throw new Error('父轨迹已关闭');
      const rendered=cascadeId===parentId?info:info+'!';
      return {trajectory:{metadata:{workspaceUris:['file:///a','file:///b']},generatorMetadata:[{
        metadata:{case:'chatModel',value:{usage,systemPrompt:system,promptSections:[{title:'user_information',content:rendered}]}}
      }]}};
    },
    async startCascade(req){starts.push(req);return {cascadeId:req.cascadeId};},
    async sendUserCascadeMessage(req){sends.push(req);return {};},
    async deleteCascadeTrajectory(){return {};}
  };
  const svc={
    forkConversation:async()=>({}),core:{projectManagementService:{lsClient:rpc}},
    startCascade:req=>rpc.startCascade(req),
    sendUserCascadeMessage:req=>rpc.sendUserCascadeMessage(req),
    getCascadeTrajectory:req=>rpc.getCascadeTrajectory(req)
  };
  const element={__reactFiber$f:{tag:10,memoizedProps:{value:svc}}};
  const I={PromptSectionSchema:'section',PromptSectionCustomizationConfigSchema:'prompts'};
  const context=vm.createContext({document:{querySelector:()=>element},location:{pathname:'/c/other'},I,
    Wb:(_schema,obj)=>({...obj}),setTimeout,clearTimeout});
  vm.runInContext(nativeClientSource,context);
  const adapter=context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.setCommitDebug(true);
  adapter.onCommitDebug(capture=>captures.push(capture));
  try{
    const start={cascadeId:childId,trajectoryType:23,workspaceUris:[],
      baseTrajectoryIdentifier:{identifier:{case:'cascadeId',value:parentId}}};
    await svc.startCascade(start);
    assert.deepEqual(reads,[parentId]);
    assert.deepEqual(Array.from(starts[0].workspaceUris),['file:///a','file:///b']);
    assert.deepEqual(start.workspaceUris,[]);
    assert.equal(starts[0].baseTrajectoryIdentifier,start.baseTrajectoryIdentifier);
    const planner={toolConfig:{forceDisableToolCalling:true},planModel:1532,
      plannerTypeConfig:{case:'conversational',value:{overrideCascadeIdForPrompt:parentId}},
      promptSectionCustomizationConfig:{replacePromptSections:[{title:'other'},{title:'user_information',content:'old'}]}};
    const send={cascadeId:childId,blocking:false,cascadeConfig:{plannerConfig:planner}};
    await svc.sendUserCascadeMessage(send);
    const actual=sends[0].cascadeConfig.plannerConfig;
    assert.deepEqual(Array.from(actual.promptSectionCustomizationConfig.replacePromptSections,s=>s.title),['other','user_information']);
    assert.equal(actual.promptSectionCustomizationConfig.replacePromptSections[1].content,info);
    assert.equal(planner.promptSectionCustomizationConfig.replacePromptSections[1].content,'old');
    assert.equal(actual.toolConfig,planner.toolConfig);
    assert.equal(actual.planModel,1532);
    await rpc.sendUserCascadeMessage({...send,cascadeConfig:{plannerConfig:{...planner,toolConfig:{forceDisableToolCalling:false}}}});
    assert.equal(sends[1].cascadeConfig.plannerConfig.promptSectionCustomizationConfig,planner.promptSectionCustomizationConfig);
    await rpc.deleteCascadeTrajectory({cascadeId:childId});
    assert.equal(captures[0].parentPromptComparison.userInformationEqual,false);
    assert.equal(captures[0].parentPromptComparison.systemPromptEqual,true);

    await rpc.startCascade({...start,trajectoryType:1});
    assert.deepEqual(reads,[parentId,childId]);
    await rpc.startCascade({...start,cascadeId:'another',workspaceUris:['file:///chosen'],
      baseTrajectoryIdentifier:{identifier:{case:'cascadeId',value:'unavailable'}}});
    assert.deepEqual(starts.at(-1).workspaceUris,['file:///chosen']);
    await rpc.sendUserCascadeMessage({...send,cascadeId:'another'});
    assert.equal(sends.at(-1).cascadeConfig.plannerConfig,planner);
  }finally{adapter.dispose();}
});

test('ephemeral commit store normalizes enum models, upgrades console stubs, deduplicates, and preserves distinct requestIds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ephemeral-'));
  try {
    const store = createEphemeralRequestStore(dir);
    const now = Date.now();

    // 1. Console fallback recorded first
    const consoleRes = store.record({
      kind: 'commit',
      captureSource: 'console',
      timestampMs: now - 500,
      durationMs: 18830,
      workspaceUri: 'file:///home/tz/workspace/pet_wallpaper',
      status: 'recorded'
    }, { now });
    assert.equal(consoleRes.recorded, true);
    assert.equal(consoleRes.event.kind, 'commit');
    assert.equal(consoleRes.event.role, 'commit');
    assert.equal(consoleRes.event.projectName, 'pet_wallpaper');
    assert.equal(consoleRes.event.projectPath, '/home/tz/workspace/pet_wallpaper');
    assert.equal(consoleRes.event.captureSource, 'console');

    // 2. Trajectory capture arrives for same commit window and upgrades the stub in place
    const trajRes = store.record({
      requestId: 'req-commit-001',
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 1000,
      modelEnum: 1132,
      inputTokens: 2400,
      cacheReadTokens: 600,
      outputTokens: 120,
      thinkingTokens: 30,
      responseTokens: 90,
      ttftMs: 420,
      streamingMs: 1200,
      workspaceUri: 'file:///home/tz/workspace/pet_wallpaper',
      accountEmail: 'USER@Example.com'
    }, { now });
    assert.equal(trajRes.recorded, true);
    assert.equal(trajRes.upgraded, true);
    assert.equal(trajRes.event.id, 'req-commit-001');
    assert.equal(trajRes.event.model, 'Gemini 3.5 Flash (High)');
    assert.equal(trajRes.event.cacheHitPercent, 20);
    assert.equal(trajRes.event.captureSource, 'trajectory');
    assert.equal(trajRes.event.accountEmail, 'user@example.com');
    assert.equal(trajRes.event.status, 'success');
    assert.equal(store.list({ now }).length, 1);

    // 3. Subsequent duplicate console fallback does not create a second entry
    const dupConsole = store.record({
      kind: 'commit',
      captureSource: 'console',
      timestampMs: now - 200,
      workspaceUri: 'file:///home/tz/workspace/pet_wallpaper',
      status: 'recorded'
    }, { now });
    assert.equal(dupConsole.deduplicated, true);
    assert.equal(store.list({ now }).length, 1);

    // 4. Distinct requestId within the same cascade (e.g., retry/multi-step) is preserved separately
    const secondGen = store.record({
      requestId: 'req-commit-002',
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 100,
      model: 'Gemini 3.5 Flash (High)',
      inputTokens: 1000,
      outputTokens: 80
    }, { now });
    assert.equal(secondGen.recorded, true);
    assert.equal(secondGen.upgraded, false);
    assert.equal(store.list({ now }).length, 2);

    // 5. Persisted file reloads cleanly and drops expired/invalid items
    const reloaded = readEphemeralRequests(dir, { now });
    assert.equal(reloaded.length, 2);
    assert.equal(normalizeEphemeralRequest({ kind: 'unknown', timestampMs: now }, { now }), null);
    assert.equal(normalizeEphemeralRequest({ kind: 'commit', timestampMs: now + 999999999 }, { now }), null);
    const expired = store.record({
      kind: 'commit',
      timestampMs: now - EPHEMERAL_RETENTION_MS - 1000
    }, { now });
    assert.equal(expired.recorded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native-client captures ephemeral commit cascade before cancel, preserves parent prompt config for cache parity, and restores on dispose', async () => {
  const order = [];
  const sentPayloads = [];
  const captured = [];

  const svc = {
    forkConversation: async () => ({}),
    startCascade: async req => {
      order.push(`start:${req.cascadeId}`);
      return { cascadeId: req.cascadeId };
    },
    sendUserCascadeMessage: async payload => {
      order.push(`send:${payload.cascadeId}`);
      sentPayloads.push(payload);
      return { ok: true };
    },
    getCascadeTrajectory: async ({ cascadeId }) => {
      order.push(`get:${cascadeId}`);
      return {
        trajectory: {
          metadata: {
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/tz/workspace/pet_wallpaper' }]
          },
          steps: [
            {
              metadata: { createdAt: { seconds: Math.floor(Date.now() / 1000), nanos: 0 } },
              step: { case: 'plannerResponse', value: { response: '优化: 自动提交信息' } }
            }
          ],
          generatorMetadata: [
            {
              stepIndices: [0],
              chatModel: {
                model: 1132,
                usage: {
                  inputTokens: 3200,
                  cacheReadTokens: 800,
                  outputTokens: 145,
                  thinkingTokens: 40,
                  responseTokens: 105
                },
                timeToFirstToken: { seconds: 0, nanos: 510000000 },
                streamingDuration: { seconds: 1, nanos: 450000000 },
                responseHeader: [{ key: 'request_id', value: 'req-commit-live-1' }]
              }
            }
          ]
        }
      };
    },
    cancelCascadeInvocation: async req => {
      order.push(`cancel:${req.cascadeId}`);
      return { ok: true };
    }
  };

  const state = {
    userStatus: {
      email: 'dev@example.com',
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 3.5 Flash (High)', modelId: 'gemini-3.5-flash', modelOrAlias: { value: 1132 } }
        ]
      }
    },
    trajectorySummaries: {
      summaries: {
        'visible-chat-1': { summary: 'Normal Chat' }
      }
    }
  };
  const store = { getState: () => state, dispatch: () => {} };
  const element = { '__reactFiber$f': { tag: 10, memoizedProps: { value: Object.assign(svc, { store }) } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionCustomizationConfigSchema: 'Prompts',
    PromptSectionSchema: 'Section',
    CheckpointConfigSchema: 'Checkpoint'
  };
  const Wb = (_schema, obj) => ({ ...obj });
  const tc = (_schema, obj) => ({ ...(obj || {}) });
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/visible-chat-1' },
    I, Wb, tc,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.setStageUpdates(true);
  const unsub = adapter.onCommitRequest(ev => captured.push(ev));

  // Normal visible conversation still gets stageUpdates injected and is NOT captured as commit
  await svc.sendUserCascadeMessage({
    cascadeId: 'visible-chat-1',
    items: [{ text: 'Please generate a commit message for my git diff' }],
    cascadeConfig: {}
  });
  await svc.cancelCascadeInvocation({ cascadeId: 'visible-chat-1' });
  assert.equal(captured.length, 0);
  assert.ok(sentPayloads[0].cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections?.length > 0);

  // Ephemeral commit cascade is captured BEFORE cancel and preserves parent System Prompt config overrides for cache parity
  await svc.startCascade({ cascadeId: 'ephemeral-commit-045fffea', trajectoryType: 23 });
  await svc.sendUserCascadeMessage({
    cascadeId: 'ephemeral-commit-045fffea',
    blocking: false,
    items: [{ text: 'Generate a concise git commit message for the following staged changes diff' }],
    cascadeConfig: { plannerConfig: { planModel: 1132 } }
  });
  await svc.cancelCascadeInvocation({ cascadeId: 'ephemeral-commit-045fffea' });

  assert.ok(sentPayloads[1].cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections?.length > 0);
  const getIdx = order.indexOf('get:ephemeral-commit-045fffea');
  const cancelIdx = order.indexOf('cancel:ephemeral-commit-045fffea');
  assert.ok(getIdx >= 0 && cancelIdx > getIdx, 'getCascadeTrajectory must run before cancelCascadeInvocation');

  assert.equal(captured.length, 1);
  assert.equal(captured[0].id, 'req-commit-live-1');
  assert.equal(captured[0].kind, 'commit');
  assert.equal(captured[0].model, 'Gemini 3.5 Flash (High)');
  assert.equal(captured[0].inputTokens, 3200);
  assert.equal(captured[0].cacheReadTokens, 800);
  assert.equal(captured[0].outputTokens, 145);
  assert.equal(captured[0].ttftMs, 510);
  assert.equal(captured[0].streamingMs, 1450);
  assert.equal(captured[0].captureSource, 'trajectory');

  // markCommitSignal('done') right after cancel recognizes it was already captured
  const doneRes = await adapter.markCommitSignal('done', { atMs: Date.now() });
  assert.equal(doneRes.alreadyCaptured, true);
  assert.equal(doneRes.events.length, 0);

  unsub();
  const origStart = svc.startCascade;
  adapter.dispose();
  assert.notEqual(svc.startCascade, origStart);
});

test('native-client markCommitSignal captures before cancel arrives and hooks secondary lsClient targets', async () => {
  const captured = [];
  const lsSent = [];
  const lsClient = {
    sendUserCascadeMessage: async payload => {
      lsSent.push(payload);
      return { ok: true };
    },
    getCascadeTrajectory: async () => ({
      trajectory: {
        generatorMetadata: [{
          chatModel: {
            modelName: 'Gemini 3.5 Flash (Lite)',
            usage: { input_tokens: 900, output_tokens: 42 },
            request_id: 'req-lsclient-1'
          }
        }]
      }
    }),
    cancelCascadeInvocation: async () => ({ ok: true })
  };
  const svc = {
    forkConversation: async () => ({}),
    sendUserCascadeMessage: async () => ({ ok: true })
  };
  const core = { projectManagementService: { lsClient } };
  const element = { '__reactFiber$f': { tag: 10, memoizedProps: { value: Object.assign(svc, { core }) } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionCustomizationConfigSchema: 'Prompts',
    PromptSectionSchema: 'Section',
    CheckpointConfigSchema: 'Checkpoint'
  };
  const Wb = (_schema, obj) => ({ ...obj });
  const tc = (_schema, obj) => ({ ...(obj || {}) });
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/main-chat' },
    I, Wb, tc,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.setStageUpdates(true);
  adapter.onCommitRequest(ev => captured.push(ev));

  await adapter.markCommitSignal('start', { atMs: Date.now() });
  await lsClient.sendUserCascadeMessage({ cascadeId: 'ls-ephemeral-1', blocking: false, items: [{ text: 'Write commit message for diff' }], cascadeConfig: { plannerConfig: { planModel: 1532 } } });
  assert.ok(lsSent[0].cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections?.length > 0, 'lsClient commit send must preserve parent prompt sections for cache hit parity');
  assert.equal(lsSent[0].cascadeConfig?.plannerConfig?.noToolExplanation, false);
  const doneRes = await adapter.markCommitSignal('done', { atMs: Date.now() });
  assert.equal(doneRes.captured, true);
  assert.equal(doneRes.alreadyCaptured, false);
  assert.equal(doneRes.events.length, 1);
  assert.equal(doneRes.events[0].model, 'Gemini 3.5 Flash (Lite)');
  assert.equal(doneRes.events[0].inputTokens, 900);
  assert.equal(doneRes.events[0].outputTokens, 42);

  // Subsequent cancel must not duplicate the event
  await lsClient.cancelCascadeInvocation({ cascadeId: 'ls-ephemeral-1' });
  assert.equal(captured.length, 1);

  adapter.dispose();
});

test('native-client filters inherited parent generations on forked commit cascades and unwraps Protobuf-ES v2 metadata oneof with BigInt usage', async () => {
  const captured = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const oldSec = nowSec - 2000;

  const svc = {
    forkConversation: async () => ({}),
    startCascade: async req => ({ cascadeId: req.cascadeId }),
    sendUserCascadeMessage: async () => ({ ok: true }),
    getCascadeTrajectory: async () => ({
      trajectory: {
        metadata: {
          workspaces: [{ workspaceFolderAbsoluteUri: 'file:///home/tz/.gemini/antigravity/scratch/agy-powertools' }]
        },
        steps: [
          {
            metadata: { createdAt: { seconds: BigInt(oldSec), nanos: 0 } },
            step: { case: 'userInput', value: { items: [{ text: 'old user message' }] } }
          },
          {
            metadata: { createdAt: { seconds: BigInt(oldSec + 5), nanos: 0 } },
            step: { case: 'errorMessage', value: { error: { message: 'stream reading error: stream idle timeout (10m0s): context deadline exceeded' } } }
          },
          {
            metadata: { createdAt: { seconds: BigInt(nowSec), nanos: 100000000 } },
            step: { case: 'userInput', value: { items: [{ text: 'Generate a git commit message for staged diff' }] } }
          },
          {
            metadata: { createdAt: { seconds: BigInt(nowSec + 1), nanos: 200000000 } },
            step: { case: 'plannerResponse', value: { response: '新增: 支持捕获侧边栏提交信息自动生成请求' } }
          }
        ],
        generatorMetadata: [
          {
            stepIndices: [1],
            error: 'stream reading error: stream idle timeout (10m0s): context deadline exceeded',
            metadata: {
              case: 'chatModel',
              value: {
                model: 1532,
                usage: { inputTokens: 5734n, outputTokens: 1482n }
              }
            }
          },
          {
            stepIndices: [3],
            metadata: {
              case: 'chatModel',
              value: {
                model: 1132,
                usage: {
                  inputTokens: 4120n,
                  cacheReadTokens: 1880n,
                  outputTokens: 96n,
                  thinkingOutputTokens: 24n,
                  responseOutputTokens: 72n
                },
                timeToFirstToken: { seconds: 0n, nanos: 620000000 },
                streamingDuration: { seconds: 1n, nanos: 380000000 },
                customMetadata: { request_id: 'req-forked-commit-real' }
              }
            }
          }
        ]
      }
    }),
    cancelCascadeInvocation: async () => ({ ok: true })
  };

  const state = {
    userStatus: {
      email: 'dev@example.com',
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 3.5 Flash (High)', modelId: 'gemini-3.5-flash', modelOrAlias: { value: 1132 } }
        ]
      }
    },
    trajectorySummaries: { summaries: { 'parent-conv': { summary: 'Parent' } } }
  };
  const store = { getState: () => state, dispatch: () => {} };
  const element = { '__reactFiber$f': { tag: 10, memoizedProps: { value: Object.assign(svc, { store }) } } };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/parent-conv' },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.onCommitRequest(ev => captured.push(ev));

  await svc.startCascade({ cascadeId: 'forked-commit-00bd5659', baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'parent-conv' } } });
  await svc.sendUserCascadeMessage({
    cascadeId: 'forked-commit-00bd5659',
    blocking: false,
    items: [{ text: 'Generate a git commit message for staged diff' }]
  });
  await svc.cancelCascadeInvocation({ cascadeId: 'forked-commit-00bd5659' });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].id, 'req-forked-commit-real');
  assert.equal(captured[0].model, 'Gemini 3.5 Flash (High)');
  assert.equal(captured[0].modelEnum, 1132);
  assert.equal(captured[0].inputTokens, 4120);
  assert.equal(captured[0].cacheReadTokens, 1880);
  assert.equal(captured[0].outputTokens, 96);
  assert.equal(captured[0].thinkingTokens, 24);
  assert.equal(captured[0].responseTokens, 72);
  assert.equal(captured[0].ttftMs, 620);
  assert.equal(captured[0].streamingMs, 1380);
  assert.equal(captured[0].error, '');
  assert.equal(captured[0].status, 'success');
  assert.ok(captured[0].timestampMs >= (nowSec - 2) * 1000, 'timestamp must reflect the new commit step, not inherited parent history');

  adapter.dispose();
});

test('parseCommitConsoleEvent identifies commit lifecycle logs and ignores unrelated messages', () => {
  const start = parseCommitConsoleEvent({ type: 'log', args: [{ type: 'string', value: '[Commit message] Generating commit message...' }], timestamp: 1796194330.7 });
  assert.equal(start?.phase, 'start');
  assert.equal(start?.atMs, 1796194330700);

  const done = parseCommitConsoleEvent({ type: 'log', args: [{ type: 'string', value: '[Commit message] Done' }], timestamp: 1796194349.539 });
  assert.equal(done?.phase, 'done');
  assert.equal(done?.atMs, 1796194349539);

  const err = parseCommitConsoleEvent({ type: 'error', args: [{ type: 'string', value: '[Commit message] Failed: 503 unavailable' }] });
  assert.equal(err?.phase, 'error');
  assert.match(err?.errorText || '', /503 unavailable/);

  assert.equal(parseCommitConsoleEvent({ type: 'log', args: [{ type: 'string', value: '[Other] Done' }] }), null);
});

test('analytics, dashboard, and usage-sync integrate commit requests with speed and cache-anomaly isolation', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-commit-analytics-'));
  try {
    const appDataDir = join(root, 'antigravity');
    const pluginDataDir = join(appDataDir, 'plugin_data', 'agy-powertools');
    mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
    const now = Date.now();
    const store = createEphemeralRequestStore(pluginDataDir);
    store.record({
      requestId: 'req-commit-dash-1',
      cascadeId: 'commit-cascade-1',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 5000,
      model: 'Gemini 3.5 Flash (High)',
      inputTokens: 5000,
      cacheReadTokens: 0,
      outputTokens: 100,
      ttftMs: 500,
      streamingMs: 2000,
      workspaceUri: 'file:///home/tz/workspace/demo'
    }, { now });

    invalidateUsageDashboardCache();
    const dash = usageDashboard(appDataDir, { force: true, includeCli: false });
    assert.equal(dash.requests.length, 1);
    assert.equal(dash.requests[0].kind, 'commit');
    assert.equal(dash.requests[0].role, 'commit');
    assert.equal(dash.requests[0].projectName, 'demo');

    // Speed isolation: commit request contributes to totals/tokens/cost, NOT avgTps/peakTps/avgTtft
    const chatReq = {
      id: 'chat-1',
      conversationId: 'conv-1',
      timestampMs: now - 10000,
      model: 'Gemini 3.5 Flash (High)',
      role: 'planner',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 300,
      ttftMs: 1000,
      streamingMs: 3000,
      durationMs: 4000,
      tpsDurationMs: 3000,
      tps: 100,
      wholeTps: 75,
      tpsMode: 'stream',
      status: 'success',
      costUsd: 0.05,
      retryErrors: []
    };
    const commitReq = { ...dash.requests[0], conversationId: 'conv-1', costUsd: 0.01 };
    const summary = summarizeRequests([chatReq, commitReq], dateRange('today', now));
    assert.equal(summary.requests.length, 2);
    assert.equal(summary.tokens, 15400);
    assert.equal(Number(summary.cost.toFixed(2)), 0.06);
    assert.equal(summary.models[0].avgTps, 100);
    assert.equal(summary.models[0].avgTtftMs, 1000);
    assert.equal(summary.avgTtftMs, 1000);

    // Cache anomaly isolation: commit request with 0 cache read does not trigger cache-drop anomaly even on same conversationId
    const anomalies = annotateCacheAnomalies([chatReq, commitReq]);
    assert.equal(anomalies.size, 0);

    // Usage sync preserves kind: 'commit' and captureSource while respecting privacyMode
    const prepared = preparePeerRequests([commitReq], {
      deviceId: 'dev-1',
      deviceName: 'Workstation',
      fallbackEmail: 'dev@example.com',
      privacyMode: true,
      now
    });
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].kind, 'commit');
    assert.equal(prepared[0].captureSource, 'trajectory');
    assert.equal(prepared[0].projectName, '');
    assert.equal(prepared[0].projectPath, '');
    const sanitized = sanitizePeerRequest(prepared[0], { deviceId: 'dev-1', deviceName: 'Workstation', now });
    assert.equal(sanitized.kind, 'commit');
    assert.equal(sanitized.captureSource, 'trajectory');
  } finally {
    invalidateUsageDashboardCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('native-host records usage.recordEphemeral, handles CDP console commit fallback, and serves commit requests in dashboard', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-commit-'));
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-host-appdata-'));
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54998');
  const origin = 'https://127.0.0.1:54998';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let receive;
  let reqSeq = 0;
  const replies = new Map();
  let markCommitResponse = { ok: true, captured: false, alreadyCaptured: false, workspaceUri: 'file:///home/tz/workspace/pet_wallpaper', accountEmail: 'dev@example.com' };

  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    settings: { get: () => ({ enabled: true, includeCliUsage: false, multiAccount: false, pricingMode: 'standard', syncEnabled: false }) },
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } }
          });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.includes('markCommitSignal')) {
          return { result: { value: markCommitResponse } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          vm.runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });

  t.after(async () => {
    await host();
    invalidateUsageDashboardCache();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appDataDir, { recursive: true, force: true });
  });

  await host.ready;

  const rpc = async (method, payload = {}) => {
    const id = ++reqSeq;
    await receive({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...payload, id, method }) }
    });
    return replies.get(id);
  };

  // 1. Direct RPC recording from renderer
  const now = Date.now();
  const rec = await rpc('usage.recordEphemeral', {
    accountKey: 'dev@example.com',
    event: {
      requestId: 'req-commit-rpc-1',
      cascadeId: 'cascade-commit-1',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 30000,
      model: 'Gemini 3.5 Flash (High)',
      inputTokens: 1500,
      outputTokens: 90,
      ttftMs: 300,
      streamingMs: 900,
      workspaceUri: pathToFileURL('/home/tz/workspace/pet_wallpaper').href
    }
  });
  assert.equal(rec.ok, true);
  assert.equal(rec.recorded, true);

  // 2. Console-only fallback via CDP Runtime.consoleAPICalled (different timestamp window)
  await receive({
    method: 'Runtime.consoleAPICalled',
    params: {
      executionContextId: 1,
      type: 'log',
      timestamp: (now - 3000) / 1000,
      args: [{ type: 'string', value: '[Commit message] Generating commit message' }]
    }
  });
  await receive({
    method: 'Runtime.consoleAPICalled',
    params: {
      executionContextId: 1,
      type: 'log',
      timestamp: (now - 1000) / 1000,
      args: [{ type: 'string', value: '[Commit message] Done' }]
    }
  });
  // Allow async console handler to flush
  await new Promise(resolve => setTimeout(resolve, 30));

  const dash = await rpc('dashboard', { force: true, accountKey: 'dev@example.com' });
  const commitReqs = (dash.requests || []).filter(r => r.kind === 'commit');
  assert.equal(commitReqs.length, 2);
  const traj = commitReqs.find(r => r.id === 'req-commit-rpc-1');
  const con = commitReqs.find(r => r.captureSource === 'console');
  assert.ok(traj);
  assert.equal(traj.inputTokens, 1500);
  assert.equal(traj.outputTokens, 90);
  assert.ok(con);
  assert.equal(con.durationMs, 2000);
  assert.equal(con.projectName, 'pet_wallpaper');
  assert.equal(con.status, 'recorded');

  // 3. usage.recordCommitDebug ignores writes unless explicit opt-in is passed
  const debugDenied = await rpc('usage.recordCommitDebug', { capture: { cascadeId: 'c1', payload: 'secret' } });
  assert.equal(debugDenied.ok, true);
  assert.equal(debugDenied.saved, false);
  const debugAllowed = await rpc('usage.recordCommitDebug', { explicit: true, capture: { cascadeId: 'c1' } });
  assert.equal(debugAllowed.ok, true);
  assert.equal(debugAllowed.saved, true);
});

test('commit 原文调试默认关闭，仅输出轻量相等标记与用量', async () => {
  const parentId = 'parent-default-off';
  const childId = 'commit-default-off';
  const info = '<user_information>\nworkspace\n</user_information>';
  const system = 'prefix\n' + info;
  const events = [];
  const debugCaptures = [];
  const rpc = {
    async getCascadeTrajectory({ cascadeId }) {
      if (cascadeId === parentId) {
        return {
          trajectory: {
            metadata: { workspaceUris: ['file:///d:/proj'] },
            generatorMetadata: [{
              metadata: {
                case: 'chatModel',
                value: {
                  model: 1527,
                  usage: { inputTokens: 100, outputTokens: 10 },
                  systemPrompt: system,
                  promptSections: [{ title: 'user_information', content: info }]
                }
              }
            }]
          }
        };
      }
      return {
        trajectory: {
          steps: [
            { metadata: { createdAt: { seconds: Math.floor(Date.now() / 1000), nanos: 0 } }, step: { case: 'userInput', value: { items: [{ text: 'Generate a commit message' }] } } },
            { metadata: { createdAt: { seconds: Math.floor(Date.now() / 1000), nanos: 100000000 } }, step: { case: 'plannerResponse', value: { response: 'fix: test' } } }
          ],
          generatorMetadata: [{
            stepIndices: [1],
            metadata: {
              case: 'chatModel',
              value: {
                model: 1527,
                usage: { inputTokens: 50, cacheReadTokens: 200, outputTokens: 12 },
                systemPrompt: system,
                promptSections: [{ title: 'user_information', content: info }]
              }
            }
          }]
        }
      };
    },
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage() { return {}; },
    async deleteCascadeTrajectory() { return {}; }
  };
  const svc = {
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req),
    getCascadeTrajectory: req => rpc.getCascadeTrajectory(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts'
  };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/other' },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.onCommitRequest(ev => events.push(ev));
  adapter.onCommitDebug(cap => debugCaptures.push(cap));
  try {
    await svc.startCascade({
      cascadeId: childId,
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: childId,
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          planModel: 1527,
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    await rpc.deleteCascadeTrajectory({ cascadeId: childId });
    assert.equal(debugCaptures.length, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].userInformationEqual, true);
    assert.equal(events[0].systemPromptEqual, true);
    assert.equal(events[0].modelEqual, true);
  } finally {
    adapter.dispose();
  }
});

test('commit 复用父 generation 的实际插件提示段并排除 checkpointConfig', async () => {
  const info = '<user_information>\nworkspace\n</user_information>';
  const parentStageText = 'PARENT_STAGE_RULE_V1';
  const parentIoText = 'PARENT_IO_RULE_V1';
  let parentSections = [
    { title: 'user_information', content: info },
    { title: 'powertools_efficient_io', content: parentIoText },
    { title: 'powertools_stage_updates', content: parentStageText }
  ];
  const sent = [];
  const rpc = {
    async getCascadeTrajectory() {
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///d:/proj'] },
          generatorMetadata: [{
            metadata: {
              case: 'chatModel',
              value: { usage: { inputTokens: 10 }, systemPrompt: 'sys', promptSections: parentSections }
            }
          }]
        }
      };
    },
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage(req) { sent.push(req); return {}; },
    async deleteCascadeTrajectory() { return {}; }
  };
  const svc = {
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req),
    getCascadeTrajectory: req => rpc.getCascadeTrajectory(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts',
    CheckpointConfigSchema: 'Checkpoint'
  };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/p1' },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  try {
    // Case 1: Parent had efficientIO + stageUpdates; user disables both and sets contextLimit before commit
    adapter.setStageUpdates(false);
    adapter.setEfficientIO(false);
    adapter.setContextLimit(256000);
    await svc.startCascade({
      cascadeId: 'c-on-to-off',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'p1' } }
    });
    await rpc.sendUserCascadeMessage({
      cascadeId: 'c-on-to-off',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          planModel: 1527,
          noToolExplanation: true,
          noToolSummary: true,
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: 'p1' } }
        }
      }
    });
    const p1 = sent[0].cascadeConfig.plannerConfig;
    assert.deepEqual(
      Array.from(p1.promptSectionCustomizationConfig.appendPromptSections, s => [s.title, s.content]),
      [['powertools_efficient_io', parentIoText], ['powertools_stage_updates', parentStageText]]
    );
    assert.equal(p1.noToolExplanation, false);
    assert.equal(p1.noToolSummary, false);
    assert.equal(sent[0].cascadeConfig.checkpointConfig, undefined);

    // Case 2: Parent had NO plugin sections; user turns ON stageUpdates + efficientIO + contextLimit before commit
    parentSections = [{ title: 'user_information', content: info }];
    adapter.setStageUpdates(true);
    adapter.setEfficientIO(true);
    adapter.setContextLimit(500000);
    await svc.startCascade({
      cascadeId: 'c-off-to-on',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'p2' } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-off-to-on',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          planModel: 1527,
          noToolExplanation: true,
          noToolSummary: true,
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: 'p2' } }
        }
      }
    });
    const p2 = sent[1].cascadeConfig.plannerConfig;
    assert.deepEqual(Array.from(p2.promptSectionCustomizationConfig.appendPromptSections), []);
    assert.equal(p2.noToolExplanation, true);
    assert.equal(p2.noToolSummary, true);
    assert.equal(sent[1].cascadeConfig.checkpointConfig, undefined);
  } finally {
    adapter.dispose();
  }
});

test('readCommitParent 优先利用 Redux 工作区与增量 generatorMetadataOffset，并跳过无效 generation', async () => {
  const parentId = 'p-meta';
  const info1 = '<user_information>\nstep1\n</user_information>';
  const info2 = '<user_information>\nstep2\n</user_information>';
  const metaCalls = [];
  const fullCalls = [];
  const starts = [];
  const sends = [];
  let genList = [
    { metadata: { case: 'chatModel', value: { systemPrompt: 's1', promptSections: [{ title: 'user_information', content: info1 }] } } },
    { metadata: { case: 'chatModel', value: { usage: { inputTokens: 1 } } } } // trailing generation without promptSections
  ];
  const state = {
    trajectorySummaries: {
      summaries: {
        [parentId]: {
          stepCount: 4,
          lastModifiedTime: { seconds: 1000, nanos: 0 },
          trajectoryMetadata: { workspaceUris: ['file:///d%3A/Project/demo'] }
        }
      }
    }
  };
  const rpc = {
    async getCascadeTrajectoryGeneratorMetadata(req) {
      metaCalls.push(req);
      return { generatorMetadata: genList.slice(req.generatorMetadataOffset || 0) };
    },
    async getCascadeTrajectory(req) {
      fullCalls.push(req);
      return { trajectory: {} };
    },
    async startCascade(req) { starts.push(req); return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage(req) { sends.push(req); return {}; }
  };
  const svc = {
    store: { getState: () => state, dispatch: () => {} },
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts'
  };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: `/c/${parentId}` },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  try {
    // 1. First commit: startCascade fills workspaceUris synchronously from Redux, reads offset 0, skips trailing gen without promptSections
    await svc.startCascade({
      cascadeId: 'c-1',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-1',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    assert.deepEqual(Array.from(starts[0].workspaceUris), ['file:///d%3A/Project/demo']);
    assert.equal(fullCalls.length, 0);
    assert.equal(metaCalls.length, 1);
    assert.equal(metaCalls[0].generatorMetadataOffset, 0);
    assert.equal(metaCalls[0].includeMessages, false);
    assert.equal(sends[0].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info1);

    // 2. Second commit with unchanged summaryStamp + normalized URI match (`d:/` vs `d%3A/`): zero RPCs!
    await svc.startCascade({
      cascadeId: 'c-2',
      trajectoryType: 23,
      workspaceUris: ['file:///D:/Project/demo'],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-2',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    assert.equal(metaCalls.length, 1);
    assert.equal(sends[1].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info1);

    // 3. Parent advances to stepCount 6 -> incremental read at generatorMetadataOffset 2
    state.trajectorySummaries.summaries[parentId].stepCount = 6;
    state.trajectorySummaries.summaries[parentId].lastModifiedTime = { seconds: 1010, nanos: 0 };
    genList.push({ metadata: { case: 'chatModel', value: { systemPrompt: 's2', promptSections: [{ title: 'user_information', content: info2 }] } } });
    await svc.startCascade({
      cascadeId: 'c-3',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-3',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    assert.equal(metaCalls.length, 2);
    assert.equal(metaCalls[1].generatorMetadataOffset, 2);
    assert.equal(sends[2].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info2);

    // 4. Fallback to getCascadeTrajectory when getCascadeTrajectoryGeneratorMetadata yields no promptSections
    const fallbackParent = 'p-fallback';
    let fallbackFullCalled = 0;
    rpc.getCascadeTrajectoryGeneratorMetadata = async () => ({ generatorMetadata: [{ metadata: { case: 'chatModel', value: { usage: { inputTokens: 10 } } } }] });
    rpc.getCascadeTrajectory = async ({ cascadeId }) => {
      fallbackFullCalled++;
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///d:/fallback'] },
          generatorMetadata: [{ metadata: { case: 'chatModel', value: { systemPrompt: 's-fb', promptSections: [{ title: 'user_information', content: info2 }] } } }]
        }
      };
    };
    await svc.startCascade({
      cascadeId: 'c-fb',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: fallbackParent } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-fb',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: fallbackParent } }
        }
      }
    });
    assert.equal(fallbackFullCalled, 1);
    assert.equal(sends[3].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info2);
  } finally {
    adapter.dispose();
  }
});

test('控制台 done 先到产出全零 rpc 占位时，delete 时补采并升级为 trajectory 用量', async () => {
  let hasGen = false;
  const captured = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const rpc = {
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage() { return {}; },
    async getCascadeTrajectory() {
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///d:/proj'] },
          steps: [
            { metadata: { createdAt: { seconds: nowSec, nanos: 0 } }, step: { case: 'userInput', value: { items: [{ text: 'Generate commit message' }] } } }
          ],
          generatorMetadata: hasGen ? [{
            stepIndices: [0],
            metadata: {
              case: 'chatModel',
              value: {
                model: 1527,
                usage: { inputTokens: 1200, cacheReadTokens: 8800, outputTokens: 45 },
                customMetadata: { request_id: 'req-upgraded-after-stub' }
              }
            }
          }] : []
        }
      };
    },
    async deleteCascadeTrajectory() { return {}; }
  };
  const svc = {
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req),
    getCascadeTrajectory: req => rpc.getCascadeTrajectory(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/main' },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.onCommitRequest(ev => captured.push(ev));
  const dir = mkdtempSync(join(tmpdir(), 'agy-stub-upgrade-'));
  try {
    const store = createEphemeralRequestStore(dir);
    await adapter.markCommitSignal('start', { atMs: Date.now(), correlationId: 'corr-stub-1' });
    await rpc.startCascade({ cascadeId: 'c-stub', trajectoryType: 23 });
    await rpc.sendUserCascadeMessage({ cascadeId: 'c-stub', blocking: false, items: [{ text: 'Generate a commit message' }] });

    // Early done before generatorMetadata lands -> emits rpc stub
    const doneRes = await adapter.markCommitSignal('done', { atMs: Date.now(), correlationId: 'corr-stub-1' });
    assert.equal(doneRes.captured, true);
    assert.equal(doneRes.events[0].captureSource, 'rpc');
    assert.equal(doneRes.events[0].inputTokens, 0);
    store.record(doneRes.events[0]);

    // Later teardown sees generatorMetadata -> re-reads & upgrades
    hasGen = true;
    await rpc.deleteCascadeTrajectory({ cascadeId: 'c-stub' });
    assert.equal(captured.length, 2);
    assert.equal(captured[1].captureSource, 'trajectory');
    assert.equal(captured[1].cacheReadTokens, 8800);
    const upg = store.record(captured[1]);
    assert.equal(upg.upgraded, true);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].cacheReadTokens, 8800);
    assert.equal(store.list()[0].captureSource, 'trajectory');
  } finally {
    adapter.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('控制台 15 秒窗口不污染非 commit 并发请求配置与统计', async () => {
  const sent = [];
  const captured = [];
  const rpc = {
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage(req) { sent.push(req); return {}; },
    async getCascadeTrajectory() {
      return {
        trajectory: {
          generatorMetadata: [{ chatModel: { model: 1527, usage: { inputTokens: 500, outputTokens: 20 } } }]
        }
      };
    },
    async cancelCascadeInvocation() { return {}; }
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: Object.assign({ forkConversation: async () => ({}) }, rpc) } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts',
    CheckpointConfigSchema: 'Checkpoint'
  };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/main' },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.setStageUpdates(true);
  adapter.onCommitRequest(ev => captured.push(ev));
  try {
    await adapter.markCommitSignal('start', { atMs: Date.now() });
    await rpc.startCascade({ cascadeId: 'other-t1', trajectoryType: 1 });
    await rpc.sendUserCascadeMessage({
      cascadeId: 'other-t1',
      blocking: false,
      items: [{ text: 'Summarize repository structure' }],
      cascadeConfig: { plannerConfig: { planModel: 1527 } }
    });
    assert.equal(sent[0].cascadeConfig.plannerConfig.promptSectionCustomizationConfig, undefined);
    const doneRes = await adapter.markCommitSignal('done', { atMs: Date.now() });
    assert.equal(doneRes.captured, false);
    await rpc.cancelCascadeInvocation({ cascadeId: 'other-t1' });
    assert.equal(captured.length, 0);
  } finally {
    adapter.dispose();
  }
});

test('控制台事件去重区分两次独立控制台事件并正确合并长耗时同源事件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-console-dedup-'));
  try {
    const store = createEphemeralRequestStore(dir);
    const now = Date.now();
    const ws = 'file:///d:/Project/demo';

    // 1. Two independent console-only events 7 seconds apart in same workspace must NOT merge
    store.record({
      kind: 'commit',
      captureSource: 'console',
      timestampMs: now - 10_000,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    store.record({
      kind: 'commit',
      captureSource: 'console',
      timestampMs: now - 3_000,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    assert.equal(store.list({ now }).length, 2);

    // 2. Single 26s request: trajectory uses start time, console uses end time -> must merge into 1 record
    const t0 = now - 60_000;
    const t1 = t0 + 26_000;
    store.record({
      requestId: 'req-long-26s',
      cascadeId: 'c-long-26s',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: t0,
      ttftMs: 25_000,
      streamingMs: 1_000,
      model: 'Gemini 4 Hydrogen (Low)',
      inputTokens: 1500,
      cacheReadTokens: 9000,
      outputTokens: 60,
      workspaceUri: ws
    }, { now });
    const dupLong = store.record({
      kind: 'commit',
      captureSource: 'console',
      timestampMs: t1,
      startedAtMs: t0,
      durationMs: 26_000,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    assert.equal(dupLong.deduplicated, true);
    assert.equal(store.list({ now }).length, 3);

    // 3. Consecutive requests [t0, t0+26s] and [t0+30s, t0+35s] must NOT merge
    store.record({
      requestId: 'req-next-30s',
      cascadeId: 'c-next-30s',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: t0 + 30_000,
      ttftMs: 4_000,
      streamingMs: 1_000,
      model: 'Gemini 4 Hydrogen (Low)',
      inputTokens: 1200,
      cacheReadTokens: 8000,
      outputTokens: 50,
      workspaceUri: ws
    }, { now });
    assert.equal(store.list({ now }).length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('teardown 优先走增量 generatorMetadataOffset 避免全量拉取，且 SSH 窗口跳过统计抓取但保留缓存修复', async () => {
  const parentId = 'p-teardown';
  const childId = 'c-teardown';
  const info = '<user_information>\nworkspace-td\n</user_information>';
  const sys = 'prefix\n' + info;
  const metaCalls = [];
  const fullCalls = [];
  const sent = [];
  const captured = [];
  const state = {
    userStatus: {
      email: 'dev@example.com',
      cascadeModelConfigData: {
        clientModelConfigs: [{ label: 'Gemini 4 Hydrogen (XHigh)', modelOrAlias: { value: 1527 } }]
      }
    },
    trajectorySummaries: {
      summaries: {
        [parentId]: {
          stepCount: 8,
          lastModifiedTime: { seconds: 2000, nanos: 0 },
          workspaces: [{ gitRootAbsoluteUri: 'file:///d:/Project/demo' }]
        }
      }
    }
  };
  const parentGens = [
    { metadata: { case: 'chatModel', value: { model: 1527, systemPrompt: sys, promptSections: [{ title: 'user_information', content: info }] } } },
    { metadata: { case: 'chatModel', value: { model: 1527, systemPrompt: sys, promptSections: [{ title: 'user_information', content: info }] } } }
  ];
  const childGens = [
    ...parentGens,
    {
      stepIndices: [9],
      metadata: {
        case: 'chatModel',
        value: {
          model: 1527,
          systemPrompt: sys,
          promptSections: [{ title: 'user_information', content: info }],
          usage: { inputTokens: 2100n, cacheReadTokens: 120000n, outputTokens: 80n, thinkingOutputTokens: 30n, responseOutputTokens: 50n },
          timeToFirstToken: { seconds: 2n, nanos: 0 },
          streamingDuration: { seconds: 1n, nanos: 500000000 },
          customMetadata: { request_id: 'req-delta-teardown' }
        }
      }
    }
  ];
  const rpc = {
    async getCascadeTrajectoryGeneratorMetadata(req) {
      metaCalls.push(req);
      const list = req.cascadeId === parentId ? parentGens : childGens;
      return { generatorMetadata: list.slice(req.generatorMetadataOffset || 0) };
    },
    async getCascadeTrajectory(req) {
      fullCalls.push(req);
      return { trajectory: {} };
    },
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage(req) { sent.push(req); return {}; },
    async deleteCascadeTrajectory() { return {}; }
  };
  const svc = {
    store: { getState: () => state, dispatch: () => {} },
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts'
  };
  const context = vm.createContext({
    document: { title: 'Antigravity', querySelector: () => element },
    location: { pathname: `/c/${parentId}` },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.onCommitRequest(ev => captured.push(ev));
  try {
    await svc.startCascade({
      cascadeId: childId,
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: childId,
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          planModel: 1527,
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    await rpc.deleteCascadeTrajectory({ cascadeId: childId });

    // Parent read + child teardown both used incremental metadata without ever calling getCascadeTrajectory
    assert.equal(fullCalls.length, 0);
    assert.equal(metaCalls.length, 2);
    assert.equal(metaCalls[1].cascadeId, childId);
    assert.equal(metaCalls[1].generatorMetadataOffset, 2);
    assert.equal(metaCalls[1].includeMessages, false);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].id, 'req-delta-teardown');
    assert.equal(captured[0].cacheReadTokens, 120000);
    assert.equal(captured[0].userInformationEqual, true);
    assert.equal(captured[0].systemPromptEqual, true);
    assert.equal(captured[0].modelEqual, true);
    assert.equal(captured[0].workspaceUri, 'file:///d:/Project/demo');

    // In SSH window (debug off), cache alignment still runs, but teardown telemetry RPC is skipped
    context.sshRemote = { kind: 'ssh' };
    const metaCountBeforeSsh = metaCalls.length;
    await svc.startCascade({
      cascadeId: 'c-ssh',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-ssh',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          planModel: 1527,
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    assert.equal(sent.at(-1).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info);
    await rpc.deleteCascadeTrajectory({ cascadeId: 'c-ssh' });
    const doneSsh = await adapter.markCommitSignal('done', { atMs: Date.now() });
    assert.equal(doneSsh.captured, false);
    assert.equal(metaCalls.length, metaCountBeforeSsh);
    assert.equal(fullCalls.length, 0);
    assert.equal(captured.length, 1);
  } finally {
    adapter.dispose();
  }
});

test('AGY_COMMIT_DEBUG 通过引导脚本透传至渲染端，控制 commitDebug 开关生效', () => {
  const defaultSrc = nativeSource('https://127.0.0.1:4321', [], { commitDebug: false });
  assert.match(defaultSrc, /globalThis\.__agyCommitDebugEnv=false;/);
  const enabledSrc = nativeSource('https://127.0.0.1:4321', [], { commitDebug: true });
  assert.match(enabledSrc, /globalThis\.__agyCommitDebugEnv=true;/);

  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: { forkConversation: async () => ({}) } } } };
  const ctx = vm.createContext({
    __agyCommitDebugEnv: true,
    document: { querySelector: () => element },
    location: { pathname: '/c/main' },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, ctx);
  try {
    assert.equal(ctx.__agyNativeAdapter.commitDebug, true);
  } finally {
    ctx.__agyNativeAdapter.dispose();
  }
});

test('readCommitParent 跳过冷启动无工作区双 RPC，并在回退后空增量时重置读取防陈旧缓存', async () => {
  const metaCalls = [];
  const fullCalls = [];
  const sends = [];
  const infoOld = '<user_information>\nold-before-revert\n</user_information>';
  const infoNew = '<user_information>\nnew-after-revert\n</user_information>';

  let revParentGens = [
    { metadata: { case: 'chatModel', value: { systemPrompt: 's-old-1', promptSections: [{ title: 'user_information', content: infoOld }] } } },
    { metadata: { case: 'chatModel', value: { systemPrompt: 's-old-2', promptSections: [{ title: 'user_information', content: infoOld }] } } },
    { metadata: { case: 'chatModel', value: { systemPrompt: 's-old-3', promptSections: [{ title: 'user_information', content: infoOld }] } } }
  ];
  const state = {
    trajectorySummaries: {
      summaries: {
        'p-revert': {
          stepCount: 6,
          lastModifiedTime: { seconds: 1000, nanos: 0 },
          trajectoryMetadata: { workspaceUris: ['file:///d:/Project/rev'] }
        }
      }
    }
  };
  const rpc = {
    async getCascadeTrajectoryGeneratorMetadata(req) {
      metaCalls.push(req);
      if (req.cascadeId === 'p-revert') {
        return { generatorMetadata: revParentGens.slice(req.generatorMetadataOffset || 0) };
      }
      return { generatorMetadata: [] };
    },
    async getCascadeTrajectory(req) {
      fullCalls.push(req);
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///d:/Project/cold'] },
          generatorMetadata: [{
            metadata: { case: 'chatModel', value: { systemPrompt: 's-cold', promptSections: [{ title: 'user_information', content: infoOld }] } }
          }]
        }
      };
    },
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage(req) { sends.push(req); return {}; }
  };
  const svc = {
    store: { getState: () => state, dispatch: () => {} },
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts'
  };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/p-cold' },
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  try {
    // 1. Cold parent with NO Redux summary workspaceUris: goes straight to getCascadeTrajectory (0 wasted meta calls)
    await svc.startCascade({
      cascadeId: 'c-cold',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'p-cold' } }
    });
    assert.equal(metaCalls.length, 0);
    assert.equal(fullCalls.length, 1);

    // 2. Prime cache for p-revert with 3 generations
    await svc.startCascade({
      cascadeId: 'c-rev-1',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'p-revert' } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-rev-1',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: 'p-revert' } }
        }
      }
    });
    assert.equal(sends[0].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, infoOld);

    // 3. Parent reverts and re-runs to stepCount 6 (newer timestamp) with only 2 generations (< cached genCount 3)
    state.trajectorySummaries.summaries['p-revert'].lastModifiedTime = { seconds: 1050, nanos: 0 };
    revParentGens = [
      { metadata: { case: 'chatModel', value: { systemPrompt: 's-new-1', promptSections: [{ title: 'user_information', content: infoNew }] } } },
      { metadata: { case: 'chatModel', value: { systemPrompt: 's-new-2', promptSections: [{ title: 'user_information', content: infoNew }] } } }
    ];
    await svc.startCascade({
      cascadeId: 'c-rev-2',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'p-revert' } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-rev-2',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: 'p-revert' } }
        }
      }
    });
    // Delta at offset 3 returned empty -> automatically reset to offset 0 and fetched post-revert prompt
    assert.equal(metaCalls.at(-2).generatorMetadataOffset, 3);
    assert.equal(metaCalls.at(-1).generatorMetadataOffset, 0);
    assert.equal(sends[1].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, infoNew);
  } finally {
    adapter.dispose();
  }
});

test('resolve 钩子豁免 commit 配置，missed startCascade 时按 overrideCascadeIdForPrompt 回退，且 done 返回 accountEmail', async () => {
  const parentId = 'p-res';
  const info = '<user_information>\nws-res\n</user_information>';
  const sends = [];
  const rpc = {
    async getCascadeTrajectory() {
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///d:/Project/res'] },
          generatorMetadata: [{
            metadata: {
              case: 'chatModel',
              value: {
                model: 1527,
                usage: { inputTokens: 100, outputTokens: 20 },
                systemPrompt: 'sys',
                promptSections: [{ title: 'user_information', content: info }]
              }
            }
          }]
        }
      };
    },
    async sendUserCascadeMessage(req) { sends.push(req); return {}; }
  };
  const state = { userStatus: { email: 'owner@example.com' } };
  const svc = {
    store: { getState: () => state, dispatch: () => {} },
    forkConversation: async () => ({}),
    core: { projectManagementService: { lsClient: rpc } },
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req)
  };
  const element = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const I = {
    CascadeConfigSchema: 'CascadeConfig',
    CascadePlannerConfigSchema: 'Planner',
    PromptSectionSchema: 'Section',
    PromptSectionCustomizationConfigSchema: 'Prompts',
    CheckpointConfigSchema: 'Checkpoint'
  };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: `/c/${parentId}` },
    sjc: cfg => cfg,
    I,
    Wb: (_s, o) => ({ ...o }),
    tc: (_s, o) => ({ ...(o || {}) }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.setContextLimit(256000);
  adapter.setStageUpdates(true);
  try {
    // 1. resolve hook skips commit configs while still configuring regular chat configs
    const commitResolved = context.sjc({
      plannerConfig: {
        noToolExplanation: true,
        toolConfig: { forceDisableToolCalling: true },
        plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
      }
    });
    assert.equal(commitResolved.checkpointConfig, undefined);
    assert.equal(commitResolved.plannerConfig.noToolExplanation, true);
    assert.equal(commitResolved.plannerConfig.promptSectionCustomizationConfig, undefined);

    const chatResolved = context.sjc({ plannerConfig: { noToolExplanation: true } });
    assert.equal(chatResolved.checkpointConfig.maxTokenLimit, 256000);
    assert.equal(chatResolved.plannerConfig.noToolExplanation, false);

    // 2. Missed startCascade still recovers parent prompt from overrideCascadeIdForPrompt
    await rpc.sendUserCascadeMessage({
      cascadeId: 'c-no-start',
      blocking: false,
      items: [{ text: 'Generate a git commit message for staged changes' }],
      cascadeConfig: {
        plannerConfig: {
          planModel: 1527,
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    assert.equal(sends[0].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info);
    assert.equal(sends[0].cascadeConfig.checkpointConfig, undefined);

    // 3. markCommitSignal('done') includes accountEmail alongside captured events
    const doneRes = await adapter.markCommitSignal('done', { atMs: Date.now() });
    assert.equal(doneRes.captured, true);
    assert.equal(doneRes.accountEmail, 'owner@example.com');
  } finally {
    adapter.dispose();
  }
});

test('ephemeral store 保留无 requestId 的同轨迹重试记录，支持起始延迟但结束对齐的跨来源合并，并隔离不同账号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-dedup-edge-'));
  try {
    const store = createEphemeralRequestStore(dir);
    const now = Date.now();
    const ws = 'file:///d:/Project/demo';

    // 1. Two trajectory retries in same cascade & correlationId without requestId must BOTH be preserved
    store.record({
      id: `commit:c-retry:0:${now - 5000}`,
      cascadeId: 'c-retry',
      correlationId: 'corr-retry',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 5000,
      model: 'Gemini 4 Hydrogen (Low)',
      inputTokens: 1000,
      outputTokens: 10,
      workspaceUri: ws
    }, { now });
    store.record({
      id: `commit:c-retry:1:${now - 2000}`,
      cascadeId: 'c-retry',
      correlationId: 'corr-retry',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 2000,
      model: 'Gemini 4 Hydrogen (Low)',
      inputTokens: 1050,
      outputTokens: 60,
      workspaceUri: ws
    }, { now });
    assert.equal(store.list({ now }).length, 2);

    // 2. Delayed start (>5s gap between console start and trajectory createdAt) still merges when endMs aligns
    const t0 = now - 40_000;
    store.record({
      requestId: 'req-delayed-start',
      cascadeId: 'c-delayed',
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: t0 + 6_500,
      ttftMs: 4_500,
      streamingMs: 1_000,
      model: 'Gemini 4 Hydrogen (Low)',
      inputTokens: 1500,
      cacheReadTokens: 8000,
      outputTokens: 55,
      workspaceUri: ws,
      accountEmail: 'a@example.com'
    }, { now });
    const delayedConsole = store.record({
      kind: 'commit',
      captureSource: 'console',
      startedAtMs: t0,
      timestampMs: t0 + 12_050,
      durationMs: 12_050,
      workspaceUri: ws,
      accountEmail: 'a@example.com',
      status: 'recorded'
    }, { now });
    assert.equal(delayedConsole.deduplicated, true);
    assert.equal(store.list({ now }).length, 3);

    // 3. Different accountEmail with empty workspace must NOT cross-merge
    const otherAcct = store.record({
      kind: 'commit',
      captureSource: 'console',
      startedAtMs: t0 + 6_500,
      timestampMs: t0 + 12_000,
      durationMs: 5_500,
      accountEmail: 'b@example.com',
      status: 'recorded'
    }, { now });
    assert.equal(otherAcct.recorded, true);
    assert.equal(otherAcct.deduplicated, false);
    assert.equal(store.list({ now }).length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
