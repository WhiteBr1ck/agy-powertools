import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  DEFAULT_QODER_MODEL,
  QODER_BINARY_CACHE_TTL_MS,
  QODER_MODELS_CACHE_TTL_MS,
  QODER_UNAVAILABLE_CACHE_TTL_MS,
  buildQoderChildEnv,
  buildQoderExecArgs,
  buildQoderResumeCommand,
  clearQoderCaches,
  detectQoderBinary,
  isValidQoderModel,
  isValidQoderSessionId,
  listQoderModels,
  parseQoderModelList,
  runQoderExec
} from '../lib/qoder-bridge.mjs';

function makeTempDir(prefix = 'agy-qoder-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeQoderChild({ stdout = '', stderr = '', exitCode = 0, signal = null, autoClose = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = null;
  child.kill = sig => {
    child.killed = sig;
    queueMicrotask(() => {
      if (child.signalCode !== null || child.exitCode !== null) return;
      child.signalCode = sig;
      child.emit('close', null, sig);
    });
    return true;
  };
  if (autoClose) {
    setImmediate(() => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => {
        child.exitCode = exitCode;
        child.signalCode = signal;
        child.emit('close', exitCode, signal);
      });
    });
  }
  return child;
}

function createFakeQoderExecutable(filePath, counterPath) {
  writeFileSync(filePath, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    `try { fs.appendFileSync(${JSON.stringify(counterPath)}, 'x'); } catch {}`,
    "if (process.argv.includes('--version')) { process.stdout.write('qodercli 9.8.7\\n'); }",
    'process.exitCode = 0;'
  ].join('\n') + '\n', { mode: 0o755 });
  try { chmodSync(filePath, 0o755); } catch {}
}

function readCounter(counterPath) {
  try { return readFileSync(counterPath, 'utf8').length; } catch { return 0; }
}

test('isValidQoderModel and isValidQoderSessionId accept safe slugs and reject unsafe input', () => {
  for (const model of ['Auto', 'Qwen4-Max', 'DeepSeek-V4-Pro', 'gpt-5.1-codex-max', 'a', 'A'.repeat(128), 'Provider/Model:1']) {
    assert.equal(isValidQoderModel(model), true, model);
  }
  for (const model of ['', ' ', ' Auto', 'Auto ', 'Auto\n', 'Auto\t', 'Auto;rm', '-Auto', '.Auto', '_Auto', 'Auto Model', 'A'.repeat(129), null, undefined, 42, {}]) {
    assert.equal(isValidQoderModel(model), false, JSON.stringify(model));
  }

  for (const sid of ['sess_abc-123.4', 'a', '7e3f9b1c-2d4e-4f6a-8b0c-123456789abc', 'A'.repeat(128)]) {
    assert.equal(isValidQoderSessionId(sid), true, sid);
  }
  for (const sid of ['', 'a b', 'a/b', 'a:b', 'a\nb', 'a\tb', 'A'.repeat(129), '../escape', null, undefined, 12, {}]) {
    assert.equal(isValidQoderSessionId(sid), false, JSON.stringify(sid));
  }
});

