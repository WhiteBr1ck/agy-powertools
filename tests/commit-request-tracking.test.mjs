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
import { startNativeIntegration } from '../lib/native-host.mjs';

const nativeClientSource = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');

test('commit 在关闭提示词增强时仍复用指定父会话，保留工具限制并核对实际渲染结果', async () => {
  const parentId = 'parent-A';
  const childId = 'commit-A';
  const info = '<user_information>\n' + '父工作区'.repeat(500) + '\n</user_information>';
  const system = '固定前缀\n' + info;
  const reads = [], starts = [], sends = [], events = [];
  const usage = { inputTokens: 100, outputTokens: 20 };
  const rpc = {
    async getCascadeTrajectory({ cascadeId }) {
      reads.push(cascadeId);
      if (cascadeId === 'unavailable') throw new Error('父轨迹已关闭');
      const rendered = cascadeId === parentId ? info : info + '!';
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///a', 'file:///b'] },
          generatorMetadata: [{
            metadata: { case: 'chatModel', value: { model: 1532, usage, systemPrompt: system, promptSections: [{ title: 'user_information', content: rendered }] } }
          }]
        }
      };
    },
    async startCascade(req) { starts.push(req); return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage(req) { sends.push(req); return {}; },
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
  const I = { PromptSectionSchema: 'section', PromptSectionCustomizationConfigSchema: 'prompts' };
  const context = vm.createContext({
    document: { querySelector: () => element },
    location: { pathname: '/c/other' },
    I,
    Wb: (_schema, obj) => ({ ...obj }),
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  adapter.ensureRequestHook();
  adapter.onCommitRequest(ev => events.push(ev));
  try {
    const start = {
      cascadeId: childId,
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    };
    await svc.startCascade(start);
    assert.deepEqual(reads, [parentId]);
    assert.deepEqual(Array.from(starts[0].workspaceUris), ['file:///a', 'file:///b']);
    assert.deepEqual(start.workspaceUris, []);
    assert.equal(starts[0].baseTrajectoryIdentifier, start.baseTrajectoryIdentifier);
    const planner = {
      toolConfig: { forceDisableToolCalling: true },
      planModel: 1532,
      plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } },
      promptSectionCustomizationConfig: { replacePromptSections: [{ title: 'other' }, { title: 'user_information', content: 'old' }] }
    };
    const send = { cascadeId: childId, blocking: false, cascadeConfig: { plannerConfig: planner } };
    await svc.sendUserCascadeMessage(send);
    const actual = sends[0].cascadeConfig.plannerConfig;
    assert.deepEqual(Array.from(actual.promptSectionCustomizationConfig.replacePromptSections, s => s.title), ['other', 'user_information']);
    assert.equal(actual.promptSectionCustomizationConfig.replacePromptSections[1].content, info);
    assert.equal(planner.promptSectionCustomizationConfig.replacePromptSections[1].content, 'old');
    assert.equal(actual.toolConfig, planner.toolConfig);
    assert.equal(actual.planModel, 1532);
    await rpc.sendUserCascadeMessage({ ...send, cascadeConfig: { plannerConfig: { ...planner, toolConfig: { forceDisableToolCalling: false } } } });
    assert.equal(sends[1].cascadeConfig.plannerConfig.promptSectionCustomizationConfig, planner.promptSectionCustomizationConfig);
    await rpc.deleteCascadeTrajectory({ cascadeId: childId });
    assert.equal(events.length, 1);
    assert.equal(events[0].userInformationEqual, false);
    assert.equal(events[0].systemPromptEqual, true);
    assert.equal(events[0].modelEqual, true);

    await rpc.startCascade({ ...start, trajectoryType: 1 });
    assert.deepEqual(reads, [parentId, childId]);
    await rpc.startCascade({
      ...start,
      cascadeId: 'another',
      workspaceUris: ['file:///chosen'],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'unavailable' } }
    });
    assert.deepEqual(starts.at(-1).workspaceUris, ['file:///chosen']);
    await rpc.sendUserCascadeMessage({ ...send, cascadeId: 'another' });
    assert.equal(sends.at(-1).cascadeConfig.plannerConfig, planner);
  } finally {
    adapter.dispose();
  }
});

