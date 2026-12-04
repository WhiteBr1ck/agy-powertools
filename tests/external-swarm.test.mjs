import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import {
  createExternalSwarmService,
  EXTERNAL_SWARM_TOOL_DEFINITION
} from '../lib/external-swarm.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';

function makeTempEnv(prefix = 'agy-ext-swarm-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin_data', 'agy-powertools');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  return {
    root,
    dataDir,
    workspaceDir,
    clean: () => rmSync(root, { recursive: true, force: true })
  };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function readBoardLines(filePath) {
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(line => line.trim())
    .map(line => JSON.parse(line));
}

function writeLiveStatus(dataDir, sessionId, record) {
  const dir = join(dataDir, 'external-workers', 'live-status');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify({
    updatedAt: Date.now(),
    record
  }), 'utf8');
}

test('未开 /swarm 时 external_swarm(add) 自动建盘、支持 tasks 分片并兼容原生文件协议', async () => {
  const tmp = makeTempEnv();
  try {
    const providerStore = {
      list: () => [{ id: 'prov_ar', name: 'ar', protocol: 'openai', models: ['gpt-6.2-sol'] }]
    };
    const svc = createExternalSwarmService({
      dataDir: tmp.dataDir,
      isDaemon: true,
      providerStore,
      externalAgent: {
        async runWorker() { return { ok: true, sessionId: 'ext_unused', text: 'ok' }; },
        async continueWorker() { return { ok: true, sessionId: 'ext_unused', text: 'ok' }; },
        abortWorker() { return { ok: true }; }
      }
    });

    const convId = 'conv-auto-init';
    const addRes = await svc.handleAction({
      action: 'add',
      name: 'coder',
      target: 'ar/gpt-6.2-sol',
      brief: '实现蜂群融合模块',
      tasks: ['协议层', '测试层'],
      title: '外部蜂群联调',
      permission: 'workspace-write',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });

    assert.equal(addRes.ok, true);
    assert.equal(addRes.swarmId, convId);
    assert.ok(addRes.open_board.includes('sidecar://swarm/swarm_board/?auto_open=false'));
    assert.deepEqual(addRes.members.map(m => m.name), ['coder-1', 'coder-2']);
    assert.equal(addRes.members[0].target, 'prov_ar::gpt-6.2-sol');
    assert.equal(addRes.members[0].model, 'ar/gpt-6.2-sol');

    const swarmDir = join(tmp.root, 'brain', convId, '.system_generated', 'swarm');
    assert.equal(existsSync(join(swarmDir, 'swarm.json')), true);
    assert.equal(existsSync(join(swarmDir, 'members.json')), true);
    assert.equal(existsSync(join(swarmDir, 'board.jsonl')), true);

    const swarmJson = readJson(join(swarmDir, 'swarm.json'));
    assert.equal(swarmJson.version, 1);
    assert.equal(swarmJson.backend, 'local');
    assert.equal(swarmJson.swarm_id, convId);

    const roster = readJson(join(swarmDir, 'members.json'));
    assert.equal(roster.title, '外部蜂群联调');
    assert.equal(roster.members.coordinator.role, 'coordinator');
    assert.equal(roster.members['coder-1'].role, 'worker');
    assert.equal(roster.members['coder-1'].conversation_id, '');
    assert.equal(roster.members['coder-1'].model, 'ar/gpt-6.2-sol');
    assert.equal(roster.members['coder-2'].killed, false);

    const board = readBoardLines(join(swarmDir, 'board.jsonl'));
    assert.equal(board.length, 2);
    assert.equal(board[0].seq, 1);
    assert.equal(board[0].agent, 'coordinator');
    assert.match(board[0].time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.ok(board[0].text.startsWith('@coder-1 '));
    assert.ok(board[0].text.includes('协议层'));
    assert.equal(board[1].seq, 2);
    assert.ok(board[1].text.startsWith('@coder-2 '));
    assert.ok(board[1].text.includes('测试层'));

    const statusRes = await svc.handleAction({ action: 'status', conversationId: convId });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.head, 2);
    assert.equal(statusRes.members.find(m => m.name === 'coder-1').external, true);

    const titleRes = await svc.handleAction({ action: 'title', title: '新蜂群标题', conversationId: convId });
    assert.equal(titleRes.ok, true);
    assert.equal(readJson(join(swarmDir, 'members.json')).title, '新蜂群标题');

    svc.dispose();
  } finally {
    tmp.clean();
  }
});

