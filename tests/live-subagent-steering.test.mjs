import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import {
  formatClaudeControlRequest,
  formatClaudeStreamUserMessage,
  runClaudeExec
} from '../lib/claude-bridge.mjs';
import {
  resolveCodexControlSocket,
  runCodexAppServer
} from '../lib/codex-bridge.mjs';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import {
  createExternalAgentMcpServer,
  TOOLS as EXTERNAL_MCP_TOOLS
} from '../scripts/external-agent-mcp.mjs';

function makeSandbox(prefix = 'agy-live-steer-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(dir, 'data');
  const workspace = join(dir, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return {
    dir,
    dataDir,
    workspace,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function makeInteractiveFakeChild({ onLine, onStdinEnd, killSpy } = {}) {
  const child = new EventEmitter();
  child.pid = 515151;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = sig => {
    child.killed = true;
    child.signalCode = sig || 'SIGTERM';
    killSpy?.(sig);
    setImmediate(() => child.emit('close', null, sig || 'SIGTERM'));
    return true;
  };
  let inBuf = '';
  const rawChunks = [];
  child.stdin.on('data', chunk => {
    const str = Buffer.from(chunk).toString('utf8');
    rawChunks.push(str);
    inBuf += str;
    let nl;
    while ((nl = inBuf.indexOf('\n')) !== -1) {
      const line = inBuf.slice(0, nl);
      inBuf = inBuf.slice(nl + 1);
      if (line.trim()) onLine?.(line, child);
    }
  });
  child.stdin.on('end', () => {
    if (inBuf.trim()) {
      onLine?.(inBuf.trim(), child);
      inBuf = '';
    }
    onStdinEnd?.(rawChunks.join(''), child);
  });
  return child;
}

async function callMcpTool(mcp, name, args = {}) {
  const res = await mcp.handleToolCall({ name, arguments: args });
  const payload = JSON.parse(res.content[0].text);
  return { isError: res.isError, payload };
}

test('Claude bridge stream-json supports persistent stdin, mid-run steer/queue, interrupt+redirect, clean interrupt, and legacy fallback', async () => {
  // 1. Mid-run steer/queue over persistent stream-json keeps stdin open until final turn finishes
  const receivedFrames = [];
  let capturedArgs = null;
  let controller = null;
  let turnCount = 0;
  let queuedSecondTurn = false;

  const emitSecondTurn = child => {
    setTimeout(() => {
      child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude_live_01', model: 'claude-sonnet-4-6' })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'assistant', session_id: 'claude_live_01', message: { id: 'm2', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Steered final answer' }], usage: { input_tokens: 150, output_tokens: 30 } } })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Steered final answer', usage: { input_tokens: 250, output_tokens: 50 } })}\n`);
    }, 5);
  };

  const steerPromise = runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.357',
    prompt: 'Initial task',
    permission: 'read-only',
    permissionCeiling: 'read-only',
    followUpSettleMs: 30,
    onController: ctrl => { controller = ctrl; },
    spawnFn: (_cmd, args) => {
      capturedArgs = args;
      return makeInteractiveFakeChild({
        onLine: (line, child) => {
          const frame = JSON.parse(line);
          receivedFrames.push(frame);
          if (frame.type === 'user') {
            turnCount += 1;
            if (turnCount === 1) {
              child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude_live_01', model: 'claude-sonnet-4-6' })}\n`);
              child.stdout.write(`${JSON.stringify({ type: 'stream_event', session_id: 'claude_live_01', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Working...' } } })}\n`);
              setTimeout(() => {
                child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Turn 1 result', usage: { input_tokens: 100, output_tokens: 20 } })}\n`);
                if (queuedSecondTurn) emitSecondTurn(child);
              }, 35);
            } else if (turnCount === 2) {
              queuedSecondTurn = true;
            }
          }
        },
        onStdinEnd: (_raw, child) => {
          child.exitCode = 0;
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });

  // Inject mid-run steer message while turn 1 is still active
  await new Promise(r => setTimeout(r, 10));
  assert.ok(controller && controller.isStreamInput);
  const sendRes = controller.sendMessage('Focus on auth edge cases', { mode: 'steer' });
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.mode, 'steer');

  const steerResult = await steerPromise;
  assert.ok(capturedArgs.includes('--input-format'));
  assert.equal(capturedArgs[capturedArgs.indexOf('--input-format') + 1], 'stream-json');
  assert.deepEqual(receivedFrames, [
    JSON.parse(formatClaudeStreamUserMessage('Initial task')),
    JSON.parse(formatClaudeStreamUserMessage('Focus on auth edge cases'))
  ]);
  assert.equal(steerResult.text, 'Steered final answer');
  assert.equal(steerResult.claudeSessionId, 'claude_live_01');

  // 2. mode="interrupt" sends control_request interrupt, swallows interrupted turn error, and runs replacement user turn
  const intRedirectFrames = [];
  let ctrl2 = null;
  const redirectPromise = runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.357',
    prompt: 'Long poem',
    permission: 'read-only',
    permissionCeiling: 'read-only',
    onController: ctrl => { ctrl2 = ctrl; },
    spawnFn: () => makeInteractiveFakeChild({
      onLine: (line, child) => {
        const frame = JSON.parse(line);
        intRedirectFrames.push(frame);
        if (frame.type === 'user' && frame.message.content === 'Long poem') {
          child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude_int_02', model: 'claude-sonnet-4-6' })}\n`);
        } else if (frame.type === 'control_request' && frame.request?.subtype === 'interrupt') {
          child.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })}\n`);
        } else if (frame.type === 'user' && frame.message.content === 'Pivot to tests') {
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Tests verified', usage: { input_tokens: 40, output_tokens: 15 } })}\n`);
        }
      },
      onStdinEnd: (_raw, child) => {
        child.exitCode = 0;
        child.stdout.end();
        child.emit('close', 0);
      }
    })
  });

  await new Promise(r => setTimeout(r, 10));
  const redirRes = ctrl2.sendMessage('Pivot to tests', { mode: 'interrupt' });
  assert.equal(redirRes.ok, true);
  assert.equal(redirRes.mode, 'interrupt');
  assert.ok(redirRes.requestId);
  const redirectResult = await redirectPromise;
  assert.equal(redirectResult.text, 'Tests verified');
  assert.equal(intRedirectFrames[1].type, 'control_request');
  assert.equal(intRedirectFrames[1].request.subtype, 'interrupt');
  assert.deepEqual(intRedirectFrames[2], JSON.parse(formatClaudeStreamUserMessage('Pivot to tests')));

  // 3. Pure protocol interrupt sends control_request interrupt without killing process and rejects with ABORT_ERR
  let killCalled = false;
  let ctrl3 = null;
  const interruptPromise = runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.357',
    prompt: 'Slow work',
    permission: 'read-only',
    permissionCeiling: 'read-only',
    onController: ctrl => { ctrl3 = ctrl; },
    spawnFn: () => makeInteractiveFakeChild({
      killSpy: () => { killCalled = true; },
      onLine: (line, child) => {
        const frame = JSON.parse(line);
        if (frame.type === 'control_request' && frame.request?.subtype === 'interrupt') {
          child.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })}\n`);
        }
      },
      onStdinEnd: (_raw, child) => {
        child.exitCode = 1;
        child.stdout.end();
        child.emit('close', 1);
      }
    })
  });
  await new Promise(r => setTimeout(r, 10));
  const intRes = ctrl3.interrupt('Stop now');
  assert.equal(intRes.ok, true);
  assert.equal(intRes.method, 'control_request');
  await assert.rejects(() => interruptPromise, err => err.code === 'ABORT_ERR' && err.message.includes('Stop now'));
  assert.equal(killCalled, false, 'Protocol interrupt should close stdin cleanly without force-killing');

  // 4. Older CLI rejecting --input-format falls back automatically to legacy plain-text stdin
  const spawnAttempts = [];
  const fallbackRes = await runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.0',
    prompt: 'Fallback prompt',
    permission: 'read-only',
    permissionCeiling: 'read-only',
    onController: () => {},
    spawnFn: (_cmd, args) => {
      spawnAttempts.push(args);
      if (args.includes('--input-format')) {
        const child = makeInteractiveFakeChild();
        setImmediate(() => {
          child.stderr.write("error: unknown option '--input-format'\n");
          child.stderr.end();
          child.stdout.end();
          child.emit('close', 2);
        });
        return child;
      }
      return makeInteractiveFakeChild({
        onStdinEnd: (raw, child) => {
          assert.equal(raw, 'Fallback prompt');
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Legacy OK', usage: { input_tokens: 10, output_tokens: 4 } })}\n`);
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });
  assert.equal(fallbackRes.text, 'Legacy OK');
  assert.equal(spawnAttempts.length, 2);
  assert.equal(spawnAttempts[0].includes('--input-format'), true);
  assert.equal(spawnAttempts[1].includes('--input-format'), false);

  // 5. Ephemeral defaults to legacy stdin for backwards compatibility
  let ephCtrl = null;
  let ephArgs = null;
  const ephRes = await runClaudeExec({
    binPath: '/usr/local/bin/claude',
    cliVersion: '2.1.357',
    prompt: 'Ephemeral prompt',
    permission: 'read-only',
    permissionCeiling: 'read-only',
    ephemeral: true,
    onController: ctrl => { ephCtrl = ctrl; },
    spawnFn: (_cmd, args) => {
      ephArgs = args;
      return makeInteractiveFakeChild({
        onStdinEnd: (raw, child) => {
          assert.equal(raw, 'Ephemeral prompt');
          child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Ephemeral OK', usage: { input_tokens: 8, output_tokens: 3 } })}\n`);
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });
  assert.equal(ephRes.text, 'Ephemeral OK');
  assert.equal(ephArgs.includes('--input-format'), false);
  assert.equal(ephCtrl.isStreamInput, false);
  assert.equal(formatClaudeControlRequest('r1', { subtype: 'interrupt' }), JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'interrupt' } }));
});

