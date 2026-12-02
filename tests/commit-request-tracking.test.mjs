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
import { parseCommitConsoleEvent, startNativeIntegration } from '../lib/native-host.mjs';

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
});
