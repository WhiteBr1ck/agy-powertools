import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearCodexCaches, dispatchCodexExecution } from '../lib/codex-bridge.mjs';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import { createWorkerInputBroker } from '../lib/worker-input-broker.mjs';
import {
  buildInlineReceiptSpec,
  clearMcpCardEnvCache,
  createMcpAppHtml,
  normalizeUiTypography,
  resolveMcpCardEnv
} from '../lib/mcp-app-kit.mjs';
import { MCP_APP_CARD_HTML, MCP_APP_CARD_URI, MCP_APP_MIME_TYPE } from '../lib/mcp-app-card.mjs';
import { CARD_SPEC_SCHEMA_VERSION, buildMcpCardSpec } from '../lib/mcp-app-spec.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';
import { createOrUpdateBatch, evaluateBatchWakeup } from '../lib/external-wakeup.mjs';

test('worker-input-broker suspends pending question, resolves on reply, and cleans up on timeout', async () => {
  const broker = createWorkerInputBroker();
  const waitPromise = broker.register('codex_ask_1', {
    requestId: 'req_q1',
    kind: 'select',
    prompt: 'Keep local migration?',
    options: ['Keep local', 'Use remote']
  }, { timeoutMs: 5000 });

  assert.equal(broker.getPending('codex_ask_1')?.requestId, 'req_q1');
  const reply = broker.resolveInput('codex_ask_1', 'Keep local');
  assert.equal(reply.ok, true);
  const res = await waitPromise;
  assert.equal(res.ok, true);
  assert.equal(res.answer, 'Keep local');
  assert.equal(broker.getPending('codex_ask_1'), null);

  // Timeout auto-cleans
  const timedOut = await broker.register('codex_ask_2', {
    requestId: 'req_q2',
    prompt: 'Will expire'
  }, { timeoutMs: 40 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'input-timeout');
  assert.equal(broker.getPending('codex_ask_2'), null);
});

test('evaluateBatchWakeup treats needs_input as wake-eligible so parent agent is notified immediately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wake-needs-input-'));
  try {
    createOrUpdateBatch({
      dataDir: dir,
      batchId: 'batch_q1',
      members: [{ sessionId: 'codex_q1', runId: 'run_q1' }],
      until: 'all',
      ownerConversationId: 'conv_1',
      ownerVerified: true,
      notifyOnComplete: true
    });
    const evalRes = evaluateBatchWakeup({
      dataDir: dir,
      batchId: 'batch_q1',
      memberStatuses: {
        codex_q1: { sessionId: 'codex_q1', runId: 'run_q1', status: 'needs_input', role: 'Backend' }
      }
    });
    assert.equal(evalRes.shouldDispatch, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('End-to-end bidirectional needs_input: Codex app-server requestUserInput yields needs_input immediately over MCP and resumes on follow-up prompt', async () => {
  clearCodexCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-e2e-needs-input-'));
  try {
    const dataDir = join(dir, 'data');
    const ws = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'codex::default',
      externalPermission: 'workspace-write'
    }), 'utf8');

    const fakeCodex = join(dir, 'fake-codex-input.mjs');
    writeFileSync(fakeCodex, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.170.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_bidir_1', sessionId: 'thr_bidir_1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_bidir_1', status: 'inProgress' } } });
    send({
      id: 77,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr_bidir_1',
        turnId: 'turn_bidir_1',
        autoResolutionMs: 15000,
        questions: [{
          id: 'mig_mode',
          question: 'Choose migration strategy',
          options: [{ label: 'safe-blue-green' }, { label: 'in-place' }]
        }]
      }
    });
  } else if (msg.id === 77) {
    const picked = msg.result?.answers?.mig_mode?.answers?.[0] || 'none';
    send({ method: 'item/completed', params: {
      threadId: 'thr_bidir_1',
      item: { id: 'm1', type: 'agentMessage', text: 'Migration completed with ' + picked }
    }});
    send({ method: 'turn/completed', params: { threadId: 'thr_bidir_1', turn: { status: 'completed' } } });
  }
});
`, 'utf8');
    chmodSync(fakeCodex, 0o755);

    const service = createExternalAgentService({
      dataDir,
      listCodexModelsFn: async () => ({
        available: true,
        path: fakeCodex,
        fromPath: false,
        defaultModel: 'gpt-6.2-sol',
        models: []
      }),
      runCodexExecFn: opts => dispatchCodexExecution({
        ...opts,
        spawnFn: (_bin, args, spawnOpts) => spawn(process.execPath, [fakeCodex, ...args], spawnOpts)
      })
    });

    const mcp = createExternalAgentMcpServer({ service, dataDir });

    // 1. Launch with normal waitMs: yields IMMEDIATELY when Codex asks requestUserInput (does not block 30s)
    const startMs = Date.now();
    const firstCall = await mcp.handleToolCall({
      name: 'external_worker_run',
      arguments: { prompt: 'Run DB migration', cwd: ws, waitMs: 30_000 }
    });
    const firstPayload = JSON.parse(firstCall.content[0].text);
    assert.equal(firstPayload.ok, true);
    assert.equal(firstPayload.status, 'needs_input');
    assert.equal(firstPayload.stillRunning, true);
    assert.ok(Date.now() - startMs < 5000, 'should yield immediately on needs_input rather than waiting full waitMs');
    assert.equal(firstPayload.liveSnapshot?.pendingInput?.prompt, 'Choose migration strategy');
    assert.deepEqual(firstPayload.liveSnapshot?.pendingInput?.options, ['safe-blue-green', 'in-place']);

    // 2. Reply via external_worker_run({ sessionId, prompt }) -> broker delivers answer to live app-server -> turn completes
    const secondCall = await mcp.handleToolCall({
      name: 'external_worker_run',
      arguments: { sessionId: firstPayload.sessionId, prompt: 'safe-blue-green', cwd: ws, waitMs: 10_000 }
    });
    const secondPayload = JSON.parse(secondCall.content[0].text);
    assert.equal(secondPayload.ok, true);
    assert.equal(secondPayload.status, 'completed');
    assert.equal(secondPayload.text, 'Migration completed with safe-blue-green');

    await mcp.shutdown({ abortActive: false });
  } finally {
    clearCodexCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server exposes MCP Apps card resource and app-only hidden tools only when client advertises io.modelcontextprotocol/ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-apps-'));
  try {
    // 1. Non-UI client: must NOT receive _meta.ui or app-only hidden tools
    const plainResponses = [];
    const plainServer = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => plainResponses.push(msg),
      service: {
        listWorkers: async () => ({ ok: true, enabled: true, activeWorkers: [], recentWorkers: [] }),
        getWorkerStatus: () => ({ found: true, worker: { sessionId: 'codex_ui1', status: 'running', phase: 'tool', lastMessage: 'Testing card' } }),
        abortWorker: ({ sessionId }) => ({ ok: true, aborted: true, sessionId })
      }
    });
    await plainServer.dispatchMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} }
    });
    await plainServer.dispatchMessage({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} });
    const plainList = plainResponses.find(r => r.id === 11);
    const plainRunTool = plainList.result.tools.find(t => t.name === 'external_worker_run');
    assert.equal(plainRunTool._meta, undefined);
    assert.equal(plainList.result.tools.find(t => t.name === 'ui_get_worker_snapshot'), undefined);
    await plainServer.shutdown({ abortActive: false });

    // 2. UI-capable client (Antigravity MCP Apps): exposes card resource and hidden app tools
    const responses = [];
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => responses.push(msg),
      service: {
        listWorkers: async () => ({ ok: true, enabled: true, activeWorkers: [], recentWorkers: [] }),
        getWorkerStatus: () => ({ found: true, worker: { sessionId: 'codex_ui1', status: 'running', phase: 'tool', lastMessage: 'Testing card' } }),
        abortWorker: ({ sessionId }) => ({ ok: true, aborted: true, sessionId })
      }
    });

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } }
      }
    });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: MCP_APP_CARD_URI } });
    await server.dispatchMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ui_get_worker_snapshot', arguments: { sessionId: 'codex_ui1' } } });

    const initRes = responses.find(r => r.id === 1);
    assert.ok(initRes.result.capabilities.resources);

    const listRes = responses.find(r => r.id === 2);
    const workerTool = listRes.result.tools.find(t => t.name === 'external_worker_run');
    assert.equal(workerTool._meta.ui.resourceUri, MCP_APP_CARD_URI);
    const askTool = listRes.result.tools.find(t => t.name === 'external_ask');
    assert.equal(askTool._meta.ui.resourceUri, MCP_APP_CARD_URI);
    const listTool = listRes.result.tools.find(t => t.name === 'external_list_workers');
    assert.equal(listTool._meta.ui.resourceUri, MCP_APP_CARD_URI);
    const hiddenSnap = listRes.result.tools.find(t => t.name === 'ui_get_worker_snapshot');
    assert.deepEqual(hiddenSnap._meta.ui.visibility, ['app']);
    const hiddenFocus = listRes.result.tools.find(t => t.name === 'ui_focus_worker');
    assert.deepEqual(hiddenFocus._meta.ui.visibility, ['app']);

    const readRes = responses.find(r => r.id === 4);
    assert.equal(readRes.result.contents[0].mimeType, MCP_APP_MIME_TYPE);
    assert.equal(readRes.result.contents[0]._meta?.ui?.prefersBorder, false);
    const html = readRes.result.contents[0].text;
    assert.ok(html.includes('ui/initialize'));
    assert.ok(html.includes('ui/notifications/size-changed'));
    assert.ok(html.includes('ui/notifications/host-context-changed'));
    assert.ok(html.includes('ui/notifications/tool-input'));
    assert.ok(html.includes('ui_get_worker_snapshot'));
    assert.ok(html.includes('ui_focus_worker'));
    assert.ok(html.includes('WORKER_SLOTS'));
    assert.ok(html.includes('VIEW_REGISTRY'));
    assert.ok(html.includes('uiBlocks'));
    assert.equal(html.includes('\u00b7'), false, 'MCP App card must contain zero forbidden middle dots');
    assert.equal(/\bcodex\b/i.test(MCP_APP_CARD_HTML), false, 'MCP App card renderer must stay backend-agnostic (no codex coupling)');
    assert.equal(/\bclaude\b/i.test(MCP_APP_CARD_HTML), false, 'MCP App card renderer must stay backend-agnostic (no claude coupling)');
    assert.equal(MCP_APP_CARD_HTML.includes('configWarning'), false, 'MCP App card renderer must not filter backend-specific warnings');
    assert.equal(MCP_APP_CARD_HTML.includes('suppress_unstable_features_warning'), false, 'MCP App card renderer must not hardcode backend warning strings');
    assert.equal(MCP_APP_CARD_HTML.includes('/^wait/'), false, 'MCP App card renderer must not hardcode backend tool-name filters');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch && scriptMatch[1], 'MCP App card must include inline script');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'MCP App inline script must parse cleanly');

    const snapCall = responses.find(r => r.id === 5);
    const parsed = JSON.parse(snapCall.result.content[0].text);
    assert.equal(parsed.liveSnapshot.lastMessage, 'Testing card');
    assert.equal(snapCall.result.structuredContent?.liveSnapshot?.lastMessage, 'Testing card');
    assert.equal(snapCall.result.structuredContent?._cardView, 'worker');
    assert.equal(snapCall.result.structuredContent?._cardSpec?.schemaVersion, CARD_SPEC_SCHEMA_VERSION);
    assert.equal(snapCall.result.structuredContent?._cardSpec?.view, 'worker');

    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('external_list_workers groups identical model capabilities and preserves non-empty descriptions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compact-list-'));
  try {
    const responses = [];
    const repeatedLevels = [
      { reasoningEffort: 'minimal', description: '' },
      { reasoningEffort: 'low', description: '' },
      { reasoningEffort: 'medium', description: '' },
      { reasoningEffort: 'high', description: '' },
      { reasoningEffort: 'xhigh', description: '' }
    ];
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => responses.push(msg),
      service: {
        listWorkers: async () => ({
          ok: true,
          enabled: true,
          codex: {
            available: true,
            version: '0.174.0',
            models: [
              {
                model: 'gpt-6.2-sol',
                description: 'Fast go-to coding model',
                isDefault: true,
                defaultReasoningEffort: 'low',
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low', description: 'Fast responses' },
                  { reasoningEffort: 'medium', description: 'Balanced depth' }
                ],
                supportedServiceTiers: [{ serviceTier: 'priority', name: 'Fast', description: '2x speed' }],
                contextWindow: null
              },
              {
                model: 'gpt-6.2-astra',
                description: 'Most capable coding model',
                isDefault: false,
                defaultReasoningEffort: 'low',
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low', description: 'Fast responses' },
                  { reasoningEffort: 'medium', description: 'Balanced depth' }
                ],
                supportedServiceTiers: [{ serviceTier: 'priority', name: 'Fast', description: '2x speed' }],
                contextWindow: null
              }
            ]
          },
          companions: [{
            id: 'pi',
            displayName: 'Pi CLI',
            available: true,
            version: '1.8.0',
            capabilities: { efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
            models: [
              ...Array.from({ length: 30 }, (_, i) => ({
                model: `gemini-${i}`,
                contextWindow: 1048576,
                supportedReasoningLevels: repeatedLevels
              })),
              ...Array.from({ length: 10 }, (_, i) => ({
                model: `codex-${i}`,
                contextWindow: 600000,
                supportedReasoningLevels: repeatedLevels
              }))
            ]
          }],
          activeWorkers: [],
          recentWorkers: []
        })
      }
    });
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }
    });
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'external_list_workers', arguments: { includeCompanionCatalog: true } }
    });
    const text = responses.find(r => r.id === 1).result.content[0].text;
    assert.ok(text.length < 4000, `Expected grouped compact output < 4000 chars, got ${text.length}`);
    const parsed = JSON.parse(text);
    assert.equal(parsed.codex.modelCount, 2);
    assert.equal(parsed.codex.modelGroups.length, 1);
    assert.deepEqual(parsed.codex.effortDescriptions, { low: 'Fast responses', medium: 'Balanced depth' });
    assert.deepEqual(parsed.codex.modelGroups[0].efforts, ['low', 'medium']);
    assert.equal(parsed.codex.modelGroups[0].serviceTiers[0].description, '2x speed');
    assert.equal(parsed.codex.modelGroups[0].models[0].description, 'Fast go-to coding model');
    assert.equal(parsed.codex.modelGroups[0].models[1].description, 'Most capable coding model');
    assert.equal(parsed.companions[0].modelCount, 40);
    assert.equal(parsed.companions[0].modelGroups.length, 2);
    assert.equal(parsed.companions[0].modelGroups[0].models.length, 30);
    assert.equal(parsed.companions[0].modelGroups[0].models[0], 'gemini-0');
    assert.equal(parsed.companions[0].modelGroups[1].contextWindow, 600000);
    assert.equal(responses.find(r => r.id === 1).result.structuredContent?._cardSpec?.view, 'catalog');
    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMcpCardSpec projects worker, receipt, batch, and catalog views with bounded whitelisted uiBlocks', () => {
  // 1. Terminal waitOnly pickup -> compact receipt view (prevents duplicate full telemetry card)
  const receipt = buildMcpCardSpec({
    toolName: 'external_worker_run',
    args: { sessionId: 'codex_1', waitOnly: true },
    payload: { sessionId: 'codex_1', role: '代码巡检', status: 'completed', durationMs: 42000 }
  });
  assert.equal(receipt.schemaVersion, CARD_SPEC_SCHEMA_VERSION);
  assert.equal(receipt.view, 'receipt');
  assert.equal(receipt.title, '代码巡检');
  assert.equal(receipt.durationMs, 42000);

  // 2. Non-terminal waitOnly -> still renders full worker view
  const stillLive = buildMcpCardSpec({
    toolName: 'external_worker_run',
    args: { sessionId: 'codex_1', waitOnly: true },
    payload: {
      sessionId: 'codex_1',
      role: '代码巡检',
      status: 'running',
      stillRunning: true,
      model: 'gpt-6-luna',
      permission: 'read-only',
      reasoningEffort: 'medium',
      usage: { inputTokens: 12000, outputTokens: 800, totalTokens: 12800 },
      contextWindow: { usedTokens: 25000, maxTokens: 380000, usedPercent: 6.6, cacheHitPercent: 95 },
      speedTps: 33.2,
      steps: 2,
      liveSnapshot: {
        children: [{ threadId: 'thr_sub_1', nickname: 'worker_slots', status: 'running' }],
        uiBlocks: [
          { type: 'kv', items: [{ label: '后端', value: 'Custom', icon: 'spark' }, { label: '坏图标', value: 'x', icon: '<svg>' }] },
          { type: 'note', text: '自定义说明' },
          { type: 'chips', label: '快捷', items: [{ label: '打开', action: { type: 'focus', sessionId: 'codex_1' } }] },
          { type: 'note', text: '超出第3块会被截断' }
        ]
      }
    }
  });
  assert.equal(stillLive.view, 'worker');
  assert.equal(stillLive.header.canAbort, true);
  assert.equal(stillLive.children[0].label, 'worker_slots');
  assert.equal(stillLive.uiBlocks.length, 3);
  assert.equal(stillLive.uiBlocks[0].items[0].icon, 'spark');
  assert.equal(stillLive.uiBlocks[0].items[1].icon, undefined);

  // 3. Batch wait payloads (results/pending/missing -> quiet single-line receipt in all states)
  const batchWaiting = buildMcpCardSpec({
    toolName: 'external_wait_workers',
    locale: 'zh-CN',
    payload: {
      batchId: 'wave1-polaris-horizon',
      ready: false,
      completedCount: 0,
      pendingCount: 2,
      results: [],
      pending: [
        { sessionId: 's1', role: 'Polaris Engineer', status: 'running', stillRunning: true, durationMs: 5000 },
        { sessionId: 's2', role: 'Horizon Engineer', status: 'running', stillRunning: true, durationMs: 8000 }
      ],
      missing: []
    }
  });
  assert.equal(batchWaiting.view, 'receipt');
  assert.equal(batchWaiting.status, 'running');
  assert.equal(batchWaiting.sessionId, 's1');
  assert.equal(batchWaiting.label, '正在等待 Polaris Engineer、Horizon Engineer（0/2）');

  const batchPartial = buildMcpCardSpec({
    toolName: 'external_wait_workers',
    locale: 'en',
    payload: {
      batchId: 'batch_9',
      ready: true,
      completedCount: 1,
      pendingCount: 1,
      results: [{ sessionId: 's1', role: 'Auditor A', status: 'completed', durationMs: 5000 }],
      pending: [{ sessionId: 's2', role: 'Auditor B', status: 'running', stillRunning: true, durationMs: 8000 }]
    }
  });
  assert.equal(batchPartial.view, 'receipt');
  assert.equal(batchPartial.locale, 'en');
  assert.equal(batchPartial.label, 'Retrieved result from Auditor A, waiting on 1 more');

  const batchDone = buildMcpCardSpec({
    toolName: 'external_wait_workers',
    locale: 'zh-TW',
    payload: {
      batchId: 'batch_9',
      ready: true,
      completedCount: 2,
      pendingCount: 0,
      results: [
        { sessionId: 's1', role: 'spec_auditor', status: 'completed', durationMs: 5000 },
        { sessionId: 's2', role: 'card_auditor', status: 'completed', durationMs: 8000 }
      ],
      pending: []
    }
  });
  assert.equal(batchDone.view, 'receipt');
  assert.equal(batchDone.locale, 'zh-TW');
  assert.deepEqual(batchDone.titles, ['spec_auditor', 'card_auditor']);
  assert.equal(batchDone.durationMs, 8000);

  // 4. English locale worker pill/metric localization
  const enWorker = buildMcpCardSpec({
    toolName: 'external_worker_run',
    locale: 'en-US',
    payload: {
      sessionId: 'w_en',
      role: 'Audit',
      status: 'completed',
      permission: 'read-only',
      steps: 2
    }
  });
  assert.equal(enWorker.locale, 'en');
  assert.equal(enWorker.header.pills[0].text, 'Read-only');
  assert.equal(enWorker.metrics[0].value, '2 steps');
});

test('mcp-app-kit sanitizes typography, resolves live Sidecar + settings env, and builds reusable card HTML for other cards', async () => {
  clearMcpCardEnvCache();
  // 1. Typography sanitizer clamps sizes and strips unsafe CSS tokens
  const clean = normalizeUiTypography({
    baseFontSize: 99,
    stepFontSize: 15,
    stepColor: 'rgb(107, 114, 128)',
    fontFamily: '"Google Sans Flex", "Google Sans", sans-serif; background: red;',
    compact: true
  });
  assert.equal(clean.baseFontSize, 22);
  assert.equal(clean.stepFontSize, 15);
  assert.equal(clean.stepColor, 'rgb(107, 114, 128)');
  assert.equal(clean.fontFamily.includes(';'), false);
  assert.ok(clean.fontFamily.includes('PingFang SC'), 'Latin-only font stack must include CJK fallback');
  assert.equal(clean.compact, true);
  assert.equal(normalizeUiTypography({ stepColor: 'red; position:fixed' }).stepColor, undefined);

  // 2. resolveMcpCardEnv merges settings.json + live Sidecar /ui-typography
  const dir = mkdtempSync(join(tmpdir(), 'agy-kit-env-'));
  try {
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      language: 'zh-CN',
      customFont: 'MiSans',
      compact: true
    }), 'utf8');
    const fakeToken = 'a'.repeat(48);
    writeFileSync(join(dir, 'runtime', `${process.pid}-00000000-0000-0000-0000-000000000001.json`), JSON.stringify({
      id: 'agy-powertools',
      version: '2.20.1',
      port: 49999,
      token: fakeToken
    }), 'utf8');

    const env = await resolveMcpCardEnv({
      dataDir: dir,
      fetchFn: async (url, opts) => {
        assert.equal(url, 'http://127.0.0.1:49999/ui-typography');
        assert.equal(opts.headers.authorization, `Bearer ${fakeToken}`);
        return {
          ok: true,
          json: async () => ({
            ok: true,
            typography: {
              baseFontSize: 15,
              stepFontSize: 14,
              stepColor: 'rgb(107, 114, 128)',
              fontFamily: 'MiSans, system-ui, sans-serif',
              compact: false
            }
          })
        };
      }
    });
    assert.equal(env.locale, 'zh-CN');
    assert.equal(env.ui.baseFontSize, 15);
    assert.equal(env.ui.stepFontSize, 14);
    assert.equal(env.ui.stepColor, 'rgb(107, 114, 128)');
    assert.equal(env.ui.compact, false);

    // 3. Any other card can call buildInlineReceiptSpec + createMcpAppHtml
    const receipt = buildInlineReceiptSpec({
      titles: ['Task A', 'Task B'],
      status: 'completed',
      indent: 8,
      emoji: '✨',
      icon: 'check',
      iconTone: 'ok',
      svg: { viewBox: '0 0 16 16', paths: ['M3 8.5l3 3 7-7', '<script>alert(1)</script>'] },
      locale: env.locale,
      ui: env.ui
    });
    assert.equal(receipt.view, 'receipt');
    assert.deepEqual(receipt.titles, ['Task A', 'Task B']);
    assert.equal(receipt.ui.stepFontSize, 14);
    assert.equal(receipt.indent, 8);
    assert.equal(receipt.emoji, '✨');
    assert.equal(receipt.icon, 'check');
    assert.equal(receipt.iconTone, 'ok');
    assert.deepEqual(receipt.svg, { viewBox: '0 0 16 16', paths: ['M3 8.5l3 3 7-7'] });

    const otherHtml = createMcpAppHtml({
      title: 'Other Plugin Card',
      script: '(() => { const kit = window.__ptMcpKit; kit.applyUiTypography({ baseFontSize: 15 }); })();'
    });
    assert.ok(otherHtml.includes('renderInlineReceipt'));
    assert.ok(otherHtml.includes('applyUiTypography'));
    assert.equal(otherHtml.includes('\u00b7'), false);
    const m = otherHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.doesNotThrow(() => new Function(m[1]));

    const workerHtml = MCP_APP_CARD_HTML;
    assert.ok(workerHtml.includes('const hasRunning = all.some('));
    assert.ok(workerHtml.includes('for (const ch of all) wrap.append(makeChildChip(ch));'));
    assert.equal(workerHtml.includes('for (const ch of done)'), false);
    assert.ok(workerHtml.includes('snapshotInFlight'));
    assert.ok(workerHtml.includes('void APP_ACTIONS.snapshot(spec.sessionId)'));
    assert.equal(workerHtml.includes('\u00b7'), false);
  } finally {
    clearMcpCardEnvCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ui_get_worker_snapshot returns terminal completed status and frozen duration for finished workers in recent status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ui-snap-terminal-'));
  try {
    const responses = [];
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => responses.push(msg),
      service: {
        getWorkerStatus: ({ sessionId }) => ({
          ok: true,
          found: sessionId === 'codex_done_1',
          worker: sessionId === 'codex_done_1'
            ? {
                sessionId: 'codex_done_1',
                backend: 'codex',
                role: 'Polaris Engineer',
                model: 'gpt-6.2-sol',
                status: 'completed',
                phase: 'completed',
                startedAt: Date.now() - 1_600_000,
                durationMs: 639_394,
                step: 7,
                usage: { inputTokens: 4_200_000, cachedInputTokens: 4_100_000, outputTokens: 100_000, totalTokens: 4_300_000 },
                children: [{ threadId: 'thr_c1', nickname: 'contract', status: 'completed' }]
              }
            : null,
          active: [],
          recent: []
        }),
        getSessionDetail: () => ({
          ok: true,
          session: {
            sessionId: 'codex_done_1',
            backend: 'codex',
            role: 'Polaris Engineer',
            model: 'gpt-6.2-sol',
            status: 'completed',
            phase: 'completed',
            durationMs: 639_394,
            step: 7,
            usage: { inputTokens: 4_200_000, cachedInputTokens: 4_100_000, outputTokens: 100_000, totalTokens: 4_300_000 },
            children: [{ threadId: 'thr_c1', nickname: 'contract', status: 'completed' }],
            turns: [{ id: 't0', durationMs: 639_394, steps: Array.from({ length: 7 }, (_, i) => ({ index: i + 1 })), finalText: 'Done' }]
          }
        })
      }
    });
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }
    });
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ui_get_worker_snapshot', arguments: { sessionId: 'codex_done_1' } }
    });
    const res = responses.find(r => r.id === 1).result;
    const payload = JSON.parse(res.content[0].text);
    const spec = res.structuredContent?._cardSpec;
    assert.equal(payload.status, 'completed');
    assert.equal(payload.stillRunning, undefined);
    assert.equal(payload.durationMs, 639_394);
    assert.equal(spec?.view, 'worker');
    assert.equal(spec?.header?.status, 'completed');
    assert.equal(spec?.header?.canAbort, false);
    assert.equal(spec?.header?.durationMs, 639_394);
    assert.equal(spec?.children?.length, 1);
    assert.equal(spec?.children?.[0]?.label, 'contract');
    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ui_get_worker_snapshot reports stale cleanly and ui_resume_worker resumes disconnected sessions preserving cwd/parentConversationId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ui-stale-resume-'));
  try {
    const responses = [];
    const resumedCalls = [];
    let isResumed = false;
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      writeMessage: msg => responses.push(msg),
      service: {
        getWorkerStatus: ({ sessionId }) => {
          const worker = sessionId === 'codex_stale_1'
            ? {
                sessionId: 'codex_stale_1',
                backend: 'codex',
                role: 'Atelier Engineer',
                model: 'gpt-6.2-sol',
                status: isResumed ? 'running' : 'stale',
                phase: isResumed ? 'thinking' : 'running',
                startedAt: Date.now() - 900_000,
                durationMs: 120_000,
                step: 2,
                codexThreadId: 'thr_saved_123'
              }
            : null;
          return {
            ok: true,
            found: Boolean(worker),
            worker,
            active: worker ? [worker] : [],
            recent: []
          };
        },
        getSessionDetail: () => ({
          ok: true,
          session: {
            sessionId: 'codex_stale_1',
            parentConversationId: 'conv_orig_9',
            backend: 'codex',
            role: 'Atelier Engineer',
            model: 'gpt-6.2-sol',
            cwd: dir,
            status: 'running',
            codexThreadId: 'thr_saved_123',
            durationMs: 120_000,
            step: 2,
            turns: [{ id: 't0', steps: [{ index: 1 }, { index: 2 }] }]
          }
        }),
        runWorker: async opts => {
          resumedCalls.push(opts);
          isResumed = true;
          await new Promise(r => setTimeout(r, 40));
          return {
            ok: true,
            sessionId: 'codex_stale_1',
            status: 'completed',
            role: 'Atelier Engineer',
            text: 'Recovered and finished',
            durationMs: 40
          };
        }
      }
    });

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }
    });
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    });
    const tools = responses.find(r => r.id === 1).result.tools;
    const resumeTool = tools.find(t => t.name === 'ui_resume_worker');
    assert.ok(resumeTool, 'ui_resume_worker must be advertised for MCP App clients');
    assert.deepEqual(resumeTool._meta?.ui?.visibility, ['app']);

    // 1. Stale snapshot must report status=stale with canResume=true and warn alert (never "Worker ended with status: running")
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ui_get_worker_snapshot', arguments: { sessionId: 'codex_stale_1' } }
    });
    const staleRes = responses.find(r => r.id === 2).result;
    const stalePayload = JSON.parse(staleRes.content[0].text);
    const staleSpec = staleRes.structuredContent?._cardSpec;
    assert.equal(stalePayload.status, 'stale');
    assert.equal(stalePayload.resumable, true);
    assert.equal(stalePayload.error.includes('status: running'), false);
    assert.equal(staleSpec?.header?.status, 'stale');
    assert.equal(staleSpec?.header?.canAbort, false);
    assert.equal(staleSpec?.header?.canResume, true);
    assert.equal(staleSpec?.alert?.level, 'warn');

    // 2. Clicking Resume calls ui_resume_worker and restarts background execution with original cwd
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ui_resume_worker', arguments: { sessionId: 'codex_stale_1' } }
    });
    const resumeRes = responses.find(r => r.id === 3).result;
    const resumePayload = JSON.parse(resumeRes.content[0].text);
    const resumeSpec = resumeRes.structuredContent?._cardSpec;
    assert.equal(resumePayload.ok, true);
    assert.equal(resumePayload.status, 'running');
    assert.equal(resumeSpec?.header?.status, 'running');
    assert.equal(resumeSpec?.header?.canResume, false);
    assert.equal(resumedCalls.length, 1);
    assert.equal(resumedCalls[0].sessionId, 'codex_stale_1');
    assert.equal(resumedCalls[0].cwd, dir);

    await server.shutdown({ abortActive: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('externalWakeupMode supports agent-timer freedom and push periodic progress keepalive without consuming completion wake', async () => {
  const { normalizeSettings } = await import('../lib/settings.mjs');
  const { readExternalWakeupPolicy } = await import('../lib/external-wakeup.mjs');

  // 1. Settings validation & clamping
  assert.equal(normalizeSettings({ externalWakeupMode: 'agent-timer' }).externalWakeupMode, 'agent-timer');
  assert.equal(normalizeSettings({ externalWakeupMode: 'hybrid' }).externalWakeupMode, 'hybrid');
  assert.equal(normalizeSettings({ externalWakeupMode: 'bogus' }).externalWakeupMode, 'push');
  assert.equal(normalizeSettings({ externalWakeupIntervalSec: 0 }).externalWakeupIntervalSec, 0);
  assert.equal(normalizeSettings({ externalWakeupIntervalSec: 25 }).externalWakeupIntervalSec, 60);
  assert.equal(normalizeSettings({ externalWakeupIntervalSec: 240 }).externalWakeupIntervalSec, 240);
  assert.equal(normalizeSettings({ externalWakeupIntervalSec: 9999 }).externalWakeupIntervalSec, 3600);

  // 2. agent-timer mode disables automatic push and instructs agent to set its own schedule timer
  const dirAgent = mkdtempSync(join(tmpdir(), 'agy-wake-agent-timer-'));
  try {
    writeFileSync(join(dirAgent, 'settings.json'), JSON.stringify({
      externalSubagents: true,
      externalWakeupMode: 'agent-timer',
      externalWakeupIntervalSec: 240
    }), 'utf8');
    assert.deepEqual(readExternalWakeupPolicy(dirAgent), { enabled: true, mode: 'agent-timer', intervalSec: 240 });

    const responses = [];
    let releaseWorker;
    const server = createExternalAgentMcpServer({
      dataDir: dirAgent,
      env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: 'conv_timer_1', ANTIGRAVITY_AGENTAPI_EXE: '/bin/echo', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
      writeMessage: msg => responses.push(msg),
      service: {
        runWorker: () => new Promise(resolve => {
          releaseWorker = () => resolve({ ok: true, sessionId: 'codex_at_1', status: 'completed', text: 'done' });
        }),
        getWorkerStatus: () => ({ ok: true, found: false }),
        getSessionDetail: () => ({ ok: false })
      }
    });
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'external_worker_run', arguments: { prompt: 'Long task', cwd: dirAgent, waitMs: 0 } }
    });
    const payload = JSON.parse(responses.find(r => r.id === 1).result.content[0].text);
    assert.equal(payload.wakeArmed, false);
    assert.equal(payload.wakeMode, 'agent_timer');
    assert.equal(payload.wakeFallbackReason, 'agent_timer_mode');
    releaseWorker();
    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dirAgent, { recursive: true, force: true });
  }

  // 3. push mode with non-zero intervalSec sends periodic External Worker Progress AND still delivers final External Worker Ready
  const dirPush = mkdtempSync(join(tmpdir(), 'agy-wake-push-interval-'));
  try {
    writeFileSync(join(dirPush, 'settings.json'), JSON.stringify({
      externalSubagents: true,
      externalWakeupMode: 'push',
      externalWakeupIntervalSec: 240
    }), 'utf8');

    const sentMessages = [];
    const responses = [];
    let finishWorker;
    const server = createExternalAgentMcpServer({
      dataDir: dirPush,
      env: {
        ...process.env,
        ANTIGRAVITY_CONVERSATION_ID: 'conv_push_1',
        ANTIGRAVITY_AGENTAPI_EXE: '/fake/agy',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387'
      },
      execFileFn: (_exe, args, _opts, cb) => {
        const titleIdx = args.indexOf('--title');
        sentMessages.push({ title: titleIdx >= 0 ? args[titleIdx + 1] : '', content: args[args.length - 1] });
        cb(null, { stdout: '', stderr: '' });
      },
      heartbeatIntervalMsOverride: 30,
      maxHeartbeatTicks: 2,
      writeMessage: msg => responses.push(msg),
      service: {
        allocateSessionId: () => 'codex_hb_1',
        runWorker: () => new Promise(resolve => {
          finishWorker = () => resolve({ ok: true, sessionId: 'codex_hb_1', status: 'completed', role: 'Deep Worker', text: 'all done' });
        }),
        getWorkerStatus: () => ({ ok: true, found: true, worker: { sessionId: 'codex_hb_1', status: 'running', role: 'Deep Worker' } }),
        getSessionDetail: () => ({ ok: false })
      }
    });

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'external_worker_run', arguments: { prompt: 'Run long job', cwd: dirPush, role: 'Deep Worker', waitMs: 0 } }
    });
    const yieldPayload = JSON.parse(responses.find(r => r.id === 1).result.content[0].text);
    assert.equal(yieldPayload.wakeArmed, true);
    assert.equal(yieldPayload.wakeMode, 'push');
    assert.equal(yieldPayload.heartbeatIntervalSec, 240);

    // Wait for 2 progress heartbeats (capped at maxHeartbeatTicks=2)
    await new Promise(r => setTimeout(r, 110));
    const progressMsgs = sentMessages.filter(m => m.title === 'External Worker Progress');
    assert.equal(progressMsgs.length, 2, `Expected 2 capped progress heartbeats, got ${progressMsgs.length}`);
    assert.ok(progressMsgs[0].content.includes('"event":"external_worker_progress"'));

    // Now finish the worker -> final External Worker Ready must still be dispatched!
    finishWorker();
    await new Promise(r => setTimeout(r, 60));
    const readyMsgs = sentMessages.filter(m => m.title === 'External Worker Ready');
    assert.equal(readyMsgs.length, 1, 'Completion wake must still fire after periodic progress heartbeats');

    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dirPush, { recursive: true, force: true });
  }

  // 4. hybrid mode arms completion push + fallback ceiling while allowing main agent shorter TimerCondition: "any" timer
  const dirHybrid = mkdtempSync(join(tmpdir(), 'agy-wake-hybrid-'));
  try {
    writeFileSync(join(dirHybrid, 'settings.json'), JSON.stringify({
      externalSubagents: true,
      externalWakeupMode: 'hybrid',
      externalWakeupIntervalSec: 240
    }), 'utf8');
    assert.deepEqual(readExternalWakeupPolicy(dirHybrid), { enabled: true, mode: 'hybrid', intervalSec: 240 });

    const sentMessages = [];
    const responses = [];
    let finishHybrid;
    const server = createExternalAgentMcpServer({
      dataDir: dirHybrid,
      env: {
        ...process.env,
        ANTIGRAVITY_CONVERSATION_ID: 'conv_hybrid_1',
        ANTIGRAVITY_AGENTAPI_EXE: '/fake/agy',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387'
      },
      execFileFn: (_exe, args, _opts, cb) => {
        const titleIdx = args.indexOf('--title');
        sentMessages.push({ title: titleIdx >= 0 ? args[titleIdx + 1] : '', content: args[args.length - 1] });
        cb(null, { stdout: '', stderr: '' });
      },
      heartbeatIntervalMsOverride: 30,
      maxHeartbeatTicks: 1,
      writeMessage: msg => responses.push(msg),
      service: {
        allocateSessionId: () => 'codex_hyb_1',
        listWorkers: async () => ({ ok: true, enabled: true, activeWorkers: [], recentWorkers: [] }),
        runWorker: () => new Promise(resolve => {
          finishHybrid = () => resolve({ ok: true, sessionId: 'codex_hyb_1', status: 'completed', role: 'Hybrid Worker', text: 'hybrid done' });
        }),
        getWorkerStatus: () => ({ ok: true, found: true, worker: { sessionId: 'codex_hyb_1', status: 'running', role: 'Hybrid Worker' } }),
        getSessionDetail: () => ({ ok: false })
      }
    });

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'external_list_workers', arguments: {} }
    });
    const listPayload = JSON.parse(responses.find(r => r.id === 10).result.content[0].text);
    assert.equal(listPayload.wakeupCapability.enabled, true);
    assert.equal(listPayload.wakeupCapability.mode, 'hybrid');
    assert.equal(listPayload.wakeupCapability.intervalSec, 240);

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'external_worker_run', arguments: { prompt: 'Hybrid task', cwd: dirHybrid, role: 'Hybrid Worker', waitMs: 0 } }
    });
    const runPayload = JSON.parse(responses.find(r => r.id === 11).result.content[0].text);
    assert.equal(runPayload.wakeArmed, true);
    assert.equal(runPayload.wakeMode, 'hybrid');
    assert.equal(runPayload.heartbeatIntervalSec, 240);
    assert.match(runPayload.message, /TimerCondition: "any"/);

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'external_wait_workers', arguments: { batchId: runPayload.batchId, waitMs: 0 } }
    });
    const waitPayload = JSON.parse(responses.find(r => r.id === 12).result.content[0].text);
    assert.equal(waitPayload.wakeArmed, true);
    assert.equal(waitPayload.wakeMode, 'hybrid');
    assert.equal(waitPayload.heartbeatIntervalSec, 240);

    await new Promise(r => setTimeout(r, 70));
    assert.equal(sentMessages.filter(m => m.title === 'External Worker Progress').length, 1);

    finishHybrid();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(sentMessages.filter(m => m.title === 'External Worker Ready').length, 1);

    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dirHybrid, { recursive: true, force: true });
  }
});

test('external_stop_worker stops active worker, suppresses single-worker wakeups, guards cross-chat stops, and builds inline receipt cards', async () => {
  const { readBatch } = await import('../lib/external-wakeup.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'agy-stop-worker-'));
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      externalSubagents: true,
      externalWakeupMode: 'push',
      externalWakeupIntervalSec: 0
    }), 'utf8');

    const abortedIds = [];
    const responses = [];
    let settleWorker;
    let workerRunning = true;
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      env: {
        ...process.env,
        ANTIGRAVITY_CONVERSATION_ID: 'conv_owner_A',
        ANTIGRAVITY_AGENTAPI_EXE: '/fake/agy',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387'
      },
      execFileFn: (_exe, _args, _opts, cb) => cb(null, { stdout: '', stderr: '' }),
      writeMessage: msg => responses.push(msg),
      service: {
        allocateSessionId: () => 'codex_stop_1',
        runWorker: () => new Promise(resolve => {
          settleWorker = (status = 'aborted') => {
            workerRunning = false;
            resolve({ ok: status === 'completed', sessionId: 'codex_stop_1', status, role: 'Refactor Worker', model: 'gpt-6.2-sol', text: '' });
          };
        }),
        abortWorker: ({ sessionId }) => {
          abortedIds.push(sessionId);
          if (sessionId === 'codex_stop_1') settleWorker('aborted');
          return { ok: true, sessionId, inProcess: true };
        },
        getWorkerStatus: ({ sessionId }) => {
          if (sessionId === 'codex_stop_1') {
            return {
              ok: true,
              found: true,
              worker: {
                sessionId: 'codex_stop_1',
                parentConversationId: 'conv_owner_A',
                role: 'Refactor Worker',
                model: 'gpt-6.2-sol',
                status: workerRunning ? 'running' : 'aborted',
                durationMs: 12000
              }
            };
          }
          if (sessionId === 'codex_other_chat') {
            return {
              ok: true,
              found: true,
              worker: {
                sessionId: 'codex_other_chat',
                parentConversationId: 'conv_owner_B',
                role: 'Other Chat Worker',
                status: 'running',
                durationMs: 5000
              }
            };
          }
          return { ok: true, found: false };
        },
        getSessionDetail: () => ({ ok: false })
      }
    });

    // Initialize with UI support so structuredContent._cardSpec is generated
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }
    });

    // 1. Launch active worker in conv_owner_A (arms a single-worker wakeup batch)
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'external_worker_run', arguments: { prompt: 'Work', cwd: dir, role: 'Refactor Worker', waitMs: 0 } }
    });
    const runRes = JSON.parse(responses.find(r => r.id === 2).result.content[0].text);
    assert.equal(runRes.wakeArmed, true);
    assert.equal(readBatch({ dataDir: dir, batchId: runRes.batchId })?.state, 'armed');

    // 2. Cross-conversation stop without force is denied with error receipt card
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'external_stop_worker', arguments: { sessionId: 'codex_other_chat' } }
    });
    const crossResp = responses.find(r => r.id === 3).result;
    const crossPayload = JSON.parse(crossResp.content[0].text);
    assert.equal(crossResp.isError, true);
    assert.equal(crossPayload.code, 'cross-conversation-denied');
    assert.equal(crossResp.structuredContent?._cardView, 'receipt');
    assert.equal(crossResp.structuredContent?._cardSpec?.icon, 'error');
    assert.equal(abortedIds.length, 0);

    // 3. Cross-conversation stop WITH force: true succeeds
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'external_stop_worker', arguments: { sessionId: 'codex_other_chat', force: true, reason: 'User requested' } }
    });
    const forcePayload = JSON.parse(responses.find(r => r.id === 4).result.content[0].text);
    assert.equal(forcePayload.ok, true);
    assert.equal(forcePayload.stopped, true);
    assert.deepEqual(abortedIds, ['codex_other_chat']);

    // 4. Stopping own active worker aborts it, marks single-worker wakeup batch acked, and returns warn receipt card
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'external_stop_worker', arguments: { sessionId: 'codex_stop_1', reason: 'Task cancelled' } }
    });
    const stopResp = responses.find(r => r.id === 5).result;
    const stopPayload = JSON.parse(stopResp.content[0].text);
    assert.equal(stopPayload.ok, true);
    assert.equal(stopPayload.stopped, true);
    assert.equal(stopPayload.status, 'aborted');
    assert.equal(readBatch({ dataDir: dir, batchId: runRes.batchId })?.state, 'acked');
    assert.equal(stopResp.structuredContent?._cardView, 'receipt');
    assert.equal(stopResp.structuredContent?._cardSpec?.icon, 'warn');
    assert.match(stopResp.structuredContent?._cardSpec?.label || '', /Refactor Worker/);

    // 5. Calling stop again on the already-aborted worker is idempotent with info receipt
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'external_stop_worker', arguments: { sessionId: 'codex_stop_1' } }
    });
    const idemResp = responses.find(r => r.id === 6).result;
    const idemPayload = JSON.parse(idemResp.content[0].text);
    assert.equal(idemPayload.ok, true);
    assert.equal(idemPayload.alreadyStopped, true);
    assert.equal(idemPayload.stopped, false);
    assert.equal(idemResp.structuredContent?._cardSpec?.icon, 'info');

    // 6. Verify English receipt label formatting
    const enSpec = buildMcpCardSpec({
      toolName: 'external_stop_worker',
      payload: stopPayload,
      locale: 'en'
    });
    assert.equal(enSpec?.view, 'receipt');
    assert.equal(enSpec?.label, 'Stopped Refactor Worker');

    await server.shutdown({ abortActive: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