test('buildQoderChildEnv prepends tool directories without duplicates and forces deterministic color env', () => {
  const home = '/home/tester';
  const existingPath = ['/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin', '/usr/bin'].join(delimiter);
  const env = buildQoderChildEnv({ PATH: existingPath, KEEP: 7, DROP_NULL: null, DROP_UNDEF: undefined }, { home });

  const prepend = [
    join(home, '.local', 'bin'),
    join(home, '.qoder', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    dirname(process.execPath)
  ];
  const expected = [];
  const seen = new Set();
  for (const segment of [...prepend, ...existingPath.split(delimiter)]) {
    const trimmed = segment.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    expected.push(trimmed);
  }

  assert.equal(env.PATH, expected.join(delimiter));
  const segments = env.PATH.split(delimiter);
  assert.equal(new Set(segments).size, segments.length);
  assert.equal(env.NO_COLOR, '1');
  assert.equal(env.FORCE_COLOR, '0');
  assert.equal(env.KEEP, '7');
  assert.equal(Object.hasOwn(env, 'DROP_NULL'), false);
  assert.equal(Object.hasOwn(env, 'DROP_UNDEF'), false);
});

test('buildQoderChildEnv normalizes PATH casing and collapses duplicate or empty segments', () => {
  const home = '/home/tester';
  const env = buildQoderChildEnv(
    { Path: `/usr/bin${delimiter}${delimiter}/usr/bin${delimiter}/bin`, OTHER: 0 },
    { home }
  );

  assert.equal(Object.hasOwn(env, 'PATH'), false);
  assert.equal(Object.hasOwn(env, 'Path'), true);
  const segments = env.Path.split(delimiter);
  assert.equal(segments.filter(segment => segment === '/usr/bin').length, 1);
  assert.ok(segments.includes('/bin'));
  assert.equal(env.OTHER, '0');
  assert.equal(env.NO_COLOR, '1');
  assert.equal(env.FORCE_COLOR, '0');
});

test('parseQoderModelList parses the table, ignores noise and separators, keeps case, and flags Auto', () => {
  const stdout = [
    '\x1b[1mMODEL\x1b[0m                DESCRIPTION',
    '------------------------------------------------',
    'Auto                 Automatic model routing',
    'Qwen4-Max            Qwen 4 Max',
    'DeepSeek-V4-Pro      DeepSeek V4 Pro',
    'Qwen4-Max            duplicate entry',
    'qwen4-max            lowercase is distinct',
    '-invalid-model       leading dash is rejected',
    'Not logged in. Run "qodercli login" to authenticate.',
    '',
    '=~-'
  ].join('\n');

  const models = parseQoderModelList(stdout);
  assert.deepEqual(models.map(entry => entry.model), ['Auto', 'Qwen4-Max', 'DeepSeek-V4-Pro', 'qwen4-max']);
  assert.deepEqual(models.map(entry => entry.displayName), ['Auto', 'Qwen4-Max', 'DeepSeek-V4-Pro', 'qwen4-max']);
  assert.deepEqual(models.map(entry => entry.isDefault), [true, false, false, false]);
  assert.deepEqual(parseQoderModelList(''), []);
  assert.deepEqual(parseQoderModelList(null), []);
});
test('detectQoderBinary honors QODER_CLI_PATH, PATH candidates, executable checks, and rejects non-zero probes', async () => {
  const execStat = () => ({ isFile: () => true });

  const hitCalls = [];
  const hit = await detectQoderBinary({
    force: true,
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/bin/qodercli' },
    platform: 'darwin',
    now: () => 1,
    existsSyncFn: p => p === '/fake/bin/qodercli',
    statSyncFn: execStat,
    accessSyncFn: () => {},
    spawnFn: (cmd, args) => {
      hitCalls.push({ cmd, args });
      return makeQoderChild({ stdout: 'qodercli 1.2.3\n' });
    }
  });
  assert.equal(hit.available, true);
  assert.equal(hit.path, '/fake/bin/qodercli');
  assert.equal(hit.version, '1.2.3');
  assert.equal(hit.source, 'qoder-cli');
  assert.equal(hit.fromPath, false);
  assert.equal(hitCalls.length, 1);
  assert.deepEqual(hitCalls[0].args, ['--version']);

  const viaPathCalls = [];
  const viaPath = await detectQoderBinary({
    force: true,
    home: '/fake/home',
    env: { PATH: '/fake/bin' },
    platform: 'linux',
    existsSyncFn: p => p === '/fake/bin/qodercli',
    statSyncFn: execStat,
    accessSyncFn: () => {},
    spawnFn: (cmd, args) => {
      viaPathCalls.push({ cmd, args });
      return makeQoderChild({ stdout: 'qodercli 2.0.0\n' });
    }
  });
  assert.equal(viaPath.available, true);
  assert.equal(viaPath.path, '/fake/bin/qodercli');
  assert.equal(viaPath.fromPath, true);
  assert.equal(viaPath.version, '2.0.0');
  assert.equal(viaPathCalls.length, 1);

  const bareCalls = [];
  const bare = await detectQoderBinary({
    force: true,
    home: '/fake/home',
    env: { QODER_CLI_PATH: 'qodercli' },
    platform: 'darwin',
    existsSyncFn: () => false,
    statSyncFn: execStat,
    accessSyncFn: () => {},
    spawnFn: cmd => {
      bareCalls.push(cmd);
      return makeQoderChild({ stdout: 'qodercli 3.4.5\n' });
    }
  });
  assert.equal(bare.available, true);
  assert.equal(bare.path, 'qodercli');
  assert.equal(bare.fromPath, false);
  assert.equal(bare.version, '3.4.5');
  assert.deepEqual(bareCalls, ['qodercli']);

  const nonZeroCalls = [];
  const rejected = await detectQoderBinary({
    force: true,
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/bin/qodercli' },
    platform: 'darwin',
    existsSyncFn: p => p === '/fake/bin/qodercli',
    statSyncFn: execStat,
    accessSyncFn: () => {},
    spawnFn: cmd => {
      nonZeroCalls.push(cmd);
      return makeQoderChild({ stdout: 'broken', stderr: 'crash', exitCode: 1 });
    }
  });
  assert.equal(rejected.available, false);
  assert.equal(rejected.path, '');
  assert.equal(nonZeroCalls.length, 1);

  let spawned = 0;
  const miss = await detectQoderBinary({
    force: true,
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/bin/qodercli', PATH: '' },
    platform: 'darwin',
    existsSyncFn: () => false,
    statSyncFn: execStat,
    accessSyncFn: () => {},
    spawnFn: () => {
      spawned += 1;
      return makeQoderChild({ stdout: 'qodercli 1.0.0\n' });
    }
  });
  assert.equal(miss.available, false);
  assert.equal(spawned, 0);

  let fresh = 0;
  const injectedOpts = {
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/bin/qodercli' },
    platform: 'darwin',
    now: () => 0,
    existsSyncFn: p => p === '/fake/bin/qodercli',
    statSyncFn: execStat,
    accessSyncFn: () => {},
    spawnFn: () => {
      fresh += 1;
      return makeQoderChild({ stdout: 'qodercli 1.0.0\n' });
    }
  };
  await detectQoderBinary(injectedOpts);
  await detectQoderBinary(injectedOpts);
  assert.equal(fresh, 2, 'injected probes must not be cached');
});
test('detectQoderBinary caches successful detections for the default dependency set and re-probes after TTL', { skip: process.platform === 'win32' }, async () => {
  const tmp = makeTempDir('agy-qoder-bin-cache-');
  const original = process.env.QODER_CLI_PATH;
  try {
    clearQoderCaches();
    const bin = join(tmp.dir, 'qodercli-fake');
    const counter = join(tmp.dir, 'spawns.log');
    createFakeQoderExecutable(bin, counter);
    process.env.QODER_CLI_PATH = bin;

    let clock = 1_000;
    const now = () => clock;

    const first = await detectQoderBinary({ now });
    assert.equal(first.available, true);
    assert.equal(first.path, bin);
    assert.equal(first.version, '9.8.7');
    assert.equal(first.fromPath, false);
    const afterFirst = readCounter(counter);
    assert.equal(afterFirst, 1);

    clock += QODER_BINARY_CACHE_TTL_MS - 1;
    const cached = await detectQoderBinary({ now });
    assert.deepEqual(cached, first);
    assert.equal(readCounter(counter), afterFirst, 'cache hit must not spawn');

    clock += 2;
    const refreshed = await detectQoderBinary({ now });
    assert.equal(refreshed.available, true);
    assert.equal(refreshed.path, bin);
    assert.equal(readCounter(counter), afterFirst + 1, 'expired TTL must re-probe');
  } finally {
    if (original === undefined) delete process.env.QODER_CLI_PATH;
    else process.env.QODER_CLI_PATH = original;
    tmp.clean();
  }
});

test('detectQoderBinary caches unavailable results, re-probes after the short TTL, and clearQoderCaches forces a fresh probe', { skip: process.platform === 'win32' }, async () => {
  const tmp = makeTempDir('agy-qoder-bin-unavailable-');
  const original = process.env.QODER_CLI_PATH;
  try {
    clearQoderCaches();
    // platform win32 keeps every PATH/static candidate a Windows-style .exe path that does not exist on POSIX.
    const missing = join(tmp.dir, 'win-qodercli.exe');
    const counter = join(tmp.dir, 'spawns.log');
    process.env.QODER_CLI_PATH = missing;

    let clock = 5_000;
    const now = () => clock;

    const unavailable = await detectQoderBinary({ platform: 'win32', now });
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.path, '');
    assert.equal(readCounter(counter), 0);

    clock += QODER_UNAVAILABLE_CACHE_TTL_MS - 1;
    const cachedMiss = await detectQoderBinary({ platform: 'win32', now });
    assert.deepEqual(cachedMiss, unavailable);

    createFakeQoderExecutable(missing, counter);
    clock += 2;
    const recovered = await detectQoderBinary({ platform: 'win32', now });
    assert.equal(recovered.available, true);
    assert.equal(recovered.path, missing);
    assert.equal(readCounter(counter), 1);

    clearQoderCaches();
    const forced = await detectQoderBinary({ platform: 'win32', now });
    assert.equal(forced.available, true);
    assert.equal(readCounter(counter), 2);
  } finally {
    if (original === undefined) delete process.env.QODER_CLI_PATH;
    else process.env.QODER_CLI_PATH = original;
    tmp.clean();
  }
});
test('listQoderModels returns a canonical catalog, defaults to Auto, and caches until forced', async () => {
  clearQoderCaches();
  const table = [
    'MODEL                 DESCRIPTION',
    '------------------------------------------------',
    'Auto                  Automatic routing',
    'Qwen4-Max             Qwen 4 Max',
    'DeepSeek-V4-Pro       DeepSeek V4 Pro'
  ].join('\n');

  let detectCalls = 0;
  let spawnCalls = 0;
  let clock = 10_000;
  const options = {
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/qodercli' },
    platform: 'linux',
    now: () => clock,
    detectQoderBinaryFn: async () => {
      detectCalls += 1;
      return { available: true, path: '/fake/qodercli', version: '2.0.0', source: 'qoder-cli', fromPath: true };
    },
    spawnFn: (cmd, args, spawnOptions) => {
      spawnCalls += 1;
      assert.equal(cmd, '/fake/qodercli');
      assert.deepEqual(args, ['--list-models']);
      assert.equal(spawnOptions.env.NO_COLOR, '1');
      return makeQoderChild({ stdout: `${table}\n` });
    }
  };

  const first = await listQoderModels(options);
  assert.equal(first.available, true);
  assert.equal(first.loggedIn, true);
  assert.equal(first.path, '/fake/qodercli');
  assert.equal(first.version, '2.0.0');
  assert.equal(first.fromPath, true);
  assert.equal(first.defaultModel, DEFAULT_QODER_MODEL);
  assert.deepEqual(first.models.map(entry => entry.model), ['Auto', 'Qwen4-Max', 'DeepSeek-V4-Pro']);
  assert.deepEqual(first.models.map(entry => entry.isDefault), [true, false, false]);
  assert.equal(detectCalls, 1);
  assert.equal(spawnCalls, 1);

  clock += QODER_MODELS_CACHE_TTL_MS - 1;
  const cached = await listQoderModels(options);
  assert.deepEqual(cached, first);
  assert.equal(detectCalls, 1);
  assert.equal(spawnCalls, 1);

  const forced = await listQoderModels({ ...options, force: true });
  assert.equal(forced.available, true);
  assert.equal(forced.defaultModel, DEFAULT_QODER_MODEL);
  assert.equal(detectCalls, 2);
  assert.equal(spawnCalls, 2);
});