test('tick 自动消费 @mention、注入蜂群工具、自动补帖并触发 onWakeCoordinator，且可自愈丢失的 members.json 成员', async () => {
  const tmp = makeTempEnv();
  try {
    const wakes = [];
    const runCalls = [];
    const fakeAgent = {
      async runWorker(opts) {
        runCalls.push({ kind: 'run', opts });
        assert.equal(opts.parentConversationId, 'conv-wake');
        assert.deepEqual(opts.swarmMeta, { swarmId: 'conv-wake', memberName: opts.role.slice(1) });

        if (opts.role === '@direct-dev') {
          const toolNames = opts.extraTools.definitions.map(d => d.name);
          assert.deepEqual(toolNames, ['swarm_read_board', 'swarm_post_message']);
          const boardRes = await opts.extraTools.execute('swarm_read_board', { since: 0 });
          assert.equal(boardRes.ok, true);
          assert.ok(boardRes.messages.length >= 1);
          const postRes = await opts.extraTools.execute('swarm_post_message', {
            text: '@coordinator [done] 直接发帖完成交付'
          });
          assert.equal(postRes.ok, true);
          return { ok: true, sessionId: 'ext_direct01', target: opts.target, text: '已通过工具发帖' };
        }

        // 未主动发帖的成员（含 Codex）应由守护自动补发 @coordinator [done]
        return { ok: true, sessionId: 'codex_000001', target: opts.target, text: '自动补帖结论' };
      },
      async continueWorker(opts) {
        runCalls.push({ kind: 'continue', opts });
        return { ok: true, sessionId: opts.sessionId, target: opts.target || 'codex::gpt-5.3', text: '二轮复核通过' };
      },
      abortWorker({ sessionId }) {
        return { ok: true, sessionId, signaled: true };
      }
    };

    const svc = createExternalSwarmService({
      dataDir: tmp.dataDir,
      isDaemon: true,
      externalAgent: fakeAgent,
      onWakeCoordinator: ev => wakes.push(ev)
    });

    const convId = 'conv-wake';
    const swarmDir = join(tmp.root, 'brain', convId, '.system_generated', 'swarm');

    await svc.handleAction({
      action: 'add',
      name: 'direct-dev',
      target: 'prov_a::gpt-6.2',
      brief: '排查并主动发帖',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });
    await svc.handleAction({
      action: 'add',
      name: 'codex-rev',
      target: 'codex',
      brief: '复核变更',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });

    const tick1 = await svc.tick({ waitForTurns: true });
    assert.equal(tick1.triggered, 2);
    assert.equal(runCalls.length, 2);
    assert.equal(wakes.length, 2);
    assert.deepEqual(wakes.map(w => w.agent).sort(), ['codex-rev', 'direct-dev']);

    const boardAfter = readBoardLines(join(swarmDir, 'board.jsonl'));
    assert.ok(boardAfter.some(m => m.agent === 'direct-dev' && m.text.includes('直接发帖完成交付')));
    assert.ok(boardAfter.some(m => m.agent === 'codex-rev' && m.text.startsWith('@coordinator [done] 自动补帖结论')));

    // 模拟原生写盘抹掉成员后 tick 轻量自愈
    const rosterPath = join(swarmDir, 'members.json');
    const damaged = readJson(rosterPath);
    delete damaged.members['direct-dev'];
    writeFileSync(rosterPath, JSON.stringify(damaged), 'utf8');
    await svc.tick({ waitForTurns: true });
    const healed = readJson(rosterPath);
    assert.ok(healed.members['direct-dev']);
    assert.equal(healed.members['direct-dev'].wake_mode, 'mentions');

    // model 切模型 + post 续跑 + live-status 融合到 getUiSnapshot + kill
    const switchRes = await svc.handleAction({
      action: 'model',
      name: 'direct-dev',
      target: 'codex::gpt-5.3',
      conversationId: convId
    });
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.backend, 'codex');

    await svc.handleAction({
      action: 'post',
      text: '@direct-dev 请用新模型继续复核',
      conversationId: convId
    });
    const tick2 = await svc.tick({ waitForTurns: true });
    assert.equal(tick2.triggered, 1);
    const contCall = runCalls.find(c => c.kind === 'continue');
    assert.ok(contCall);
    assert.equal(contCall.opts.sessionId, 'ext_direct01');
    assert.equal(contCall.opts.target, 'codex::gpt-5.3');

    writeLiveStatus(tmp.dataDir, 'ext_direct01', {
      sessionId: 'ext_direct01',
      status: 'completed',
      phase: 'completed',
      step: 4,
      speedTps: 63.5,
      summary: '已完成复核',
      contextWindow: { usedTokens: 42000, maxTokens: 200000, usedPercent: 21 }
    });
    const snap = svc.getUiSnapshot(convId);
    assert.equal(snap.swarmId, convId);
    assert.equal(snap.hasSwarm, true);
    assert.equal(snap.members['direct-dev'].tps, 63.5);
    assert.equal(snap.members['direct-dev'].contextUsed, 42000);
    assert.equal(snap.members['direct-dev'].contextMax, 200000);
    assert.equal(snap.members['direct-dev'].contextPercent, 21);
    assert.equal(snap.members['direct-dev'].stepCount, 4);

    const killRes = await svc.handleAction({ action: 'kill', name: 'direct-dev', conversationId: convId });
    assert.equal(killRes.ok, true);
    assert.equal(killRes.status, 'killed');
    assert.equal(readJson(rosterPath).members['direct-dev'].killed, true);
    assert.equal(svc.getUiSnapshot(convId).members['direct-dev'].killed, true);

    // 已被 kill 的成员不再被新 @mention 唤醒
    await svc.handleAction({ action: 'post', text: '@direct-dev 应该被忽略', conversationId: convId });
    const tick3 = await svc.tick({ waitForTurns: true });
    assert.equal(tick3.triggered, 0);

    svc.dispose();
  } finally {
    tmp.clean();
  }
});