test('ephemeral commit store normalizes enum models, upgrades rpc stubs, deduplicates, and preserves trajectory retries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ephemeral-'));
  try {
    const store = createEphemeralRequestStore(dir);
    const now = Date.now();
    const ws = 'file:///home/tz/workspace/pet_wallpaper';

    // 1. RPC stub recorded first (and legacy unknown captureSource normalizes cleanly to rpc)
    const rpcRes = store.record({
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'console',
      timestampMs: now - 500,
      durationMs: 18830,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    assert.equal(rpcRes.recorded, true);
    assert.equal(rpcRes.event.kind, 'commit');
    assert.equal(rpcRes.event.role, 'commit');
    assert.equal(rpcRes.event.projectName, 'pet_wallpaper');
    assert.equal(rpcRes.event.projectPath, '/home/tz/workspace/pet_wallpaper');
    assert.equal(rpcRes.event.captureSource, 'rpc');

    // 2. Trajectory capture arrives for same cascade and upgrades the stub in place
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
      workspaceUri: ws,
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

    // 3. Subsequent duplicate rpc stub does not create a second entry
    const dupStub = store.record({
      cascadeId: '045fffea-1111-2222-3333-444455556666',
      kind: 'commit',
      captureSource: 'rpc',
      timestampMs: now - 200,
      workspaceUri: ws,
      status: 'recorded'
    }, { now });
    assert.equal(dupStub.deduplicated, true);
    assert.equal(store.list({ now }).length, 1);

    // 4. Distinct trajectory events within the same cascade (with or without requestId) are both preserved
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

    store.record({
      id: `commit:c-retry:0:${now - 5000}`,
      cascadeId: 'c-retry',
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
      kind: 'commit',
      captureSource: 'trajectory',
      timestampMs: now - 2000,
      model: 'Gemini 4 Hydrogen (Low)',
      inputTokens: 1050,
      outputTokens: 60,
      workspaceUri: ws
    }, { now });
    assert.equal(store.list({ now }).length, 4);

    // 5. Persisted file reloads cleanly and drops expired/invalid items
    const reloaded = readEphemeralRequests(dir, { now });
    assert.equal(reloaded.length, 4);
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

  // Second cancel does not duplicate capture
  await svc.cancelCascadeInvocation({ cascadeId: 'ephemeral-commit-045fffea' });
  assert.equal(captured.length, 1);

  adapter.setContextLimit(256000);
  await svc.startCascade({ cascadeId: 'new-chat', source: 'commit-helper', metadata: { purpose: 'draft-commit' } });
  await svc.sendUserCascadeMessage({ cascadeId: 'new-chat', items: [{ text: 'generate a git commit message' }], cascadeConfig: {} });
  assert.equal(sentPayloads.at(-1).cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
  state.trajectorySummaries.summaries['new-chat'] = { summary: '普通新对话' };
  await svc.cancelCascadeInvocation({ cascadeId: 'new-chat' });

  await svc.startCascade({ cascadeId: 'visible-at-stop', trajectoryType: 23 });
  state.trajectorySummaries.summaries['visible-at-stop'] = { summary: '清理前已同步' };
  await svc.cancelCascadeInvocation({ cascadeId: 'visible-at-stop' });
  assert.ok(!order.includes('get:new-chat') && !order.includes('get:visible-at-stop'));
  assert.equal(captured.length, 1);

  unsub();
  const origStart = svc.startCascade;
  adapter.dispose();
  assert.notEqual(svc.startCascade, origStart);
});

test('native-client hooks secondary lsClient targets and captures commit usage on cancel without duplicates', async () => {
  const captured = [];
  const lsSent = [];
  const lsClient = {
    startCascade: async req => ({ cascadeId: req.cascadeId }),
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

  await lsClient.startCascade({ cascade_id: 'ls-ephemeral-1', trajectory_type: 23 });
  await lsClient.sendUserCascadeMessage({
    cascadeId: 'ls-ephemeral-1',
    blocking: false,
    cascadeConfig: { plannerConfig: { planModel: 1532 } }
  });
  assert.ok(lsSent[0].cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections?.length > 0);
  assert.equal(lsSent[0].cascadeConfig?.plannerConfig?.noToolExplanation, false);

  await lsClient.cancelCascadeInvocation({ cascadeId: 'ls-ephemeral-1' });
  await lsClient.cancelCascadeInvocation({ cascadeId: 'ls-ephemeral-1' });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].model, 'Gemini 3.5 Flash (Lite)');
  assert.equal(captured[0].inputTokens, 900);
  assert.equal(captured[0].outputTokens, 42);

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

  await svc.startCascade({
    cascadeId: 'forked-commit-00bd5659',
    trajectoryType: 23,
    baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'parent-conv' } }
  });
  await svc.sendUserCascadeMessage({
    cascadeId: 'forked-commit-00bd5659',
    blocking: false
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
  assert.ok(captured[0].timestampMs >= (nowSec - 2) * 1000);

  adapter.dispose();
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

    const anomalies = annotateCacheAnomalies([chatReq, commitReq]);
    assert.equal(anomalies.size, 0);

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

test('native-host records usage.recordEphemeral and serves commit requests in dashboard', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-commit-'));
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-host-appdata-'));
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54998');
  writeFileSync(join(dataDir, 'account-timeline.json'), JSON.stringify([{ email: 'previous@example.com', sinceMs: 0 }]));
  const origin = 'https://127.0.0.1:54998';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let receive;
  let reqSeq = 0;
  let multiAccount = false;
  let confirmedEmail = '';
  const replies = new Map();

  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    settings: { get: () => ({ enabled: true, includeCliUsage: false, multiAccount, pricingMode: 'standard', syncEnabled: false }) },
    accountsStore: {
      list: () => ({ accounts: [] }),
      canRecordQuota: (email, { multiAccountEnabled }) => !multiAccountEnabled || email === confirmedEmail
    },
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
      cacheReadTokens: 8500,
      outputTokens: 90,
      ttftMs: 300,
      streamingMs: 900,
      userInformationEqual: true,
      systemPromptEqual: true,
      modelEqual: true,
      workspaceUri: pathToFileURL('/home/tz/workspace/pet_wallpaper').href
    }
  });
  assert.equal(rec.ok, true);
  assert.equal(rec.recorded, true);

  const dash = await rpc('dashboard', { force: true, accountKey: 'dev@example.com' });
  const commitReqs = (dash.requests || []).filter(r => r.kind === 'commit');
  assert.equal(commitReqs.length, 1);
  assert.equal(commitReqs[0].id, 'req-commit-rpc-1');
  assert.equal(commitReqs[0].inputTokens, 1500);
  assert.equal(commitReqs[0].cacheReadTokens, 8500);
  assert.equal(commitReqs[0].outputTokens, 90);
  assert.equal(commitReqs[0].userInformationEqual, true);
  assert.equal(commitReqs[0].systemPromptEqual, true);
  assert.equal(commitReqs[0].modelEqual, true);

  multiAccount = true;
  const recordForAccount = (id, accountEmail) => rpc('usage.recordEphemeral', {
    accountKey: ' NEW@example.com ',
    event: { id, conversationId: id, kind: 'commit', captureSource: 'trajectory', timestampMs: now - 10000, inputTokens: 123, accountEmail }
  });
  assert.equal((await recordForAccount('unconfirmed-renderer', 'previous@example.com')).recorded, true);
  assert.equal((await recordForAccount('unconfirmed-timeline')).recorded, true);
  confirmedEmail = 'new@example.com';
  assert.equal((await recordForAccount('confirmed-window', 'previous@example.com')).recorded, true);

  const persisted = new Map(readEphemeralRequests(dataDir).map(row => [row.id, row]));
  assert.equal(persisted.get('unconfirmed-renderer').accountEmail, undefined);
  assert.equal(persisted.get('unconfirmed-timeline').accountEmail, undefined);
  assert.equal(persisted.get('confirmed-window').accountEmail, 'new@example.com');
  const attributed = (await rpc('dashboard')).requests.find(row => row.id === 'unconfirmed-timeline');
  assert.equal(attributed.accountEmail, 'previous@example.com');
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

test('readCommitParent 优先利用 Redux 工作区与增量 generatorMetadataOffset，并跳过无效 generation 与冷启动双 RPC', async () => {
  const parentId = 'p-meta';
  const info1 = '<user_information>\nstep1\n</user_information>';
  const info2 = '<user_information>\nstep2\n</user_information>';
  const infoAfterRevert = '<user_information>\nafter-revert\n</user_information>';
  const metaCalls = [];
  const fullCalls = [];
  const starts = [];
  const sends = [];
  let genList = [
    { metadata: { case: 'chatModel', value: { systemPrompt: 's1', promptSections: [{ title: 'user_information', content: info1 }] } } },
    { metadata: { case: 'chatModel', value: { usage: { inputTokens: 1 } } } }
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
      return {
        trajectory: {
          metadata: { workspaceUris: ['file:///d:/cold'] },
          generatorMetadata: [{ metadata: { case: 'chatModel', value: { systemPrompt: 's-cold', promptSections: [{ title: 'user_information', content: info2 }] } } }]
        }
      };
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

    // 4. Parent reverts and re-runs with fewer generations (< cached genCount 3) -> empty delta resets to offset 0
    state.trajectorySummaries.summaries[parentId].lastModifiedTime = { seconds: 1050, nanos: 0 };
    genList = [
      { metadata: { case: 'chatModel', value: { systemPrompt: 's-rev', promptSections: [{ title: 'user_information', content: infoAfterRevert }] } } }
    ];
    await svc.startCascade({
      cascadeId: 'c-4',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-4',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } }
        }
      }
    });
    assert.equal(metaCalls.at(-2).generatorMetadataOffset, 3);
    assert.equal(metaCalls.at(-1).generatorMetadataOffset, 0);
    assert.equal(sends[3].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, infoAfterRevert);

    // 5. Cold parent without Redux workspaceUris skips wasted metadata RPC and goes straight to getCascadeTrajectory
    const metaBeforeCold = metaCalls.length;
    await svc.startCascade({
      cascadeId: 'c-cold',
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: 'p-cold' } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: 'c-cold',
      blocking: false,
      cascadeConfig: {
        plannerConfig: {
          toolConfig: { forceDisableToolCalling: true },
          plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: 'p-cold' } }
        }
      }
    });
    assert.equal(metaCalls.length, metaBeforeCold);
    assert.equal(fullCalls.length, 1);
    assert.equal(sends[4].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info2);
  } finally {
    adapter.dispose();
  }
});