test('listQoderModels falls back to legacy --model-list when --list-models is rejected as unknown option', async () => {
  clearQoderCaches();
  const seenFlags = [];
  const res = await listQoderModels({
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/qodercli-legacy' },
    platform: 'linux',
    detectQoderBinaryFn: async () => ({ available: true, path: '/fake/qodercli-legacy', version: '1.0.14', source: 'qoder-cli', fromPath: true }),
    spawnFn: (_cmd, args) => {
      seenFlags.push(args[0]);
      if (args[0] === '--list-models') {
        return makeQoderChild({ exitCode: 1, stderr: "error: unknown option '--list-models'\n" });
      }
      return makeQoderChild({ stdout: 'MODEL\nAuto\nEfficient\n' });
    }
  });
  assert.deepEqual(seenFlags, ['--list-models', '--model-list']);
  assert.equal(res.available, true);
  assert.equal(res.loggedIn, true);
  assert.equal(res.defaultModel, 'Auto');
  assert.deepEqual(res.models.map(m => m.model), ['Auto', 'Efficient']);
});

test('listQoderModels reports not-logged-in and unavailable states with actionable details', async () => {
  clearQoderCaches();
  const detected = { available: true, path: '/fake/qodercli', version: '1.0.0', source: 'qoder-cli', fromPath: true };
  let loginCalls = 0;
  const notLogged = await listQoderModels({
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/fake/qodercli-not-logged-in' },
    platform: 'linux',
    detectQoderBinaryFn: async () => detected,
    spawnFn: () => {
      loginCalls += 1;
      return makeQoderChild({ stdout: 'Not logged in. Run "qodercli login".\n' });
    }
  });
  assert.equal(notLogged.available, true);
  assert.equal(notLogged.loggedIn, false);
  assert.equal(notLogged.defaultModel, '');
  assert.deepEqual(notLogged.models, []);
  assert.match(notLogged.error, /not logged in/i);
  assert.equal(loginCalls, 1);

  clearQoderCaches();
  let unavailableSpawn = 0;
  const unavailable = await listQoderModels({
    home: '/fake/home',
    env: { QODER_CLI_PATH: '/missing/qodercli' },
    platform: 'linux',
    detectQoderBinaryFn: async () => ({ available: false, path: '', version: '', source: '', fromPath: false }),
    spawnFn: () => {
      unavailableSpawn += 1;
      return makeQoderChild({});
    }
  });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.loggedIn, false);
  assert.equal(unavailable.defaultModel, '');
  assert.deepEqual(unavailable.models, []);
  assert.equal(unavailableSpawn, 0);
});