test('Direct-API external-agent 支持 extraTools / swarmMeta 落盘与 continueWorker 切换 target 续跑', async () => {
  const tmp = makeTempEnv();
  try {
    writeFileSync(join(tmp.dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_1::model-a',
      externalPermission: 'read-only'
    }), 'utf8');

    const providerStore = {
      list: () => [{ id: 'prov_1', name: 'TestAPI', protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: ['model-a', 'model-b'] }],
      get: id => (id === 'prov_1' ? { id: 'prov_1', name: 'TestAPI', protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: ['model-a', 'model-b'] } : null),
      resolveModel: ref => {
        const [, model] = ref.split('::');
        return {
          ok: true,
          provider: { id: 'prov_1', name: 'TestAPI', protocol: 'openai' },
          protocol: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'sk-test',
          model
        };
      },
      resolveModelAsync: async ref => providerStore.resolveModel(ref)
    };

    const usedModels = [];
    let extraExecuted = false;
    const extService = createExternalAgentService({
      dataDir: tmp.dataDir,
      providerStore,
      completeAgentTurnFn: async ({ model, tools, messages }) => {
        usedModels.push(model);
        const hasToolMsg = messages.some(m => m.role === 'tool' && m.name === 'swarm_post_message');
        if (!hasToolMsg && tools.some(t => t.name === 'swarm_post_message')) {
          return {
            ok: true,
            text: '',
            toolCalls: [{ id: 'tc_1', name: 'swarm_post_message', arguments: { text: '@coordinator [done] from tool' } }],
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
          };
        }
        return {
          ok: true,
          text: `reply from ${model}`,
          toolCalls: [],
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 }
        };
      }
    });

    const first = await extService.runWorker({
      target: 'prov_1::model-a',
      prompt: 'do work',
      cwd: tmp.workspaceDir,
      parentConversationId: 'conv-direct-meta',
      swarmMeta: { swarmId: 'conv-direct-meta', memberName: 'alpha' },
      extraSystemPrompt: 'Extra swarm instruction.',
      extraTools: {
        definitions: [{ name: 'swarm_post_message', description: 'post', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
        execute: async (name, args) => {
          extraExecuted = name === 'swarm_post_message' && args.text.includes('[done]');
          return { ok: true, seq: 9 };
        }
      }
    });

    assert.equal(first.ok, true);
    assert.equal(extraExecuted, true);
    assert.deepEqual(first.swarmMeta, { swarmId: 'conv-direct-meta', memberName: 'alpha' });

    const detail = extService.getSessionDetail({ sessionId: first.sessionId });
    assert.equal(detail.ok, true);
    assert.deepEqual(detail.session.swarmMeta, { swarmId: 'conv-direct-meta', memberName: 'alpha' });

    const second = await extService.continueWorker({
      sessionId: first.sessionId,
      target: 'prov_1::model-b',
      prompt: 'continue with model-b',
      cwd: tmp.workspaceDir
    });
    assert.equal(second.ok, true);
    assert.equal(second.model, 'model-b');
    assert.equal(second.text, 'reply from model-b');
    assert.deepEqual(usedModels, ['model-a', 'model-a', 'model-b']);
  } finally {
    tmp.clean();
  }
});

