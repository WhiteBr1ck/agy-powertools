import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