test('teardown 优先走增量 generatorMetadataOffset，SSH 跳过统计抓取，且非 commit 并发请求不受污染', async () => {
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
    async deleteCascadeTrajectory() { return {}; },
    async cancelCascadeInvocation() { return {}; }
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
    PromptSectionCustomizationConfigSchema: 'Prompts',
    CheckpointConfigSchema: 'Checkpoint'
  };
  const context = vm.createContext({
    document: { title: 'Antigravity', querySelector: () => element },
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
  adapter.onCommitRequest(ev => captured.push(ev));
  try {
    const toolConfig = { forceDisableToolCalling: true };
    const plannerTypeConfig = { case: 'conversational', value: { overrideCascadeIdForPrompt: parentId } };
    const commitPlanner = { planModel: 1527, toolConfig, plannerTypeConfig };
    // 1. resolve hook skips commit configs while still configuring regular chat configs
    const commitResolved = context.sjc({ plannerConfig: { ...commitPlanner, noToolExplanation: true } });
    assert.equal(commitResolved.checkpointConfig, undefined);
    assert.equal(commitResolved.plannerConfig.noToolExplanation, true);
    assert.equal(commitResolved.plannerConfig.promptSectionCustomizationConfig, undefined);

    const chatResolved = context.sjc({ plannerConfig: { noToolExplanation: true } });
    assert.equal(chatResolved.checkpointConfig.maxTokenLimit, 256000);
    assert.equal(chatResolved.plannerConfig.noToolExplanation, false);
    for (const plannerConfig of [{ toolConfig }, { plannerTypeConfig }]) {
      assert.equal(context.sjc({ plannerConfig }).checkpointConfig.maxTokenLimit, 256000);
    }

    // 2. Explicit non-commit cascade is untouched and never captured
    await rpc.startCascade({ cascadeId: 'side-question', trajectoryType: 22 });
    await rpc.sendUserCascadeMessage({
      cascadeId: 'side-question',
      blocking: false,
      items: [{ text: 'Generate a git commit message' }],
      cascadeConfig: { plannerConfig: commitPlanner }
    });
    assert.equal(sent[0].cascadeConfig.plannerConfig.promptSectionCustomizationConfig, undefined);
    await rpc.cancelCascadeInvocation({ cascadeId: 'side-question' });
    assert.equal(captured.length, 0);

    // 3. Normal commit teardown uses incremental metadata (0 full getCascadeTrajectory calls)
    await svc.startCascade({
      cascadeId: childId,
      trajectoryType: 23,
      workspaceUris: [],
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: childId,
      blocking: false,
      workspaceUri: 'file:///d:/Project/selected',
      cascadeConfig: { plannerConfig: commitPlanner }
    });
    await rpc.deleteCascadeTrajectory({ cascadeId: childId });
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
    assert.equal(captured[0].workspaceUri, 'file:///d:/Project/selected');

    // 4. 缺少任一原生字段、已知其他类型或可见会话时，不触发兜底。
    const metaCountBeforeFallback = metaCalls.length;
    for (const [cascadeId, plannerConfig, extra] of [
      ['tool-only', { toolConfig }],
      ['parent-only', { plannerTypeConfig }],
      ['empty-parent', { toolConfig, plannerTypeConfig: { case: 'conversational', value: { overrideCascadeIdForPrompt: '  ' } } }],
      ['generic-metadata', {}, { source: 'commit-helper', purpose: 'auto-commit', metadata: { kind: 'commit' } }],
      ['non-commit-send', commitPlanner, { trajectory_type: 22 }],
      [parentId, commitPlanner]
    ]) {
      const cascadeConfig = { plannerConfig };
      await rpc.sendUserCascadeMessage({ cascadeId, cascadeConfig, items: [{ text: 'Generate a git commit message' }], ...extra });
      assert.equal(sent.at(-1).cascadeConfig, cascadeConfig, cascadeId);
      await rpc.deleteCascadeTrajectory({ cascadeId });
    }
    assert.equal(metaCalls.length, metaCountBeforeFallback);
    assert.equal(fullCalls.length, 0);
    assert.equal(captured.length, 1);

    // 5. 漏接 startCascade 时，仅用两个原生字段恢复父会话提示词并采集统计。
    await rpc.sendUserCascadeMessage({
      cascadeId: 'c-no-start',
      blocking: false,
      cascadeConfig: { plannerConfig: commitPlanner }
    });
    assert.equal(sent.at(-1).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info);
    assert.equal(sent.at(-1).cascadeConfig.checkpointConfig, undefined);
    await rpc.deleteCascadeTrajectory({ cascadeId: 'c-no-start' });
    assert.equal(captured.length, 2);
    assert.equal(captured.at(-1).conversationId, 'c-no-start');
    assert.equal(captured.at(-1).captureSource, 'trajectory');

    // 6. SSH window preserves cache alignment while skipping teardown telemetry RPC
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
      cascadeConfig: { plannerConfig: commitPlanner }
    });
    assert.equal(sent.at(-1).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.replacePromptSections[0].content, info);
    await rpc.deleteCascadeTrajectory({ cascadeId: 'c-ssh' });
    delete context.sshRemote;
    context.document.title = 'Antigravity [SSH: devbox]';
    await rpc.startCascade({ cascadeId: 'c-ssh-title', trajectoryType: 23 });
    await rpc.deleteCascadeTrajectory({ cascade_id: 'c-ssh-title' });
    assert.equal(metaCalls.length, metaCountBeforeSsh);
    assert.equal(fullCalls.length, 0);
    assert.equal(captured.length, 2);
  } finally {
    adapter.dispose();
  }
});