test('Codex app-server drives initialize/thread/turn lifecycle, native turn/steer, thread/queue/add, turn/interrupt, telemetry parity, and fallback to codex exec', async () => {
  // 1. Full app-server lifecycle: initialize -> thread/start -> turn/start -> turn/steer + thread/queue/add + telemetry parity
  const rpcCalls = [];
  const stepUpdates = [];
  let controller = null;
  let tick = 1000;

  const runPromise = runCodexAppServer({
    binPath: '/usr/local/bin/codex',
    fromPath: true,
    prompt: 'Inspect auth module',
    cwd: '/tmp/project',
    permission: 'workspace-write',
    model: 'gpt-5.4-codex',
    reasoningEffort: 'high',
    serviceTier: 'priority',
    queueStartGraceMs: 40,
    now: () => (tick += 500),
    monotonicNow: () => tick,
    onStepUpdate: snap => stepUpdates.push(snap),
    onController: ctrl => { controller = ctrl; },
    spawnFn: (_cmd, args) => {
      assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
      return makeInteractiveFakeChild({
        onLine: (line, child) => {
          const msg = JSON.parse(line);
          rpcCalls.push(msg);
          const send = obj => child.stdout.write(`${JSON.stringify(obj)}\n`);

          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-test' } });
          } else if (msg.method === 'thread/start') {
            send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thread_app_01' }, model: 'gpt-5.4-codex' } });
            send({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id: 'thread_app_01' } } });
          } else if (msg.method === 'turn/start') {
            send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_01', status: 'inProgress' } } });
            send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thread_app_01', turn: { id: 'turn_01', status: 'inProgress' } } });
            // Simulate a server-initiated approval request to prove we decline cleanly instead of deadlocking
            send({ jsonrpc: '2.0', id: 99, method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd_1' } });
          } else if (msg.method === 'turn/steer') {
            assert.equal(msg.params.threadId, 'thread_app_01');
            assert.equal(msg.params.expectedTurnId, 'turn_01');
            assert.deepEqual(msg.params.input, [{ type: 'text', text: 'Check token refresh too' }]);
            send({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_01' } });
          } else if (msg.method === 'thread/queue/add') {
            assert.equal(msg.params.threadId, 'thread_app_01');
            assert.ok(typeof msg.params.clientUserMessageId === 'string' && msg.params.clientUserMessageId.length > 0);
            send({ jsonrpc: '2.0', id: msg.id, result: { queuedSubmission: { id: 'q_1' } } });
            // Emit tool items, token usage, turn 1 completion, then queued turn 2 completion
            send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId: 'thread_app_01',
                turnId: 'turn_01',
                item: { type: 'reasoning', id: 'r1', summary: ['Checking auth'] }
              }
            });
            send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId: 'thread_app_01',
                turnId: 'turn_01',
                item: {
                  type: 'fileChange',
                  id: 'fc_1',
                  status: 'completed',
                  changes: [{
                    path: 'src/auth.mjs',
                    kind: { type: 'update' },
                    diff: '@@ -1,2 +1,3 @@\n-old\n+new1\n+new2'
                  }]
                }
              }
            });
            send({
              jsonrpc: '2.0',
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thread_app_01',
                turnId: 'turn_01',
                tokenUsage: {
                  modelContextWindow: 258400,
                  last: { inputTokens: 12000, cachedInputTokens: 4000, outputTokens: 300, totalTokens: 12300 },
                  total: { inputTokens: 15000, cachedInputTokens: 4000, outputTokens: 500, totalTokens: 15500 }
                }
              }
            });
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread_app_01', turn: { id: 'turn_01', status: 'completed' } } });
            // Queued turn 2 starts immediately
            setTimeout(() => {
              send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thread_app_01', turn: { id: 'turn_02', status: 'inProgress' } } });
              send({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  threadId: 'thread_app_01',
                  turnId: 'turn_02',
                  item: { type: 'agentMessage', id: 'am_2', text: 'Auth and token refresh verified.' }
                }
              });
              send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread_app_01', turn: { id: 'turn_02', status: 'completed' } } });
            }, 10);
          }
        },
        onStdinEnd: (_raw, child) => {
          child.exitCode = 0;
          child.stdout.end();
          child.emit('close', 0);
        }
      });
    }
  });

  // Wait for controller and send steer + queue
  await new Promise(r => setTimeout(r, 15));
  assert.ok(controller);
  const steerRes = await controller.steer('Check token refresh too');
  assert.equal(steerRes.ok, true);
  assert.equal(steerRes.mode, 'steer');
  assert.equal(steerRes.turnId, 'turn_01');

  const queueRes = await controller.queue('Write a short summary');
  assert.equal(queueRes.ok, true);
  assert.equal(queueRes.mode, 'queue');
  assert.equal(queueRes.queuedSubmission.id, 'q_1');

  const finalRes = await runPromise;
  assert.equal(finalRes.ok, true);
  assert.equal(finalRes.threadId, 'thread_app_01');
  assert.equal(finalRes.resumeCommand, 'codex resume thread_app_01');
  assert.equal(finalRes.text, 'Auth and token refresh verified.');
  assert.deepEqual(finalRes.touchedFiles, [{ path: 'src/auth.mjs', added: 2, removed: 1 }]);
  assert.equal(finalRes.totalAdded, 2);
  assert.equal(finalRes.totalRemoved, 1);
  assert.equal(finalRes.usage.outputTokens, 500);
  assert.equal(finalRes.contextWindow, 258400);
  assert.equal(finalRes.codexContextWindow.usedTokens, 12000);
  assert.equal(finalRes.codexContextWindow.cachedTokens, 4000);
  assert.ok(finalRes.speedTps > 0);
  assert.ok(stepUpdates.length >= 3);
  // Confirm approval server request received explicit decline reply
  assert.ok(rpcCalls.some(m => m.id === 99 && m.result?.decision === 'decline'));

  // 2. Native turn/interrupt cancels active turn cleanly
  let intController = null;
  const intRpcMethods = [];
  const intRun = runCodexAppServer({
    binPath: '/usr/local/bin/codex',
    prompt: 'Long scan',
    cwd: '/tmp/project',
    onController: ctrl => { intController = ctrl; },
    spawnFn: () => makeInteractiveFakeChild({
      onLine: (line, child) => {
        const msg = JSON.parse(line);
        if (msg.method) intRpcMethods.push(msg.method);
        const send = obj => child.stdout.write(`${JSON.stringify(obj)}\n`);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'thread/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thread_int_01' } } });
        } else if (msg.method === 'turn/start') {
          send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_int_01', status: 'inProgress' } } });
        } else if (msg.method === 'turn/interrupt') {
          assert.equal(msg.params.threadId, 'thread_int_01');
          assert.equal(msg.params.turnId, 'turn_int_01');
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread_int_01', turn: { id: 'turn_int_01', status: 'interrupted' } } });
        }
      },
      onStdinEnd: (_raw, child) => {
        child.exitCode = 0;
        child.stdout.end();
        child.emit('close', 0);
      }
    })
  });
  await new Promise(r => setTimeout(r, 15));
  const intOutcome = await intController.interrupt('User cancelled');
  assert.equal(intOutcome.ok, true);
  assert.equal(intOutcome.method, 'turn/interrupt');
  await assert.rejects(() => intRun, err => err.code === 'ABORT_ERR' && err.message.includes('User cancelled'));
  assert.ok(intRpcMethods.includes('turn/interrupt'));

  // 3. Fallback to runCodexExecFn when app-server is unsupported on an older Codex binary
  let execFallbackCalled = 0;
  let clearedController = false;
  const fallbackResult = await runCodexAppServer({
    binPath: '/usr/local/bin/codex',
    prompt: 'Fallback check',
    cwd: '/tmp/project',
    onController: ctrl => { if (ctrl === null) clearedController = true; },
    spawnFn: () => {
      const child = makeInteractiveFakeChild();
      setImmediate(() => {
        child.stderr.write("error: unrecognized subcommand 'app-server'\n");
        child.stderr.end();
        child.stdout.end();
        child.emit('close', 2);
      });
      return child;
    },
    runCodexExecFn: async opts => {
      execFallbackCalled += 1;
      assert.equal(opts.prompt, 'Fallback check');
      return { ok: true, threadId: 'thread_exec_fallback', resumeCommand: 'codex resume thread_exec_fallback', text: 'Exec fallback OK', steps: [], usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 }, touchedFiles: [], totalAdded: 0, totalRemoved: 0, warnings: [], durationMs: 20 };
    }
  });
  assert.equal(execFallbackCalled, 1);
  assert.equal(clearedController, true);
  assert.equal(fallbackResult.text, 'Exec fallback OK');

  // 4. resolveCodexControlSocket finds ${CODEX_HOME}/app-server-control/app-server-control.sock
  const sockDir = makeSandbox('agy-codex-sock-');
  try {
    const controlDir = join(sockDir.dir, 'app-server-control');
    mkdirSync(controlDir, { recursive: true });
    const fakeSock = join(controlDir, 'app-server-control.sock');
    writeFileSync(fakeSock, '');
    assert.equal(resolveCodexControlSocket({ codexHome: sockDir.dir }), fakeSock);
    assert.equal(resolveCodexControlSocket({ codexHome: join(sockDir.dir, 'missing') }), '');
  } finally {
    sockDir.clean();
  }
});

