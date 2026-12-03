import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildCodebuddyChildEnv,
  buildCodebuddyPermissionArgs,
  buildCodebuddyResumeCommand,
  clearCodebuddyCaches,
  CODEBUDDY_BINARY_CACHE_TTL_MS,
  CODEBUDDY_MODELS_CACHE_TTL_MS,
  CODEBUDDY_REASONING_EFFORTS,
  detectCodebuddyBinary,
  isValidCodebuddyEffort,
  isValidCodebuddyModel,
  isValidCodebuddySessionId,
  listCodebuddyModels,
  parseCodebuddyHelpModels,
  readCodebuddyConfigDefaultModel,
  readCodebuddyLocalStorageCatalog,
  runCodebuddyExec
} from '../lib/codebuddy-bridge.mjs';

function makeTempDir(prefix = 'agy-codebuddy-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function makeFakeSpawnForNodeScript(scriptPath, expectedBin) {
  return (cmd, args, opts) => {
    assert.equal(cmd, expectedBin);
    assert.equal(opts?.shell, false);
    assert.equal(opts?.windowsHide, true);
    return spawn(process.execPath, [scriptPath, ...args], {
      ...opts,
      shell: false,
      windowsHide: true
    });
  };
}

test('detectCodebuddyBinary probes PATH and platform paths, requires exit code 0, and caches by TTL', async () => {
  clearCodebuddyCaches();
  let clock = 100_000;
  let probeCalls = 0;

  // 1. Failing --version never reports available
  const noneRes = await detectCodebuddyBinary({
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: p => p === '/Users/tester/.local/bin/codebuddy',
    execFn: async (cmd, args) => {
      probeCalls += 1;
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (args[0] === '--version') return { ok: false, exitCode: 1, stdout: '', stderr: 'crash' };
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(noneRes.available, false);
  assert.equal(noneRes.path, '');
  const callsAfterNone = probeCalls;

  // Within TTL -> cached
  clock += CODEBUDDY_BINARY_CACHE_TTL_MS - 1000;
  const cachedRes = await detectCodebuddyBinary({
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: () => true,
    execFn: async () => {
      probeCalls += 1;
      return { ok: true, exitCode: 0, stdout: '2.188.1\n', stderr: '' };
    }
  });
  assert.equal(cachedRes.available, false);
  assert.equal(probeCalls, callsAfterNone);

  // force: true finds ~/.local/bin/codebuddy
  const localBin = '/Users/tester/.local/bin/codebuddy';
  const localHit = await detectCodebuddyBinary({
    force: true,
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: p => p === localBin || p === '/Users/tester/.codebuddy',
    execFn: async (cmd, args) => {
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (cmd === localBin && args[0] === '--version') {
        return { ok: true, exitCode: 0, stdout: '2.188.1\n', stderr: '' };
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(localHit.available, true);
  assert.equal(localHit.path, localBin);
  assert.equal(localHit.version, '2.188.1');
  assert.equal(localHit.source, 'codebuddy-cli');
  assert.equal(localHit.fromPath, false);
  assert.equal(localHit.hasCodebuddyHome, true);

  // Windows PATH + shim discovery
  const winExe = 'C:\\FakeAppData\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.exe';
  const winRes = await detectCodebuddyBinary({
    force: true,
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: { PATH: 'C:\\FakeAppData\\npm', LOCALAPPDATA: 'C:\\FakeLocal', APPDATA: 'C:\\FakeAppData' },
    existsFn: p => p === winExe,
    execFn: async (cmd, args) => {
      if (cmd === 'where.exe') return { ok: true, exitCode: 0, stdout: 'C:\\FakeAppData\\npm\\codebuddy.cmd\r\n', stderr: '' };
      if (cmd === winExe && args[0] === '--version') return { ok: true, exitCode: 0, stdout: 'codebuddy 2.189.0\r\n', stderr: '' };
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(winRes.available, true);
  assert.equal(winRes.path, winExe);
  assert.equal(winRes.version, '2.189.0');
  assert.equal(winRes.fromPath, true);
});

test('validators, buildCodebuddyChildEnv, permission args, and resume command enforce strict safety boundaries', async () => {
  assert.equal(isValidCodebuddyModel('step-5'), true);
  assert.equal(isValidCodebuddyModel('hy4flash-free'), true);
  assert.equal(isValidCodebuddyModel('-bad'), false);
  assert.equal(isValidCodebuddyModel('bad\nmodel'), false);
  assert.equal(isValidCodebuddyModel(''), false);

  for (const eff of CODEBUDDY_REASONING_EFFORTS) {
    assert.equal(isValidCodebuddyEffort(eff), true);
  }
  assert.equal(isValidCodebuddyEffort('ultra'), false);
  assert.equal(isValidCodebuddyEffort(''), false);

  assert.equal(isValidCodebuddySessionId('01a23b4f-774f-7c3e-9879-2e98cca46087'), true);
  assert.equal(isValidCodebuddySessionId('cb:1234'), true);
  assert.equal(isValidCodebuddySessionId('../bad'), false);

  const childEnv = await buildCodebuddyChildEnv({
    PATH: '/usr/bin',
    CODEBUDDY_IS_SANDBOX: '1',
    codebuddy_session_id: 'old-session',
    HTTP_PROXY: 'http://user:pass@127.0.0.1:7890'
  });
  assert.equal(Object.hasOwn(childEnv, 'CODEBUDDY_IS_SANDBOX'), false);
  assert.equal(Object.hasOwn(childEnv, 'codebuddy_session_id'), false);
  assert.equal(childEnv.NO_COLOR, '1');
  assert.equal(childEnv.HTTP_PROXY, 'http://user:pass@127.0.0.1:7890');

  assert.deepEqual(buildCodebuddyPermissionArgs('read-only', { disableAllTools: true }), [
    '--permission-mode', 'dontAsk', '--tools', ''
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('read-only'), [
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Glob,Grep,LSP',
    '--disallowedTools', 'Write,Edit,NotebookEdit,Bash,PowerShell,Agent,WebFetch,WebSearch'
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('workspace-write'), [
    '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Glob,Grep,Edit,Write,NotebookEdit,LSP',
    '--disallowedTools', 'Bash,PowerShell'
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('workspace-exec'), [
    '--permission-mode', 'bypassPermissions'
  ]);

  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/usr/local/bin/codebuddy', fromPath: true, sessionId: '01a23b4f-774f' }),
    'codebuddy --resume 01a23b4f-774f'
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/opt/my tools/codebuddy', fromPath: false, sessionId: '01a23b4f-774f', platform: 'darwin' }),
    "'/opt/my tools/codebuddy' --resume 01a23b4f-774f"
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: 'C:\\Program Files\\codebuddy.exe', fromPath: false, sessionId: '01a23b4f-774f', platform: 'win32' }),
    '"C:\\Program Files\\codebuddy.exe" --resume 01a23b4f-774f'
  );
  assert.equal(buildCodebuddyResumeCommand({ binPath: 'codebuddy', fromPath: true, sessionId: '../evil' }), '');
});

test('listCodebuddyModels parses --help models, falls back to local_storage, preserves order, and caches', async () => {
  clearCodebuddyCaches();
  const tmp = makeTempDir('agy-cb-catalog-');
  try {
    const home = tmp.dir;
    const cbHome = join(home, '.codebuddy');
    mkdirSync(join(cbHome, 'local_storage'), { recursive: true });
    writeFileSync(join(cbHome, 'settings.json'), JSON.stringify({ model: 'step-5' }));
    writeFileSync(join(cbHome, 'local_storage', 'entry_agents.info'), JSON.stringify({
      0: {
        data: {
          agents: [
            { models: ['hy4flash-free', 'glm-5.4', 'deepseek-v4.1-flash'] }
          ]
        }
      }
    }));

    assert.equal(readCodebuddyConfigDefaultModel({ home }), 'step-5');
    assert.deepEqual(readCodebuddyLocalStorageCatalog({ home }), ['hy4flash-free', 'glm-5.4', 'deepseek-v4.1-flash']);

    const helpText = `
Options:
  --model <model>   Model for the current session. Please provide the model ID. Currently supported: (hy4std, hy4flash-free, step-5,
                    glm-5.4, Custom-Case-Model)
`;
    assert.deepEqual(parseCodebuddyHelpModels(helpText), [
      'hy4std', 'hy4flash-free', 'step-5', 'glm-5.4', 'Custom-Case-Model'
    ]);

    let clock = 500_000;
    let helpCalls = 0;
    const res1 = await listCodebuddyModels({
      home,
      env: { PATH: '/usr/local/bin' },
      now: () => clock,
      detectFn: async () => ({
        available: true,
        path: '/usr/local/bin/codebuddy',
        version: '2.188.1',
        source: 'codebuddy-cli',
        fromPath: true,
        hasCodebuddyHome: true
      }),
      execFn: async (_cmd, args) => {
        if (args[0] === '--help') {
          helpCalls += 1;
          return { ok: true, exitCode: 0, stdout: helpText, stderr: '' };
        }
        return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      }
    });
    assert.equal(res1.available, true);
    assert.equal(res1.catalogSource, 'cli-help');
    assert.equal(res1.defaultModel, 'step-5');
    assert.deepEqual(res1.models.map(m => m.model), ['hy4std', 'hy4flash-free', 'step-5', 'glm-5.4', 'Custom-Case-Model']);
    assert.equal(res1.models.find(m => m.model === 'step-5')?.isDefault, true);
    assert.deepEqual(res1.models[0].supportedReasoningEfforts.map(e => e.reasoningEffort), [...CODEBUDDY_REASONING_EFFORTS]);
    assert.equal(helpCalls, 1);

    // Cached within TTL
    clock += CODEBUDDY_MODELS_CACHE_TTL_MS - 1000;
    await listCodebuddyModels({
      home,
      env: { PATH: '/usr/local/bin' },
      now: () => clock,
      detectFn: async () => ({ available: true, path: '/usr/local/bin/codebuddy', version: '2.188.1', source: 'codebuddy-cli', fromPath: true, hasCodebuddyHome: true }),
      execFn: async () => { helpCalls += 1; return { ok: true, exitCode: 0, stdout: helpText, stderr: '' }; }
    });
    assert.equal(helpCalls, 1);

    // Fallback to local_storage when --help has no model list
    const resFallback = await listCodebuddyModels({
      force: true,
      home,
      env: { PATH: '/usr/local/bin' },
      now: () => clock,
      detectFn: async () => ({ available: true, path: '/usr/local/bin/codebuddy', version: '2.188.1', source: 'codebuddy-cli', fromPath: true, hasCodebuddyHome: true }),
      execFn: async () => ({ ok: true, exitCode: 0, stdout: 'Usage: codebuddy', stderr: '' })
    });
    assert.equal(resFallback.catalogSource, 'local-storage');
    assert.deepEqual(resFallback.models.map(m => m.model), ['step-5', 'hy4flash-free', 'glm-5.4', 'deepseek-v4.1-flash']);
  } finally {
    tmp.clean();
  }
});

test('runCodebuddyExec parses stream-json events, tool diffs, contextUsed, modelUsage, stdin prompt, and --resume/--effort/--max-turns', async () => {
  const tmp = makeTempDir('agy-cb-exec-');
  try {
    const ws = join(tmp.dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeScript = join(tmp.dir, 'fake-codebuddy.mjs');
    const argsDump = join(tmp.dir, 'args.json');
    const stdinDump = join(tmp.dir, 'stdin.txt');
    const envDump = join(tmp.dir, 'env.json');

    writeFileSync(fakeScript, `
import { writeFileSync } from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { prompt += c; });
process.stdin.on('end', () => {
  writeFileSync(${JSON.stringify(argsDump)}, JSON.stringify(process.argv.slice(2)));
  writeFileSync(${JSON.stringify(stdinDump)}, prompt);
  writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
    NO_COLOR: process.env.NO_COLOR || '',
    HAS_SANDBOX: Object.hasOwn(process.env, 'CODEBUDDY_IS_SANDBOX')
  }));
  const lines = [
    { type: 'system', subtype: 'init', session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087', model: 'step-5' },
    {
      type: 'assistant',
      message: {
        model: 'step-5',
        content: [
          { type: 'thinking', thinking: 'Inspect package.json and update app.js' },
          { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: ${JSON.stringify(join(ws, 'package.json'))} } },
          { type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: ${JSON.stringify(join(ws, 'src', 'app.js'))}, old_string: 'const a = 1;', new_string: 'const a = 2;\\nconst b = 3;' } },
          { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'npm test' } }
        ]
      }
    },
    {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu_read', content: [{ type: 'text', text: '{"name":"demo"}' }], is_error: false },
          { type: 'tool_result', tool_use_id: 'tu_edit', content: 'Updated', is_error: false },
          { type: 'tool_result', tool_use_id: 'tu_bash', content: 'All passed', is_error: false }
        ]
      }
    },
    {
      type: 'system',
      subtype: 'usage_update',
      session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087',
      _meta: {
        'codebuddy.ai/contextUsed': 12500,
        'codebuddy.ai/turnUsage': {
          stage: { usage: { input_tokens: 12500, output_tokens: 120, cache_read_input_tokens: 5000 } },
          total: { usage: { input_tokens: 24000, output_tokens: 180, cache_read_input_tokens: 5000 } }
        }
      }
    },
    {
      type: 'assistant',
      message: {
        model: 'step-5',
        content: [{ type: 'text', text: 'Updated src/app.js and ran tests.' }]
      }
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Updated src/app.js and ran tests.',
      session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087',
      duration_ms: 2500,
      duration_api_ms: 2000,
      usage: { input_tokens: 24000, output_tokens: 180, cache_read_input_tokens: 5000 },
      modelUsage: { 'step-5': { contextWindow: 256000, inputTokens: 12500, outputTokens: 180 } },
      _meta: { 'codebuddy.ai/contextUsed': 12500 }
    }
  ];
  for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
});
`, 'utf8');

    const updates = [];
    const res = await runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      fromPath: true,
      prompt: 'Update app.js',
      systemPrompt: 'Be concise',
      cwd: ws,
      permission: 'workspace-exec',
      model: 'step-5',
      reasoningEffort: 'high',
      maxSteps: 6,
      env: { ...process.env, CODEBUDDY_IS_SANDBOX: '1' },
      spawnFn: makeFakeSpawnForNodeScript(fakeScript, '/usr/local/bin/codebuddy'),
      onStepUpdate: snap => updates.push(snap.phase)
    });

    assert.equal(res.ok, true);
    assert.equal(res.codebuddySessionId, '01a23b4f-774f-7c3e-9879-2e98cca46087');
    assert.equal(res.resolvedModel, 'step-5');
    assert.equal(res.resumeCommand, 'codebuddy --resume 01a23b4f-774f-7c3e-9879-2e98cca46087');
    assert.equal(res.text, 'Updated src/app.js and ran tests.');
    assert.deepEqual(res.usage, { inputTokens: 24000, cachedInputTokens: 5000, outputTokens: 180, totalTokens: 24180 });
    // Context window uses codebuddy.ai/contextUsed (12500), NOT cumulative input_tokens (24000)
    assert.equal(res.contextWindow, 256000);
    assert.deepEqual(res.codebuddyContextWindow, {
      usedTokens: 12500,
      cachedTokens: 5000,
      newInputTokens: 7500,
      maxTokens: 256000,
      usedPercent: 4.9,
      cacheHitPercent: 40
    });
    assert.equal(res.speedTps, 90);
    assert.deepEqual(res.touchedFiles, [{ path: 'src/app.js', added: 2, removed: 1 }]);
    assert.equal(res.totalAdded, 2);
    assert.equal(res.totalRemoved, 1);
    assert.equal(res.steps.length, 1);
    assert.equal(res.steps[0].thinking, 'Inspect package.json and update app.js');
    assert.equal(res.steps[0].text, 'Updated src/app.js and ran tests.');
    assert.deepEqual(res.steps[0].toolCalls.map(t => [t.name, t.ok]), [
      ['read_file', true],
      ['edit_file', true],
      ['run_command', true]
    ]);
    assert.ok(updates.includes('thinking') && updates.includes('tool') && updates.includes('completed'));

    const passedArgs = JSON.parse(await (await import('node:fs/promises')).readFile(argsDump, 'utf8'));
    assert.deepEqual(passedArgs, [
      '-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config',
      '--permission-mode', 'bypassPermissions',
      '--model', 'step-5', '--effort', 'high', '--append-system-prompt', 'Be concise', '--max-turns', '6'
    ]);
    const passedEnv = JSON.parse(await (await import('node:fs/promises')).readFile(envDump, 'utf8'));
    assert.equal(passedEnv.NO_COLOR, '1');
    assert.equal(passedEnv.HAS_SANDBOX, false);
    const passedPrompt = await (await import('node:fs/promises')).readFile(stdinDump, 'utf8');
    assert.equal(passedPrompt, 'Update app.js');
  } finally {
    tmp.clean();
  }
});

test('runCodebuddyExec handles is_error result, ephemeral/resume flags, abort, total timeout, and idle watchdog', async () => {
  const makeMockChildSpawn = handler => (_bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 424242;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = sig => {
      child.killed = true;
      child.signalCode = sig || 'SIGTERM';
      queueMicrotask(() => {
        if (child.exitCode === null) {
          child.exitCode = 1;
          child.emit('close', 1);
        }
      });
      return true;
    };
    handler(child, args, opts);
    return child;
  };

  // 1. Ephemeral + resume args + is_error result failure
  let capturedArgs = null;
  await assert.rejects(
    runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      fromPath: true,
      prompt: 'Run failing check',
      ephemeral: true,
      sessionId: '01a23b4f-774f-7c3e-9879-2e98cca46087',
      spawnFn: makeMockChildSpawn((child, args) => {
        capturedArgs = args;
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: 'Auth token expired for http://u:secret@proxy.local:8080'
          }) + '\n');
          child.exitCode = 0;
          child.emit('close', 0);
        });
      })
    }),
    err => {
      assert.equal(err.code, 'codebuddy-exec-failed');
      assert.ok(err.message.includes('http://***@proxy.local:8080'));
      assert.equal(err.message.includes('u:secret'), false);
      return true;
    }
  );
  assert.ok(capturedArgs.includes('--no-session-persistence'));
  assert.ok(capturedArgs.includes('--resume'));
  assert.ok(capturedArgs.includes('01a23b4f-774f-7c3e-9879-2e98cca46087'));

  // 2. Abort signal
  const ac = new AbortController();
  const abortPromise = runCodebuddyExec({
    binPath: '/usr/local/bin/codebuddy',
    prompt: 'Wait forever',
    signal: ac.signal,
    spawnFn: makeMockChildSpawn(() => {
      setTimeout(() => ac.abort(new Error('Cancelled by test')), 20);
    })
  });
  await assert.rejects(abortPromise, err => err.code === 'ABORT_ERR');

  // 3. Idle watchdog timeout
  await assert.rejects(
    runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      prompt: 'Stall',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      spawnFn: makeMockChildSpawn(() => {})
    }),
    err => err.code === 'TIMEOUT' && /stalled/i.test(err.message)
  );

  // 4. Total timeout
  await assert.rejects(
    runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      prompt: 'Run long',
      timeoutMs: 40,
      idleTimeoutMs: 5_000,
      spawnFn: makeMockChildSpawn(child => {
        const iv = setInterval(() => {
          if (child.killed) { clearInterval(iv); return; }
          child.stdout.write('{"type":"system","subtype":"status"}\n');
        }, 15);
        child.once('close', () => clearInterval(iv));
      })
    }),
    err => err.code === 'TIMEOUT' && /timed out/i.test(err.message)
  );
  await delay(10);
});