/**
 * 启动带父会话的模拟原生适配器，供清理边界测试控制语言服务的应答。
 * @param {object} t Node.js 测试上下文
 * @param {object} options 子轨迹读取实现、时钟及可选的嵌套 RPC 对象
 * @returns {object} 已挂钩的服务、事件、调用记录和创建子轨迹的方法
 */
function createTeardownFixture(t, { delta = () => null, full = () => null, clock = performance, nested } = {}) {
  const events = [], calls = [];
  const parentId = 'parent';
  const parentGen = { chatModel: { model: 1527, promptSections: [{ title: 'user_information', content: '父会话提示词' }] } };
  const rpc = {
    async startCascade(req) { return { cascadeId: req.cascadeId }; },
    async sendUserCascadeMessage() { return {}; },
    async getCascadeTrajectoryGeneratorMetadata(req, options) {
      if (req.cascadeId === parentId) return { generatorMetadata: [parentGen] };
      calls.push(['delta', options.timeoutMs]);
      return delta(req);
    },
    async getCascadeTrajectory(req, options) {
      calls.push(['full', options.timeoutMs]);
      return full(req);
    },
    async cancelCascadeInvocation(req) { calls.push(['cancel', req.cascade_id]); },
    async deleteCascadeTrajectory(req) { calls.push(['delete', req.cascade_id]); }
  };
  const svc = {
    forkConversation() {},
    core: { projectManagementService: { lsClient: rpc } },
    lsClient: nested,
    store: { getState: () => ({ trajectorySummaries: { summaries: { [parentId]: { workspaces: [{ uri: 'file:///parent' }] } } } }), dispatch() {} },
    startCascade: req => rpc.startCascade(req),
    sendUserCascadeMessage: req => rpc.sendUserCascadeMessage(req),
    cancelCascadeInvocation: req => rpc.cancelCascadeInvocation(req),
    deleteCascadeTrajectory: req => rpc.deleteCascadeTrajectory(req)
  };
  const root = { __reactFiber$f: { tag: 10, memoizedProps: { value: svc } } };
  const context = vm.createContext({
    document: { querySelector: () => root },
    location: { pathname: '/' },
    performance: clock,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(nativeClientSource, context);
  const adapter = context.__agyNativeAdapter;
  t.after(() => adapter.dispose());
  adapter.onCommitRequest(event => events.push(event));
  const start = async cascadeId => {
    await svc.startCascade({ cascadeId, trajectoryType: 23, baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: parentId } } });
    await svc.sendUserCascadeMessage({ cascadeId });
  };
  return { adapter, svc, calls, events, start };
}

