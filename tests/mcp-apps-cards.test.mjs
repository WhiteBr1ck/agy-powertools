import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  buildInlineReceiptSpec,
  clearMcpCardEnvCache,
  normalizeCardLocale,
  normalizeUiTypography,
  resolveMcpCardEnv
} from '../lib/mcp-app-kit.mjs';
import {
  MCP_APP_CARD_HTML,
  MCP_APP_CARD_URI,
  MCP_APP_MIME_TYPE
} from '../lib/mcp-app-card.mjs';
import { buildMcpCardSpec } from '../lib/mcp-app-spec.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';

function makeTempDir(prefix = 'agy-mcp-cards-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeService({ liveMap = new Map(), detailMap = new Map(), listPayload = null } = {}) {
  return {
    listWorkers: async () => listPayload || {
      ok: true,
      enabled: true,
      configured: {
        backend: 'codex',
        target: 'codex::gpt-5.4',
        permissionCeiling: 'workspace-exec',
        allowModelOverride: true,
        reasoningEffort: 'medium'
      },
      codex: { available: true, version: '0.178.0', models: [{ model: 'gpt-5.4' }] },
      claude: { available: false, probed: false, models: [] },
      companions: [],
      providers: [{ id: 'p1', name: 'OpenAI', protocol: 'openai', models: ['gpt-5'] }],
      activeWorkers: [],
      recentWorkers: []
    },
    ask: async () => ({
      ok: true,
      backend: 'codex',
      model: 'gpt-5.4',
      providerName: 'OpenAI Codex',
      reasoningEffort: 'low',
      text: 'OK',
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      durationMs: 420
    }),
    runWorker: async () => ({
      ok: true,
      backend: 'api',
      sessionId: 'ext_card_run1',
      runId: 'run_card_1',
      parentConversationId: 'conv_owner_1',
      role: 'Code Reviewer',
      model: 'gpt-5.4',
      providerName: 'OpenAI',
      permission: 'read-only',
      status: 'completed',
      text: 'All checks passed.',
      usage: { inputTokens: 500, outputTokens: 80, totalTokens: 580 },
      durationMs: 1200
    }),
    getWorkerStatus: ({ sessionId }) => {
      const worker = liveMap.get(sessionId) || null;
      return worker ? { found: true, worker } : { found: false, worker: null };
    },
    getSessionDetail: ({ sessionId }) => {
      const session = detailMap.get(sessionId) || null;
      return session ? { ok: true, session } : { ok: false, error: 'not found' };
    },
    abortWorker: () => ({ ok: true, signaled: true, status: 'aborted' }),
    steerWorker: ({ sessionId, replyTo }) => ({
      ok: true,
      sessionId,
      ...(replyTo ? { resolvedQuestionId: replyTo } : {})
    }),
    worktreeAction: async ({ sessionId, action, strategy }) => ({
      ok: true,
      sessionId,
      action,
      ...(strategy ? { strategy } : {}),
      worktree: { branch: `agy-worker/${sessionId}` },
      changedFiles: ['src/app.js'],
      aheadCommits: 1
    })
  };
}

test('MCP_APP_CARD_HTML compiles cleanly and stays strictly read-only with 1-hop postMessage', () => {
  const scripts = [...MCP_APP_CARD_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new Function(scripts[0]));

  assert.match(MCP_APP_CARD_HTML, /agy-powertools:card-request/);
  assert.match(MCP_APP_CARD_HTML, /agy-powertools:card-response/);
  assert.match(MCP_APP_CARD_HTML, /ui_get_worker_snapshot/);

  assert.doesNotMatch(MCP_APP_CARD_HTML, /ui_abort_worker/);
  assert.doesNotMatch(MCP_APP_CARD_HTML, /ui_resume_worker/);
  assert.doesNotMatch(MCP_APP_CARD_HTML, /ui_focus_worker/);
  assert.doesNotMatch(MCP_APP_CARD_HTML, /ui\/message/);
  assert.doesNotMatch(MCP_APP_CARD_HTML, /inline-stop|inline-resume/);
});