test('buildQoderResumeCommand quotes binPath when needed and rejects unsafe session ids', () => {
  assert.equal(
    buildQoderResumeCommand({ binPath: '/usr/local/bin/qodercli', fromPath: true, sessionId: 'sess_abc123' }),
    'qodercli -r sess_abc123'
  );
  assert.equal(
    buildQoderResumeCommand({ binPath: '/usr/local/bin/qodercli', fromPath: false, sessionId: 'sess_abc123' }),
    '"/usr/local/bin/qodercli" -r sess_abc123'
  );
  assert.equal(
    buildQoderResumeCommand({ binPath: '/Applications/My Tools/qodercli', fromPath: false, sessionId: 'sess_abc123' }),
    '"/Applications/My Tools/qodercli" -r sess_abc123'
  );
  assert.equal(
    buildQoderResumeCommand({ binPath: '', fromPath: false, sessionId: 'sess_abc123' }),
    'qodercli -r sess_abc123'
  );
  assert.equal(
    buildQoderResumeCommand({ binPath: '  /opt/qodercli  ', fromPath: false, sessionId: 'sess_abc123' }),
    '"/opt/qodercli" -r sess_abc123'
  );
  assert.equal(buildQoderResumeCommand({ binPath: '/usr/local/bin/qodercli', fromPath: true, sessionId: '../bad' }), '');
  assert.equal(buildQoderResumeCommand({ binPath: '/usr/local/bin/qodercli', fromPath: false, sessionId: 'bad id' }), '');
  assert.equal(buildQoderResumeCommand(), '');
});
test('buildQoderExecArgs maps modes, permissions, model, effort, cwd, and session flags in order', () => {
  assert.deepEqual(
    buildQoderExecArgs({ prompt: 'hi', mode: 'ask' }),
    ['-p', '-o', 'stream-json', '-m', 'Auto', '--permission-mode', 'dont_ask', '--tools', '', '--', 'hi']
  );
  assert.deepEqual(
    buildQoderExecArgs({ prompt: 'hi', mode: 'worker', permission: 'read-only' }),
    ['-p', '-o', 'stream-json', '-m', 'Auto', '--permission-mode', 'dont_ask', '--tools', 'Read', 'Glob', 'Grep', '--', 'hi']
  );
  assert.deepEqual(
    buildQoderExecArgs({ prompt: 'hi', permission: 'workspace-write' }),
    ['-p', '-o', 'stream-json', '-m', 'Auto', '--permission-mode', 'accept_edits', '--tools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', '--', 'hi']
  );
  assert.deepEqual(
    buildQoderExecArgs({ prompt: 'hi', permission: 'workspace-exec' }),
    ['-p', '-o', 'stream-json', '-m', 'Auto', '--permission-mode', 'bypass_permissions', '--tools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'Bash', '--', 'hi']
  );
  assert.deepEqual(
    buildQoderExecArgs({ prompt: 'hi', permission: 'full-access' }),
    ['-p', '-o', 'stream-json', '-m', 'Auto', '--permission-mode', 'bypass_permissions', '--', 'hi']
  );
  assert.deepEqual(
    buildQoderExecArgs({ prompt: 'hi', model: 'default' }),
    ['-p', '-o', 'stream-json', '-m', 'Auto', '--permission-mode', 'dont_ask', '--tools', 'Read', 'Glob', 'Grep', '--', 'hi']
  );

  const full = buildQoderExecArgs({
    prompt: 'do it',
    mode: 'worker',
    model: '  Qwen4-Max ',
    cwd: '/tmp/work space',
    permission: 'workspace-write',
    reasoningEffort: ' high ',
    sessionId: 'sess_abc123'
  });
  assert.deepEqual(full, [
    '-p', '-o', 'stream-json',
    '-m', 'Qwen4-Max',
    '-w', '/tmp/work space',
    '--reasoning-effort', 'high',
    '-r', 'sess_abc123',
    '--permission-mode', 'accept_edits',
    '--tools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit',
    '--', 'do it'
  ]);

  const invalidSession = buildQoderExecArgs({ prompt: 'x', sessionId: 'bad/session' });
  assert.equal(invalidSession.includes('-r'), false);

  const explicitModel = buildQoderExecArgs({ prompt: 'x', model: 'DeepSeek-V4-Pro' });
  assert.equal(explicitModel[explicitModel.indexOf('-m') + 1], 'DeepSeek-V4-Pro');
});

test('runQoderExec streams NDJSON, normalizes touched files, and reports telemetry', async () => {
  const cwd = join(tmpdir(), 'agy-qoder-workspace');
  const binPath = join(tmpdir(), 'agy-qoder-bin', 'qodercli');
  const absoluteEditPath = join(cwd, 'src', 'app.js');
  const events = [
    { type: 'system', subtype: 'init', session_id: 'sess_abc123', model: 'Auto' },
    {
      type: 'assistant',
      message: {
        model: 'Qwen4-Max',
        usage: { input_tokens: 100, output_tokens: 50 },
        content: [
          { type: 'text', text: 'Working on it' },
          { type: 'tool_use', id: 'tool_1', name: 'Edit', input: { file_path: absoluteEditPath } },
          { type: 'tool_use', id: 'tool_2', name: 'Write', input: { file_path: './src/new.js' } }
        ]
      }
    },
    {
      type: 'result',
      session_id: 'sess_abc123',
      result: 'Done',
      is_error: false,
      usage: { input_tokens: 120, output_tokens: 60, cache_read_input_tokens: 40 },
      modelUsage: {
        '<synthetic>': { output_tokens: 999, contextWindow: 1 },
        'Qwen4-Max': { output_tokens: 60, contextWindow: 200000 }
      },
      duration_ms: 1000
    }
  ];
  const ndjson = `${events.map(event => JSON.stringify(event)).join('\n')}\n`;

  const snapshots = [];
  let spawnRecord = null;
  const res = await runQoderExec({
    binPath,
    fromPath: true,
    prompt: 'Do the work',
    cwd,
    permission: 'workspace-write',
    model: 'Qwen4-Max',
    reasoningEffort: 'high',
    spawnFn: (cmd, args, options) => {
      spawnRecord = { cmd, args, options };
      return makeQoderChild({ stdout: ndjson });
    },
    onStepUpdate: snapshot => snapshots.push(structuredClone(snapshot))
  });

  assert.equal(res.ok, true);
  assert.equal(res.qoderSessionId, 'sess_abc123');
  assert.equal(res.resumeCommand, 'qodercli -r sess_abc123');
  assert.equal(res.resolvedModel, 'Qwen4-Max');
  assert.equal(res.text, 'Done');
  assert.equal(res.contextWindow, 200000);
  assert.equal(res.durationMs, 1000);
  assert.equal(res.speedTps, 60);
  assert.deepEqual(res.usage, { inputTokens: 120, outputTokens: 60, cachedInputTokens: 40, totalTokens: 180 });
  assert.deepEqual(res.touchedFiles, [
    { path: 'src/app.js', added: 0, removed: 0 },
    { path: 'src/new.js', added: 0, removed: 0 }
  ]);
  assert.equal(res.steps.length, 2);
  assert.equal(res.steps[0].tool, 'Edit');
  assert.equal(res.steps[0].status, 'completed');
  assert.equal(res.steps[0].id, 'tool_1');
  assert.equal(res.steps[1].tool, 'Write');
  assert.equal(res.steps[1].id, 'tool_2');

  assert.equal(spawnRecord.cmd, binPath);
  assert.equal(spawnRecord.options.cwd, cwd);
  assert.equal(spawnRecord.options.env.NO_COLOR, '1');
  assert.equal(spawnRecord.options.env.FORCE_COLOR, '0');
  assert.deepEqual(spawnRecord.args, buildQoderExecArgs({
    prompt: 'Do the work',
    mode: 'worker',
    model: 'Qwen4-Max',
    cwd,
    permission: 'workspace-write',
    reasoningEffort: 'high',
    sessionId: ''
  }));

  assert.deepEqual(snapshots.map(snapshot => snapshot.eventType), ['system.init', 'assistant', 'result']);
  assert.equal(snapshots[0].phase, 'thinking');
  assert.equal(snapshots[0].qoderSessionId, 'sess_abc123');
  assert.equal(snapshots[0].resumeCommand, 'qodercli -r sess_abc123');
  assert.equal(snapshots[1].phase, 'tool');
  assert.equal(snapshots[1].text, 'Working on it');
  assert.equal(snapshots[1].steps.length, 2);
  assert.deepEqual(snapshots[1].touchedFiles.map(entry => entry.path), ['src/app.js', 'src/new.js']);
  assert.equal(snapshots[2].text, 'Done');
  assert.equal(snapshots[2].usage.outputTokens, 60);
  assert.equal(snapshots[2].contextWindow, 200000);
});
test('runQoderExec rejects when the result event reports is_error', async () => {
  const child = makeQoderChild({
    stdout: `${JSON.stringify({ type: 'result', session_id: 'sess_err1', is_error: true, errors: ['boom failure'], result: 'failed' })}\n`
  });
  await assert.rejects(
    () => runQoderExec({ binPath: '/fake/qodercli', prompt: 'x', cwd: tmpdir(), spawnFn: () => child }),
    err => err.code === 'qoder-failed' && /boom failure/.test(err.message)
  );
});

test('runQoderExec does not mask a signal-terminated child as success', async () => {
  const child = makeQoderChild({ exitCode: null, signal: 'SIGKILL' });
  await assert.rejects(
    () => runQoderExec({ binPath: '/fake/qodercli', prompt: 'x', cwd: tmpdir(), spawnFn: () => child }),
    err => err.code === 'qoder-failed' && /SIGKILL/.test(err.message) && err.signal === 'SIGKILL'
  );
});

test('runQoderExec rejects with ABORT_ERR when the abort signal fires mid-run', async () => {
  const controller = new AbortController();
  const child = makeQoderChild({ autoClose: false });
  const promise = runQoderExec({
    binPath: '/fake/qodercli',
    prompt: 'x',
    cwd: tmpdir(),
    signal: controller.signal,
    spawnFn: () => child
  });
  controller.abort('user aborted');
  await assert.rejects(promise, err => err.code === 'ABORT_ERR' && err.name === 'AbortError');
  assert.equal(child.killed, 'SIGTERM');

  const preAborted = new AbortController();
  preAborted.abort('early');
  let spawned = false;
  await assert.rejects(
    runQoderExec({
      binPath: '/fake/qodercli',
      prompt: 'x',
      cwd: tmpdir(),
      signal: preAborted.signal,
      spawnFn: () => {
        spawned = true;
        return makeQoderChild({});
      }
    }),
    err => err.code === 'ABORT_ERR'
  );
  assert.equal(spawned, false);
});

test('runQoderExec rejects invalid binary and model inputs', async () => {
  await assert.rejects(
    () => runQoderExec({ binPath: '  ', prompt: 'x', spawnFn: () => makeQoderChild({}) }),
    err => err.code === 'invalid-qoder-binary'
  );
  await assert.rejects(
    () => runQoderExec({ binPath: '/fake/qodercli', prompt: 'x', model: 'bad model', spawnFn: () => makeQoderChild({}) }),
    err => err.code === 'invalid-model'
  );
});

test('runQoderExec idle watchdog rejects with TIMEOUT when no output arrives', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let clock = 0;
  const child = makeQoderChild({ autoClose: false });
  const promise = runQoderExec({
    binPath: '/fake/qodercli',
    prompt: 'hang',
    cwd: tmpdir(),
    idleTimeoutMs: 1000,
    timeoutMs: 60000,
    now: () => clock,
    spawnFn: () => child
  });
  const assertion = assert.rejects(promise, err => err.code === 'TIMEOUT' && /stalled/i.test(err.message));
  clock = 5000;
  t.mock.timers.tick(5000);
  await assertion;
  assert.equal(child.killed, 'SIGTERM');
});

