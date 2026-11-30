import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  buildCodexChildEnv,
  buildCodexResumeCommand,
  clearCodexCaches,
  CODEX_BINARY_CACHE_TTL_MS,
  CODEX_MODELS_CACHE_TTL_MS,
  detectCodexBinary,
  listCodexModels,
  normalizeCodexModelEntry,
  readCodexConfigDefaults,
  runCodexExec,
  spawnManagedProcess
} from '../lib/codex-bridge.mjs';

function makeTempDir(prefix = 'agy-codex-test-') {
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

test('detectCodexBinary probes PATH, MSIX, LOCALAPPDATA and macOS/Linux paths and respects the cache TTL', async t => {
  clearCodexCaches();
  let clock = 100_000;
  let probeCalls = 0;
  let systemBinariesAvailable = true;
  const systemRoot = 'D:\\SystemFixture';
  const where = win32.join(systemRoot, 'System32', 'where.exe');
  const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const windowsEnv = { LOCALAPPDATA: 'C:\\FakeLocal', PATH: 'C:\\FakeBin', sYsTeMrOoT: systemRoot };
  const workspaceRoot = 'C:\\workspace';
  const { signal } = new AbortController();
  // 模拟 Windows 文件系统，让其他平台也能测试系统探测及其跳过逻辑。
  const serviceCwd = t.mock.method(process, 'cwd', () => 'C:\\service');
  const realpath = t.mock.method(realpathSync, 'native', path => path);
  const stat = t.mock.method(fs, 'statSync', path => ({
    isFile: () => systemBinariesAvailable && (path === where || path === powershell)
  }));
  syncBuiltinESMExports();
  t.after(() => {
    serviceCwd.mock.restore();
    realpath.mock.restore();
    stat.mock.restore();
    syncBuiltinESMExports();
  });

  // 版本探测必须以退出码 0 结束才可用。
  const noneRes = await detectCodexBinary({
    platform: 'win32',
    home: 'C:\\FakeHome',
    env: windowsEnv,
    workspaceRoot, signal,
    now: () => clock,
    existsFn: p => p.endsWith('codex.exe'),
    execFn: async (cmd, args, opts) => {
      probeCalls += 1;
      assert.equal(opts.workspaceRoot, workspaceRoot);
      assert.equal(opts.signal, signal);
      if (cmd === where) {
        assert.deepEqual(args, ['$PATH:codex']);
        assert.equal(opts.env.SystemRoot, systemRoot);
        assert.equal(opts.env.WINDIR, systemRoot);
        assert.ok(!Object.hasOwn(opts.env, 'sYsTeMrOoT'));
        return { ok: true, exitCode: 0, stdout: 'C:\\FakeBin\\codex.exe\r\n', stderr: '' };
      }
      if (args[0] === '--version') return { ok: false, exitCode: 1, stdout: 'broken binary', stderr: 'crash' };
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(noneRes.available, false);
  assert.equal(noneRes.path, '');
  assert.equal(noneRes.version, '');
  assert.equal(noneRes.source, '');
  assert.equal(noneRes.fromPath, false);
  const callsAfterFirst = probeCalls;
  assert.equal(callsAfterFirst, 4);

  // 缓存未过期时不再启动探测。
  clock += CODEX_BINARY_CACHE_TTL_MS - 1000;
  const cachedRes = await detectCodexBinary({
    platform: 'win32',
    home: 'C:\\FakeHome',
    env: windowsEnv,
    now: () => clock,
    existsFn: () => true,
    execFn: async () => {
      probeCalls += 1;
      return { ok: true, exitCode: 0, stdout: 'codex-cli 9.9.9\n', stderr: '' };
    }
  });
  assert.equal(cachedRes.available, false);
  assert.equal(probeCalls, callsAfterFirst);

  // 强制刷新时重新探测，找出 Windows Store 安装的 Codex。
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0';
  const msixExe = join(msixInstall, 'app', 'resources', 'codex.exe');
  const msixRes = await detectCodexBinary({
    force: true,
    platform: 'win32',
    home: 'C:\\FakeHome',
    env: windowsEnv,
    workspaceRoot, signal,
    now: () => clock,
    existsFn: p => p === msixExe || p === join('C:\\FakeHome', '.codex'),
    execFn: async (cmd, args, opts) => {
      assert.equal(opts.workspaceRoot, workspaceRoot);
      assert.equal(opts.signal, signal);
      if (cmd === where) return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (cmd === powershell) return { ok: true, exitCode: 0, stdout: `${msixInstall}\r\n`, stderr: '' };
      if (cmd === msixExe && args[0] === '--version') {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.171.0-alpha.13.2\n', stderr: '' };
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(msixRes.available, true);
  assert.equal(msixRes.path, msixExe);
  assert.equal(msixRes.version, '0.171.0-alpha.13.2');
  assert.equal(msixRes.source, 'codex-desktop');
  assert.equal(msixRes.fromPath, false);
  assert.equal(msixRes.hasCodexHome, true);

  // 缓存过期且没有可信系统二进制时，只探测用户目录中的 Codex。
  clock += CODEX_BINARY_CACHE_TTL_MS + 1;
  systemBinariesAvailable = false;
  const localDesktopExe = join('C:\\FakeLocal', 'Programs', 'Codex', 'resources', 'codex.exe');
  const localRes = await detectCodexBinary({
    platform: 'win32',
    home: 'C:\\FakeHome',
    env: windowsEnv,
    now: () => clock,
    existsFn: p => p === localDesktopExe,
    execFn: async (cmd, args) => {
      assert.equal(cmd, localDesktopExe);
      assert.deepEqual(args, ['--version']);
      return { ok: true, exitCode: 0, stdout: 'codex 1.2.3\n', stderr: '' };
    }
  });
  assert.equal(localRes.available, true);
  assert.equal(localRes.path, localDesktopExe);
  assert.equal(localRes.version, '1.2.3');
  assert.equal(localRes.source, 'codex-desktop');
  assert.equal(localRes.fromPath, false);

  // macOS Desktop bundle detection
  const macExe = '/Applications/Codex.app/Contents/Resources/codex';
  const macRes = await detectCodexBinary({
    force: true,
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    existsFn: p => p === macExe,
    execFn: async (cmd, args) => {
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (cmd === macExe && args[0] === '--version') {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.99.0\n', stderr: '' };
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(macRes.available, true);
  assert.equal(macRes.path, macExe);
  assert.equal(macRes.source, 'codex-desktop');
  assert.equal(macRes.fromPath, false);

  // Linux PATH detection
  const linuxBin = '/usr/local/bin/codex';
  const linuxRes = await detectCodexBinary({
    force: true,
    platform: 'linux',
    home: '/home/tester',
    env: { PATH: '/usr/local/bin' },
    existsFn: () => false,
    execFn: async (cmd, args) => {
      if (cmd === 'which') return { ok: true, exitCode: 0, stdout: `${linuxBin}\n`, stderr: '' };
      if (cmd === linuxBin && args[0] === '--version') {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.88.1\n', stderr: '' };
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(linuxRes.available, true);
  assert.equal(linuxRes.path, linuxBin);
  assert.equal(linuxRes.source, 'codex-cli');
  assert.equal(linuxRes.fromPath, true);
});

test('readCodexConfigDefaults reads only top-level model, model_reasoning_effort, and model_context_window before any [section]', () => {
  const sampleToml = [
    '# Codex config',
    'api_key = "sk-top-secret-must-never-be-read"',
    'openai_base_url = "https://secret.example.com/v1"',
    'model = "cpa/GPT-6.2-Astra" # keep exact case',
    'model_reasoning_effort = "xhigh"',
    'model_context_window = 500_000 # 500k context',
    '',
    '[profiles.other]',
    'model = "should-not-override"',
    'model_reasoning_effort = "low"',
    'model_context_window = 128000',
    '',
    '[model_providers.custom]',
    'bearer_token = "tok-secret"'
  ].join('\n');

  const parsed = readCodexConfigDefaults({
    home: '/fake/home',
    env: {},
    existsFn: p => p.endsWith('config.toml'),
    readFileFn: () => sampleToml
  });

  assert.deepEqual(parsed, {
    model: 'cpa/GPT-6.2-Astra',
    reasoningEffort: 'xhigh',
    contextWindow: 500000
  });
  assert.equal(Object.keys(parsed).length, 3);
  assert.equal(JSON.stringify(parsed).includes('sk-top-secret'), false);
  assert.equal(JSON.stringify(parsed).includes('secret.example.com'), false);
});

test('listCodexModels queries app-server JSON-RPC over stdio preserving exact case-sensitive slugs, dynamic reasoning efforts, scrubbed env, and 60s cache', async () => {
  clearCodexCaches();
  const tmp = makeTempDir('agy-codex-appserver-');
  try {
    const fakeCodexScript = join(tmp.dir, 'mock-codex.mjs');
    const markerFile = join(tmp.dir, 'env-check.json');
    writeFileSync(fakeCodexScript, `
      import { writeFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      if (args[0] === 'app-server') {
        writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
          threadId: process.env.CODEX_THREAD_ID ?? null,
          sessionId: process.env.CODEX_SESSION_ID ?? null,
          noColor: process.env.NO_COLOR ?? null,
          args
        }));
        let buf = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', chunk => {
          buf += chunk;
          const lines = buf.split(/\\r?\\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.id === 1 && msg.method === 'initialize') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'codex-mock' } } }) + '\\n');
            } else if (msg.id === 2 && msg.method === 'model/list') {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: {
                  data: [
                    {
                      id: 'cpa/gpt-6.2-astra',
                      model: 'cpa/gpt-6.2-astra',
                      displayName: 'CPA Astra Lower',
                      description: 'Exact case lowercase',
                      isDefault: false,
                      defaultReasoningEffort: 'xhigh',
                      supportedReasoningEfforts: [
                        { reasoningEffort: 'none', description: 'No reasoning' },
                        { reasoningEffort: 'minimal', description: 'Minimal' },
                        { reasoningEffort: 'low', description: 'Low' },
                        { reasoningEffort: 'medium', description: 'Medium' },
                        { reasoningEffort: 'high', description: 'High' },
                        { reasoningEffort: 'xhigh', description: 'Extra high' },
                        { reasoningEffort: 'max', description: 'Maximum' },
                        { reasoningEffort: 'ultra', description: 'Ultra delegation' }
                      ],
                      contextWindow: 500000
                    },
                    {
                      id: 'cpa/GPT-6.2-Astra',
                      model: 'cpa/GPT-6.2-Astra',
                      displayName: 'CPA Astra MixedCase',
                      description: 'Case-sensitive distinct slug',
                      isDefault: true,
                      defaultReasoningEffort: 'ultra',
                      supportedReasoningEfforts: ['low', 'ultra'],
                      modelContextWindow: 258400
                    },
                    {
                      id: 'fast-no-effort',
                      model: 'fast-no-effort',
                      displayName: 'Fast Non-Reasoning',
                      supportedReasoningEfforts: []
                    }
                  ]
                }
              }) + '\\n');
            } else if (msg.id === 3 && msg.method === 'config/read') {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                result: {
                  config: {
                    model: 'cpa/GPT-6.2-Astra',
                    model_reasoning_effort: 'ultra',
                    model_context_window: 500000,
                    openai_api_key: 'sk-must-not-leak'
                  }
                }
              }) + '\\n');
            }
          }
        });
        process.stdin.on('end', () => process.exit(0));
      } else {
        process.exit(1);
      }
    `, 'utf8');

    const fakeBin = join(tmp.dir, 'codex-bin');
    let clock = 500_000;
    let spawnCount = 0;
    const baseSpawn = makeFakeSpawnForNodeScript(fakeCodexScript, fakeBin);
    const countingSpawn = (...args) => {
      spawnCount += 1;
      return baseSpawn(...args);
    };

    const res = await listCodexModels({
      home: tmp.dir,
      env: {
        ...process.env,
        CODEX_THREAD_ID: 'leak-thread-id',
        CODEX_SESSION_ID: 'leak-session-id'
      },
      now: () => clock,
      spawnFn: countingSpawn,
      detectFn: async () => ({
        available: true,
        path: fakeBin,
        version: '0.171.0',
        source: 'codex-desktop',
        fromPath: false,
        hasCodexHome: true
      })
    });

    assert.equal(res.available, true);
    assert.equal(res.version, '0.171.0');
    assert.equal(res.source, 'codex-desktop');
    assert.equal(res.defaultModel, 'cpa/GPT-6.2-Astra');
    assert.equal(res.defaultEffort, 'ultra');
    assert.equal(res.defaultContextWindow, 500000);
    assert.equal(res.models.length, 3);
    assert.equal(res.models[0].model, 'cpa/gpt-6.2-astra');
    assert.equal(res.models[1].model, 'cpa/GPT-6.2-Astra');
    assert.deepEqual(
      res.models[0].supportedReasoningEfforts.map(e => e.reasoningEffort),
      ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
    );
    assert.deepEqual(
      res.models[1].supportedReasoningEfforts.map(e => e.reasoningEffort),
      ['low', 'ultra']
    );
    assert.deepEqual(res.models[2].supportedReasoningEfforts, []);
    assert.equal(res.models[0].contextWindow, 500000);
    assert.equal(res.models[1].contextWindow, 258400);
    assert.equal(res.models[2].contextWindow, null);
    assert.equal(JSON.stringify(res).includes('sk-must-not-leak'), false);

    // Verify child env scrubbing
    const envRecorded = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(markerFile, 'utf8')));
    assert.equal(envRecorded.threadId, null);
    assert.equal(envRecorded.sessionId, null);
    assert.equal(envRecorded.noColor, '1');
    assert.equal(spawnCount, 1);

    // Cached within 60s
    clock += CODEX_MODELS_CACHE_TTL_MS - 1000;
    const cached = await listCodexModels({
      home: tmp.dir,
      env: process.env,
      now: () => clock,
      spawnFn: countingSpawn,
      detectFn: async () => ({ available: true, path: fakeBin, version: '0.171.0', source: 'codex-desktop', fromPath: false, hasCodexHome: true })
    });
    assert.equal(cached.models.length, 3);
    assert.equal(spawnCount, 1);

    // force: true refreshes
    await listCodexModels({
      force: true,
      home: tmp.dir,
      env: process.env,
      now: () => clock,
      spawnFn: countingSpawn,
      detectFn: async () => ({ available: true, path: fakeBin, version: '0.171.0', source: 'codex-desktop', fromPath: false, hasCodexHome: true })
    });
    assert.equal(spawnCount, 2);
  } finally {
    tmp.clean();
  }
});

test('listCodexModels falls back to debug models and then config.toml static default when dynamic probes fail', async () => {
  clearCodexCaches();
  const tmp = makeTempDir('agy-codex-fallback-');
  try {
    const failingScript = join(tmp.dir, 'fail-appserver.mjs');
    writeFileSync(failingScript, `
      const args = process.argv.slice(2);
      if (args[0] === 'app-server') process.exit(1);
      if (args[0] === 'debug' && args[1] === 'models') {
        process.stdout.write(JSON.stringify({
          models: [
            {
              slug: 'cpa/gpt-6.2-astra',
              display_name: 'GPT-6.2-Astra',
              description: 'From debug models',
              default_reasoning_level: 'high',
              supported_reasoning_levels: [
                { effort: 'low', description: 'Fast' },
                { effort: 'max', description: 'Deep' },
                { effort: 'ultra', description: 'Delegated' }
              ],
              context_window: 500000,
              visibility: 'list'
            },
            {
              slug: 'hidden-internal',
              display_name: 'Hidden',
              visibility: 'hide'
            }
          ]
        }));
        process.exit(0);
      }
      process.exit(1);
    `, 'utf8');

    const fakeBin = join(tmp.dir, 'codex-fallback');
    const fallbackRes = await listCodexModels({
      force: true,
      home: tmp.dir,
      spawnFn: makeFakeSpawnForNodeScript(failingScript, fakeBin),
      detectFn: async () => ({
        available: true,
        path: fakeBin,
        version: '0.171.0',
        source: 'codex-cli',
        fromPath: true,
        hasCodexHome: false
      })
    });

    assert.equal(fallbackRes.available, true);
    assert.equal(fallbackRes.models.length, 1);
    assert.equal(fallbackRes.models[0].model, 'cpa/gpt-6.2-astra');
    assert.equal(fallbackRes.models[0].displayName, 'GPT-6.2-Astra');
    assert.equal(fallbackRes.models[0].defaultReasoningEffort, 'high');
    assert.deepEqual(
      fallbackRes.models[0].supportedReasoningEfforts.map(e => e.reasoningEffort),
      ['low', 'max', 'ultra']
    );
    assert.equal(fallbackRes.models[0].contextWindow, 500000);

    // Both dynamic calls fail -> static fallback from ~/.codex/config.toml
    mkdirSync(join(tmp.dir, '.codex'), { recursive: true });
    writeFileSync(
      join(tmp.dir, '.codex', 'config.toml'),
      'model = "cpa/Custom-Static-Model"\nmodel_reasoning_effort = "max"\nmodel_context_window = 300000\n',
      'utf8'
    );
    const deadScript = join(tmp.dir, 'dead.mjs');
    writeFileSync(deadScript, 'process.exit(1);', 'utf8');
    const staticRes = await listCodexModels({
      force: true,
      home: tmp.dir,
      spawnFn: makeFakeSpawnForNodeScript(deadScript, fakeBin),
      detectFn: async () => ({
        available: true,
        path: fakeBin,
        version: '0.171.0',
        source: 'codex-cli',
        fromPath: true,
        hasCodexHome: true
      })
    });
    assert.equal(staticRes.available, true);
    assert.equal(staticRes.defaultModel, 'cpa/Custom-Static-Model');
    assert.equal(staticRes.defaultEffort, 'max');
    assert.equal(staticRes.defaultContextWindow, 300000);
    assert.equal(staticRes.models.length, 1);
    assert.equal(staticRes.models[0].model, 'cpa/Custom-Static-Model');
    assert.equal(staticRes.models[0].isDefault, true);
    assert.equal(staticRes.models[0].contextWindow, null, 'A synthetic catalog entry must not claim a physical limit');
  } finally {
    tmp.clean();
  }
});

test('buildCodexResumeCommand and buildCodexChildEnv behave safely', () => {
  assert.equal(
    buildCodexResumeCommand({ binPath: '/usr/local/bin/codex', fromPath: true, sessionId: 'thread_12345' }),
    'codex resume thread_12345'
  );
  assert.equal(
    buildCodexResumeCommand({ binPath: 'C:\\Program Files\\Codex\\codex.exe', fromPath: false, sessionId: 'thread_12345' }),
    '"C:\\Program Files\\Codex\\codex.exe" resume thread_12345'
  );
  assert.equal(buildCodexResumeCommand({ binPath: 'codex', fromPath: true, sessionId: '../bad' }), '');

  const scrubbed = buildCodexChildEnv({
    PATH: '/usr/bin',
    CODEX_THREAD_ID: 't1',
    CODEX_SESSION_ID: 's1',
    codex_thread_id: 't2'
  });
  assert.equal(Object.hasOwn(scrubbed, 'CODEX_THREAD_ID'), false);
  assert.equal(Object.hasOwn(scrubbed, 'CODEX_SESSION_ID'), false);
  assert.equal(Object.hasOwn(scrubbed, 'codex_thread_id'), false);
  assert.equal(scrubbed.NO_COLOR, '1');
});

test('Codex retries an unsupported context override only before execution', async () => {
  for (const event of [null, 'thread.started', 'turn.started', 'item.started', 'tool.call']) {
    const calls = [];
    const updates = [];
    const result = runCodexExec({
      binPath: 'codex', prompt: 'Task', requestedContextWindow: 512_000,
      onStepUpdate: snap => updates.push(snap),
      spawnFn: (_command, args, opts) => {
        calls.push(args);
        assert.equal(opts.shell, false);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => {
          if (args.includes('model_context_window=512000')) {
            if (event) child.stdout.write(`${JSON.stringify({ type: event })}\n`);
            child.stderr.write('Unknown configuration key: model_context_window');
            child.emit('close', 1);
          } else {
            child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } })}\n`);
            child.emit('close', 0);
          }
        });
        return child;
      }
    });
    if (event) {
      await assert.rejects(result, { code: 'codex-exec-failed' });
      assert.equal(calls.length, 1);
    } else {
      const done = await result;
      assert.equal(done.contextWindowFallback, true);
      assert.match(done.warnings[0], /native context window/);
      assert.ok(updates.some(snap => snap.contextWindowFallback));
      assert.equal(calls.length, 2);
      assert.equal(calls[1].some(arg => arg.includes('model_context_window')), false);
    }
    assert.deepEqual(calls[0].slice(-3), ['-c', 'model_context_window=512000', '-']);
  }
});

test('runCodexExec streams JSONL events for new and resume runs, preserves exact case & sandbox_mode, computes telemetry, and handles stdin errors explicitly', async () => {
  const tmp = makeTempDir('agy-codex-exec-');
  try {
    const ws = join(tmp.dir, 'workspace');
    mkdirSync(ws, { recursive: true });
    const argsLogFile = join(tmp.dir, 'exec-args.json');
    const mockCodex = join(tmp.dir, 'mock-codex-exec.mjs');
    writeFileSync(mockCodex, `
      import { writeFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      let prompt = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => { prompt += c; });
      process.stdin.on('end', () => {
        writeFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify({
          args,
          prompt,
          hasThreadEnv: Boolean(process.env.CODEX_THREAD_ID),
          hasSessionEnv: Boolean(process.env.CODEX_SESSION_ID),
          noColor: process.env.NO_COLOR
        }));
        const isResume = args[1] === 'resume';
        const events = [
          { type: 'thread.started', thread_id: isResume ? args[args.length - 2] : 'thr_abc12345' },
          { type: 'task_started', model_context_window: 500000 },
          { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Inspecting project files.' } },
          { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'node --version', exit_code: 0, aggregated_output: 'v24.0.0\\n', duration_ms: 42 } },
          {
            type: 'item.completed',
            item: {
              id: 'f1',
              type: 'file_change',
              changes: [
                { path: 'src/app.mjs', kind: 'update', diff: '--- a/src/app.mjs\\n+++ b/src/app.mjs\\n-old\\n+new1\\n+new2\\n' }
              ]
            }
          },
          { type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 'docs', tool: 'lookup', arguments: { q: 'test' }, result: { ok: true } } },
          { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: isResume ? 'Resumed turn complete.' : 'Initial turn complete.' } },
          { type: 'turn.completed', usage: { input_tokens: 116500, cached_input_tokens: 58250, output_tokens: 279 } }
        ];
        for (const ev of events) {
          process.stdout.write(JSON.stringify(ev) + '\\n');
        }
        process.exit(0);
      });
    `, 'utf8');

    const fakeBin = join(tmp.dir, 'codex-exec-bin');
    let clock = 1_000_000;
    const liveUpdates = [];
    const res1 = await runCodexExec({
      binPath: fakeBin,
      fromPath: true,
      prompt: 'Fix src/app.mjs',
      cwd: ws,
      permission: 'workspace-exec',
      model: 'cpa/gpt-6.2-astra',
      reasoningEffort: 'ultra',
      platform: 'linux',
      env: { ...process.env, CODEX_THREAD_ID: 'stale-thread', CODEX_SESSION_ID: 'stale-session' },
      spawnFn: makeFakeSpawnForNodeScript(mockCodex, fakeBin),
      now: () => {
        clock += 200;
        return clock;
      },
      onStepUpdate: snap => {
        liveUpdates.push(snap);
      }
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.threadId, 'thr_abc12345');
    assert.equal(res1.resumeCommand, 'codex resume thr_abc12345');
    assert.equal(res1.text, 'Initial turn complete.');
    assert.equal(res1.contextWindow, 500000);
    assert.equal(res1.lastInputTokens, 116500);
    assert.equal(res1.lastCachedTokens, 58250);
    assert.equal(res1.usage.inputTokens, 116500);
    assert.equal(res1.usage.cachedInputTokens, 58250);
    assert.equal(res1.usage.outputTokens, 279);
    assert.ok(typeof res1.speedTps === 'number' && res1.speedTps > 0);
    assert.deepEqual(res1.touchedFiles, [{ path: 'src/app.mjs', added: 2, removed: 1 }]);
    assert.equal(res1.totalAdded, 2);
    assert.equal(res1.totalRemoved, 1);
    assert.ok(liveUpdates.length >= 7);
    assert.equal(res1.steps[0].thinking, 'Inspecting project files.');
    assert.equal(res1.steps[0].toolCalls[0].name, 'run_command');
    assert.equal(res1.steps[0].toolCalls[0].ok, true);
    assert.equal(res1.steps[0].toolCalls[1].name, 'apply_patch');
    assert.equal(res1.steps[0].toolCalls[1].path, 'src/app.mjs');
    assert.equal(res1.steps[0].toolCalls[1].added, 2);
    assert.equal(res1.steps[0].toolCalls[1].removed, 1);
    assert.equal(res1.steps[0].toolCalls[2].name, 'docs/lookup');

    const recorded1 = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(argsLogFile, 'utf8')));
    assert.deepEqual(recorded1.args, [
      'exec', '--json', '--skip-git-repo-check',
      '-C', ws,
      '-s', 'workspace-write',
      '-m', 'cpa/gpt-6.2-astra',
      '-c', 'model_reasoning_effort="ultra"',
      '-'
    ]);
    assert.equal(recorded1.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(recorded1.prompt, 'Fix src/app.mjs');
    assert.equal(recorded1.hasThreadEnv, false);
    assert.equal(recorded1.hasSessionEnv, false);
    assert.equal(recorded1.noColor, '1');

    // Resume run: verifies `exec resume` with `-c sandbox_mode="read-only"` and exact case slug
    const res2 = await runCodexExec({
      binPath: fakeBin,
      fromPath: false,
      prompt: 'Follow-up check',
      cwd: ws,
      permission: 'read-only',
      model: 'cpa/GPT-6.2-Astra',
      reasoningEffort: 'xhigh',
      requestedContextWindow: 512_000,
      platform: 'win32',
      sessionId: 'thr_abc12345',
      spawnFn: makeFakeSpawnForNodeScript(mockCodex, fakeBin)
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.text, 'Resumed turn complete.');
    assert.equal(res2.resumeCommand, `"${fakeBin}" resume thr_abc12345`);

    const recorded2 = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(argsLogFile, 'utf8')));
    assert.deepEqual(recorded2.args, [
      'exec', 'resume', '--json', '--skip-git-repo-check',
      '-c', 'sandbox_mode="read-only"',
      '-c', 'windows.sandbox="unelevated"',
      '-m', 'cpa/GPT-6.2-Astra',
      '-c', 'model_reasoning_effort="xhigh"',
      '-c', 'model_context_window=512000',
      'thr_abc12345',
      '-'
    ]);

    // Explicit stdin error handling: non-benign write error must reject explicitly
    const makeFakeChild = ({ stdinErr, exitCode }) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.exitCode = null;
      child.killed = false;
      child.kill = () => { child.killed = true; };
      child.stdin.end = (_data, _enc, cb) => {
        setImmediate(() => {
          if (stdinErr) {
            child.stdin.emit('error', stdinErr);
            if (typeof cb === 'function') cb(stdinErr);
          } else if (typeof cb === 'function') {
            cb(null);
          }
          child.stdout.end(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\n');
          child.exitCode = exitCode;
          child.emit('close', exitCode);
        });
      };
      return child;
    };

    const eioErr = Object.assign(new Error('I/O failure'), { code: 'EIO' });
    await assert.rejects(
      () => runCodexExec({
        binPath: fakeBin,
        prompt: 'test',
        cwd: ws,
        spawnFn: () => makeFakeChild({ stdinErr: eioErr, exitCode: 0 })
      }),
      err => err.code === 'EIO'
    );

    const epipeFailErr = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
    await assert.rejects(
      () => runCodexExec({
        binPath: fakeBin,
        prompt: 'test',
        cwd: ws,
        spawnFn: () => makeFakeChild({ stdinErr: epipeFailErr, exitCode: 1 })
      }),
      err => err.code === 'EPIPE'
    );

    // Benign EPIPE after clean exit (code === 0) is ignored cleanly
    const benignRes = await runCodexExec({
      binPath: fakeBin,
      prompt: 'test',
      cwd: ws,
      spawnFn: () => makeFakeChild({ stdinErr: epipeFailErr, exitCode: 0 })
    });
    assert.equal(benignRes.ok, true);
    assert.equal(benignRes.text, 'ok');

    // Rejects unsafe model / reasoningEffort / sessionId inputs
    await assert.rejects(() => runCodexExec({ binPath: fakeBin, prompt: 'hi', model: '-evil' }), err => err.code === 'invalid-model');
    await assert.rejects(() => runCodexExec({ binPath: fakeBin, prompt: 'hi', reasoningEffort: 'high;rm' }), err => err.code === 'invalid-reasoning-effort');
    await assert.rejects(() => runCodexExec({ binPath: fakeBin, prompt: 'hi', sessionId: '../escape' }), err => err.code === 'invalid-session-id');

    // normalizeCodexModelEntry preserves exact slug from id / slug fallback
    assert.equal(normalizeCodexModelEntry({ slug: 'cpa/My-Case-Model', supported_reasoning_levels: [{ effort: 'max' }] }).model, 'cpa/My-Case-Model');

    // Non-fatal config warning item.completed(error) must NOT fail a completed exit-0 run,
    // and MCP tool_call result.content[].text is cleanly unwrapped for UI display
    const makeStreamChild = (events, exitCode = 0) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.exitCode = null;
      child.killed = false;
      child.kill = () => { child.killed = true; };
      child.stdin.end = (_data, _enc, cb) => {
        setImmediate(() => {
          if (typeof cb === 'function') cb(null);
          child.stdout.end(events.map(e => JSON.stringify(e)).join('\n') + '\n');
          child.exitCode = exitCode;
          child.emit('close', exitCode);
        });
      };
      return child;
    };

    const warnOk = await runCodexExec({
      binPath: fakeBin,
      prompt: 'test warning resilience',
      cwd: ws,
      spawnFn: () => makeStreamChild([
        { type: 'item.completed', item: { type: 'error', message: 'Codex is ignoring 1 unrecognized configuration setting: tools.view_image' } },
        { type: 'item.completed', item: { id: 'mcp1', type: 'mcp_tool_call', server: 'node_repl', tool: 'js', arguments: { code: '1+1' }, result: { content: [{ type: 'text', text: '2' }] } } },
        { type: 'item.completed', item: { type: 'agent_message', text: 'All checks passed.' } },
        { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } }
      ], 0)
    });
    assert.equal(warnOk.ok, true);
    assert.equal(warnOk.text, 'All checks passed.');
    assert.equal(warnOk.warnings.length, 1);
    assert.equal(warnOk.steps[0].toolCalls[0].output, '2');

    // Fatal turn.failed must still reject even with exit code 0
    await assert.rejects(
      () => runCodexExec({
        binPath: fakeBin,
        prompt: 'test fatal turn',
        cwd: ws,
        spawnFn: () => makeStreamChild([
          { type: 'turn.failed', error: { message: 'Model quota exceeded' } }
        ], 0)
      }),
      err => err.code === 'codex-exec-failed' && /Model quota exceeded/.test(err.message)
    );

    // Standalone error event with no turn.completed and no text must still reject
    await assert.rejects(
      () => runCodexExec({
        binPath: fakeBin,
        prompt: 'test standalone error',
        cwd: ws,
        spawnFn: () => makeStreamChild([
          { type: 'error', message: 'Authentication failed' }
        ], 0)
      }),
      err => err.code === 'codex-exec-failed' && /Authentication failed/.test(err.message)
    );
  } finally {
    tmp.clean();
  }
});

test('Codex steps use the matching item start time in live and final results, including zero', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const snapshots = [];
  let clock = 0;
  const result = runCodexExec({
    binPath: 'codex', prompt: 'Test item timing', spawnFn: () => child,
    now: () => clock, onStepUpdate: snapshot => snapshots.push(snapshot)
  });
  const send = (time, type, item) => {
    clock = time;
    child.stdout.write(`${JSON.stringify({ type, item })}\n`);
  };
  send(0, 'item.started', { id: 'command', type: 'command_execution' });
  send(300, 'item.started', { id: 'answer', type: 'agent_message' });
  send(700, 'item.completed', { id: 'command', type: 'command_execution', command: 'node --version' });
  assert.equal(snapshots.at(-1).steps[0].startedAt, 0);
  send(900, 'item.completed', { id: 'answer', type: 'agent_message', text: 'First response' });
  send(1_000, 'item.started', { id: 'reasoning', type: 'reasoning' });
  send(2_500, 'item.completed', { id: 'reasoning', type: 'reasoning', text: 'Next step' });
  assert.equal(snapshots.at(-1).steps[1].startedAt, 1_000);
  send(2_600, 'item.completed', { id: 'next-answer', type: 'agent_message', text: 'Second response' });
  send(3_000, 'item.completed', { id: 'last-answer', type: 'agent_message', text: 'Final response' });
  assert.equal(snapshots.at(-1).steps[2].startedAt, 3_000);
  child.stdout.end();
  child.stderr.end();
  child.emit('close', 0);
  assert.deepEqual((await result).steps.map(step => step.startedAt), [0, 1_000, 3_000]);
});

test('Windows Job host preserves the exact cwd, environment, arguments, byte streams and exit code', {
  skip: process.platform !== 'win32', timeout: 120_000
}, async t => {
  const tmp = makeTempDir();
  t.after(tmp.clean);
  const cwd = join(tmp.dir, '带 空格的目录');
  mkdirSync(cwd);
  const args = ['', '带 空格的参数', 'literal "quotes"', 'trailing slash \\', 'slashes \\\\"then quotes"'];
  const script = `
    process.stdin.pipe(process.stdout);
    process.stderr.write(JSON.stringify({
      cwd: process.cwd(), env: process.env.PSModulePath, path: process.env.Path, args: process.argv.slice(1),
      hasHostDll: Object.keys(process.env).some(key => key.toUpperCase() === 'AGY_JOB_HOST_DLL_B64')
    }));
    process.exitCode = 37;
  `;
  const { child, terminate } = spawnManagedProcess(process.execPath, ['-e', script, '--', ...args], {
    cwd,
    env: { PSModulePath: '原始值;仍然不变', Path: '', AGY_JOB_HOST_DLL_B64: 'caller-value', agy_Job_Host_Dll_B64: 'mixed-case-value' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(terminate);
  const closed = once(child, 'close');
  const outputs = [[], []];
  child.stdout.on('data', chunk => outputs[0].push(chunk));
  child.stderr.on('data', chunk => outputs[1].push(chunk));
  const input = Buffer.alloc(96 * 1024);
  for (let i = 0; i < input.length; i++) input[i] = i & 0xff;
  await new Promise((resolve, reject) => {
    child.stdin.once('error', reject);
    child.stdin.end(input, resolve);
  });
  assert.deepEqual(await closed, [37, null]);
  assert.deepEqual(Buffer.concat(outputs[0]), input);
  assert.deepEqual(JSON.parse(Buffer.concat(outputs[1]).toString('utf8')), {
    cwd: realpathSync(cwd), env: '原始值;仍然不变', path: '', args, hasHostDll: false
  });
});

test('Windows Job host rejects remote and workspace PowerShell paths before spawning', {
  skip: process.platform !== 'win32'
}, async t => {
  const { spawnManagedProcess: spawnWithColdCache } = await import('../lib/codex-bridge.mjs?job-host-path-test');
  const cwd = String.raw`C:\work`;
  const unsafeRoot = String.raw`D:\system-alias`;
  const fallback = String.raw`D:\Windows`;
  const defaultRoot = String.raw`C:\Windows`;
  const share = String.raw`\\server\share`;
  const outside = String.raw`D:\node.exe`;
  const hostDir = root => win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  const hostFile = root => win32.join(hostDir(root), 'powershell.exe');
  const saved = [process.env.SystemRoot, process.env.WINDIR];
  const cases = [
    ...[share, '//server/share', String.raw`\\?\C:\Windows`, String.raw`\\.\C:\Windows`, 'C:Windows', undefined]
      .map(root => [root, new Map()]),
    [unsafeRoot, new Map([[unsafeRoot, String.raw`c:\WORK\fake-system`]])],
    [unsafeRoot, new Map([[win32.join(unsafeRoot, 'System32'), String.raw`c:\WORK\fake-system32`]])],
    [unsafeRoot, new Map([[win32.join(unsafeRoot, 'System32', 'WindowsPowerShell'), share]])],
    [unsafeRoot, new Map([[hostDir(unsafeRoot), share]])],
    [unsafeRoot, new Map([[hostDir(unsafeRoot), String.raw`c:\WORK\..bin`]])],
    [unsafeRoot, new Map([[hostFile(unsafeRoot), String.raw`\\?\D:\fake\powershell.exe`]])],
    [unsafeRoot, new Map([[hostFile(unsafeRoot), String.raw`c:\WORK\fake-system\powershell.exe`]])]
  ];

  let aliases = new Map();
  // Base64 lengths are multiples of four. Test both sides of the 32,767-character limit.
  const dllB64 = Buffer.alloc(24_573).toString('base64');
  assert.equal(dllB64.length, 32_764);
  const compile = t.mock.method(childProcess, 'spawnSync', (_file, _args, { env }) => {
    const count = compile.mock.callCount();
    if (count === 0) return { error: new Error('mock compiler failure') };
    const dll = Buffer.alloc(count === 1 ? 24_574 : 24_573);
    writeFileSync(join(env.TEMP, 'AgyJobHost.dll'), dll);
    return { status: 0 };
  });
  // 用假文件系统和宿主记录启动参数，绝不访问测试中的网络共享。
  const realpath = t.mock.method(realpathSync, 'native', path => aliases.get(path) ?? path);
  const stat = t.mock.method(fs, 'statSync', () => ({ isFile: () => true }));
  const spawnHost = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.stdio = [null, null, null, new PassThrough()];
    return child;
  });
  syncBuiltinESMExports();
  try {
    process.env.SystemRoot = share;
    process.env.WINDIR = share;
    const opts = { cwd, env: {}, stdio: 'ignore' };
    const rejectWorkspaceHost = () => assert.throws(
      () => spawnWithColdCache(outside, [], { ...opts, workspaceRoot: defaultRoot }),
      { code: 'WINDOWS_JOB_HOST_UNAVAILABLE' }
    );
    rejectWorkspaceHost();
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(spawnHost.mock.callCount(), 0);

    process.env.WINDIR = fallback;
    const savedTemp = process.env.TEMP;
    try {
      process.env.TEMP = share;
      assert.equal(tmpdir(), share);
      assert.throws(() => spawnWithColdCache(outside, [], opts), {
        code: 'WINDOWS_JOB_HOST_COMPILE_FAILED', message: /temporary directory must be a local drive-absolute path/
      });
      assert.ok(realpath.mock.calls.every(({ arguments: [path] }) => path !== share));
      assert.equal(compile.mock.callCount(), 0);
    } finally {
      if (savedTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = savedTemp;
    }

    aliases.set(tmpdir(), cwd);
    assert.throws(() => spawnWithColdCache(outside, [], opts), {
      code: 'WINDOWS_JOB_HOST_COMPILE_FAILED', message: /temporary directory must be outside/
    });
    aliases.delete(tmpdir());
    assert.equal(compile.mock.callCount(), 0);
    assert.throws(() => spawnWithColdCache(outside, [], opts), {
      code: 'WINDOWS_JOB_HOST_COMPILE_FAILED', message: /mock compiler failure/
    });
    assert.throws(() => spawnWithColdCache(outside, [], opts), {
      code: 'WINDOWS_JOB_HOST_COMPILE_FAILED', message: /exceeds the Windows environment value limit \(32767 characters\)/
    });
    assert.equal(compile.mock.callCount(), 2);
    assert.equal(spawnHost.mock.callCount(), 0);
    const run = root => {
      const { child } = spawnWithColdCache(outside, [], opts);
      child.emit('exit', 0);
      child.emit('close', 0);
      const [file, args, hostOpts] = spawnHost.mock.calls.at(-1).arguments;
      assert.equal(file, hostFile(root));
      assert.equal(args[3], '-EncodedCommand');
      assert.equal(hostOpts.cwd, hostDir(root));
      assert.deepEqual(hostOpts.env, { SystemRoot: root, WINDIR: root, AGY_JOB_HOST_DLL_B64: dllB64 });
    };
    for (const [root, paths] of cases) {
      aliases = paths;
      if (root === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = root;
      run(fallback);
    }
    process.env.SystemRoot = share;
    process.env.WINDIR = '//server/share';
    aliases = new Map();
    run(defaultRoot);

    rejectWorkspaceHost();
    aliases.set(hostFile(defaultRoot), win32.join(cwd, 'powershell.exe'));
    assert.throws(() => spawnWithColdCache(outside, [], opts), { code: 'WINDOWS_JOB_HOST_UNAVAILABLE' });
    assert.equal(compile.mock.callCount(), 3);
    for (const { arguments: [file, args, compilerOpts] } of compile.mock.calls) {
      const { TEMP, TMP } = compilerOpts.env;
      assert.equal(file, hostFile(fallback));
      assert.match(Buffer.from(args[4], 'base64').toString('utf16le'), /Add-Type.*-OutputAssembly/);
      assert.match(win32.basename(TEMP), /^agy-job-host-/);
      assert.deepEqual(compilerOpts.env, { SystemRoot: fallback, WINDIR: fallback, TEMP, TMP: TEMP });
      assert.equal(TMP, TEMP);
      assert.equal(existsSync(TEMP), false);
    }
    assert.equal(spawnHost.mock.callCount(), cases.length + 1);
    assert.ok(realpath.mock.calls.every(({ arguments: [path] }) => /^[A-Za-z]:\\/.test(path)));
  } finally {
    for (const [index, key] of ['SystemRoot', 'WINDIR'].entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
    realpath.mock.restore();
    stat.mock.restore();
    compile.mock.restore();
    spawnHost.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Windows Job launcher searches PATH before cwd and honors NoDefaultCurrentDirectoryInExePath', {
  skip: process.platform !== 'win32', timeout: 30_000
}, async t => {
  const tmp = makeTempDir();
  t.after(tmp.clean);
  const cwd = join(tmp.dir, 'workspace');
  const binDir = join(tmp.dir, 'trusted bin');
  mkdirSync(cwd);
  mkdirSync(binDir);
  writeFileSync(join(cwd, 'agy-probe.exe'), 'unexpected workspace executable');
  copyFileSync(process.execPath, join(binDir, 'agy-probe.exe'));
  copyFileSync(process.execPath, join(cwd, 'local-only.exe'));

  const run = async (command, env) => {
    const { child, terminate } = spawnManagedProcess(command, ['--version'], { cwd, env });
    try {
      let stdout = '';
      child.stdin.end();
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      const [code] = await once(child, 'close');
      assert.equal(code, 0);
      assert.equal(stdout.trim(), process.version);
    } finally {
      await terminate();
    }
  };

  await run('agy-probe', { PaTh: '.;;"' + binDir + '"' });
  await run('local-only', { PATH: binDir });
  const noCwdEnv = { PATH: '.;;"' + cwd + '";' + binDir, nOdEfAuLtCuRrEnTdIrEcToRyInExEpAtH: '' };
  assert.throws(() => spawnManagedProcess('local-only', ['--version'], { cwd, env: noCwdEnv }), { code: 'ENOENT' });
  await run('agy-probe', noCwdEnv);
  await run('.\\local-only.exe', noCwdEnv);
});

function isProbeProcessRunning(pid) {
  try { process.kill(pid, 0); } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
  if (process.platform === 'win32') return true;
  // 容器可能暂时不回收僵尸进程，但它已经关闭了管道，也不能继续执行。
  const status = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000 });
  if (status.error) throw status.error;
  return status.status === 0 && !status.stdout.trim().startsWith('Z');
}

function writeColdDiscoveryFixture(dir) {
  if (process.platform === 'win32') {
    // 用真正的可执行文件接收 --version，测试不能注入启动函数绕过 Job。
    const source = join(dir, 'codex.cs');
    writeFileSync(source, `
      using System;
      using System.Diagnostics;
      using System.IO;
      public static class MockCodex {
          public static void Main(string[] args) {
              if (args[0] == Environment.GetEnvironmentVariable("AGY_TEST_PROBE")) {
                  File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("AGY_TEST_PIDS"), "launcher.pid"), Process.GetCurrentProcess().Id.ToString());
                  string script = Path.Combine(Environment.GetEnvironmentVariable("AGY_TEST_DIR"), "middle.cjs");
                  var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("AGY_TEST_NODE"), "\\\"" + script + "\\\"");
                  start.UseShellExecute = false;
                  Process.Start(start);
              } else if (args[0] == "--version") {
                  Console.WriteLine("codex 1.2.3");
              } else if (args[0] == "debug") {
                  Console.WriteLine("{\\\"models\\\":[{\\\"model\\\":\\\"fallback-model\\\"}]}");
              }
          }
      }
    `);
    const compiled = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference = "Stop"; Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath $env:AGY_TEST_SOURCE) -OutputAssembly $env:AGY_TEST_EXE -OutputType ConsoleApplication'
    ], { encoding: 'utf8', windowsHide: true, timeout: 60_000,
      env: { ...process.env, AGY_TEST_SOURCE: source, AGY_TEST_EXE: join(dir, 'codex.exe') } });
    assert.equal(compiled.error, undefined);
    assert.equal(compiled.status, 0, compiled.stderr);
  } else {
    writeFileSync(join(dir, 'codex'), '#!/bin/sh\nexec "$AGY_TEST_NODE" "$AGY_TEST_DIR/launcher.cjs" "$@"\n', { mode: 0o755 });
    writeFileSync(join(dir, 'launcher.cjs'), `
      if (process.argv[2] === process.env.AGY_TEST_PROBE) {
        require('node:fs').writeFileSync(require('node:path').join(process.env.AGY_TEST_PIDS, 'launcher.pid'), String(process.pid));
        require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'middle.cjs')], {
          stdio: ['ignore', 'inherit', 'inherit']
        }).unref();
        process.exit(0);
      }
      if (process.argv[2] === '--version') console.log('codex 1.2.3');
      if (process.argv[2] === 'debug') console.log(JSON.stringify({ models: [{ model: 'fallback-model' }] }));
    `);
  }

  writeFileSync(join(dir, 'middle.cjs'), `
    const { join } = require('node:path');
    require('node:fs').writeFileSync(join(process.env.AGY_TEST_PIDS, 'middle.pid'), String(process.pid));
    require('node:child_process').spawn(process.execPath, [join(__dirname, 'leaf.cjs')], {
      stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true
    }).unref();
    process.exit(0);
  `);
  writeFileSync(join(dir, 'leaf.cjs'), `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(require('node:path').join(process.env.AGY_TEST_PIDS, 'leaf.pid'), String(process.pid));
    setTimeout(() => {}, 20_000);
  `);
}

test('cold listCodexModels cleans up a pipe-holding leaf during version and app-server probes', {
  // Include fixture compilation in the outer budget without changing the probe deadlines.
  timeout: process.platform === 'win32' ? 135_000 : 25_000
}, async t => {
  const tmp = makeTempDir('agy-codex-cold-');
  t.after(tmp.clean);
  writeColdDiscoveryFixture(tmp.dir);
  const windows = process.platform === 'win32';
  const startupAllowance = windows ? 6_000 : 0;
  for (const [probe, probeTimeoutMs] of [['--version', 2_000], ['app-server', 5_000]]) {
    for (const action of ['timeout', 'abort']) {
      await t.test(probe + ' ' + action, { timeout: windows ? 35_000 : 10_000 }, async sub => {
        const dir = join(tmp.dir, probe + '-' + action);
        mkdirSync(dir);
        const ctrl = new AbortController();
        const readPid = name => Number(existsSync(join(dir, name)) && readFileSync(join(dir, name), 'utf8'));
        sub.after(() => {
          ctrl.abort();
          for (const name of ['leaf.pid', 'middle.pid', 'launcher.pid']) {
            const pid = readPid(name);
            if (pid && isProbeProcessRunning(pid)) process.kill(pid, 'SIGKILL');
          }
        });
        const startedAt = Date.now();
        const pending = listCodexModels({
          force: true, home: dir, signal: ctrl.signal, existsFn: () => false,
          env: {
            PATH: [tmp.dir, ...(process.platform === 'win32' ? [] : ['/usr/bin', '/bin'])].join(delimiter),
            AGY_TEST_NODE: process.execPath, AGY_TEST_DIR: tmp.dir, AGY_TEST_PIDS: dir, AGY_TEST_PROBE: probe
          }
        });
        void pending.catch(() => {});
        const ancestors = ['launcher.pid', 'middle.pid'];
        let leafPid = 0;
        const timeoutMs = probeTimeoutMs + startupAllowance;
        // The deadline is per probe, not measured from the start of discovery.
        const discoveryAllowance = windows ? (probe === 'app-server' ? 16_000 : 8_000) : 0;
        while (Date.now() < startedAt + timeoutMs + discoveryAllowance + 1_000) {
          if (ancestors.every(name => {
            const pid = readPid(name);
            return pid && !isProbeProcessRunning(pid);
          }) && (leafPid = readPid('leaf.pid'))) break;
          await sleep(15);
        }
        assert.ok(leafPid, '启动器和中间层必须先退出');
        assert.ok(isProbeProcessRunning(leafPid), '叶进程仍持有 stdout');
        if (action === 'abort') {
          const interruptedAt = Date.now();
          ctrl.abort('停止冷启动探测');
          await assert.rejects(pending, { code: 'ABORT_ERR' });
          assert.ok(Date.now() - interruptedAt < 2_000, '取消后应在有界时间内结算');
        } else {
          const result = await pending;
          assert.ok(Date.now() - startedAt >= timeoutMs, '必须等到探测自身超时');
          assert.ok(Date.now() - startedAt < timeoutMs + 3_500 + discoveryAllowance + (windows && probe === 'app-server' ? 8_500 : 0), '超时后应在有界时间内结算');
          if (probe === '--version') assert.equal(result.available, false);
          else assert.equal(result.models[0]?.model, 'fallback-model');
        }
        assert.equal(isProbeProcessRunning(leafPid), false, '结算时叶进程必须已经退出');
      });
    }
  }
});

test('runCodexExec abort and timeout kill the pipe-holding leaf after both ancestors have exited', async t => {
  for (const expectedCode of ['ABORT_ERR', 'TIMEOUT']) {
    await t.test(expectedCode, { timeout: 20_000 }, async sub => {
      const tmp = makeTempDir();
      // Node 直接执行 cwd 中的 exec 文件，测试不替换实际的启动函数。
      writeFileSync(join(tmp.dir, 'exec'), `
        const fs = require("node:fs");
        const { spawn } = require("node:child_process");
        process.stdin.resume();
        process.stdin.on("end", () => {
          fs.writeFileSync("launcher.pid", String(process.pid));
          spawn(process.execPath, ["middle.cjs"], {
            stdio: ["ignore", "inherit", "inherit"], detached: process.platform === "win32", windowsHide: true
          }).unref();
          process.exit(0);
        });
      `);
      writeFileSync(join(tmp.dir, 'middle.cjs'), `
        require("node:fs").writeFileSync("middle.pid", String(process.pid));
        require("node:child_process").spawn(process.execPath, ["leaf.cjs"], {
          stdio: ["ignore", "inherit", "inherit"], detached: process.platform === "win32", windowsHide: true
        }).unref();
        process.exit(0);
      `);
      writeFileSync(join(tmp.dir, 'leaf.cjs'), `
        process.on("SIGTERM", () => {});
        require("node:fs").writeFileSync("leaf.pid", String(process.pid));
        setTimeout(() => {}, 20_000);
      `);
      const readPid = file => {
        const path = join(tmp.dir, file);
        return existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;
      };
      sub.after(() => {
        const pid = readPid('leaf.pid');
        if (pid && isProbeProcessRunning(pid)) process.kill(pid, 'SIGKILL');
        tmp.clean();
      });
      const ctrl = new AbortController();
      const startedAt = Date.now();
      const timeoutMs = process.platform === 'win32' ? 10_000 : 1_800;
      const pending = runCodexExec({
        binPath: process.execPath, prompt: 'Exercise process cleanup', cwd: tmp.dir,
        timeoutMs: expectedCode === 'TIMEOUT' ? timeoutMs : 0, signal: ctrl.signal
      });
      const rejected = assert.rejects(pending, { code: expectedCode });
      void rejected.catch(() => {});
      try {
        let leafPid;
        while (Date.now() < startedAt + timeoutMs - 100) {
          const launcherPid = readPid('launcher.pid');
          const middlePid = readPid('middle.pid');
          if (launcherPid && middlePid && !isProbeProcessRunning(launcherPid) && !isProbeProcessRunning(middlePid)) {
            leafPid = readPid('leaf.pid');
            if (leafPid) break;
          }
          await sleep(20);
        }
        assert.ok(leafPid, 'Both ancestors must exit before interruption');
        assert.ok(isProbeProcessRunning(leafPid), 'The leaf must still hold the inherited pipes');
        const interruptedAt = expectedCode === 'TIMEOUT' ? startedAt + timeoutMs : Date.now();
        if (expectedCode === 'ABORT_ERR') ctrl.abort();
        await rejected;
        assert.ok(Date.now() - interruptedAt < 2_000, 'Codex cleanup must finish promptly');
        assert.equal(isProbeProcessRunning(leafPid), false, 'The leaf itself must be terminated');
      } finally {
        if (expectedCode === 'ABORT_ERR' && !ctrl.signal.aborted) ctrl.abort();
        await pending.catch(() => {});
      }
    });
  }
});

test('runCodexExec settles on abort or timeout even when close never arrives', async t => {
  for (const code of ['ABORT_ERR', 'TIMEOUT']) {
    await t.test(code, { timeout: 3_000 }, async () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      child.unref = () => {};
      const ctrl = new AbortController();
      const started = Date.now();
      const run = runCodexExec({
        binPath: 'codex', prompt: 'Pipe watchdog', spawnFn: () => child, signal: ctrl.signal, timeoutMs: 25
      });
      if (code === 'ABORT_ERR') ctrl.abort('Pipe never closes');
      await assert.rejects(run, { code });
      assert.ok(Date.now() - started < 2_000);
      assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
    });
  }
});