test('Direct-API worker drains live pendingMessages between tool steps, supports interrupt-steer and clean loop-abort', async () => {
  const s = makeSandbox('agy-direct-steer-');
  try {
    writeFileSync(join(s.workspace, 'hello.txt'), 'hello world\n', 'utf8');
    createSettingsStore(s.dataDir).set({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_live::test-model',
      externalPermission: 'read-only'
    });
    const providersStore = {
      list: () => [{ id: 'prov_live', name: 'Live Mock', protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: ['test-model'] }],
      get: id => (id === 'prov_live' ? { id: 'prov_live', name: 'Live Mock', protocol: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', models: ['test-model'] } : null),
      resolveModel: ref => {
        const [pid, model] = String(ref).split('::');
        if (pid !== 'prov_live') return { ok: false, code: 'provider-not-found', error: 'Not found' };
        return {
          ok: true,
          provider: { id: 'prov_live', name: 'Live Mock', protocol: 'openai' },
          protocol: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'sk-test',
          model
        };
      },
      resolveModelAsync: async ref => providersStore.resolveModel(ref)
    };

    // 1. Mid-run steer drained between tool-call step 1 and step 2
    let stepCalls = 0;
    let releaseStep1;
    const step1Started = new Promise(resolveReady => { releaseStep1 = resolveReady; });
    let continueStep1;
    const step1Gate = new Promise(resolveGate => { continueStep1 = resolveGate; });
    const seenMessagesPerStep = [];

    const service = createExternalAgentService({
      dataDir: s.dataDir,
      providerStore: providersStore,
      completeAgentTurnFn: async ({ messages }) => {
        stepCalls += 1;
        seenMessagesPerStep.push(messages.map(m => ({ role: m.role, content: m.content })));
        if (stepCalls === 1) {
          releaseStep1();
          await step1Gate;
          return {
            ok: true,
            text: '',
            toolCalls: [{ id: 'tc_1', name: 'read_file', arguments: { path: 'hello.txt' } }],
            usage: { inputTokens: 100, outputTokens: 20 }
          };
        }
        return {
          ok: true,
          text: 'Completed with live steering applied.',
          toolCalls: [],
          usage: { inputTokens: 160, outputTokens: 30 }
        };
      }
    });

    const sid = service.allocateSessionId('prov_live::test-model');
    const workerPromise = service.runWorker({
      initialSessionId: sid,
      target: 'prov_live::test-model',
      cwd: s.workspace,
      prompt: 'Read hello.txt and summarize',
      permission: 'read-only'
    });

    await step1Started;
    const liveSend = await service.sendMessage({
      sessionId: sid,
      message: 'Also check line count',
      mode: 'steer',
      allowResume: false
    });
    assert.equal(liveSend.ok, true);
    assert.equal(liveSend.live, true);
    assert.equal(liveSend.backend, 'api');
    continueStep1();

    const workerRes = await workerPromise;
    assert.equal(workerRes.ok, true);
    assert.equal(workerRes.text, 'Completed with live steering applied.');
    assert.equal(stepCalls, 2);
    assert.ok(
      seenMessagesPerStep[1].some(m => m.role === 'user' && m.content === 'Also check line count'),
      'Step 2 must receive the mid-run steered user message'
    );

    // 2. Clean protocol-level interrupt aborts an in-flight Direct-API step
    let releaseInterruptStep;
    const interruptStepStarted = new Promise(r => { releaseInterruptStep = r; });
    const intService = createExternalAgentService({
      dataDir: s.dataDir,
      providerStore: providersStore,
      completeAgentTurnFn: async ({ signal }) => {
        releaseInterruptStep();
        return await new Promise((_res, rej) => {
          signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            err.code = 'ABORT_ERR';
            rej(err);
          }, { once: true });
        });
      }
    });
    const intSid = intService.allocateSessionId('prov_live::test-model');
    const intWorkerPromise = intService.runWorker({
      initialSessionId: intSid,
      target: 'prov_live::test-model',
      cwd: s.workspace,
      prompt: 'Hang until interrupted',
      permission: 'read-only'
    });
    await interruptStepStarted;
    const intRes = await intService.interruptWorker({ sessionId: intSid, reason: 'No longer needed' });
    assert.equal(intRes.ok, true);
    assert.equal(intRes.interrupted, true);
    assert.equal(intRes.method, 'loop-abort');
    const abortedWorker = await intWorkerPromise;
    assert.equal(abortedWorker.ok, false);
    assert.equal(abortedWorker.status, 'aborted');

    // 3. mode="interrupt" aborts in-flight LLM step cleanly and immediately redirects on next step
    let redirectCalls = 0;
    let releaseRedirStep1;
    const redirStep1Started = new Promise(r => { releaseRedirStep1 = r; });
    const redirMessages = [];
    const redirService = createExternalAgentService({
      dataDir: s.dataDir,
      providerStore: providersStore,
      completeAgentTurnFn: async ({ messages, signal }) => {
        redirectCalls += 1;
        redirMessages.push(messages.map(m => ({ role: m.role, content: m.content })));
        if (redirectCalls === 1) {
          releaseRedirStep1();
          return await new Promise((_res, rej) => {
            signal.addEventListener('abort', () => rej(signal.reason), { once: true });
          });
        }
        return {
          ok: true,
          text: 'Redirected answer ready.',
          toolCalls: [],
          usage: { inputTokens: 80, outputTokens: 20 }
        };
      }
    });
    const redirSid = redirService.allocateSessionId('prov_live::test-model');
    const redirWorkerPromise = redirService.runWorker({
      initialSessionId: redirSid,
      target: 'prov_live::test-model',
      cwd: s.workspace,
      prompt: 'Old slow task',
      permission: 'read-only'
    });
    await redirStep1Started;
    const redirSend = await redirService.sendMessage({
      sessionId: redirSid,
      message: 'Switch to fast audit instead',
      mode: 'interrupt',
      allowResume: false
    });
    assert.equal(redirSend.ok, true);
    assert.equal(redirSend.mode, 'interrupt');
    const redirDone = await redirWorkerPromise;
    assert.equal(redirDone.ok, true);
    assert.equal(redirDone.text, 'Redirected answer ready.');
    assert.equal(redirectCalls, 2);
    assert.ok(redirMessages[1].some(m => m.role === 'user' && m.content === 'Switch to fast audit instead'));
  } finally {
    s.clean();
  }
});