const teardownGen = (requestId, outputTokens) => ({ chatModel: { model: 1527, requestId, usage: { inputTokens: 123, outputTokens } } });

test('增量末次生成缺少结果时从全量 step 补充错误，保留各次用量', async t => {
  const h = createTeardownFixture(t, {
    delta: () => ({ generatorMetadata: [teardownGen('first', 20), teardownGen('last', 0)] }),
    full: () => ({ trajectory: { steps: [{ step: { case: 'errorMessage', value: { error: { userErrorMessage: '最后一次生成失败' } } } }] } })
  });
  await h.start('commit');
  await h.svc.cancelCascadeInvocation({ cascade_id: 'commit' });
  assert.deepEqual(h.calls.map(([method]) => method), ['delta', 'full', 'cancel']);
  assert.deepEqual(h.events.map(({ id, status, inputTokens, error }) => [id, status, inputTokens, error]), [
    ['first', 'success', 123, ''], ['last', 'error', 123, '最后一次生成失败']
  ]);
});

test('增量 RPC 无响应时用尽单一预算，嵌套取消直接放行', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clockMs = 0;
  const started = Promise.withResolvers();
  const h = createTeardownFixture(t, {
    clock: { now: () => clockMs },
    delta: () => { started.resolve(); return new Promise(() => {}); },
    full: () => { assert.fail('增量超时后不应继续读取全量轨迹'); }
  });
  await h.start('commit');
  const cancel = h.svc.cancelCascadeInvocation({ cascade_id: 'commit' });
  await started.promise;
  clockMs = 1200;
  t.mock.timers.tick(1200);
  await cancel;
  assert.deepEqual(h.calls, [['delta', 1200], ['cancel', 'commit']]);
  assert.equal(h.events[0].captureSource, 'rpc');
});