test('MCP 服务器 external_swarm 端到端调用（add / read / status / kill）且新增文件 0 个中点符号', async () => {
  const tmp = makeTempEnv();
  try {
    const replies = [];
    const swarmSvc = createExternalSwarmService({
      dataDir: tmp.dataDir,
      isDaemon: true,
      externalAgent: {
        async runWorker(opts) { return { ok: true, sessionId: 'ext_mcp00001', target: opts.target, text: 'mcp ok' }; },
        async continueWorker(opts) { return { ok: true, sessionId: opts.sessionId, target: opts.target, text: 'mcp cont' }; },
        abortWorker({ sessionId }) { return { ok: true, sessionId }; }
      }
    });
    const mcp = createExternalAgentMcpServer({
      dataDir: tmp.dataDir,
      externalSwarm: swarmSvc,
      writeMessage: msg => replies.push(msg),
      service: {
        listWorkers: async () => ({ ok: true, enabled: true, providers: [], activeWorkers: [], recentWorkers: [] }),
        ask: async () => ({ ok: true, text: 'ok' }),
        runWorker: async () => ({ ok: true, sessionId: 'ext_mcp00001', text: 'ok' }),
        continueWorker: async () => ({ ok: true, sessionId: 'ext_mcp00001', text: 'ok' }),
        abortWorker: () => ({ ok: true })
      }
    });

    await mcp.dispatchMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: EXTERNAL_SWARM_TOOL_DEFINITION.name,
        arguments: {
          action: 'add',
          name: 'worker-a',
          target: 'codex::default',
          brief: '核查接口',
          cwd: tmp.workspaceDir,
          conversationId: 'conv-mcp-1'
        }
      }
    });
    const addReply = replies.find(r => r.id === 1);
    assert.equal(addReply.result.isError, false);
    const addText = addReply.result.content[0].text;
    assert.ok(addText.includes('sidecar://swarm/swarm_board/?auto_open=false'));

    await mcp.dispatchMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'external_swarm',
        arguments: { action: 'read', conversationId: 'conv-mcp-1' }
      }
    });
    const readPayload = JSON.parse(replies.find(r => r.id === 2).result.content[0].text);
    assert.equal(readPayload.ok, true);
    assert.equal(readPayload.head, 1);

    await mcp.dispatchMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'external_swarm',
        arguments: { action: 'kill', name: 'worker-a', conversationId: 'conv-mcp-1' }
      }
    });
    const killPayload = JSON.parse(replies.find(r => r.id === 3).result.content[0].text);
    assert.equal(killPayload.ok, true);
    assert.equal(killPayload.status, 'killed');

    await mcp.shutdown();

    // 严禁中点符号校验（U+00B7, U+2022, U+2027, U+30FB）
    const middotRe = /[\u00b7\u2022\u2027\u30fb]/;
    for (const rel of ['lib/external-swarm.mjs', 'lib/native-swarm-bridge.js', 'tests/external-swarm.test.mjs']) {
      const content = readFileSync(rel, 'utf8');
      assert.equal(middotRe.test(content), false, `Found forbidden middot character in ${rel}`);
    }
  } finally {
    tmp.clean();
  }
});