test('resolveMcpCardEnv reads settings.json without HTTP sidecar probes and caches cleanly', async () => {
  const dir = makeTempDir();
  try {
    clearMcpCardEnvCache();
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      language: 'zh-TW',
      customFont: 'Inter',
      customFontWeight: 500,
      compact: true
    }), 'utf8');

    const envRes = await resolveMcpCardEnv({ dataDir: dir });
    assert.equal(envRes.locale, 'zh-TW');
    assert.equal(envRes.ui.compact, true);
    assert.equal(envRes.ui.customFontWeight, 500);
    assert.match(envRes.ui.fontFamily, /Inter/);
    assert.equal(normalizeCardLocale('en-US'), 'en');
    assert.deepEqual(normalizeUiTypography({ baseFontSize: 13.4, stepColor: '#123456' }), {
      baseFontSize: 13.4,
      stepColor: '#123456'
    });
  } finally {
    clearMcpCardEnvCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMcpCardSpec builds read-only cards and 8px receipts for all 7 external subagent tools', () => {
  const catalog = buildMcpCardSpec({
    toolName: 'external_list_workers',
    payload: {
      ok: true,
      enabled: true,
      configured: { target: 'codex::gpt-5.4', permissionCeiling: 'workspace-exec', allowModelOverride: true },
      codex: { available: true, version: '0.178.0', models: [{ model: 'gpt-5.4' }] },
      companions: [{ id: 'pi', displayName: 'Pi CLI', available: true, models: [{ model: 'default' }] }],
      providers: [],
      activeWorkers: [],
      wakeupCapability: { nativePushAvailable: true }
    },
    locale: 'zh-CN'
  });
  assert.equal(catalog.view, 'catalog');
  assert.equal(catalog.backends.length, 2);

  const worker = buildMcpCardSpec({
    toolName: 'external_worker_run',
    payload: {
      ok: true,
      sessionId: 'ext_worker_01',
      role: 'Refactor',
      model: 'gpt-5.4',
      status: 'running',
      stillRunning: true,
      permission: 'workspace-write',
      worktree: { isolated: true, branch: 'agy-worker/ext_worker_01' },
      pendingQuestion: { id: 'q_1', question: 'Keep legacy flag?', options: ['Yes', 'No'] },
      childAgents: [
        { childId: 'child_a', nickname: 'subagent_a', model: 'gpt-6-luna', status: 'running', currentTool: 'shell' },
        { childId: 'child_b', role: 'verifier', model: 'gpt-6-luna', status: 'completed' },
        { childId: 'child_c', nickname: 'same_model', model: 'gpt-5.4', status: 'completed' }
      ],
      usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 }
    },
    locale: 'en'
  });
  assert.equal(worker.view, 'worker');
  assert.equal(worker.canFocus, true);
  assert.equal('canAbort' in worker.header, false);
  assert.equal('canResume' in worker.header, false);
  assert.ok(worker.header.pills.some(p => p.text === 'worktree'));
  assert.equal(worker.pendingInput.prompt, 'Keep legacy flag?');
  assert.deepEqual(worker.pendingInput.options, ['Yes', 'No']);
  assert.equal(worker.children.length, 3);
  assert.equal(worker.children[0].id, 'child_a');
  assert.equal(worker.children[0].label, 'subagent_a');
  assert.equal(worker.children[0].currentTool, 'shell');
  assert.equal(worker.children[1].label, 'verifier');
  assert.equal(worker.children[1].currentTool, 'gpt-6-luna');
  assert.equal(worker.children[2].label, 'same_model');
  assert.equal(worker.children[2].currentTool, '');
  assert.equal(worker.children[2].model, 'gpt-5.4');

  const pickup = buildMcpCardSpec({
    toolName: 'external_worker_run',
    args: { waitOnly: true },
    payload: { ok: true, sessionId: 'ext_worker_01', role: 'Refactor', status: 'completed', durationMs: 2400 },
    locale: 'zh-CN'
  });
  assert.equal(pickup.view, 'receipt');
  assert.equal(pickup.icon, 'check');

  const ask = buildMcpCardSpec({
    toolName: 'external_ask',
    payload: { ok: true, model: 'gpt-5.4', status: 'completed', durationMs: 300 },
    locale: 'en'
  });
  assert.equal(ask.view, 'worker');
  assert.equal(ask.canFocus, false);

  const waitReceipt = buildMcpCardSpec({
    toolName: 'external_wait_workers',
    payload: {
      ok: true,
      pendingCount: 1,
      completedCount: 1,
      pending: [{ sessionId: 'ext_a', role: 'Backend', status: 'running' }],
      results: [{ sessionId: 'ext_b', role: 'Tests', status: 'completed' }]
    },
    locale: 'en'
  });
  assert.equal(waitReceipt.view, 'receipt');
  assert.equal(waitReceipt.icon, 'clock');

  const stopReceipt = buildMcpCardSpec({
    toolName: 'external_stop_worker',
    payload: { ok: true, sessionId: 'ext_a', aborted: true, status: 'aborted' },
    locale: 'en'
  });
  assert.equal(stopReceipt.view, 'receipt');
  assert.equal(stopReceipt.icon, 'warn');

  const steerReceipt = buildMcpCardSpec({
    toolName: 'external_steer_worker',
    payload: { ok: true, sessionId: 'ext_a', resolvedQuestionId: 'q_1' },
    locale: 'en'
  });
  assert.equal(steerReceipt.view, 'receipt');
  assert.match(steerReceipt.label, /Replied to question/);

  const worktreeReceipt = buildMcpCardSpec({
    toolName: 'external_worktree_action',
    args: { action: 'merge', strategy: 'apply' },
    payload: { ok: true, sessionId: 'ext_a', action: 'merge', strategy: 'apply', worktree: { branch: 'agy-worker/ext_a' } },
    locale: 'en'
  });
  assert.equal(worktreeReceipt.view, 'receipt');
  assert.match(worktreeReceipt.label, /Merged worktree/);

  const customReceipt = buildInlineReceiptSpec({
    title: 'Worker',
    indent: 8,
    icon: 'check',
    iconTone: 'ok',
    locale: 'zh-CN'
  });
  assert.equal(customReceipt.indent, 8);
});