test('全量回退使用剩余预算，超时后保留已取得的增量 token', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clockMs = 0;
  const fullStarted = Promise.withResolvers();
  const h = createTeardownFixture(t, {
    clock: { now: () => clockMs },
    delta: () => { clockMs = 800; return { generatorMetadata: [teardownGen('partial', 0)] }; },
    full: () => { fullStarted.resolve(); return new Promise(() => {}); }
  });
  await h.start('commit');
  const remove = h.svc.deleteCascadeTrajectory({ cascade_id: 'commit' });
  await fullStarted.promise;
  clockMs = 1200;
  t.mock.timers.tick(400);
  await remove;
  assert.deepEqual(h.calls, [['delta', 1200], ['full', 400], ['delete', 'commit']]);
  assert.equal(h.events[0].id, 'partial');
  assert.equal(h.events[0].captureSource, 'trajectory');
  assert.equal(h.events[0].inputTokens, 123);
  assert.equal(h.events[0].workspaceUri, 'file:///parent');
});

for (const concurrent of [false, true]) {
  test(`${concurrent ? '并发' : '后续'}删除可用轨迹用量升级取消时的存根`, async t => {
    let ready = false;
    const fullStarted = Promise.withResolvers(), finishFull = Promise.withResolvers();
    const h = createTeardownFixture(t, {
      delta: () => ({ generatorMetadata: ready ? [teardownGen('precise', 20)] : [] }),
      full: () => { fullStarted.resolve(); return finishFull.promise; }
    });
    const dir = mkdtempSync(join(tmpdir(), 'agy-teardown-upgrade-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = createEphemeralRequestStore(dir);
    h.adapter.onCommitRequest(event => store.record(event));
    await h.start('commit');
    const cancel = h.svc.cancelCascadeInvocation({ cascade_id: 'commit' });
    await fullStarted.promise;
    const pendingDelete = concurrent ? h.svc.deleteCascadeTrajectory({ cascade_id: 'commit' }) : null;
    finishFull.resolve(null);
    ready = true;
    await cancel;
    await (pendingDelete || h.svc.deleteCascadeTrajectory({ cascade_id: 'commit' }));
    assert.deepEqual(h.events.map(event => event.captureSource), ['rpc', 'trajectory']);
    assert.deepEqual(h.calls.map(([method]) => method).sort(), ['cancel', 'delete', 'delta', 'delta', 'full'].sort());
    assert.deepEqual(store.list().map(({ id, inputTokens }) => [id, inputTokens]), [['precise', 123]]);
  });
}

test('Proxy 拒绝个别钩子时仍安装其他 RPC，释放时恢复原型方法', async t => {
  const start = async req => ({ cascadeId: req.cascadeId });
  const cancel = async () => {};
  const remove = async () => {};
  const nested = new Proxy(Object.assign(Object.create({ startCascade: start }), {
    cancelCascadeInvocation: cancel,
    deleteCascadeTrajectory: remove
  }), {
    set(target, key, value) {
      if (key === 'cancelCascadeInvocation') throw new TypeError('只读 RPC');
      return Reflect.set(target, key, value);
    }
  });
  const h = createTeardownFixture(t, { nested, delta: () => ({ generatorMetadata: [teardownGen('pms-commit', 20)] }) });
  const wrappedStart = nested.startCascade;
  assert.notEqual(wrappedStart, start);
  assert.equal(nested.cancelCascadeInvocation, cancel);
  assert.notEqual(nested.deleteCascadeTrajectory, remove);
  h.adapter.ensureRequestHook();
  assert.equal(nested.startCascade, wrappedStart);
  await h.start('commit');
  await h.svc.deleteCascadeTrajectory({ cascade_id: 'commit' });
  assert.equal(h.events[0].id, 'pms-commit');

  h.adapter.dispose();
  assert.equal(nested.startCascade, start);
  assert.equal(Object.hasOwn(nested, 'startCascade'), false);
  assert.equal(nested.deleteCascadeTrajectory, remove);
});
