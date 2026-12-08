import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearCodexAppServerUnsupportedCache,
  runCodexAppServer
} from '../lib/codex-app-server.mjs';
import {
  clearCodexCaches,
  dispatchCodexExecution,
  getCodexCapabilities,
  recordCodexAppServerCapability,
  runCodexWithAppServerFallback,
  selectCodexTransport
} from '../lib/codex-bridge.mjs';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import { buildLiveSnapshot } from '../lib/worker-state.mjs';

let scriptSeq = 0;
function makeFakeCodexScript(dir, scriptBody) {
  const file = join(dir, `fake-codex-${++scriptSeq}.mjs`);
  writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('runCodexAppServer aligns with OpenAI official spec (initialized, effort, collabToolCall v2, thread.sessionId, permissions/elicitation) and streams child threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-appserver-'));
  try {
    const bin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
      let sawInitializedNotification = false;
      rl.on('line', line => {
        const msg = JSON.parse(line);
        // Outgoing frames must omit "jsonrpc": "2.0" per OpenAI App Server wire spec
        if (Object.hasOwn(msg, 'jsonrpc')) {
          send({ id: msg.id || 1, error: { code: -32600, message: 'Unexpected jsonrpc header on wire' } });
          return;
        }
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.165.0' } } });
        } else if (msg.method === 'initialized') {
          sawInitializedNotification = true;
        } else if (msg.method === 'thread/start') {
          if (!sawInitializedNotification) {
            send({ id: msg.id, error: { code: -32600, message: 'Not initialized' } });
            return;
          }
          send({ id: msg.id, result: { thread: { id: 'thr_root_1', sessionId: 'thr_session_root_1' } } });
        } else if (msg.method === 'turn/start') {
          if (msg.params?.effort !== 'high') {
            send({ id: msg.id, error: { code: -32602, message: 'Expected effort: high on turn/start' } });
            return;
          }
          send({ id: msg.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
          // Test v2 collabToolCall singular fields + legacy collabAgentToolCall
          send({ method: 'item/started', params: {
            threadId: 'thr_root_1',
            item: { id: 'col_1', type: 'collabToolCall', tool: 'spawn_agent', senderThreadId: 'thr_root_1', newThreadId: 'thr_child_1', prompt: 'Inspect tests', agentNickname: 'explorer', agentStatus: 'running' }
          }});
          send({ method: 'item/started', params: {
            threadId: 'thr_child_1',
            item: { id: 'cmd_c1', type: 'commandExecution', command: 'npm test' }
          }});
          // Server requests: permissions & MCP elicitation
          send({ id: 201, method: 'item/permissions/requestApproval', params: { threadId: 'thr_root_1', turnId: 'turn_1' } });
        } else if (msg.id === 201) {
          if (!msg.result || !msg.result.permissions || Object.keys(msg.result.permissions).length !== 0) {
            process.exit(3);
          }
          send({ id: 202, method: 'mcpServer/elicitation/request', params: { threadId: 'thr_root_1', mode: 'form', message: 'Login' } });
        } else if (msg.id === 202) {
          if (msg.result?.action !== 'decline' || msg.result?.content !== null) {
            process.exit(4);
          }
          send({ method: 'item/completed', params: {
            threadId: 'thr_child_1',
            item: { id: 'cmd_c1', type: 'commandExecution', command: 'npm test', exitCode: 0, aggregatedOutput: 'all green' }
          }});
          send({ method: 'item/completed', params: {
            threadId: 'thr_child_1',
            item: { id: 'msg_c1', type: 'agentMessage', text: 'Found 3 test files.' }
          }});
          send({ method: 'turn/completed', params: { threadId: 'thr_child_1', turn: { status: 'completed' } } });
          send({ method: 'item/completed', params: {
            threadId: 'thr_root_1',
            item: { id: 'col_1', type: 'collabToolCall', tool: 'spawn_agent', newThreadId: 'thr_child_1', status: 'completed', agentStatus: 'completed' }
          }});
          send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_root_1', delta: 'Summary: ' } });
          send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_root_1', delta: 'done.' } });
          send({ method: 'thread/tokenUsage/updated', params: {
            threadId: 'thr_root_1',
            tokenUsage: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 80, totalTokens: 1280, modelContextWindow: 200000 }
          }});
          send({ method: 'turn/completed', params: { threadId: 'thr_root_1', turn: { status: 'completed' } } });
        }
      });
    `);

    const updates = [];
    const res = await runCodexAppServer({
      binPath: process.execPath,
      prompt: 'Audit repo',
      cwd: dir,
      permission: 'read-only',
      reasoningEffort: 'high',
      spawnFn: (_bin, args, opts) => {
        assert.equal(args[0], 'app-server');
        return spawn(process.execPath, [bin], opts);
      },
      onStepUpdate: snap => updates.push(snap)
    });

    assert.equal(res.ok, true);
    assert.equal(res.threadId, 'thr_session_root_1');
    assert.equal(res.text, 'Summary: done.');
    assert.equal(res.children.length, 1);
    assert.equal(res.children[0].threadId, 'thr_child_1');
    assert.equal(res.children[0].nickname, 'explorer');
    assert.equal(res.children[0].status, 'completed');
    assert.equal(res.children[0].steps.length >= 1, true);
    assert.equal(res.usage.outputTokens, 80);
    assert.ok(res.alerts.some(a => a.code === 'permissions_declined'));
    assert.ok(res.alerts.some(a => a.code === 'elicitation_declined'));
    assert.ok(updates.some(u => u.children?.some(c => c.currentTool?.name === 'run_command')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodexAppServer supports thread/resume with excludeTurns, graceful turn/interrupt on abort, and headless approval decline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-appserver-abort-'));
  try {
    const bin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: {} });
        } else if (msg.method === 'thread/resume') {
          if (msg.params?.excludeTurns !== true) process.exit(5);
          send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
        } else if (msg.method === 'turn/start') {
          send({ id: msg.id, result: { turn: { id: 'turn_resume_1' } } });
          send({ id: 99, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /tmp/x' } });
        } else if (msg.id === 99 && msg.result?.decision === 'decline') {
          send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_prev_9', delta: 'working...' } });
        } else if (msg.method === 'turn/interrupt') {
          send({ id: msg.id, result: {} });
          process.exit(0);
        }
      });
    `);

    const ac = new AbortController();
    const alertsSeen = [];
    await assert.rejects(
      () => runCodexAppServer({
        binPath: process.execPath,
        prompt: 'Continue',
        sessionId: 'thr_prev_9',
        cwd: dir,
        signal: ac.signal,
        spawnFn: (_bin, _args, opts) => spawn(process.execPath, [bin], opts),
        onStepUpdate: snap => {
          if (snap.alerts?.length) alertsSeen.push(...snap.alerts);
          if (snap.finalText.includes('working')) ac.abort('user-stop');
        }
      }),
      err => err?.code === 'ABORT_ERR'
    );
    assert.ok(alertsSeen.some(a => a.code === 'approval_declined'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selectCodexTransport and dispatchCodexExecution route via capability cache, fastpath ephemeral ask, and avoid re-probing unsupported binaries', async () => {
  clearCodexCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-dispatcher-'));
  try {
    let appServerAttempts = 0;
    let execAttempts = 0;
    const bin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const args = process.argv.slice(2);
      if (args[0] === 'app-server') {
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', line => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
          } else if (msg.method === 'thread/start') {
            process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
          }
        });
      } else {
        process.stdin.resume();
        process.stdin.on('end', () => {
          process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_legacy_1' }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'legacy ok' } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }) + '\\n');
          process.exit(0);
        });
      }
    `);

    // 1. Ephemeral single-shot ask fast-paths directly to exec
    assert.deepEqual(
      selectCodexTransport({ binPath: bin, mode: 'ask', ephemeral: true }),
      { transport: 'exec', reason: 'ephemeral-ask-fastpath' }
    );
    // 2. Env override forces exec or app-server
    assert.deepEqual(
      selectCodexTransport({ binPath: bin, mode: 'worker', env: { AGY_CODEX_TRANSPORT: 'exec' } }),
      { transport: 'exec', reason: 'env-override' }
    );

    const customSpawn = (_bin, args, opts) => {
      if (args[0] === 'app-server') appServerAttempts += 1;
      else execAttempts += 1;
      return spawn(process.execPath, [bin, ...args], opts);
    };

    // 3. First worker call tries app-server, sees -32601 pre-turn, caches unsupported, falls back to exec
    const res1 = await runCodexWithAppServerFallback({
      binPath: bin,
      prompt: 'Hello legacy',
      cwd: dir,
      spawnFn: customSpawn
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.threadId, 'thr_legacy_1');
    assert.equal(res1.text, 'legacy ok');
    assert.equal(appServerAttempts, 1);
    assert.equal(execAttempts, 1);
    assert.equal(getCodexCapabilities(bin).appServer, 'unsupported');

    // 4. Subsequent worker call consults capability cache and skips app-server completely (0 extra app-server spawns)
    const res2 = await dispatchCodexExecution({
      binPath: bin,
      prompt: 'Second call',
      cwd: dir,
      spawnFn: customSpawn
    });
    assert.equal(res2.ok, true);
    assert.equal(appServerAttempts, 1);
    assert.equal(execAttempts, 2);

    // 5. Explicitly recorded supported capability selects capability-verified
    recordCodexAppServerCapability('/usr/local/bin/codex-modern', 'supported');
    assert.deepEqual(
      selectCodexTransport({ binPath: '/usr/local/bin/codex-modern', mode: 'worker' }),
      { transport: 'app-server', reason: 'capability-verified' }
    );
  } finally {
    clearCodexCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createExternalAgentService syncs children, alerts, lastMessage, and currentTool into live-status for buildLiveSnapshot end-to-end', async () => {
  clearCodexCaches();
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-e2e-live-'));
  try {
    const dataDir = join(dir, 'data');
    const ws = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'codex::default',
      externalPermission: 'read-only'
    }), 'utf8');

    let observedMidRunSnapshot = null;
    const service = createExternalAgentService({
      dataDir,
      listCodexModelsFn: async () => ({
        available: true,
        path: '/fake/codex',
        fromPath: true,
        defaultModel: 'gpt-6.2-sol',
        models: []
      }),
      runCodexExecFn: async opts => {
        opts.onStepUpdate?.({
          eventType: 'item/started',
          threadId: 'thr_e2e_1',
          phase: 'tool',
          lastMessage: 'Dispatching test verifier',
          currentTool: { name: 'spawn_agent', target: 'verifier' },
          children: [{
            threadId: 'thr_e2e_child_1',
            nickname: 'verifier',
            role: 'Test Runner',
            status: 'running',
            currentTool: { name: 'run_command', target: 'go test ./...' },
            lastMessage: 'Running Go tests'
          }],
          alerts: [{ level: 'warn', code: 'approval_declined', message: 'Declined out-of-sandbox write', at: Date.now() }],
          steps: []
        });
        const liveStatus = service.getWorkerStatus({ sessionId: liveSessionId });
        observedMidRunSnapshot = buildLiveSnapshot(liveStatus.worker);
        return {
          ok: true,
          threadId: 'thr_e2e_1',
          resumeCommand: 'codex resume thr_e2e_1',
          text: 'All verified.',
          steps: [],
          children: [{
            threadId: 'thr_e2e_child_1',
            nickname: 'verifier',
            status: 'completed',
            lastMessage: '20 passed'
          }],
          alerts: [{ level: 'warn', code: 'approval_declined', message: 'Declined out-of-sandbox write', at: Date.now() }],
          usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, totalTokens: 120 },
          touchedFiles: [],
          totalAdded: 0,
          totalRemoved: 0,
          durationMs: 50
        };
      }
    });

    const liveSessionId = 'codex_e2e_live_01';
    const done = await service.runWorker({
      initialSessionId: liveSessionId,
      prompt: 'Run verification',
      cwd: ws
    });
    assert.equal(done.ok, true);
    assert.ok(observedMidRunSnapshot, 'liveSnapshot should be populated from real live-status record during run');
    assert.equal(observedMidRunSnapshot.lastMessage, 'Dispatching test verifier');
    assert.equal(observedMidRunSnapshot.currentTool.name, 'spawn_agent');
    assert.equal(observedMidRunSnapshot.activeChildren.length, 1);
    assert.equal(observedMidRunSnapshot.activeChildren[0].nickname, 'verifier');
    assert.equal(observedMidRunSnapshot.lastAlert.code, 'approval_declined');
  } finally {
    clearCodexCaches();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodexAppServer rejects with TIMEOUT on idle stall and codex-exec-failed on unexpected EOF', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-edge-'));
  try {
    const stallBin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
        else if (msg.method === 'thread/start') process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_stall' } } }) + '\\n');
      });
    `);
    const crashBin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
        else if (msg.method === 'thread/start') process.exit(2);
      });
    `);

    await assert.rejects(
      () => runCodexAppServer({
        binPath: stallBin,
        prompt: 'Stall',
        cwd: dir,
        timeoutMs: 5000,
        idleTimeoutMs: 120,
        spawnFn: (_bin, _args, opts) => spawn(process.execPath, [stallBin], opts)
      }),
      err => err?.code === 'TIMEOUT'
    );

    await assert.rejects(
      () => runCodexAppServer({
        binPath: crashBin,
        prompt: 'Crash',
        cwd: dir,
        spawnFn: (_bin, _args, opts) => spawn(process.execPath, [crashBin], opts)
      }),
      err => err?.code === 'codex-exec-failed'
    );
  } finally {
    clearCodexAppServerUnsupportedCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodexAppServer parses nested tokenUsage.total/last, extracts agent_path nicknames, drops configWarning, and suppresses active-child wait tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-0174-quirks-'));
  try {
    const bin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.174.0' } } });
        } else if (msg.method === 'thread/start') {
          send({ id: msg.id, result: { thread: { id: 'thr_root_0174' } } });
        } else if (msg.method === 'turn/start') {
          send({ id: msg.id, result: { turn: { id: 'turn_0174', status: 'inProgress' } } });
          send({ method: 'configWarning', params: { summary: 'Codex is ignoring 2 unrecognized configuration settings.' } });
          send({ method: 'thread/started', params: { thread: { id: 'thr_child_path', agent_path: '/root/worker_slots' } } });
          send({ method: 'item/started', params: {
            threadId: 'thr_root_0174',
            item: { id: 'col_spawn', type: 'collabToolCall', tool: 'spawn_agent', newThreadId: 'thr_child_path', agent_path: '/root/worker_slots', agentStatus: 'running' }
          }});
          send({ method: 'item/started', params: {
            threadId: 'thr_root_0174',
            item: { id: 'col_wait', type: 'collabToolCall', tool: 'wait', receiverThreadIds: ['thr_child_path'] }
          }});
          send({ method: 'thread/tokenUsage/updated', params: {
            threadId: 'thr_root_0174',
            tokenUsage: {
              total: { inputTokens: 150000, cachedInputTokens: 140000, outputTokens: 1200, totalTokens: 151200 },
              last: { inputTokens: 28000, cachedInputTokens: 25000, outputTokens: 300, totalTokens: 28300 },
              modelContextWindow: 380000
            }
          }});
          send({ method: 'item/completed', params: {
            threadId: 'thr_child_path',
            item: { id: 'msg_c', type: 'agentMessage', text: 'child ok' }
          }});
          send({ method: 'turn/completed', params: { threadId: 'thr_child_path', turn: { status: 'completed' } } });
          send({ method: 'item/completed', params: {
            threadId: 'thr_root_0174',
            item: { id: 'msg_root', type: 'agentMessage', text: 'root ok' }
          }});
          send({ method: 'turn/completed', params: { threadId: 'thr_root_0174', turn: { status: 'completed' } } });
        }
      });
    `);

    const updates = [];
    const res = await runCodexAppServer({
      binPath: process.execPath,
      prompt: 'Check 0.174 wire quirks',
      cwd: dir,
      permission: 'read-only',
      spawnFn: (_bin, _args, opts) => spawn(process.execPath, [bin], opts),
      onStepUpdate: snap => updates.push(snap)
    });

    assert.equal(res.ok, true);
    assert.equal(res.children[0].nickname, 'worker_slots');
    assert.equal(res.usage.totalTokens, 151200);
    assert.equal(res.usage.outputTokens, 1200);
    assert.equal(res.contextWindow, 380000);
    assert.equal(res.codexContextWindow?.usedTokens, 28000);
    assert.equal(res.codexContextWindow?.cachedTokens, 25000);
    assert.equal(res.alerts.length, 0, 'configWarning must not pollute worker alerts');
    assert.equal(updates.some(u => u.currentTool?.name === 'wait'), false, 'wait collabToolCall must not set currentTool while child is running');
    const dispatchSteps = res.steps.flatMap(s => s.toolCalls || []).filter(tc => tc.kind === 'subagent_dispatch');
    assert.equal(dispatchSteps.length, 1, 'only spawn_agent (not wait) should produce subagent_dispatch tool call');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodexAppServer exports per-child telemetry (contextWindow, speedTps, durationMs) and aggregates child touchedFiles into worker total', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-child-telemetry-'));
  try {
    const bin = makeFakeCodexScript(dir, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.174.0' } } });
        } else if (msg.method === 'thread/start') {
          send({ id: msg.id, result: { thread: { id: 'thr_root_agg' } } });
        } else if (msg.method === 'turn/start') {
          send({ id: msg.id, result: { turn: { id: 'turn_agg', status: 'inProgress' } } });
          send({ method: 'thread/started', params: { thread: { id: 'thr_child_flclash', agent_path: '/root/flclash' } } });
          send({ method: 'item/started', params: {
            threadId: 'thr_root_agg',
            item: { id: 'col_1', type: 'collabToolCall', tool: 'spawn_agent', newThreadId: 'thr_child_flclash', agentStatus: 'running' }
          }});
          send({ method: 'thread/tokenUsage/updated', params: {
            threadId: 'thr_root_agg',
            tokenUsage: {
              total: { inputTokens: 100000, cachedInputTokens: 90000, outputTokens: 500, totalTokens: 100500 },
              last: { inputTokens: 20000, cachedInputTokens: 18000, outputTokens: 100, totalTokens: 20100 },
              modelContextWindow: 200000
            }
          }});
          send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_child_flclash', delta: 'Checking flclash cache' } });
          send({ method: 'thread/tokenUsage/updated', params: {
            threadId: 'thr_child_flclash',
            tokenUsage: {
              total: { inputTokens: 80000, cachedInputTokens: 60000, outputTokens: 1200, totalTokens: 81200 },
              last: { inputTokens: 50000, cachedInputTokens: 40000, outputTokens: 400, totalTokens: 50400 },
              modelContextWindow: 200000
            }
          }});
          send({ method: 'item/completed', params: {
            threadId: 'thr_child_flclash',
            item: {
              id: 'fc_child_1',
              type: 'fileChange',
              status: 'completed',
              changes: [
                { path: 'pkg/flclash/service.go', diff: '+line1\\n+line2\\n-old1' },
                { path: 'pkg/shared.go', diff: '+childAdd' }
              ]
            }
          }});
          send({ method: 'item/completed', params: {
            threadId: 'thr_root_agg',
            item: {
              id: 'fc_root_1',
              type: 'fileChange',
              status: 'completed',
              changes: [
                { path: 'pkg/shared.go', diff: '+rootAdd1\\n+rootAdd2' }
              ]
            }
          }});
          send({ method: 'turn/completed', params: { threadId: 'thr_child_flclash', turn: { status: 'completed' } } });
          send({ method: 'item/completed', params: {
            threadId: 'thr_root_agg',
            item: { id: 'msg_root_done', type: 'agentMessage', text: 'All done' }
          }});
          send({ method: 'turn/completed', params: { threadId: 'thr_root_agg', turn: { status: 'completed' } } });
        }
      });
    `);

    let tick = 1_765_200_000_000;
    const res = await runCodexAppServer({
      binPath: process.execPath,
      prompt: 'Coordinate child edit',
      cwd: dir,
      permission: 'workspace-write',
      now: () => (tick += 1000),
      spawnFn: (_bin, _args, opts) => spawn(process.execPath, [bin], opts)
    });

    assert.equal(res.ok, true);
    assert.equal(res.children.length, 1);
    const child = res.children[0];
    assert.equal(child.nickname, 'flclash');
    assert.equal(child.usage.totalTokens, 81200);
    assert.equal(child.contextWindow?.usedTokens, 50000);
    assert.equal(child.contextWindow?.maxTokens, 200000);
    assert.equal(child.contextWindow?.usedPercent, 25);
    assert.equal(child.contextWindow?.cacheHitPercent, 80);
    assert.ok(child.speedTps > 0, 'child speedTps should be computed from child outputTokens');
    assert.ok(child.durationMs > 0, 'child durationMs should be recorded');
    assert.equal(child.touchedFiles.length, 2);

    const byPath = new Map(res.touchedFiles.map(f => [f.path, f]));
    assert.equal(res.touchedFiles.length, 2);
    assert.deepEqual(byPath.get('pkg/flclash/service.go'), { path: 'pkg/flclash/service.go', added: 2, removed: 1 });
    assert.deepEqual(byPath.get('pkg/shared.go'), { path: 'pkg/shared.go', added: 3, removed: 0 });
    assert.equal(res.totalAdded, 5);
    assert.equal(res.totalRemoved, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SubagentWorkspaceView isolates child metrics/phase/files and suppresses duplicate finalText on tool-ending turns', () => {
  const panelsSrc = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  let hookIdx = 0;
  const hookSlots = [];
  const effectSlots = [];
  let queuedEffects = [];

  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState(init) {
      const idx = hookIdx++;
      if (idx >= hookSlots.length) hookSlots.push(typeof init === 'function' ? init() : init);
      return [hookSlots[idx], next => { hookSlots[idx] = typeof next === 'function' ? next(hookSlots[idx]) : next; }];
    },
    useRef(init) {
      const idx = hookIdx++;
      if (idx >= hookSlots.length) hookSlots.push({ current: init });
      return hookSlots[idx];
    },
    useEffect(effect, deps) { queuedEffects.push({ effect, deps }); },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  const passThrough = ({ children }) => children;
  const ctx = vm.createContext({
    document: {
      head: { append() {} },
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => null,
      querySelector: () => null,
      activeElement: null
    },
    window: {
      innerWidth: 800,
      innerHeight: 900,
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => null
    },
    React,
    Uy: props => ({ type: 'button', props, children: props.children || [] }),
    dq: props => ({ type: 'icon', props, children: [] }),
    HC: passThrough, IC: passThrough, JC: passThrough, KC: passThrough, GC: passThrough,
    XP: passThrough, UP: passThrough, TP: passThrough, VP: passThrough,
    kT: passThrough, lT: passThrough, mT: passThrough, nT: passThrough,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}
  });
  vm.runInContext(panelsSrc, ctx);

  const nowMs = Date.now();
  const session = {
    sessionId: 'codex_parent_1',
    parentConversationId: 'conv_main',
    backend: 'codex',
    role: 'Horizon Backend',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    resumeCommand: 'codex resume thr_root_1',
    status: 'running',
    phase: 'thinking',
    startedAt: nowMs - 120_000,
    durationMs: 120_000,
    usage: { inputTokens: 1_200_000, cachedInputTokens: 1_000_000, outputTokens: 8_000, totalTokens: 1_208_000 },
    contextWindow: { usedTokens: 27_000, cachedTokens: 25_000, newInputTokens: 2_000, maxTokens: 200_000, usedPercent: 13.5, cacheHitPercent: 92.6 },
    speedTps: 29.8,
    turns: [{
      id: 'turn_0',
      prompt: 'Build Horizon',
      status: 'running',
      startedAt: nowMs - 120_000,
      finalText: 'Parent progress note before running tests',
      steps: [
        { index: 1, text: 'Parent progress note before running tests', thinking: '', toolCalls: [] },
        { index: 2, text: '', thinking: '', toolCalls: [{ id: 'p_cmd', name: 'run_command', status: 'running', summary: 'go test ./...' }] }
      ],
      children: [{
        threadId: 'thr_flclash',
        nickname: 'flclash',
        model: 'gpt-6-luna',
        reasoningEffort: 'medium',
        status: 'running',
        phase: 'tool',
        startedAt: nowMs - 45_000,
        durationMs: 45_000,
        lastMessage: 'Checking flclash cache and wiring',
        usage: { inputTokens: 755_000, cachedInputTokens: 714_000, outputTokens: 7_600, totalTokens: 762_600 },
        contextWindow: { usedTokens: 56_800, cachedTokens: 50_000, newInputTokens: 6_800, maxTokens: 200_000, usedPercent: 28.4, cacheHitPercent: 88.0 },
        speedTps: 61.2,
        touchedFiles: [{ path: 'internal/clientapp/service.go', added: 47, removed: 44 }],
        steps: [
          { index: 1, text: 'Checking flclash cache and wiring', thinking: '', toolCalls: [] },
          { index: 2, text: '', thinking: '', toolCalls: [{ id: 'c_cmd', name: 'run_command', status: 'running', summary: 'go test ./internal/clientapp' }] }
        ]
      }]
    }]
  };

  const panels = ctx.__agyPanels({
    t: s => s,
    options: () => ({ enabled: true, language: 'zh-CN', externalSubagents: true }),
    state: () => ({ conversationId: 'conv_main' }),
    capabilities: () => ({}),
    externalWorkers: () => ({ active: [session], recent: [], totalActiveCount: 1, totalRecentCount: 0 }),
    externalWorkerDetail: id => (id === session.sessionId ? session : null),
    getExternalWorkerStatus: async () => ({ ok: true, active: [session], recent: [], totalActiveCount: 1, totalRecentCount: 0 }),
    getExternalWorkerDetail: async () => ({ ok: true, session }),
    subscribe: () => () => {},
    revision: () => 0
  });

  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type({ ...(node.props || {}), children: node.children }));
    return { ...node, children: Array.isArray(node.children) ? node.children.map(expand) : expand(node.children) };
  };
  const findByTestId = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) return node.reduce((hit, n) => hit || findByTestId(n, id), null);
    if (node.props?.['data-testid'] === id) return node;
    return findByTestId(node.children, id);
  };
  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.children);
  };
  const render = () => {
    hookIdx = 0;
    queuedEffects = [];
    const tree = expand(panels.SubagentWorkspaceView({ initialSessionId: session.sessionId, conversationId: 'conv_main', mode: 'docked' }));
    queuedEffects.forEach(({ effect, deps }, i) => {
      const prev = effectSlots[i];
      if (deps && prev?.deps?.length === deps.length && deps.every((d, j) => Object.is(d, prev.deps[j]))) return;
      prev?.cleanup?.();
      effectSlots[i] = { deps, cleanup: effect() };
    });
    return tree;
  };

  let tree = render();
  assert.equal(findByTestId(tree, 'agy-subws-final-0'), null, 'Main agent must not duplicate earlier step text as finalText while running tool step');
  assert.equal(collectText(findByTestId(tree, 'agy-ext-subagent-composer-model')), 'gpt-6.2-sol');
  assert.equal(collectText(findByTestId(tree, 'agy-subws-effort')), 'high');
  assert.ok(findByTestId(tree, 'agy-ext-subagent-stop'), 'Main view must expose Stop while running');
  assert.ok(findByTestId(tree, 'agy-ext-subagent-copy-resume'), 'Main view must expose resume command button');
  assert.ok(collectText(findByTestId(tree, 'agy-ext-subagent-ctx-trigger')).includes('13.5%'));
  assert.ok(collectText(findByTestId(tree, 'agy-ext-subagent-speed-trigger')).includes('29.8 tok/s'));
  assert.ok(collectText(findByTestId(tree, 'agy-subws-live-status')).includes('正在思考'));

  const dispatchBtn = findByTestId(tree, 'agy-subws-child-dispatch-thr_flclash');
  assert.ok(dispatchBtn);
  dispatchBtn.props.onClick();
  tree = render();

  assert.equal(collectText(findByTestId(tree, 'agy-subws-title')), 'flclash');
  assert.equal(collectText(findByTestId(tree, 'agy-ext-subagent-composer-model')), 'gpt-6-luna', 'Child view must display child actual model, not main model');
  assert.equal(collectText(findByTestId(tree, 'agy-subws-effort')), 'medium', 'Child view must display child actual effort');
  assert.equal(findByTestId(tree, 'agy-ext-subagent-stop'), null, 'Child view must hide main-task Stop button');
  assert.equal(findByTestId(tree, 'agy-ext-subagent-copy-resume'), null, 'Child view must hide main-session resume command');
  assert.equal(findByTestId(tree, 'agy-subws-final-0'), null, 'Child view must not duplicate step text as finalText');
  assert.ok(collectText(findByTestId(tree, 'agy-ext-subagent-ctx-trigger')).includes('28.4%'), 'Bottom context ring must show child percentage');
  assert.ok(collectText(findByTestId(tree, 'agy-ext-subagent-speed-trigger')).includes('61.2 tok/s'), 'Bottom speed must show child tok/s');
  assert.ok(collectText(findByTestId(tree, 'agy-subws-live-status')).includes('正在执行工具'), 'Bottom phase must reflect child phase');
  assert.ok(findByTestId(tree, 'agy-subws-files-0'), 'Child touchedFiles card must render');
  const childSummaryText = collectText(findByTestId(tree, 'agy-subws-summary'));
  assert.ok(childSummaryText.includes('762.6K tok') || childSummaryText.includes('762.6k tok') || childSummaryText.includes('762,600 tok'), `Top summary must show child token total, got: ${childSummaryText}`);
  assert.equal(childSummaryText.includes('1.2M') || childSummaryText.includes('1,208,000'), false, 'Top summary must not leak parent token total');

  const childInput = findByTestId(tree, 'agy-ext-subagent-input');
  assert.equal(childInput?.props?.disabled, true);
  assert.ok(String(childInput?.props?.placeholder || '').includes('暂不支持直接向内部子代理发消息'));
});

test('SubagentWorkspaceView renders Resume button for stale sessions (no fake Stop) and i18n child unsupported notice in en', async () => {
  const panelsSrc = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  let hookIdx = 0;
  const hookSlots = [];
  const effectSlots = [];
  let queuedEffects = [];

  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState(init) {
      const idx = hookIdx++;
      if (idx >= hookSlots.length) hookSlots.push(typeof init === 'function' ? init() : init);
      return [hookSlots[idx], next => { hookSlots[idx] = typeof next === 'function' ? next(hookSlots[idx]) : next; }];
    },
    useRef(init) {
      const idx = hookIdx++;
      if (idx >= hookSlots.length) hookSlots.push({ current: init });
      return hookSlots[idx];
    },
    useEffect(effect, deps) { queuedEffects.push({ effect, deps }); },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  const passThrough = ({ children }) => children;
  const ctx = vm.createContext({
    document: {
      head: { append() {} },
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => null,
      querySelector: () => null,
      activeElement: null
    },
    window: { innerWidth: 800, innerHeight: 900, addEventListener() {}, removeEventListener() {}, getSelection: () => null },
    React,
    Uy: props => ({ type: 'button', props, children: props.children || [] }),
    dq: props => ({ type: 'icon', props, children: [] }),
    HC: passThrough, IC: passThrough, JC: passThrough, KC: passThrough, GC: passThrough,
    XP: passThrough, UP: passThrough, TP: passThrough, VP: passThrough,
    kT: passThrough, lT: passThrough, mT: passThrough, nT: passThrough,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}
  });
  vm.runInContext(panelsSrc, ctx);

  const staleSession = {
    sessionId: 'codex_stale_drawer',
    parentConversationId: 'conv_stale',
    backend: 'codex',
    codexThreadId: 'thr_resume_999',
    role: 'Atelier Engineer',
    model: 'gpt-6.2-sol',
    permission: 'workspace-exec',
    status: 'stale',
    phase: 'running',
    startedAt: Date.now() - 600_000,
    durationMs: 120_000,
    turns: [{
      id: 't0',
      prompt: 'Finish Atelier',
      status: 'running',
      steps: [{ index: 1, text: 'Working...', thinking: '', toolCalls: [] }],
      children: [{ threadId: 'thr_pkg', nickname: 'packaging', status: 'running', phase: 'thinking', steps: [] }]
    }]
  };

  const sent = [];
  const panels = ctx.__agyPanels({
    t: s => s,
    options: () => ({ enabled: true, language: 'en', externalSubagents: true }),
    state: () => ({ conversationId: 'conv_stale' }),
    capabilities: () => ({}),
    externalWorkers: () => ({ active: [staleSession], recent: [], totalActiveCount: 1, totalRecentCount: 0 }),
    externalWorkerDetail: id => (id === staleSession.sessionId ? staleSession : null),
    getExternalWorkerStatus: async () => ({ ok: true, active: [staleSession], recent: [], totalActiveCount: 1, totalRecentCount: 0 }),
    getExternalWorkerDetail: async () => ({ ok: true, session: staleSession }),
    sendExternalWorkerMessage: async (sid, prompt) => { sent.push({ sid, prompt }); return { ok: true }; },
    subscribe: () => () => {},
    revision: () => 0
  });

  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type({ ...(node.props || {}), children: node.children }));
    return { ...node, children: Array.isArray(node.children) ? node.children.map(expand) : expand(node.children) };
  };
  const findByTestId = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) return node.reduce((hit, n) => hit || findByTestId(n, id), null);
    if (node.props?.['data-testid'] === id) return node;
    return findByTestId(node.children, id);
  };
  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.children);
  };
  const render = () => {
    hookIdx = 0;
    queuedEffects = [];
    const tree = expand(panels.SubagentWorkspaceView({ initialSessionId: staleSession.sessionId, conversationId: 'conv_stale', mode: 'docked' }));
    queuedEffects.forEach(({ effect, deps }, i) => {
      const prev = effectSlots[i];
      if (deps && prev?.deps?.length === deps.length && deps.every((d, j) => Object.is(d, prev.deps[j]))) return;
      prev?.cleanup?.();
      effectSlots[i] = { deps, cleanup: effect() };
    });
    return tree;
  };

  let tree = render();
  assert.equal(findByTestId(tree, 'agy-ext-subagent-stop'), null, 'Stale worker must not show Stop button');
  const resumeBtn = findByTestId(tree, 'agy-ext-subagent-resume');
  assert.ok(resumeBtn, 'Stale resumable worker must show Resume button');
  assert.equal(collectText(resumeBtn), 'Resume');

  // Switch to child view -> English unsupported notice + permission pill locked read-only
  const childBtn = findByTestId(tree, 'agy-subws-child-dispatch-thr_pkg');
  childBtn.props.onClick();
  tree = render();
  const childInput = findByTestId(tree, 'agy-ext-subagent-input');
  assert.equal(childInput?.props?.disabled, true);
  assert.ok(String(childInput?.props?.placeholder || '').includes('Direct messaging to internal subagents is not supported'));
  assert.equal(findByTestId(tree, 'agy-ext-subagent-resume'), null, 'Resume button hidden inside read-only child view');
  const childPermBtn = findByTestId(tree, 'agy-subws-perm');
  assert.equal(childPermBtn?.props?.disabled, true, 'Permission pill must be read-only inside child subagent view');
  assert.equal(findByTestId(tree, 'agy-subws-perm-popover'), null, 'Permission popover must not render inside child view');

  // Switch back to Main agent -> input & permission unlock cleanly
  const backBtn = findByTestId(tree, 'agy-subws-child-back');
  assert.ok(backBtn);
  backBtn.props.onClick();
  tree = render();
  const mainInputAfterBack = findByTestId(tree, 'agy-ext-subagent-input');
  assert.equal(mainInputAfterBack?.props?.disabled, false, 'Input must unlock when returning from child to non-running main agent');
  const mainPermAfterBack = findByTestId(tree, 'agy-subws-perm');
  assert.equal(mainPermAfterBack?.props?.disabled, undefined, 'Permission pill must unlock when returning to main agent');

  // Click Resume on main agent -> sends recovery prompt
  findByTestId(tree, 'agy-ext-subagent-resume').props.onClick();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sid, 'codex_stale_drawer');
});

test('createExternalAgentService recovers a dead-PID stale Codex session via thread/resume end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-stale-recover-e2e-'));
  const workDir = join(dir, 'repo');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(dir, 'external-workers', 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'external-workers', 'live-status'), { recursive: true });
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      externalSubagents: true,
      externalDefaultTarget: 'codex::gpt-6.2-sol',
      externalPermission: 'workspace-exec',
      externalAllowModelOverride: true
    }), 'utf8');

    const deadPid = 999999;
    const sessionId = 'codex_stale_e2e_1';
    const savedThreadId = '01a256f5-ce48-7193-864d-1492caecf661';
    writeFileSync(join(dir, 'external-workers', 'sessions', `${sessionId}.json`), JSON.stringify({
      backend: 'codex',
      sessionId,
      parentConversationId: 'conv_origin_1',
      role: 'Atelier Engineer',
      target: 'codex::gpt-6.2-sol',
      model: 'gpt-6.2-sol',
      codexThreadId: savedThreadId,
      cwd: workDir,
      permission: 'workspace-exec',
      status: 'running',
      phase: 'running',
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
      turns: [{ id: 'turn_0', prompt: 'Initial task', status: 'running', steps: [] }]
    }), 'utf8');
    writeFileSync(join(dir, 'external-workers', 'live-status', `${sessionId}.json`), JSON.stringify({
      updatedAt: Date.now() - 30_000,
      record: {
        sessionId,
        runId: 'run_dead_1',
        pid: deadPid,
        backend: 'codex',
        parentConversationId: 'conv_origin_1',
        role: 'Atelier Engineer',
        target: 'codex::gpt-6.2-sol',
        model: 'gpt-6.2-sol',
        codexThreadId: savedThreadId,
        status: 'running',
        phase: 'running',
        startedAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000
      }
    }), 'utf8');

    let resumedThreadId = '';
    const service = createExternalAgentService({
      dataDir: dir,
      detectCodexBinaryFn: () => ({ available: true, path: '/fake/codex', version: '0.174.0', fromPath: true }),
      runCodexExecFn: async opts => {
        resumedThreadId = opts.sessionId;
        return {
          ok: true,
          threadId: savedThreadId,
          text: 'Resumed stale session and finished cleanly',
          steps: [{ index: 1, thinking: '', text: 'Resumed stale session and finished cleanly', toolCalls: [] }],
          usage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 200, totalTokens: 1200 },
          durationMs: 150
        };
      }
    });

    // 1. Before recovery, getWorkerStatus detects dead PID and marks it stale
    const before = service.getWorkerStatus({ sessionId });
    assert.equal(before.found, true);
    assert.equal(before.worker.status, 'stale');

    // 2. Resuming via runWorker({ sessionId, prompt }) succeeds without session-busy error and preserves threadId + parentConversationId
    const recovered = await service.runWorker({
      sessionId,
      cwd: workDir,
      prompt: 'Continue interrupted task'
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, 'completed');
    assert.equal(resumedThreadId, savedThreadId);
    assert.equal(recovered.text, 'Resumed stale session and finished cleanly');

    const detail = service.getSessionDetail({ sessionId });
    assert.equal(detail.ok, true);
    assert.equal(detail.session.status, 'completed');
    assert.equal(detail.session.parentConversationId, 'conv_origin_1');
    assert.equal(detail.session.turns.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCodexAppServer captures real child model and reasoningEffort across thread/started, subAgentActivity, and model/rerouted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-child-model-'));
  try {
    const fakeScript = join(dir, 'fake-codex-child-model.mjs');
    writeFileSync(fakeScript, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'codex-0.174' } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_root', sessionId: 'sess_root', model: 'gpt-6.2-sol', reasoningEffort: 'high' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_1' } } });
    send({ method: 'thread/started', params: { thread: { id: 'thr_child_a', parentThreadId: 'thr_root', agentPath: '/root/github', model: 'gpt-6-luna', reasoningEffort: 'high' } } });
    send({ method: 'item/started', params: { threadId: 'thr_root', item: { id: 'sa_1', type: 'subAgentActivity', kind: 'created', agentThreadId: 'thr_child_b', agentPath: '/root/store', model: 'gpt-6-mini', reasoningEffort: 'medium' } } });
    send({ method: 'model/rerouted', params: { threadId: 'thr_child_b', toModel: 'gpt-6-luna' } });
    send({ method: 'turn/completed', params: { threadId: 'thr_child_a', turn: { status: 'completed' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr_child_b', turn: { status: 'completed' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_root', delta: 'All done.' } });
    send({ method: 'turn/completed', params: { threadId: 'thr_root', turn: { status: 'completed' } } });
  }
});
`, { encoding: 'utf8', mode: 0o755 });

    const res = await runCodexAppServer({
      binPath: fakeScript,
      prompt: 'Check child models',
      cwd: dir,
      permission: 'read-only',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      timeoutMs: 5000
    });
    assert.equal(res.ok, true);
    const childA = res.children.find(c => c.threadId === 'thr_child_a');
    const childB = res.children.find(c => c.threadId === 'thr_child_b');
    assert.equal(childA?.nickname, 'github');
    assert.equal(childA?.model, 'gpt-6-luna');
    assert.equal(childA?.reasoningEffort, 'high');
    assert.equal(childB?.nickname, 'store');
    assert.equal(childB?.model, 'gpt-6-luna', 'model/rerouted must update child model');
    assert.equal(childB?.reasoningEffort, 'medium');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