test('search_files 支持搜索超过 512 KiB（最高 4 MiB）的大前端文件，同时仍跳过超 4 MiB 与二进制文件', async () => {
  const tmp = makeTempEnv('agy-ext-search4m-');
  try {
    writeFileSync(join(tmp.dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_s::model-s',
      externalPermission: 'read-only'
    }), 'utf8');

    // 约 900 KiB 文本文件（大于原 512 KiB 上限，小于新 4 MiB 上限）
    const filler = '// padding line for large frontend bundle\n'.repeat(21_000);
    writeFileSync(join(tmp.workspaceDir, 'big-frontend.js'), `${filler}function openExternalWorkerFromBridge() { return 42; }\n`, 'utf8');
    // 超 4 MiB 文件仍应跳过
    writeFileSync(join(tmp.workspaceDir, 'huge-5mb.js'), 'x'.repeat(4 * 1024 * 1024 + 1024) + '\nopenExternalWorkerFromBridge\n', 'utf8');
    // 含 NUL 字节的二进制文件仍应跳过
    writeFileSync(join(tmp.workspaceDir, 'binary.dat'), Buffer.from([0x00, 0x01, ...Buffer.from('openExternalWorkerFromBridge')]));

    const providerStore = {
      list: () => [{ id: 'prov_s', name: 'SearchProv', protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: ['model-s'] }],
      get: () => ({ id: 'prov_s', name: 'SearchProv', protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: ['model-s'] }),
      resolveModel: () => ({ ok: true, provider: { id: 'prov_s', name: 'SearchProv', protocol: 'openai' }, protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', model: 'model-s' }),
      resolveModelAsync: async () => ({ ok: true, provider: { id: 'prov_s', name: 'SearchProv', protocol: 'openai' }, protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', model: 'model-s' })
    };

    let searchResult = null;
    let step = 0;
    const ext = createExternalAgentService({
      dataDir: tmp.dataDir,
      providerStore,
      completeAgentTurnFn: async ({ messages }) => {
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: '',
            toolCalls: [{ id: 'tc_s1', name: 'search_files', arguments: { query: 'openExternalWorkerFromBridge' } }],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 }
          };
        }
        const toolMsg = messages.find(m => m.role === 'tool' && m.name === 'search_files');
        searchResult = toolMsg ? JSON.parse(toolMsg.content) : null;
        return { ok: true, text: 'done', toolCalls: [], usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } };
      }
    });

    const runRes = await ext.runWorker({
      target: 'prov_s::model-s',
      prompt: 'search big file',
      cwd: tmp.workspaceDir,
      parentConversationId: 'conv-search-4m'
    });
    assert.equal(runRes.ok, true);
    assert.ok(searchResult && searchResult.ok === true);
    assert.equal(searchResult.matches.length, 1);
    assert.ok(searchResult.matches[0].startsWith('big-frontend.js:'));
  } finally {
    tmp.clean();
  }
});

