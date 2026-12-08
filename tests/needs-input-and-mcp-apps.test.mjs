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

  // 3. Batch view (still running -> batch, all completed -> compact multi-title receipt)
  const batch = buildMcpCardSpec({
    toolName: 'external_wait_workers',
    locale: 'en',
    payload: {
      batchId: 'batch_9',
      pendingCount: 1,
      members: [
        { sessionId: 's1', role: 'A', status: 'completed', durationMs: 5000 },
        { sessionId: 's2', role: 'B', status: 'running', stillRunning: true, durationMs: 8000 }
      ]
    }
  });
  assert.equal(batch.view, 'batch');
  assert.equal(batch.locale, 'en');
  assert.equal(batch.completedCount, 1);
  assert.equal(batch.totalCount, 2);
  assert.equal(batch.status, 'running');

  const batchDone = buildMcpCardSpec({
    toolName: 'external_wait_workers',
    locale: 'zh-TW',
    payload: {
      batchId: 'batch_9',
      pendingCount: 0,
      members: [
        { sessionId: 's1', role: 'spec_auditor', status: 'completed', durationMs: 5000 },
        { sessionId: 's2', role: 'card_auditor', status: 'completed', durationMs: 8000 }
      ]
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
      locale: env.locale,
      ui: env.ui
    });
    assert.equal(receipt.view, 'receipt');
    assert.deepEqual(receipt.titles, ['Task A', 'Task B']);
    assert.equal(receipt.ui.stepFontSize, 14);

    const otherHtml = createMcpAppHtml({
      title: 'Other Plugin Card',
      script: '(() => { const kit = window.__ptMcpKit; kit.applyUiTypography({ baseFontSize: 15 }); })();'
    });
    assert.ok(otherHtml.includes('renderInlineReceipt'));
    assert.ok(otherHtml.includes('applyUiTypography'));
    assert.equal(otherHtml.includes('\u00b7'), false);
    const m = otherHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.doesNotThrow(() => new Function(m[1]));
  } finally {
    clearMcpCardEnvCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