test('MCP tools external_send_message and external_interrupt_worker work end-to-end across running, finished, and error states', async () => {
  const s = makeSandbox('agy-mcp-steer-');
  try {
    createSettingsStore(s.dataDir).set({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'claude::sonnet',
      externalPermission: 'read-only'
    });

    assert.ok(EXTERNAL_MCP_TOOLS.some(t => t.name === 'external_send_message'));
    assert.ok(EXTERNAL_MCP_TOOLS.some(t => t.name === 'external_interrupt_worker'));

    let activeController = null;
    let releaseFinish = null;
    const receivedMessages = [];
    const receivedInterrupts = [];

    const service = createExternalAgentService({
      dataDir: s.dataDir,
      listClaudeModelsFn: async () => ({
        available: true,
        version: '2.1.357',
        source: 'claude-cli',
        path: '/usr/local/bin/claude',
        fromPath: true,
        capabilities: { permissionPromptsNone: true },
        defaultModel: 'sonnet',
        defaultEffort: '',
        models: [{ model: 'sonnet', isDefault: false, supportedReasoningEfforts: ['low', 'medium', 'high'] }]
      }),
      runClaudeExecFn: async opts => {
        if (opts.sessionId === 'claude_mcp_sess_1') {
          return {
            phase: 'completed',
            eventType: 'result',
            step: 1,
            steps: [],
            text: `Resumed with: ${opts.prompt}`,
            model: 'claude-sonnet-4-6',
            claudeSessionId: 'claude_mcp_sess_1',
            resumeCommand: 'claude --resume claude_mcp_sess_1',
            usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
            touchedFiles: [],
            durationMs: 25
          };
        }
        return await new Promise((resolveRun, rejectRun) => {
          activeController = {
            sendMessage(text, { mode }) {
              receivedMessages.push({ text, mode });
              return { ok: true, mode, delivered: true };
            },
            interrupt(reason) {
              receivedInterrupts.push(reason);
              const err = new Error(reason || 'Interrupted');
              err.name = 'AbortError';
              err.code = 'ABORT_ERR';
              rejectRun(err);
              return { ok: true, interrupted: true, method: 'control_request', requestId: 'ctrl_9' };
            }
          };
          opts.onController?.(activeController);
          releaseFinish = () => resolveRun({
            phase: 'completed',
            eventType: 'result',
            step: 1,
            steps: [],
            text: `Done after ${receivedMessages.length} steer(s)`,
            model: 'claude-sonnet-4-6',
            claudeSessionId: 'claude_mcp_sess_1',
            resumeCommand: 'claude --resume claude_mcp_sess_1',
            usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
            touchedFiles: [],
            durationMs: 50
          });
        });
      }
    });

    const mcp = createExternalAgentMcpServer({
      service,
      dataDir: s.dataDir,
      writeMessage: () => {}
    });

    // 1. Launch async worker, then steer it mid-run via external_send_message
    const launched = await callMcpTool(mcp, 'external_worker_run', {
      prompt: 'Audit repo',
      cwd: s.workspace,
      async: true,
      notifyOnComplete: false
    });
    assert.equal(launched.isError, false);
    assert.equal(launched.payload.stillRunning, true);
    const sid = launched.payload.sessionId;

    const steered = await callMcpTool(mcp, 'external_send_message', {
      sessionId: sid,
      message: 'Prioritize auth.mjs',
      mode: 'steer'
    });
    assert.equal(steered.isError, false);
    assert.equal(steered.payload.ok, true);
    assert.equal(steered.payload.live, true);
    assert.equal(steered.payload.mode, 'steer');
    assert.deepEqual(receivedMessages, [{ text: 'Prioritize auth.mjs', mode: 'steer' }]);

    // 2. Finish worker, then send without cwd -> clean worker-already-finished status
    releaseFinish();
    const collected = await callMcpTool(mcp, 'external_worker_run', {
      sessionId: sid,
      waitOnly: true,
      waitMs: 5000
    });
    assert.equal(collected.payload.ok, true);
    assert.equal(collected.payload.text, 'Done after 1 steer(s)');

    const finishedNoCwd = await callMcpTool(mcp, 'external_send_message', {
      sessionId: sid,
      message: 'One more check'
    });
    assert.equal(finishedNoCwd.isError, true);
    assert.equal(finishedNoCwd.payload.code, 'worker-already-finished');
    assert.equal(finishedNoCwd.payload.status, 'completed');

    // 3. Send to finished session WITH cwd -> resumes cleanly
    const finishedWithCwd = await callMcpTool(mcp, 'external_send_message', {
      sessionId: sid,
      message: 'One more check',
      cwd: s.workspace,
      waitMs: 5000
    });
    assert.equal(finishedWithCwd.isError, false);
    assert.equal(finishedWithCwd.payload.ok, true);
    assert.equal(finishedWithCwd.payload.resumed, true);
    assert.equal(finishedWithCwd.payload.text, 'Resumed with: One more check');

    // 4. Validation and error handling
    const badMode = await callMcpTool(mcp, 'external_send_message', {
      sessionId: sid,
      message: 'hi',
      mode: 'explode'
    });
    assert.equal(badMode.isError, true);
    assert.equal(badMode.payload.code, 'invalid-mode');

    const missing = await callMcpTool(mcp, 'external_send_message', {
      sessionId: 'claude_nonexistent',
      message: 'hi'
    });
    assert.equal(missing.isError, true);
    assert.equal(missing.payload.code, 'session-not-found');

    // 5. Launch second async worker and interrupt via external_interrupt_worker
    const launched2 = await callMcpTool(mcp, 'external_worker_run', {
      prompt: 'Slow task 2',
      cwd: s.workspace,
      async: true,
      notifyOnComplete: false
    });
    const sid2 = launched2.payload.sessionId;
    const interrupted = await callMcpTool(mcp, 'external_interrupt_worker', {
      sessionId: sid2,
      reason: 'Superseded by new plan'
    });
    assert.equal(interrupted.isError, false);
    assert.equal(interrupted.payload.ok, true);
    assert.equal(interrupted.payload.interrupted, true);
    assert.equal(interrupted.payload.method, 'control_request');
    assert.deepEqual(receivedInterrupts, ['Superseded by new plan']);

    // Interrupting already-finished worker returns worker-not-running
    const intDone = await callMcpTool(mcp, 'external_interrupt_worker', {
      sessionId: sid
    });
    assert.equal(intDone.isError, true);
    assert.equal(intDone.payload.code, 'worker-not-running');

    // Verify SKILL.md documents both new tools cleanly without em dashes
    const skillText = readFileSync(resolve('skills/external-subagent/SKILL.md'), 'utf8');
    assert.match(skillText, /external_send_message/);
    assert.match(skillText, /external_interrupt_worker/);
    assert.equal(skillText.includes('\u2014'), false, 'SKILL.md should not contain em dashes');
  } finally {
    s.clean();
  }
});