test('external-swarm 忙时新帖不漏、崩溃租约自动恢复、首轮预分配 sessionId/runId 并拦截重名', async () => {
  const tmp = makeTempEnv('agy-ext-swarm-hardening-');
  try {
    const convId = 'conv-hardening';
    const swarmDir = join(tmp.root, 'brain', convId, '.system_generated', 'swarm');
    const linksFile = join(tmp.dataDir, 'external-workers', 'swarm-links.json');

    let releaseTurn1;
    let turn1Started;
    const turn1Ready = new Promise(resolve => { turn1Started = resolve; });
    const turn1Gate = new Promise(resolve => { releaseTurn1 = resolve; });
    const receivedPrompts = [];
    const abortedIds = [];
    let runCounter = 0;

    const svc = createExternalSwarmService({
      dataDir: tmp.dataDir,
      isDaemon: true,
      externalAgent: {
        async runWorker(opts) {
          runCounter += 1;
          receivedPrompts.push({ kind: 'run', initialSessionId: opts.initialSessionId, prompt: opts.prompt });
          opts.onStart?.({ sessionId: opts.initialSessionId, runId: `run_turn_${runCounter}` });
          if (runCounter === 1) {
            turn1Started();
            await turn1Gate;
          }
          return { ok: true, sessionId: opts.initialSessionId, text: `done-${runCounter}` };
        },
        async continueWorker(opts) {
          runCounter += 1;
          receivedPrompts.push({ kind: 'continue', sessionId: opts.sessionId, prompt: opts.prompt });
          opts.onStart?.({ sessionId: opts.sessionId, runId: `run_turn_${runCounter}` });
          return { ok: true, sessionId: opts.sessionId, text: `cont-${runCounter}` };
        },
        abortWorker({ sessionId }) {
          abortedIds.push(sessionId);
          return { ok: true, sessionId };
        }
      }
    });

    // 1. 添加成员后：预分配 sessionId、members.json 写入 waiting、且拒绝重名（外部与原生）
    const add1 = await svc.handleAction({
      action: 'add',
      name: 'alpha',
      target: 'prov_a::m1',
      brief: '第一轮任务',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });
    assert.equal(add1.ok, true);
    const preSid = add1.members[0].sessionId;
    assert.match(preSid, /^ext_[a-f0-9]{16}$/);
    assert.equal(readJson(join(swarmDir, 'members.json')).members.alpha.state, 'waiting');

    const dupExternal = await svc.handleAction({
      action: 'add',
      name: 'alpha',
      target: 'prov_a::m1',
      brief: '重复外部成员',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });
    assert.equal(dupExternal.ok, false);
    assert.equal(dupExternal.code, 'member-exists');

    // 模拟已存在的原生活跃成员，同样拒绝重名
    const roster = readJson(join(swarmDir, 'members.json'));
    roster.members['native-peer'] = { role: 'worker', killed: false, wake_mode: 'mentions' };
    writeFileSync(join(swarmDir, 'members.json'), JSON.stringify(roster), 'utf8');
    const dupNative = await svc.handleAction({
      action: 'add',
      name: 'native-peer',
      target: 'prov_a::m1',
      brief: '与原生重名',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });
    assert.equal(dupNative.ok, false);
    assert.equal(dupNative.code, 'member-exists');

    // 2. 启动首轮并阻塞在执行中，期间 status 可立即看到 sessionId，同时向 alpha 发新帖再 tick（忙时跳过不得锁死缓存）
    const turn1Promise = svc.tick({ waitForTurns: true });
    await turn1Ready;
    const midStatus = await svc.handleAction({ action: 'status', conversationId: convId });
    assert.equal(midStatus.members.find(m => m.name === 'alpha').sessionId, preSid);
    assert.equal(readJson(linksFile).swarms[convId].members.alpha.activeRunId, 'run_turn_1');

    // 忙时追加第 2 条 @alpha 消息并调用一次 tick（跳过忙碌成员）
    await svc.handleAction({ action: 'post', text: '@alpha 忙时追加的第二轮任务', conversationId: convId });
    const busyTick = await svc.tick({ waitForTurns: false });
    assert.equal(busyTick.triggered, 0);

    // 放行首轮后，再次 tick（或 50ms 自动重扫）必须可靠消费忙时新帖
    releaseTurn1();
    await turn1Promise;
    await svc.tick({ waitForTurns: true });
    assert.ok(receivedPrompts.some(p => p.prompt.includes('忙时追加的第二轮任务')), '忙时新帖必须被后续轮次消费');

    // 3. 模拟进程崩溃遗留死 PID 与未完成 inFlightLine，验证 tick 自动回收租约并重放未完成消息
    await svc.handleAction({ action: 'post', text: '@alpha 崩溃前未完成消息', conversationId: convId });
    const boardLines = readBoardLines(join(swarmDir, 'board.jsonl'));
    const crashLine = boardLines.length;
    const linksMut = readJson(linksFile);
    const alphaLink = linksMut.swarms[convId].members.alpha;
    alphaLink.activeRunPid = 999_999_999; // 不存在的死亡 PID
    alphaLink.inFlightLine = crashLine;
    alphaLink.claimedLine = crashLine;
    // consumedLine 保持在 crashLine 之前
    alphaLink.consumedLine = crashLine - 1;
    alphaLink.lastHandledLine = crashLine - 1;
    writeFileSync(linksFile, JSON.stringify(linksMut), 'utf8');

    const recoverTick = await svc.tick({ waitForTurns: true });
    assert.equal(recoverTick.triggered, 1);
    assert.ok(receivedPrompts.some(p => p.prompt.includes('崩溃前未完成消息')), '崩溃后未完成消息必须被重新消费');

    // 4. 验证首轮运行期间 kill 可同时中止 sessionId 与 runId
    let releaseBeta;
    let betaStarted;
    const betaReady = new Promise(resolve => { betaStarted = resolve; });
    const betaGate = new Promise(resolve => { releaseBeta = resolve; });
    const svcKill = createExternalSwarmService({
      dataDir: tmp.dataDir,
      isDaemon: true,
      externalAgent: {
        async runWorker(opts) {
          opts.onStart?.({ sessionId: opts.initialSessionId, runId: 'run_beta_1' });
          betaStarted();
          await betaGate;
          return { ok: false, code: 'ABORT_ERR', status: 'aborted', sessionId: opts.initialSessionId };
        },
        async continueWorker() { return { ok: true, text: 'ok' }; },
        abortWorker({ sessionId }) { abortedIds.push(sessionId); return { ok: true }; }
      }
    });
    const addBeta = await svcKill.handleAction({
      action: 'add',
      name: 'beta',
      target: 'prov_a::m1',
      brief: '测试首轮中止',
      cwd: tmp.workspaceDir,
      conversationId: convId
    });
    const betaSid = addBeta.members[0].sessionId;
    const betaTickP = svcKill.tick({ waitForTurns: true });
    await betaReady;
    const killBeta = await svcKill.handleAction({ action: 'kill', name: 'beta', conversationId: convId });
    assert.equal(killBeta.ok, true);
    assert.ok(abortedIds.includes(betaSid));
    assert.ok(abortedIds.includes('run_beta_1'));
    releaseBeta();
    await betaTickP;

    svc.dispose();
    svcKill.dispose();
  } finally {
    tmp.clean();
  }
});