test('MCP server negotiates SEP-1865 UI cleanly and keeps non-UI clients untouched', async () => {
  const dir = makeTempDir();
  try {
    const messages = [];
    const server = createExternalAgentMcpServer({
      dataDir: dir,
      service: createFakeService(),
      env: {},
      writeMessage: msg => messages.push(msg)
    });

    // 1. Non-UI client
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {} }
    });
    assert.equal(messages.at(-1).result.capabilities.resources, undefined);

    await server.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const plainTools = messages.at(-1).result.tools;
    assert.equal(plainTools.length, 7);
    assert.ok(plainTools.every(t => !t._meta));

    const plainCall = await server.handleToolCall({ name: 'external_list_workers', arguments: {} });
    assert.equal(plainCall.structuredContent, undefined);

    // 2. UI-capable client
    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } }
      }
    });
    assert.deepEqual(messages.at(-1).result.capabilities.resources, {});

    await server.dispatchMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} });
    assert.equal(messages.at(-1).result.resources[0].uri, MCP_APP_CARD_URI);
    assert.equal(messages.at(-1).result.resources[0].mimeType, MCP_APP_MIME_TYPE);

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: MCP_APP_CARD_URI }
    });
    assert.equal(messages.at(-1).result.contents[0].text, MCP_APP_CARD_HTML);

    await server.dispatchMessage({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} });
    const uiTools = messages.at(-1).result.tools;
    const names = uiTools.map(t => t.name);
    assert.equal(uiTools.length, 8);
    assert.ok(names.includes('ui_get_worker_snapshot'));
    assert.ok(!names.includes('ui_abort_worker'));
    assert.ok(!names.includes('ui_resume_worker'));
    assert.ok(!names.includes('ui_focus_worker'));
    assert.ok(uiTools.slice(0, 7).every(t => t._meta?.ui?.resourceUri === MCP_APP_CARD_URI));

    const uiCall = await server.handleToolCall({ name: 'external_list_workers', arguments: {} });
    assert.equal(uiCall.structuredContent._cardView, 'catalog');
    assert.equal(uiCall.structuredContent._cardSpec.view, 'catalog');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ui_get_worker_snapshot stays read-only, bounds payload fields, and enforces conversation ownership', async () => {
  const dir = makeTempDir();
  try {
    const liveMap = new Map([
      ['ext_owned_01', {
        sessionId: 'ext_owned_01',
        runId: 'run_1',
        parentConversationId: 'conv_alpha',
        status: 'running',
        role: 'Alpha Worker',
        model: 'gpt-5.4',
        text: 'SECRET_SHOULD_BE_OMITTED',
        pendingQuestion: { id: 'q_alpha', question: 'Confirm schema?', options: ['A', 'B'] }
      }],
      ['ext_other_02', {
        sessionId: 'ext_other_02',
        runId: 'run_2',
        parentConversationId: 'conv_beta',
        status: 'running',
        role: 'Beta Worker',
        model: 'gpt-5.4',
        pendingQuestion: { id: 'q_beta', question: 'Other conversation secret?' }
      }]
    ]);

    const server = createExternalAgentMcpServer({
      dataDir: dir,
      service: createFakeService({ liveMap }),
      env: { ANTIGRAVITY_CONVERSATION_ID: 'conv_alpha' },
      writeMessage: () => {}
    });

    await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }
    });

    const ownRes = await server.handleToolCall({
      name: 'ui_get_worker_snapshot',
      arguments: { sessionId: 'ext_owned_01' }
    });
    const ownPayload = JSON.parse(ownRes.content[0].text);
    assert.equal(ownPayload.ok, true);
    assert.equal(ownPayload.sessionId, 'ext_owned_01');
    assert.equal(ownPayload.text, undefined);
    assert.equal(ownPayload.finalText, undefined);
    assert.equal(ownPayload.pendingQuestion?.id, 'q_alpha');
    assert.equal(ownRes.structuredContent._cardSpec.view, 'worker');
    assert.equal(ownRes.structuredContent._cardSpec.pendingInput.prompt, 'Confirm schema?');

    const crossRes = await server.handleToolCall({
      name: 'ui_get_worker_snapshot',
      arguments: { sessionId: 'ext_other_02' }
    });
    const crossPayload = JSON.parse(crossRes.content[0].text);
    assert.equal(crossPayload.ok, false);
    assert.equal(crossPayload.code, 'session-not-found');

    const badRes = await server.handleToolCall({
      name: 'ui_get_worker_snapshot',
      arguments: { sessionId: '../escape' }
    });
    const badPayload = JSON.parse(badRes.content[0].text);
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.code, 'invalid-session-id');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native-ui.js read-only postMessage listener enforces iframe ownership, origin allowlist, and read-only actions', () => {
  const src = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf("if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {\n      const readMcpCardTypography =");
  assert.ok(start > 0, 'Expected read-only MCP card postMessage block in lib/native-ui.js');
  const end = src.indexOf('try { applyOptions({initialRender:true}); } catch {}', start);
  assert.ok(end > start);
  const block = src.slice(start, end);

  const listeners = [];
  const opened = [];
  const replies = [];
  const validSource = { postMessage: (msg, origin) => replies.push({ msg, origin }) };
  const foreignSource = { postMessage: (msg, origin) => replies.push({ foreign: true, msg, origin }) };

  const sandbox = {
    window: {
      addEventListener: (type, fn, opts) => listeners.push({ type, fn, opts })
    },
    location: { origin: 'http://127.0.0.1:12345' },
    document: {
      documentElement: { hasAttribute: name => name === 'data-agy-compact' },
      body: {},
      querySelector: sel => (sel.includes('worked-for') ? { __kind: 'step' } : { __kind: 'body' }),
      querySelectorAll: sel => (sel === 'iframe' ? [{ contentWindow: validSource }] : [])
    },
    getComputedStyle: el => {
      if (el?.__kind === 'step') {
        return { fontSize: '12px', lineHeight: '18px', fontWeight: '500', color: 'rgb(100, 100, 100)' };
      }
      return {
        fontSize: '14px',
        fontFamily: 'Inter, sans-serif',
        getPropertyValue: name => (name === '--font-mono' ? 'JetBrains Mono' : '')
      };
    },
    signalController: new AbortController(),
    openExternalSubagent: sid => opened.push(sid)
  };

  vm.runInNewContext(block, sandbox);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].type, 'message');
  assert.equal(listeners[0].opts.signal, sandbox.signalController.signal);
  const onMessage = listeners[0].fn;

  const mcpOrigin = 'https://2c4qeatckydxwkv50zlisr42aujv2dkn7ned0poqr417icyan6-h1039199418.scf.usercontent.goog';

  // 1. Valid typography request
  onMessage({
    source: validSource,
    origin: mcpOrigin,
    data: { type: 'agy-powertools:card-request', action: 'typography', requestId: 'r1' }
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].origin, mcpOrigin);
  assert.equal(replies[0].msg.ok, true);
  assert.equal(replies[0].msg.requestId, 'r1');
  assert.equal(replies[0].msg.typography.stepFontSize, 12);
  assert.equal(replies[0].msg.typography.compact, true);

  // 2. Valid focus request
  onMessage({
    source: validSource,
    origin: mcpOrigin,
    data: { type: 'agy-powertools:card-request', action: 'focus', requestId: 'r2', sessionId: 'codex_abc12345' }
  });
  assert.deepEqual(opened, ['codex_abc12345']);
  assert.equal(replies.length, 2);
  assert.equal(replies[1].msg.ok, true);

  // 3. Rejects foreign source not mounted as an iframe in this window
  onMessage({
    source: foreignSource,
    origin: mcpOrigin,
    data: { type: 'agy-powertools:card-request', action: 'focus', requestId: 'r3', sessionId: 'codex_evil9999' }
  });
  // 4. Rejects unauthorized origin
  onMessage({
    source: validSource,
    origin: 'https://evil.example',
    data: { type: 'agy-powertools:card-request', action: 'focus', requestId: 'r4', sessionId: 'codex_evil9999' }
  });
  // 5. Rejects invalid sessionId
  onMessage({
    source: validSource,
    origin: mcpOrigin,
    data: { type: 'agy-powertools:card-request', action: 'focus', requestId: 'r5', sessionId: '../escape' }
  });
  // 6. Ignores write/unknown actions
  onMessage({
    source: validSource,
    origin: mcpOrigin,
    data: { type: 'agy-powertools:card-request', action: 'abort', requestId: 'r6', sessionId: 'codex_abc12345' }
  });

  assert.deepEqual(opened, ['codex_abc12345']);
  assert.equal(replies.length, 2);
});