test('Composer subagent role pill removes 168px hard cap and uses nested block ellipsis with flex-shrink', () => {
  const nativeUiSrc = readFileSync(resolve('lib/native-ui.js'), 'utf8');

  // CSS rules check: no hardcoded 168px cap, proper flex-shrink + min-width:0, nested block ellipsis span
  assert.equal(/\.agy-composer-ext-role\{[^}]*168px/.test(nativeUiSrc), false, 'Hardcoded 168px max-width on .agy-composer-ext-role must be removed');
  assert.match(nativeUiSrc, /\.agy-composer-ext-role,\.agy-composer-git-tag\.agy-composer-ext-role\{[^}]*flex:0 4 auto;min-width:0;max-width:min\(420px,100%\);overflow:hidden\}/);
  assert.match(nativeUiSrc, /\.agy-composer-ext-role-text\{display:block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);

  // Markup check: nested span.agy-composer-ext-role-text keeps title tooltip on pill
  assert.match(
    nativeUiSrc,
    /className:\s*'agy-composer-git-tag agy-composer-ext-role'[^)]*title:\s*secondary[\s\S]*?className:\s*'agy-composer-ext-role-text'/
  );

  // JSDOM computed style verification across parent chain and inner ellipsis element
  const styleMatch = nativeUiSrc.match(/(\.agy-composer-ext-root\{[\s\S]*?\.agy-composer-ext-role-text\{[^}]*\})/);
  assert.ok(styleMatch, 'Expected composer external worker CSS block in lib/native-ui.js');
  const longRole = 'Adversarial C17 Security & Parity Review';
  const dom = new JSDOM(`<!doctype html><html><head><style>${styleMatch[1]}</style></head><body>
    <div class="agy-composer-ext-root">
      <div class="agy-composer-git-pill" data-testid="agy-composer-ext-bar">
        <button type="button" class="agy-composer-ext-trigger" data-testid="agy-composer-ext-workers-pill">
          <span class="agy-composer-ext-ico"></span>
          <span class="agy-composer-ext-label">Claude Code subagent running</span>
          <span class="agy-composer-git-tag agy-composer-ext-role" title="${longRole}">
            <span class="agy-composer-ext-role-text">${longRole}</span>
          </span>
        </button>
      </div>
    </div>
  </body></html>`);

  const win = dom.window;
  const doc = win.document;
  const root = doc.querySelector('.agy-composer-ext-root');
  const bar = doc.querySelector('[data-testid="agy-composer-ext-bar"]');
  const trigger = doc.querySelector('.agy-composer-ext-trigger');
  const rolePill = doc.querySelector('.agy-composer-ext-role');
  const roleText = doc.querySelector('.agy-composer-ext-role-text');

  const isZeroPx = val => val === '0' || val === '0px';
  assert.equal(isZeroPx(win.getComputedStyle(root).minWidth), true);
  assert.equal(isZeroPx(win.getComputedStyle(bar).minWidth), true);
  assert.equal(isZeroPx(win.getComputedStyle(trigger).minWidth), true);
  assert.equal(isZeroPx(win.getComputedStyle(rolePill).minWidth), true);
  assert.equal(win.getComputedStyle(rolePill).flexShrink, '4');
  assert.equal(win.getComputedStyle(rolePill).maxWidth.replace(/\s+/g, ''), 'min(420px,100%)');
  assert.equal(rolePill.getAttribute('title'), longRole);
  assert.equal(win.getComputedStyle(roleText).display, 'block');
  assert.equal(win.getComputedStyle(roleText).overflow, 'hidden');
  assert.equal(win.getComputedStyle(roleText).textOverflow, 'ellipsis');
  assert.equal(win.getComputedStyle(roleText).whiteSpace, 'nowrap');
  assert.equal(roleText.textContent, longRole);
});