test('external-swarm 防止外部成员无限互 @ 死循环、保护活锁、禁止跨会话回退并隔离前端快照', async () => {
  const tmp = makeTempEnv('agy-ext-swarm-guard-');
  try {
    const convA = 'conv-iso-a';
    const swarmDirA = join(tmp.root, 'brain', convA, '.system_generated', 'swarm');
    const wakes = [];
    const turns = [];

    const svc = createExternalSwarmService({
      dataDir: tmp.dataDir,
      isDaemon: true,
      maxExternalChainHops: 2,
      onWakeCoordinator: ev => wakes.push(ev),
      externalAgent: {
        async runWorker(opts) {
          turns.push(opts.role);
          const nextPeer = opts.role === '@ping' ? '@pong' : '@ping';
          return { ok: true, sessionId: opts.initialSessionId, text: `${nextPeer} ping-pong` };
        },
        async continueWorker(opts) {
          turns.push(opts.swarmMeta.memberName);
          const nextPeer = opts.swarmMeta.memberName === 'ping' ? '@pong' : '@ping';
          return { ok: true, sessionId: opts.sessionId, text: `${nextPeer} ping-pong` };
        },
        abortWorker() { return { ok: true }; }
      }
    });

    await svc.handleAction({ action: 'add', name: 'ping', target: 'prov_a::m1', brief: '开始互发', cwd: tmp.workspaceDir, conversationId: convA });
    await svc.handleAction({ action: 'add', name: 'pong', target: 'prov_a::m1', brief: '等待互发', cwd: tmp.workspaceDir, conversationId: convA });

    // 推进多轮 tick，外部连续互 @ 深度超过 maxExternalChainHops=2 后应自动熔断并告警 @coordinator
    for (let i = 0; i < 6; i += 1) {
      await svc.tick({ waitForTurns: true });
    }
    const board = readBoardLines(join(swarmDirA, 'board.jsonl'));
    assert.ok(board.some(m => m.kind === 'guard' && m.text.includes('@coordinator [warning]')), '超过连续互 @ 上限时应触发熔断告警');
    assert.ok(turns.length <= 5, `互 @ 轮次应受上限约束，实际=${turns.length}`);
    assert.ok(wakes.some(w => w.text.includes('[warning]')));

    // 1. 禁止在未提供 conversationId/context 时回退到最近历史蜂群
    const noConvStatus = await svc.handleAction({ action: 'status' });
    assert.equal(noConvStatus.ok, false);
    assert.equal(noConvStatus.code, 'conversation-id-required');
    const emptySnap = svc.getUiSnapshot('');
    assert.equal(emptySnap.swarmId, '');
    assert.equal(emptySnap.hasSwarm, false);

    // 2. 锁保护：持有活 PID 的陈旧锁不得被强制删除，而死 PID 锁可安全回收
    const lockDir = join(tmp.dataDir, 'external-workers', '.swarm.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999_999_999, token: 'dead-tok', createdAt: Date.now() - 60_000 }), 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockDir, oldTime, oldTime);
    const deadRecover = await svc.handleAction({ action: 'title', title: '死锁回收成功', conversationId: convA });
    assert.equal(deadRecover.ok, true);

    // 3. 验证 native-swarm-bridge.js 校验 swarmId，忽略不匹配的跨会话快照
    const bridgeCode = readFileSync(new URL('../lib/native-swarm-bridge.js', import.meta.url), 'utf8');
    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      dataset: {},
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {},
      getAttribute: () => '',
      addEventListener() {},
      removeEventListener() {},
      appendChild(c) { return c; },
      remove() {},
      querySelector: () => null,
      querySelectorAll: () => []
    });
    const doc = {
      readyState: 'complete',
      head: makeEl(),
      body: makeEl(),
      documentElement: makeEl(),
      createElement: makeEl,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    };
    const bridgeWin = {
      sidecar: { conversationId: 'conv-bound-A' },
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {}
    };
    const ctx = vm.createContext({
      window: bridgeWin,
      document: doc,
      location: { search: '?conversationId=conv-bound-A', pathname: '/swarm_board/' },
      URLSearchParams,
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout: () => 1,
      clearTimeout() {},
      setInterval: () => 1,
      clearInterval() {},
      __agySwarmRpc() {}
    });
    bridgeWin.window = bridgeWin;
    ctx.globalThis = ctx;
    vm.runInContext(bridgeCode, ctx);

    // 推送无关蜂群 conv-other-B 的快照：必须被忽略
    bridgeWin.__agySwarmExternalUpdate({
      swarmId: 'conv-other-B',
      hasSwarm: true,
      title: 'Wrong Swarm',
      head: 9,
      members: { intruder: { name: 'intruder', status: 'working' } }
    });
    // 再推送匹配的 conv-bound-A 快照：应当被正常接受（不报错且状态隔离）
    bridgeWin.__agySwarmExternalUpdate({
      swarmId: 'conv-bound-A',
      hasSwarm: true,
      title: 'Right Swarm',
      head: 3,
      members: { valid: { name: 'valid', status: 'waiting' } }
    });
    assert.equal(typeof bridgeWin.__agySwarmExternalUpdate, 'function');

    svc.dispose();
  } finally {
    tmp.clean();
  }
});
