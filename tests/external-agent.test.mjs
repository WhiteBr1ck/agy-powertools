import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, win32 } from 'node:path';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFile } from '../lib/atomic-fs.mjs';
import { listCodexModels, spawnManagedProcess } from '../lib/codex-bridge.mjs';
import {
  computeLineDiffStats,
  computeTelemetrySnapshot,
  createExternalAgentService,
  estimateModelContextWindow,
  executeWorkspaceTool,
  getWorkspaceToolDefinitions,
  globToRegExp,
  parseExternalTarget,
  readExternalSubagentSettings,
  resolveEffectivePermission,
  resolveSafeWorkspacePath,
  resolveWindowsShells,
  runCodexWorker
} from '../lib/external-agent.mjs';

function makeTempDir(prefix = 'agy-ext-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

test('context budgets inherit, reset, and reject hard limits before launching', async t => {
  let calls = 0;
  let endpoint = 'https://fixture.example';
  const { service, cwd, readSession, sessionPath } = makeWorkerFixture(t, {
    providerStore: { resolveModel: () => ({ ok: true, model: 'gpt-6.2-astra', protocol: 'openai', baseUrl: endpoint, modelMeta: { contextWindow: 900_000 } }) },
    completeAgentTurnFn: async () => ({ text: 'Done', ...(++calls === 2 ? { contextWindow: 700_000 } : {}), usage: { inputTokens: 128_000 } })
  });
  const start = options => service.runWorker({ prompt: 'Work', cwd, ...options });
  assert.equal((await start({ async: true, contextWindow: '512k junk' })).code, 'INVALID_CONTEXT_WINDOW');
  assert.equal((await start({ async: true, contextWindow: '1m' })).code, 'CONTEXT_WINDOW_EXCEEDS_MODEL_LIMIT');
  assert.equal(calls, 0);
  const launched = await start({ async: true, contextWindow: '512k' });
  const { sessionId } = launched;
  assert.equal(launched.contextWindow.maxTokens, 512_000);
  assert.equal(launched.contextWindow.maxSource, 'override');
  await service.waitForWorkers({ sessionId: launched.runId, waitMs: 2000 });
  const follow = options => start({ sessionId, ...options });
  const inherited = await follow();
  assert.equal(inherited.contextWindow.usedPercent, 25);
  assert.equal(inherited.observedWindow.maxTokens, 700_000);
  assert.equal((await follow({ contextWindow: 800_000 })).code, 'CONTEXT_WINDOW_EXCEEDS_MODEL_LIMIT');
  const reset = await follow({ contextWindow: '0' });
  assert.equal(reset.requestedContextWindow, null);
  assert.equal(reset.contextWindow.maxSource, 'runtime');
  endpoint = 'https://new.example';
  assert.equal((await follow({ contextWindow: '800k' })).contextWindow.maxSource, 'override');
  const legacy = readSession(sessionId);
  delete legacy.requestedContextWindow;
  delete legacy.observedWindow;
  legacy.contextWindow.maxTokens = 258_400;
  writeFileSync(sessionPath(sessionId), JSON.stringify(legacy));
  const afterLegacy = await follow();
  assert.equal(afterLegacy.contextWindow.maxTokens, 900_000);
  assert.equal(afterLegacy.contextWindow.maxSource, 'catalog');
  assert.equal(readSession(sessionId).turns[0].requestedContextWindow, 512_000);
  const ask = options => service.ask({ target: 'prov_fixture::mock-model', prompt: 'Ask', ...options });
  assert.equal((await ask({ contextWindow: '512k' })).contextWindow.usedPercent, 25);
  assert.equal((await ask({ contextWindow: null })).code, 'INVALID_CONTEXT_WINDOW');
  assert.equal((await ask({ contextWindow: '1m' })).code, 'CONTEXT_WINDOW_EXCEEDS_MODEL_LIMIT');
});

test('clear refuses corrupt or missing snapshots and never sweeps unconfirmed sessions', async t => {
  const { service, dataDir, cwd, sessionPath } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({ text: 'Done' })
  });
  const done = await service.runWorker({ cwd, prompt: 'Work' });
  assert.equal(done.ok, true, done.error);
  const root = join(dataDir, 'external-workers');
  const livePath = join(root, 'live-status.json');
  const snapshot = JSON.parse(readFileSync(livePath, 'utf8'));
  const unknown = 'ext_unknown_session';
  const unknownPayload = JSON.stringify({ sessionId: unknown, status: 'running' });
  writeFileSync(sessionPath(unknown), unknownPayload);
  const unknownIndex = join(root, 'status', unknown, 'latest.json');
  mkdirSync(join(root, 'status', unknown));
  writeFileSync(unknownIndex, unknownPayload);
  const doneIndex = join(root, 'status', done.sessionId, 'latest.json');
  const tracked = [sessionPath(done.sessionId), doneIndex, sessionPath(unknown), unknownIndex];
  const contents = tracked.map(path => readFileSync(path, 'utf8'));
  for (const field of ['active', 'recent']) {
    const corrupt = JSON.stringify({ ...snapshot, [field]: [{ sessionId: ' ', status: 'completed' }] });
    writeFileSync(livePath, corrupt);
    assert.equal(service.clearRecentWorkers().code, 'corrupt-live-status');
    assert.equal(readFileSync(livePath, 'utf8'), corrupt);
    assert.deepEqual(tracked.map(path => readFileSync(path, 'utf8')), contents);
  }
  rmSync(livePath);
  assert.equal(service.clearRecentWorkers().code, 'corrupt-live-status');
  assert.equal(existsSync(livePath), false);
  assert.deepEqual(tracked.map(path => readFileSync(path, 'utf8')), contents);
  writeFileSync(livePath, JSON.stringify({ ...snapshot, recent: [...snapshot.recent, { sessionId: unknown, status: 'stale' }] }));
  const clear = service.clearRecentWorkers();
  assert.equal(clear.deletedFiles, 1);
  assert.equal(existsSync(doneIndex), false);
  assert.deepEqual(clear.recent.map(record => record.sessionId), [unknown]);
  assert.equal(readFileSync(sessionPath(unknown), 'utf8'), unknownPayload);
  assert.equal(readFileSync(unknownIndex, 'utf8'), unknownPayload);
  writeFileSync(livePath, JSON.stringify({ active: [], recent: [] }));
  assert.equal(service.clearRecentWorkers().deletedFiles, 0);
  assert.equal(readFileSync(sessionPath(unknown), 'utf8'), unknownPayload);
  // An old terminal run cannot authorize deleting the newer on-disk run.
  writeFileSync(livePath, JSON.stringify({ active: [], recent: [{ sessionId: unknown, runId: done.runId, status: 'completed' }] }));
  assert.equal(service.clearRecentWorkers().deletedFiles, 0);
  assert.equal(readFileSync(unknownIndex, 'utf8'), unknownPayload);
  // Either storage location alone makes a missing snapshot unsafe.
  rmSync(livePath);
  rmSync(sessionPath(unknown));
  assert.equal(service.clearRecentWorkers().code, 'corrupt-live-status');
  assert.equal(readFileSync(unknownIndex, 'utf8'), unknownPayload);
  rmSync(join(root, 'status'), { recursive: true });
  writeFileSync(sessionPath(unknown), unknownPayload);
  assert.equal(service.clearRecentWorkers().code, 'corrupt-live-status');
  assert.equal(readFileSync(sessionPath(unknown), 'utf8'), unknownPayload);
});

test('Codex local defaults do not cap overrides on either target form', async t => {
  const calls = [];
  const { service, cwd } = makeWorkerFixture(t, {
    listCodexModelsFn: async () => ({ available: true, path: 'codex', defaultModel: 'test-model',
      defaultContextWindow: 128_000, models: [{ model: 'test-model', contextWindow: 1_000_000 }] }),
    runCodexExecFn: async options => {
      calls.push(options.requestedContextWindow);
      return { text: 'Done', contextWindow: options.requestedContextWindow || 128_000 };
    }
  });
  for (const target of ['codex::default', 'codex::test-model']) {
    const run = options => service.runWorker({ target, cwd, prompt: 'Work', ...options });
    const native = await run();
    assert.equal(native.ok, true, native.error);
    const override = await run({ sessionId: native.sessionId, contextWindow: '512k' });
    assert.equal(override.ok, true, override.error);
    assert.equal(override.contextWindow.maxTokens, 512_000);
    assert.equal((await run({ contextWindow: '1001k' })).code, 'CONTEXT_WINDOW_EXCEEDS_MODEL_LIMIT');
  }
  assert.deepEqual(calls, [null, 512_000, null, 512_000]);
});

function makeWorkerFixture(t, { permission = 'read-only', ...overrides } = {}) {
  const tmp = makeTempDir();
  t.after(tmp.clean);
  const cwd = join(tmp.dir, 'workspace');
  const dataDir = join(tmp.dir, 'data');
  mkdirSync(cwd);
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
    externalSubagents: true,
    externalWorkerTarget: 'prov_fixture::mock-model',
    externalPermission: permission
  }));
  const provider = { id: 'prov_fixture', name: 'Fixture', protocol: 'openai', baseUrl: 'https://fixture.example/v1', models: ['mock-model'] };
  const providerStore = {
    list: () => [provider],
    get: () => provider,
    resolveModel: () => ({ ok: true, ...provider, provider, model: 'mock-model', apiKey: 'sk-fixture' })
  };
  const sessionPath = id => join(dataDir, 'external-workers', 'sessions', `${id}.json`);
  return {
    cwd, dataDir, providerStore, sessionPath,
    readSession: id => JSON.parse(readFileSync(sessionPath(id), 'utf8')),
    service: createExternalAgentService({ dataDir, providerStore, ...overrides })
  };
}

test('computeLineDiffStats and globToRegExp handle edge cases accurately', () => {
  assert.deepEqual(computeLineDiffStats('', ''), { addedLines: 0, removedLines: 0 });
  assert.deepEqual(computeLineDiffStats('', 'a\nb\n'), { addedLines: 2, removedLines: 0 });
  assert.deepEqual(computeLineDiffStats('a\nb\n', ''), { addedLines: 0, removedLines: 2 });
  assert.deepEqual(computeLineDiffStats('a\nb\n', 'a\nb\nc\n'), { addedLines: 1, removedLines: 0 });
  assert.deepEqual(computeLineDiffStats('a\nb\nc\n', 'a\nc\n'), { addedLines: 0, removedLines: 1 });
  assert.deepEqual(computeLineDiffStats('line1\nold\nline3\n', 'line1\nnew1\nnew2\nline3\n'), { addedLines: 2, removedLines: 1 });

  const r1 = globToRegExp('**/*.mjs');
  assert.equal(r1.test('root.mjs'), true);
  assert.equal(r1.test('lib/a.mjs'), true);
  assert.equal(r1.test('lib/sub/b.mjs'), true);
  assert.equal(r1.test('lib/a.js'), false);

  const r2 = globToRegExp('src/*.{js,ts}');
  assert.equal(r2.test('src/app.js'), true);
  assert.equal(r2.test('src/app.ts'), true);
  assert.equal(r2.test('src/nested/app.ts'), false);

  const r3 = globToRegExp('file?.txt');
  assert.equal(r3.test('file1.txt'), true);
  assert.equal(r3.test('file10.txt'), false);
});

test('Windows shell resolution rejects UNC PATH entries and aliases before selecting a local shell', () => {
  const workspace = String.raw`C:\work`;
  const local = String.raw`D:\tools`;
  const workspaceAlias = String.raw`D:\workspace-link`;
  const remoteDirAlias = String.raw`Z:\remote-tools`;
  const remoteExeAlias = String.raw`D:\remote-exe`;
  const share = String.raw`\\server\share`;
  const pathDirs = [
    ` "${String.raw`\\localhost\c$\work`}" `,
    share,
    '//server/share',
    String.raw`\\?\UNC\server\share`,
    String.raw`\\.\UNC\server\share`,
    String.raw`\\?\D:\tools`,
    String.raw`\rooted`,
    'D:relative',
    '.',
    workspace,
    workspaceAlias,
    remoteDirAlias,
    remoteExeAlias,
    'D:/tools'
  ];
  const probed = [];
  const aliases = new Map([
    [workspaceAlias, win32.join(workspace, 'bin')],
    [remoteDirAlias, share],
    ...['pwsh.exe', 'powershell.exe'].map(exe => [win32.join(remoteExeAlias, exe), win32.join(share, exe)])
  ]);
  // 假定每个候选文件都存在，以便在没有 SMB 共享的主机上也能验证过滤顺序。
  const selected = [...resolveWindowsShells(workspace, {
    Path: pathDirs.join(';'), ProgramW6432: share, ProgramFiles: 'C:', SystemRoot: share
  }, {
    realpath: path => {
      probed.push(path);
      return aliases.get(path) ?? path;
    },
    stat: () => ({ isFile: () => true })
  })];
  assert.deepEqual(selected, [win32.join(local, 'pwsh.exe'), win32.join(local, 'powershell.exe')]);
  assert.ok(probed.every(path => /^[a-z]:[\\/]/i.test(path)), JSON.stringify(probed));
});

test('Windows run_command skips workspace shells and does not cache a temporary PATH result', {
  skip: process.platform !== 'win32', timeout: 120_000
}, async t => {
  const tmp = makeTempDir('agy-shell-path-');
  t.after(tmp.clean);
  const cwd = join(tmp.dir, 'workspace');
  const nested = join(cwd, '..bin');
  const other = join(tmp.dir, 'other');
  const custom = join(tmp.dir, 'custom');
  const alias = join(tmp.dir, 'workspace-alias');
  mkdirSync(nested, { recursive: true });
  mkdirSync(other);
  mkdirSync(custom);
  symlinkSync(nested, alias, 'junction');
  for (const dir of [cwd, nested, custom]) copyFileSync(process.execPath, join(dir, 'pwsh.exe'));

  const envKeys = ['PATH', 'ProgramW6432', 'ProgramFiles'];
  const saved = envKeys.map(key => process.env[key]);
  const run = (workspaceRoot, cwd = '.') => executeWorkspaceTool({
    name: 'run_command', args: { command: "Write-Output 'trusted-shell'", cwd },
    workspaceRoot, permission: 'workspace-exec'
  });
  const assertTrusted = result => {
    assert.equal(result.ok, true, result.output);
    assert.equal(result.output.trim(), 'trusted-shell');
  };
  try {
    // 禁用标准 PowerShell 7 候选，直接验证 PATH 过滤与系统 PowerShell 回退。
    delete process.env.ProgramW6432;
    delete process.env.ProgramFiles;
    process.env.PATH = `${cwd};.; ;"${nested}";${alias};`;
    assertTrusted(await run(cwd));
    assertTrusted(await run(cwd, '..bin'));

    process.env.PATH = custom;
    // 工作区外的自定义候选仍可使用。这里用 Node 的参数错误来识别它。
    const selected = await run(other);
    assert.equal(selected.ok, false);
    assert.match(selected.output, /bad option: -NoProfile/i);
    assertTrusted(await run(custom));

    process.env.PATH = '';
    assertTrusted(await run(other));
  } finally {
    for (const [index, key] of envKeys.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
  }
});

test('Windows run_command preserves PowerShell using and param declarations', {
  skip: process.platform !== 'win32', timeout: 25_000
}, async t => {
  const tmp = makeTempDir('agy-shell-script-');
  t.after(tmp.clean);
  const command = [
    'using namespace System.Text',
    "param([string]$message = 'it''s intact')",
    "Write-Progress -Activity 'quiet' -Status 'working'",
    '[StringBuilder]::new().Append($message).ToString()',
    'exit 37'
  ].join('\n');
  const result = await executeWorkspaceTool({
    name: 'run_command', args: { command }, workspaceRoot: tmp.dir, permission: 'workspace-exec'
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 37, result.output);
  assert.equal(result.output.trim(), "it's intact");
});

test('Windows run_command never uses a SystemRoot junction into the workspace as its Job host', {
  skip: process.platform !== 'win32', timeout: 25_000
}, async t => {
  const tmp = makeTempDir('agy-job-host-');
  t.after(tmp.clean);
  const workspaceRoot = join(tmp.dir, 'workspace');
  const fakeRoot = join(workspaceRoot, 'fake-system');
  const fakeBin = join(fakeRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const alias = join(tmp.dir, 'system-alias');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(workspaceRoot, 'nested'));
  writeFileSync(join(fakeBin, 'powershell.exe'), 'unexpected workspace executable');
  symlinkSync(fakeRoot, alias, 'junction');

  const saved = process.env.SystemRoot;
  const cmd = join(process.env.WINDIR || saved || 'C:\\Windows', 'System32', 'cmd.exe');
  try {
    process.env.SystemRoot = alias;
    // 从子目录启动，工作区内的兄弟目录仍不能作为宿主来源。
    const result = await executeWorkspaceTool({
      name: 'run_command', args: { command: cmd, args: ['/d', '/c', 'echo', 'trusted-job'], cwd: 'nested' },
      workspaceRoot, permission: 'workspace-exec'
    });
    assert.equal(result.ok, true, result.output);
    assert.equal(result.output.trim(), 'trusted-job');
  } finally {
    if (saved === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved;
  }
});

test('workspace sandbox enforces containment, glob_files, bounded read_file, accurate edit/write diffs, and scrubbed run_command', async () => {
  const root = makeTempDir('agy-sandbox-');
  try {
    const ws = join(root.dir, 'workspace');
    const outside = join(root.dir, 'outside');
    mkdirSync(join(ws, 'src', 'nested'), { recursive: true });
    mkdirSync(join(ws, '.git'), { recursive: true });
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(ws, 'hello.txt'), 'line1\nprice is $100\nline3\n', 'utf8');
    writeFileSync(join(ws, 'src', 'index.mjs'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(ws, 'src', 'nested', 'helper.ts'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.mjs'), 'needle\n', 'utf8');
    writeFileSync(join(outside, 'secret.txt'), 'top-secret', 'utf8');

    const escapeLink = join(ws, 'escape-dir');
    symlinkSync(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

    // Path escape checks
    assert.throws(() => resolveSafeWorkspacePath(ws, '../outside/secret.txt'), err => err.code === 'PATH_ESCAPE');
    assert.throws(() => resolveSafeWorkspacePath(ws, join(outside, 'secret.txt')), err => err.code === 'PATH_ESCAPE');
    assert.throws(() => resolveSafeWorkspacePath(ws, 'escape-dir/secret.txt'), err => err.code === 'PATH_ESCAPE');
    assert.throws(() => resolveSafeWorkspacePath(ws, 'escape-dir/new-file.txt'), err => err.code === 'PATH_ESCAPE');
    assert.throws(() => resolveSafeWorkspacePath(ws, '\\\\.\\PhysicalDrive0'), err => err.code === 'PATH_ESCAPE');
    assert.throws(() => resolveSafeWorkspacePath(ws, '\\\\?\\C:\\Windows\\System32'), err => err.code === 'PATH_ESCAPE');

    // Tool definitions by permission tier
    assert.deepEqual(
      getWorkspaceToolDefinitions('read-only').map(t => t.name),
      ['list_dir', 'glob_files', 'search_files', 'read_file']
    );
    assert.deepEqual(
      getWorkspaceToolDefinitions('workspace-write').map(t => t.name),
      ['list_dir', 'glob_files', 'search_files', 'read_file', 'edit_file', 'write_file']
    );
    assert.deepEqual(
      getWorkspaceToolDefinitions('workspace-exec').map(t => t.name),
      ['list_dir', 'glob_files', 'search_files', 'read_file', 'edit_file', 'write_file', 'run_command']
    );

    // list_dir skips .git and node_modules
    const listed = await executeWorkspaceTool({ name: 'list_dir', args: {}, workspaceRoot: ws, permission: 'read-only' });
    assert.equal(listed.ok, true);
    assert.equal(listed.entries.some(e => e.name === '.git' || e.name === 'node_modules'), false);

    // glob_files finds matching files, skips .git / node_modules / external symlinks
    const globAll = await executeWorkspaceTool({
      name: 'glob_files',
      args: { pattern: '**/*.{mjs,ts}' },
      workspaceRoot: ws,
      permission: 'read-only'
    });
    assert.equal(globAll.ok, true);
    assert.deepEqual(globAll.files, ['src/index.mjs', 'src/nested/helper.ts']);

    const globScoped = await executeWorkspaceTool({
      name: 'glob_files',
      args: { pattern: '*.mjs', path: 'src' },
      workspaceRoot: ws,
      permission: 'read-only'
    });
    assert.equal(globScoped.ok, true);
    assert.deepEqual(globScoped.files, ['src/index.mjs']);

    // search_files skips node_modules and returns relPath:line: content
    const searchMiss = await executeWorkspaceTool({ name: 'search_files', args: { query: 'needle' }, workspaceRoot: ws, permission: 'read-only' });
    assert.equal(searchMiss.ok, true);
    assert.equal(searchMiss.count, 0);

    const searchHit = await executeWorkspaceTool({ name: 'search_files', args: { query: 'export const' }, workspaceRoot: ws, permission: 'read-only' });
    assert.equal(searchHit.ok, true);
    assert.equal(searchHit.count, 2);
    assert.ok(searchHit.matches[0].startsWith('src/index.mjs:1: '));

    // read_file returns 1-indexed lines and caps at 400 lines / 48KB
    const longLines = Array.from({ length: 450 }, (_, i) => `row-${i + 1}`).join('\n');
    writeFileSync(join(ws, 'long.txt'), longLines, 'utf8');
    const readCapped = await executeWorkspaceTool({
      name: 'read_file',
      args: { path: 'long.txt', startLine: 1 },
      workspaceRoot: ws,
      permission: 'read-only'
    });
    assert.equal(readCapped.ok, true);
    assert.equal(readCapped.totalLines, 450);
    assert.equal(readCapped.startLine, 1);
    assert.equal(readCapped.endLine, 400);
    assert.equal(readCapped.truncated, true);
    assert.ok(readCapped.content.startsWith('1: row-1\n'));
    assert.ok(readCapped.content.includes('400: row-400\n'));
    assert.equal(readCapped.content.includes('401: row-401'), false);

    // read-only blocks writes
    const blockedWrite = await executeWorkspaceTool({
      name: 'write_file',
      args: { path: 'x.txt', content: 'nope' },
      workspaceRoot: ws,
      permission: 'read-only'
    });
    assert.equal(blockedWrite.ok, false);
    assert.equal(blockedWrite.code, 'permission-denied');

    // workspace-write returns accurate addedLines/removedLines, preserves literal $, blocks .git
    const touchedMap = new Map();
    const wRes = await executeWorkspaceTool({
      name: 'write_file',
      args: { path: 'sub/created.txt', content: 'alpha\nbeta\ngamma\n' },
      workspaceRoot: ws,
      permission: 'workspace-write',
      touchedFiles: touchedMap
    });
    assert.equal(wRes.ok, true);
    assert.equal(wRes.addedLines, 3);
    assert.equal(wRes.removedLines, 0);

    const eRes = await executeWorkspaceTool({
      name: 'edit_file',
      args: { path: 'hello.txt', target: 'price is $100', replacement: 'price is $& $200\nbonus line' },
      workspaceRoot: ws,
      permission: 'workspace-write',
      touchedFiles: touchedMap
    });
    assert.equal(eRes.ok, true);
    assert.equal(eRes.addedLines, 2);
    assert.equal(eRes.removedLines, 1);
    assert.ok(readFileSync(join(ws, 'hello.txt'), 'utf8').includes('price is $& $200'));
    assert.deepEqual(touchedMap.get('sub/created.txt'), { path: 'sub/created.txt', added: 3, removed: 0 });
    assert.deepEqual(touchedMap.get('hello.txt'), { path: 'hello.txt', added: 2, removed: 1 });

    const gitBlocked = await executeWorkspaceTool({
      name: 'write_file',
      args: { path: '.git/config', content: 'evil' },
      workspaceRoot: ws,
      permission: 'workspace-write'
    });
    assert.equal(gitBlocked.ok, false);
    assert.equal(gitBlocked.code, 'blocked-path');

    // workspace-exec scrubs sensitive env vars, runs shell commands safely without shell:true, and blocks destructive commands
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.OPENAI_API_KEY = 'sk-should-not-leak';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-should-not-leak';
    try {
      const cmdDirect = await executeWorkspaceTool({
        name: 'run_command',
        args: {
          command: process.execPath,
          args: ['-e', 'console.log(JSON.stringify({ openai: !!process.env.OPENAI_API_KEY, aws: !!process.env.AWS_SECRET_ACCESS_KEY }))']
        },
        workspaceRoot: ws,
        permission: 'workspace-exec'
      });
      assert.equal(cmdDirect.ok, true, cmdDirect.output);
      const parsed = JSON.parse(cmdDirect.output.trim());
      assert.equal(parsed.openai, false);
      assert.equal(parsed.aws, false);

      // Command string executed cleanly via pwsh/powershell on Windows or /bin/sh on POSIX
      const cmdString = await executeWorkspaceTool({
        name: 'run_command',
        args: { command: process.platform === 'win32'
          ? `& '${process.execPath.replaceAll("'", "''")}' -e "console.log(1+1)"`
          : 'node -e "console.log(1+1)"' },
        workspaceRoot: ws,
        permission: 'workspace-exec'
      });
      assert.equal(cmdString.ok, true, cmdString.output);
      assert.equal(cmdString.output.trim(), '2');

      const destructive = await executeWorkspaceTool({
        name: 'run_command',
        args: { command: 'rm -rf /' },
        workspaceRoot: ws,
        permission: 'workspace-exec'
      });
      assert.equal(destructive.ok, false);
      assert.equal(destructive.code, 'command-blocked');
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }
  } finally {
    root.clean();
  }
});

test('Direct-API worker gates disabled setting, executes parallel read-only tools, persists v2 timeline with thinking & diffs, supports continueWorker/sendMessage/deleteSession/clearRecentWorkers/abort', async () => {
  const tmp = makeTempDir('agy-direct-worker-');
  try {
    const dataDir = join(tmp.dir, 'data');
    const ws = join(tmp.dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'a.txt'), 'alpha\n', 'utf8');
    writeFileSync(join(ws, 'b.txt'), 'beta\n', 'utf8');

    const providerStore = {
      list: () => [{ id: 'prov_cpa', name: 'CPA', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-cpa', models: ['gpt-6.2-astra'] }],
      get: id => (id === 'prov_cpa' ? { id: 'prov_cpa', name: 'CPA', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-cpa', models: ['gpt-6.2-astra'] } : null),
      resolveModel: ref => {
        const [pid, model] = ref.split('::');
        if (pid !== 'prov_cpa') return { ok: false, code: 'provider-not-found', error: 'Not found' };
        return {
          ok: true,
          provider: { id: 'prov_cpa', name: 'CPA', protocol: 'openai' },
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-cpa',
          model
        };
      },
      resolveModelAsync: async ref => providerStore.resolveModel(ref)
    };

    // 1. Disabled by default when settings.json missing or externalSubagents !== true
    assert.deepEqual(readExternalSubagentSettings(dataDir), {
      enabled: true,
      externalSubagents: false,
      externalWorkerTarget: '',
      externalPermission: 'read-only',
      externalCodexEffort: ''
    });

    let clock = 2_000_000;
    let turnCallCount = 0;
    const seenToolNames = [];
    let midRunDetailSnapshot = null;

    const service = createExternalAgentService({
      dataDir,
      providerStore,
      now: () => clock,
      listCodexModelsFn: async () => ({
        available: false,
        path: '',
        version: '',
        source: '',
        fromPath: false,
        hasCodexHome: false,
        defaultModel: '',
        defaultEffort: '',
        defaultContextWindow: null,
        models: []
      }),
      completeAgentTurnFn: async callOpts => {
        turnCallCount += 1;
        seenToolNames.push(callOpts.tools.map(t => t.name));

        if (turnCallCount === 1) {
          clock += 2000;
          // Turn 1 Step 1: issue 2 read-only tools + 1 write tool in a single step
          return {
            ok: true,
            thinking: 'Read both files in parallel, then update a.txt.',
            text: 'Checking a.txt and b.txt first.',
            toolCalls: [
              { id: 'tc_r1', name: 'read_file', arguments: { path: 'a.txt' } },
              { id: 'tc_r2', name: 'read_file', arguments: { path: 'b.txt' } },
              { id: 'tc_e1', name: 'edit_file', arguments: { path: 'a.txt', target: 'alpha', replacement: 'alpha-updated\nsecond-line' } }
            ],
            usage: { inputTokens: 40000, outputTokens: 200, cachedInputTokens: 10000 }
          };
        }
        if (turnCallCount === 2) {
          // Verify session file was ALREADY updated after Step 1!
          const live = service.getWorkerStatus();
          assert.equal(live.active.length, 1);
          assert.equal(live.active[0].contextWindow.usedTokens, 40000);
          midRunDetailSnapshot = service.getSessionDetail({ sessionId: live.active[0].sessionId });
          clock += 1000;
          return {
            ok: true,
            thinking: 'All edits verified.',
            text: 'Updated a.txt successfully.',
            toolCalls: [],
            usage: { inputTokens: 60200, outputTokens: 218, cachedInputTokens: 30100 }
          };
        }
        // Turn 2 (continueWorker / sendMessage): verify full prior message history was passed
        assert.ok(callOpts.messages.length >= 6, `expected prior history in messages, got ${callOpts.messages.length}`);
        clock += 500;
        return {
          ok: true,
          thinking: 'Writing follow-up file.',
          text: 'Follow-up complete.',
          toolCalls: callOpts.messages.some(m => m.role === 'tool' && m.name === 'write_file')
            ? []
            : [{ id: 'tc_w2', name: 'write_file', arguments: { path: 'c.txt', content: 'created\n' } }],
          usage: { inputTokens: 70000, outputTokens: 50, cachedInputTokens: 35000 }
        };
      }
    });

    const disabledList = await service.listWorkers();
    assert.equal(disabledList.ok, true);
    assert.equal(disabledList.enabled, false);
    const disabledAsk = await service.ask({ target: 'prov_cpa::gpt-6.2-astra', prompt: 'Hi' });
    assert.equal(disabledAsk.ok, false);
    assert.equal(disabledAsk.code, 'disabled');
    const disabledRun = await service.runWorker({ target: 'prov_cpa::gpt-6.2-astra', prompt: 'Inspect', cwd: ws });
    assert.equal(disabledRun.ok, false);
    assert.equal(disabledRun.code, 'disabled');

    // 2. Enable externalSubagents with workspace-write ceiling; request workspace-exec -> clamped to workspace-write
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_cpa::gpt-6.2-astra',
      externalPermission: 'workspace-write'
    }), 'utf8');

    const enabledList = await service.listWorkers();
    assert.equal(enabledList.ok, true);
    assert.equal(enabledList.enabled, true);
    assert.equal(enabledList.providers.length, 1);
    assert.equal(enabledList.providers[0].hasApiKey, true);
    assert.equal(Object.hasOwn(enabledList.providers[0], 'apiKey'), false);

    const runRes = await service.runWorker({
      prompt: 'Inspect a.txt and b.txt and update a.txt',
      role: 'Code Editor',
      cwd: ws,
      permission: 'workspace-exec'
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.permission, 'workspace-write');
    assert.equal(runRes.effectivePermission, 'workspace-write');
    assert.equal(runRes.permissionClamped, true);
    assert.equal(runRes.providerName, 'CPA');
    assert.equal(runRes.model, 'gpt-6.2-astra');
    assert.equal(runRes.totalAdded, 2);
    assert.equal(runRes.totalRemoved, 1);
    assert.deepEqual(runRes.touchedFiles, [{ path: 'a.txt', added: 2, removed: 1 }]);
    assert.equal(runRes.usage.inputTokens, 100200);
    assert.equal(runRes.usage.outputTokens, 418);
    assert.equal(runRes.usage.cachedInputTokens, 40100);
    assert.equal(runRes.usage.totalTokens, 100618);
    // Real contextWindow uses MOST RECENT LLM call input tokens (60200, NOT cumulative 100200)
    assert.deepEqual(runRes.contextWindow, {
      usedTokens: 60200,
      maxTokens: 1000000,
      usedPercent: 6,
      cachedTokens: 30100,
      newInputTokens: 30100,
      cacheHitPercent: 50,
      maxSource: 'estimate',
      limitKind: 'total',
      usageSource: 'measured'
    });
    assert.equal(runRes.speedTps, 139.3);
    assert.deepEqual(seenToolNames[0], ['list_dir', 'glob_files', 'search_files', 'read_file', 'edit_file', 'write_file']);

    // Verify live-status.json persisted contextWindow & speedTps
    const liveAfterRun = service.getWorkerStatus({ sessionId: runRes.sessionId });
    assert.equal(liveAfterRun.worker.contextWindow.usedPercent, 6);
    assert.equal(liveAfterRun.worker.speedTps, 139.3);

    // Verify live mid-run session snapshot already captured Step 1 thinking & toolCalls
    assert.equal(midRunDetailSnapshot.ok, true);
    assert.equal(midRunDetailSnapshot.session.version, 2);
    assert.equal(midRunDetailSnapshot.session.status, 'running');
    assert.equal(midRunDetailSnapshot.session.turns[0].steps.length, 1);
    assert.equal(midRunDetailSnapshot.session.turns[0].steps[0].thinking, 'Read both files in parallel, then update a.txt.');
    assert.equal(midRunDetailSnapshot.session.turns[0].steps[0].toolCalls.length, 3);
    assert.equal(Object.hasOwn(midRunDetailSnapshot.session, 'messages'), false);

    // Verify completed session detail strips raw messages array and preserves full timeline & telemetry
    const detailAfterRun = service.getSessionDetail({ sessionId: runRes.sessionId });
    assert.equal(detailAfterRun.ok, true);
    assert.equal(Object.hasOwn(detailAfterRun.session, 'messages'), false);
    assert.equal(detailAfterRun.session.version, 2);
    assert.equal(detailAfterRun.session.backend, 'api');
    assert.equal(detailAfterRun.session.providerName, 'CPA');
    assert.equal(detailAfterRun.session.model, 'gpt-6.2-astra');
    assert.equal(detailAfterRun.session.contextWindow.usedPercent, 6);
    assert.equal(detailAfterRun.session.speedTps, 139.3);
    assert.equal(detailAfterRun.session.turns.length, 1);
    assert.equal(detailAfterRun.session.turns[0].steps.length, 2);
    assert.equal(detailAfterRun.session.turns[0].steps[0].toolCalls[2].added, 2);
    assert.equal(detailAfterRun.session.turns[0].steps[0].toolCalls[2].removed, 1);
    assert.equal(detailAfterRun.session.turns[0].finalText, 'Updated a.txt successfully.');

    // Verify raw persisted session JSON on disk keeps messages[] for continuation
    const diskSession = JSON.parse(readFileSync(join(dataDir, 'external-workers', 'sessions', `${runRes.sessionId}.json`), 'utf8'));
    assert.ok(Array.isArray(diskSession.messages) && diskSession.messages.length >= 5);

    // 3. Multi-turn continuation via sendMessage (UI composer alias) preserves cumulative diffs & usage
    const contRes = await service.sendMessage({
      sessionId: runRes.sessionId,
      prompt: 'Now create c.txt'
    });
    assert.equal(contRes.ok, true);
    assert.equal(contRes.sessionId, runRes.sessionId);
    assert.equal(contRes.totalAdded, 3);
    assert.equal(contRes.totalRemoved, 1);
    assert.deepEqual(contRes.touchedFiles, [
      { path: 'a.txt', added: 2, removed: 1 },
      { path: 'c.txt', added: 1, removed: 0 }
    ]);
    assert.equal(contRes.contextWindow.usedTokens, 70000);
    assert.equal(contRes.speedTps, 100);
    const detailAfterTurn2 = service.getSessionDetail({ sessionId: runRes.sessionId });
    assert.equal(detailAfterTurn2.session.turns.length, 2);
    assert.equal(detailAfterTurn2.session.usage.inputTokens, 100200 + 140000);

    // 4. Slow running worker: deleteSession rejects active, clearRecentWorkers preserves active & deletes finished files, cross-process abort works
    let releaseTurn;
    const slowService = createExternalAgentService({
      dataDir,
      providerStore,
      listCodexModelsFn: async () => ({
        available: false,
        path: '',
        version: '',
        source: '',
        fromPath: false,
        hasCodexHome: false,
        defaultModel: '',
        defaultEffort: '',
        defaultContextWindow: null,
        models: []
      }),
      completeAgentTurnFn: async ({ signal }) => new Promise((resolvePromise, rejectPromise) => {
        // Keep a ref'd handle while this simulated network turn is in flight so Node 22's
        // test runner does not trigger beforeExit while waiting for the unref'd abort poller.
        const keepAlive = setTimeout(() => {
          resolvePromise({ ok: true, text: 'timeout-fallback', thinking: '', toolCalls: [] });
        }, 15_000);
        const onAbort = () => {
          clearTimeout(keepAlive);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          err.code = 'ABORT_ERR';
          rejectPromise(err);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        releaseTurn = () => {
          clearTimeout(keepAlive);
          resolvePromise({ ok: true, text: 'done', thinking: '', toolCalls: [] });
        };
      })
    });

    const slowPromise = slowService.runWorker({ prompt: 'Long task', cwd: ws });
    await new Promise(r => setTimeout(r, 80));
    const statusWhileRunning = service.getWorkerStatus();
    assert.equal(statusWhileRunning.active.length, 1);
    const activeSid = statusWhileRunning.active[0].sessionId;

    const delActive = service.deleteSession({ sessionId: activeSid });
    assert.equal(delActive.ok, false);
    assert.equal(delActive.code, 'session-active');

    // clearRecentWorkers clears recent[] and deletes finished session files while preserving active session
    const cleared = service.clearRecentWorkers();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.active.length, 1);
    assert.deepEqual(cleared.recent, []);
    assert.equal(existsSync(join(dataDir, 'external-workers', 'sessions', `${runRes.sessionId}.json`)), false);
    assert.equal(existsSync(join(dataDir, 'external-workers', 'sessions', `${activeSid}.json`)), true);

    // Cross-process abort marker cancels running worker
    const abortRes = service.abortWorker({ sessionId: activeSid });
    assert.equal(abortRes.ok, true);
    const slowResult = await slowPromise;
    assert.equal(slowResult.ok, false);
    assert.equal(slowResult.status, 'aborted');
    if (releaseTurn) releaseTurn();

    // deleteSession removes the finished aborted session cleanly from recent & disk
    const delFinished = service.deleteSession({ sessionId: activeSid });
    assert.equal(delFinished.ok, true);
    assert.equal(delFinished.deleted, true);
    assert.equal(existsSync(join(dataDir, 'external-workers', 'sessions', `${activeSid}.json`)), false);
    assert.equal(service.getWorkerStatus().recent.some(r => r.sessionId === activeSid), false);
  } finally {
    tmp.clean();
  }
});

test('ask supports ignoreDisabled for tests, rejects CLI targets, and enforces 60s cooldown on 429', async () => {
  const tmp = makeTempDir('agy-ask-');
  try {
    let clock = 1_000_000;
    const callCounts = { m1: 0, rateLimited: 0 };

    const providerStore = {
      list: () => [{ id: 'p', name: 'OpenAI API', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k', models: ['m1', 'rateLimited'] }],
      get: id => (id === 'p' ? { id: 'p', name: 'OpenAI API', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k', models: ['m1', 'rateLimited'] } : null),
      resolveModelAsync: async ref => {
        const [, model] = ref.split('::');
        return { ok: true, provider: { id: 'p', name: 'OpenAI API' }, protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'k', model };
      }
    };

    const service = createExternalAgentService({
      dataDir: tmp.dir,
      providerStore,
      now: () => clock,
      cooldownMs: 60_000,
      completeTextFn: async ({ model }) => {
        callCounts[model] = (callCounts[model] || 0) + 1;
        if (model === 'rateLimited') {
          const err = new Error('HTTP 429: Too Many Requests');
          err.code = 'http-error';
          err.status = 429;
          throw err;
        }
        return `Answer from ${model}`;
      }
    });

    // Disabled by default, bypassable with ignoreDisabled: true
    assert.equal((await service.ask({ target: 'p::m1', prompt: 'Hi' })).code, 'disabled');

    const apiAsk = await service.ask({ target: 'p::m1', prompt: 'Hello', ignoreDisabled: true });
    assert.equal(apiAsk.ok, true);
    assert.equal(apiAsk.providerName, 'OpenAI API');
    assert.equal(apiAsk.model, 'm1');
    assert.equal(apiAsk.text, 'Answer from m1');

    // Legacy cli:: targets are rejected cleanly
    const cliRejected = await service.ask({ target: 'cli::codex', prompt: 'Hi', ignoreDisabled: true });
    assert.equal(cliRejected.ok, false);
    assert.equal(cliRejected.code, 'invalid-target');

    // Trigger 429 cooldown on p::rateLimited
    const rl1 = await service.ask({ target: 'p::rateLimited', prompt: 'Ping 1', ignoreDisabled: true });
    assert.equal(rl1.ok, false);
    assert.equal(callCounts.rateLimited, 1);

    clock += 10_000;
    const rl2 = await service.ask({ target: 'p::rateLimited', prompt: 'Ping 2', ignoreDisabled: true });
    assert.equal(rl2.ok, false);
    assert.equal(rl2.code, 'cooldown');
    assert.equal(callCounts.rateLimited, 1);

    clock += 55_000;
    const rl3 = await service.ask({ target: 'p::rateLimited', prompt: 'Ping 3', ignoreDisabled: true });
    assert.equal(rl3.ok, false);
    assert.equal(callCounts.rateLimited, 2);
  } finally {
    tmp.clean();
  }
});

test('listWorkers forwards the caller cancellation signal and workspace root to Codex discovery', async t => {
  const controller = new AbortController();
  let probeSignal;
  let probeWorkspaceRoot;
  let abortedDuringDiscovery = false;
  const { service, cwd } = makeWorkerFixture(t, {
    listCodexModelsFn: async ({ signal, workspaceRoot }) => {
      probeSignal = signal;
      probeWorkspaceRoot = workspaceRoot;
      await Promise.resolve();
      abortedDuringDiscovery = signal?.aborted;
      if (abortedDuringDiscovery) throw signal.reason;
      return { available: false };
    }
  });
  const pending = service.listWorkers({ signal: controller.signal, cwd });
  controller.abort('取消模型发现');
  await assert.rejects(pending, { code: 'ABORT_ERR', message: '取消模型发现' });
  assert.equal(probeSignal, controller.signal);
  assert.equal(probeWorkspaceRoot, cwd);
  assert.equal(abortedDuringDiscovery, true);
});

test('scripts/external-agent-mcp.mjs exposes exact 4 clean Direct-API/async tools and enforces disabled state over stdio JSON-RPC', { timeout: 120_000 }, async () => {
  const tmp = makeTempDir('agy-mcp-');
  try {
    writeFileSync(join(tmp.dir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: false,
      externalWorkerTarget: 'prov_1::gpt-5.4',
      externalPermission: 'read-only'
    }), 'utf8');

    const child = spawn(process.execPath, [resolve('scripts/external-agent-mcp.mjs')], {
      env: { ...process.env, PLUGIN_DATA: tmp.dir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    let buf = '';
    const waiters = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (Object.hasOwn(msg, 'id') && waiters.has(msg.id)) {
          const resFn = waiters.get(msg.id);
          waiters.delete(msg.id);
          resFn(msg);
        }
      }
    });

    const sendRpc = msg => new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error(`RPC timeout for ${msg.method}`)), process.platform === 'win32' ? 90_000 : 8_000);
      if (Object.hasOwn(msg, 'id')) {
        waiters.set(msg.id, reply => {
          clearTimeout(timer);
          resolvePromise(reply);
        });
      } else {
        clearTimeout(timer);
        resolvePromise(null);
      }
      child.stdin.write(JSON.stringify(msg) + '\n');
    });

    try {
      const initRes = await sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
      });
      assert.equal(initRes.result.serverInfo.name, 'agy-powertools_external');

      await sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.deepEqual((await sendRpc({ jsonrpc: '2.0', id: 2, method: 'ping' })).result, {});

      const listToolsRes = await sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      const toolNames = listToolsRes.result.tools.map(t => t.name);
      assert.deepEqual(toolNames, [
        'external_list_workers',
        'external_ask',
        'external_worker_run',
        'external_worker_status'
      ]);
      const listTool = listToolsRes.result.tools.find(t => t.name === 'external_list_workers');
      const askTool = listToolsRes.result.tools.find(t => t.name === 'external_ask');
      const runTool = listToolsRes.result.tools.find(t => t.name === 'external_worker_run');
      const statusTool = listToolsRes.result.tools.find(t => t.name === 'external_worker_status');
      assert.equal(Object.hasOwn(listTool.inputSchema.properties, 'forceCliDetect'), false);
      assert.ok(listTool.inputSchema.properties.forceCodexCatalog);
      assert.ok(askTool.inputSchema.properties.reasoningEffort);
      assert.ok(runTool.inputSchema.properties.reasoningEffort);
      assert.ok(runTool.inputSchema.properties.sessionId);
      assert.ok(runTool.inputSchema.properties.async);
      assert.deepEqual(runTool.inputSchema.properties.contextWindow.anyOf.map(option => option.type), ['integer', 'string']);
      const invalidBudget = await sendRpc({
        jsonrpc: '2.0', id: 90, method: 'tools/call',
        params: { name: 'external_worker_run', arguments: { prompt: 'Do not launch', async: true, contextWindow: '512k garbage' } }
      });
      assert.equal(invalidBudget.result.isError, true);
      assert.equal(JSON.parse(invalidBudget.result.content[0].text).code, 'INVALID_CONTEXT_WINDOW');
      assert.ok(statusTool.inputSchema.properties.sessionId);
      assert.ok(statusTool.inputSchema.properties.sessionIds);
      assert.ok(statusTool.inputSchema.properties.waitMs);
      assert.ok(statusTool.inputSchema.properties.waitFor);
      assert.ok(statusTool.inputSchema.properties.includeResult);

      // When disabled in Settings: list reports enabled=false, ask & worker_run return clean disabled notice
      const listCallDisabled = await sendRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'external_list_workers', arguments: {} }
      });
      assert.equal(listCallDisabled.result.isError, false);
      const disabledPayload = JSON.parse(listCallDisabled.result.content[0].text);
      assert.equal(disabledPayload.ok, true);
      assert.equal(disabledPayload.enabled, false);

      const askDisabled = await sendRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'external_ask', arguments: { prompt: 'hello' } }
      });
      assert.equal(askDisabled.result.isError, true);
      assert.equal(JSON.parse(askDisabled.result.content[0].text).code, 'disabled');

      // Enable in Settings -> list reports enabled=true dynamically
      writeFileSync(join(tmp.dir, 'settings.json'), JSON.stringify({
        enabled: true,
        externalSubagents: true,
        externalWorkerTarget: 'prov_1::gpt-5.4',
        externalPermission: 'workspace-write'
      }), 'utf8');

      const listCallEnabled = await sendRpc({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'external_list_workers', arguments: {} }
      });
      const enabledPayload = JSON.parse(listCallEnabled.result.content[0].text);
      assert.equal(enabledPayload.ok, true);
      assert.equal(enabledPayload.enabled, true);
      assert.equal(enabledPayload.settings.externalSubagents, true);
      assert.equal(enabledPayload.settings.externalWorkerTarget, 'prov_1::gpt-5.4');
      assert.equal(enabledPayload.settings.externalPermission, 'workspace-write');
      assert.ok(Array.isArray(enabledPayload.providers));
      assert.ok(enabledPayload.codex && typeof enabledPayload.codex === 'object');
      assert.ok(Array.isArray(enabledPayload.activeWorkers));
      assert.ok(Array.isArray(enabledPayload.recentWorkers));

      // external_worker_status overview and missing sessionId handling over JSON-RPC
      const statusOverview = await sendRpc({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'external_worker_status', arguments: {} }
      });
      assert.equal(statusOverview.result.isError, false);
      const overviewPayload = JSON.parse(statusOverview.result.content[0].text);
      assert.equal(overviewPayload.ok, true);
      assert.equal(overviewPayload.done, true);

      const statusMissing = await sendRpc({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'external_worker_status', arguments: { sessionId: 'ext_does_not_exist' } }
      });
      assert.equal(statusMissing.result.isError, true);
      assert.equal(JSON.parse(statusMissing.result.content[0].text).code, 'session-not-found');
    } finally {
      child.stdin.end();
      child.kill();
    }
  } finally {
    tmp.clean();
  }
});

test('async worker launch runs truly in parallel, supports batch waitFor any/all, async resume, timeout, abort, and cold disk result read', async () => {
  const tmp = makeTempDir('agy-ext-async-');
  const ws = makeTempDir('agy-ext-async-ws-');
  try {
    writeFileSync(join(tmp.dir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_fast::mock-model',
      externalPermission: 'workspace-write'
    }), 'utf8');

    const providerStore = {
      list: () => [{ id: 'prov_fast', name: 'FastMock', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', models: ['mock-model'] }],
      get: id => (id === 'prov_fast' ? { id: 'prov_fast', name: 'FastMock', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', models: ['mock-model'] } : null),
      resolveModel: ref => {
        const [pid, model] = ref.split('::');
        if (pid !== 'prov_fast') return { ok: false, code: 'provider-not-found', error: 'Not found' };
        return {
          ok: true,
          provider: { id: 'prov_fast', name: 'FastMock', protocol: 'openai' },
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          model
        };
      },
      resolveModelAsync: async ref => providerStore.resolveModel(ref)
    };

    const gates = new Map();
    const mkGate = key => {
      let resolveFn;
      const promise = new Promise(r => { resolveFn = r; });
      gates.set(key, { promise, resolve: resolveFn });
      return gates.get(key);
    };
    const g1 = mkGate('task-1');
    const g2 = mkGate('task-2');
    const g3 = mkGate('task-3');
    const gResume = mkGate('resume-1');

    let inFlight = 0;
    let peakConcurrency = 0;

    const completeAgentTurnFn = async ({ messages, signal }) => {
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content || '';
      const key = String(lastUser).trim();
      const gate = gates.get(key);
      try {
        if (gate) {
          await new Promise((resolveWait, rejectWait) => {
            if (signal?.aborted) {
              const e = new Error('Aborted');
              e.name = 'AbortError';
              rejectWait(e);
              return;
            }
            const onAbort = () => {
              const e = new Error('Aborted');
              e.name = 'AbortError';
              rejectWait(e);
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            gate.promise.then(() => {
              signal?.removeEventListener('abort', onAbort);
              resolveWait();
            });
          });
        }
        return {
          text: `done:${key}`,
          thinking: '',
          toolCalls: [],
          usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, totalTokens: 150 },
          durationMs: 25
        };
      } finally {
        inFlight -= 1;
      }
    };

    const svc = createExternalAgentService({
      dataDir: tmp.dir,
      providerStore,
      completeAgentTurnFn
    });

    // Launch 3 async workers sequentially — each returns immediately (<100ms) and executes concurrently
    const r1 = await svc.runWorker({ prompt: 'task-1', cwd: ws.dir, role: 'W1', async: true });
    const r2 = await svc.runWorker({ prompt: 'task-2', cwd: ws.dir, role: 'W2', async: true });
    const r3 = await svc.runWorker({ prompt: 'task-3', cwd: ws.dir, role: 'W3', async: true });

    for (const r of [r1, r2, r3]) {
      assert.equal(r.ok, true);
      assert.equal(r.async, true);
      assert.equal(r.status, 'running');
      assert.ok(r.sessionId);
      assert.ok(r.runId);
    }

    // Immediate non-blocking status check reports all 3 pending
    const instant = await svc.waitForWorkers({
      sessionIds: [r1.sessionId, r2.sessionId, r3.sessionId],
      waitMs: 0
    });
    assert.equal(instant.ok, true);
    assert.equal(instant.done, false);
    assert.equal(instant.timedOut, false);
    assert.equal(instant.pendingSessionIds.length, 3);
    assert.equal(peakConcurrency, 3, 'All 3 async workers should run truly concurrently');

    // Trying to resume a running async session is rejected with session-busy
    const busyRes = await svc.runWorker({ sessionId: r1.sessionId, prompt: 'too-soon', async: true });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.code, 'session-busy');

    // Short bounded wait expires cleanly with timedOut: true while still running
    const shortTimeout = await svc.waitForWorkers({
      sessionIds: [r1.sessionId, r2.sessionId],
      waitMs: 40,
      waitFor: 'any'
    });
    assert.equal(shortTimeout.ok, true);
    assert.equal(shortTimeout.done, false);
    assert.equal(shortTimeout.timedOut, true);

    // waitFor: 'any' wakes immediately as soon as worker 2 finishes
    const waitAnyPromise = svc.waitForWorkers({
      sessionIds: [r1.sessionId, r2.sessionId, r3.sessionId],
      waitMs: 5000,
      waitFor: 'any'
    });
    setTimeout(() => g2.resolve(), 25);
    const anyRes = await waitAnyPromise;
    assert.equal(anyRes.ok, true);
    assert.equal(anyRes.timedOut, false);
    assert.equal(anyRes.done, false);
    assert.deepEqual(anyRes.completedSessionIds, [r2.sessionId]);
    assert.equal(anyRes.pendingSessionIds.length, 2);
    const w2 = anyRes.workers.find(w => w.sessionId === r2.sessionId);
    assert.equal(w2.text, 'done:task-2');

    // Abort worker 3 while letting worker 1 complete; waitFor: 'all' collects both terminal states
    const waitAllPromise = svc.waitForWorkers({
      sessionIds: [r1.sessionId, r2.sessionId, r3.sessionId],
      waitMs: 5000,
      waitFor: 'all'
    });
    setTimeout(() => {
      g1.resolve();
      svc.abortWorker({ sessionId: r3.sessionId });
    }, 25);
    const allRes = await waitAllPromise;
    assert.equal(allRes.ok, true);
    assert.equal(allRes.done, true);
    assert.equal(allRes.timedOut, false);
    assert.deepEqual(allRes.completedSessionIds.sort(), [r1.sessionId, r2.sessionId].sort());
    assert.deepEqual(allRes.failedSessionIds, [r3.sessionId]);
    assert.equal(allRes.workers.find(w => w.sessionId === r1.sessionId).text, 'done:task-1');
    assert.equal(allRes.workers.find(w => w.sessionId === r3.sessionId).status, 'aborted');

    // Async follow-up resume on completed session r1
    const resumed = await svc.runWorker({
      sessionId: r1.sessionId,
      prompt: 'resume-1',
      async: true
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.async, true);
    assert.equal(resumed.sessionId, r1.sessionId);
    setTimeout(() => gResume.resolve(), 20);
    const resumedDone = await svc.waitForWorkers({
      sessionId: r1.sessionId,
      waitMs: 5000
    });
    assert.equal(resumedDone.ok, true);
    assert.equal(resumedDone.done, true);
    assert.equal(resumedDone.worker.text, 'done:resume-1');

    // Fresh service instance (cold in-memory cache) reads full persisted result text from disk
    const coldSvc = createExternalAgentService({ dataDir: tmp.dir, providerStore });
    const coldCheck = await coldSvc.waitForWorkers({ sessionId: r1.sessionId, includeResult: true });
    assert.equal(coldCheck.ok, true);
    assert.equal(coldCheck.done, true);
    assert.equal(coldCheck.worker.status, 'completed');
    assert.equal(coldCheck.worker.text, 'done:resume-1');
  } finally {
    tmp.clean();
    ws.clean();
  }
});


test('Native Codex target routing, case-sensitive slugs, continueWorker auto-routing, and contextWindow/speedTps telemetry', async () => {
  assert.equal(estimateModelContextWindow('gemini-2.5-pro'), 1_000_000);
  assert.equal(estimateModelContextWindow('gpt-4.1'), 1_000_000);
  assert.equal(estimateModelContextWindow('cpa/gpt-6.2-astra'), 1_000_000);
  assert.equal(estimateModelContextWindow('gpt-4o'), 128_000);
  assert.equal(estimateModelContextWindow('claude-sonnet-4'), 200_000);
  assert.equal(estimateModelContextWindow('glm-5-plus'), 200_000);
  assert.equal(estimateModelContextWindow('deepseek-chat'), 128_000);
  assert.equal(estimateModelContextWindow('custom-unknown'), 200_000);

  const snap = computeTelemetrySnapshot({
    lastInputTokens: 60_200,
    lastCachedTokens: 30_100,
    model: 'cpa/gpt-6.2-astra',
    outputTokens: 279,
    generationDurationMs: 2000
  });
  assert.deepEqual(snap, {
    contextWindow: {
      usedTokens: 60200,
      maxTokens: 1000000,
      usedPercent: 6,
      cachedTokens: 30100,
      newInputTokens: 30100,
      cacheHitPercent: 50,
      maxSource: 'estimate',
      limitKind: 'total',
      usageSource: 'measured'
    },
    speedTps: 139.5
  });

  // Exact case-sensitive Codex target parsing
  assert.deepEqual(parseExternalTarget('codex::default'), {
    kind: 'codex',
    providerId: 'codex',
    model: '',
    isDefault: true,
    raw: 'codex::default',
    canonical: 'codex::default'
  });
  const slugParsed = parseExternalTarget('codex::cpa/GPT-6.2-Astra');
  assert.equal(slugParsed.kind, 'codex');
  assert.equal(slugParsed.model, 'cpa/GPT-6.2-Astra');
  assert.equal(slugParsed.canonical, 'codex::cpa/GPT-6.2-Astra');

  const tmp = makeTempDir('agy-codex-service-');
  try {
    const dataDir = join(tmp.dir, 'data');
    const ws = join(tmp.dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'codex::default',
      externalPermission: 'workspace-write',
      externalCodexEffort: 'xhigh'
    }), 'utf8');

    const codexCalls = [];
    let listForceSeen = null;
    const service = createExternalAgentService({
      dataDir,
      providerStore: { list: () => [], get: () => null },
      listCodexModelsFn: async ({ force }) => {
        listForceSeen = force;
        return {
          available: true,
          path: 'C:\\Codex\\codex.exe',
          version: '0.171.0',
          source: 'codex-desktop',
          fromPath: false,
          hasCodexHome: true,
          defaultModel: 'cpa/GPT-6.2-Astra',
          defaultEffort: 'xhigh',
          defaultContextWindow: 500000,
          models: [
            {
              model: 'cpa/gpt-6.2-astra',
              displayName: 'Astra',
              description: 'Exact case slug',
              isDefault: false,
              defaultReasoningEffort: 'high',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Fast' },
                { reasoningEffort: 'ultra', description: 'Ultra' }
              ],
              contextWindow: 500000
            }
          ]
        };
      },
      runCodexExecFn: async callOpts => {
        codexCalls.push(callOpts);
        const isResume = Boolean(callOpts.sessionId);
        const tid = callOpts.sessionId || 'thr_codex_9876';
        callOpts.onStepUpdate?.({
          eventType: 'item.completed',
          threadId: tid,
          resumeCommand: `"C:\\Codex\\codex.exe" resume ${tid}`,
          phase: 'tool',
          steps: [{
            index: 1,
            thinking: 'Checking files',
            text: '',
            toolCalls: [{ id: 'p1', name: 'apply_patch', path: 'index.mjs', added: 4, removed: 1, ok: true, summary: 'index.mjs (+4 -1)', output: '' }]
          }],
          finalText: '',
          usage: { inputTokens: isResume ? 150000 : 116500, cachedInputTokens: 50000, outputTokens: 279, totalTokens: isResume ? 150279 : 116779 },
          lastInputTokens: isResume ? 150000 : 116500,
          lastCachedTokens: 50000,
          contextWindow: 500000,
          speedTps: 139.5,
          touchedFiles: [{ path: isResume ? 'extra.mjs' : 'index.mjs', added: isResume ? 2 : 4, removed: isResume ? 0 : 1 }],
          totalAdded: isResume ? 2 : 4,
          totalRemoved: isResume ? 0 : 1,
          durationMs: 2000
        });
        return {
          ok: true,
          threadId: tid,
          resumeCommand: `"C:\\Codex\\codex.exe" resume ${tid}`,
          text: isResume ? 'Codex resumed ok.' : 'Codex run ok.',
          steps: [{
            index: 1,
            thinking: 'Checking files',
            text: isResume ? 'Codex resumed ok.' : 'Codex run ok.',
            toolCalls: [{ id: 'p1', name: 'apply_patch', path: isResume ? 'extra.mjs' : 'index.mjs', added: isResume ? 2 : 4, removed: isResume ? 0 : 1, ok: true, summary: 'patched', output: '' }]
          }],
          usage: { inputTokens: isResume ? 150000 : 116500, cachedInputTokens: 50000, outputTokens: 279, totalTokens: isResume ? 150279 : 116779 },
          lastInputTokens: isResume ? 150000 : 116500,
          lastCachedTokens: 50000,
          contextWindow: 500000,
          speedTps: 139.5,
          touchedFiles: [{ path: isResume ? 'extra.mjs' : 'index.mjs', added: isResume ? 2 : 4, removed: isResume ? 0 : 1 }],
          totalAdded: isResume ? 2 : 4,
          totalRemoved: isResume ? 0 : 1,
          durationMs: 2000
        };
      }
    });

    const listed = await service.listWorkers({ forceCodexCatalog: true });
    assert.equal(listed.ok, true);
    assert.equal(listForceSeen, true);
    assert.equal(listed.codex.available, true);
    assert.equal(listed.codex.defaultModel, 'cpa/GPT-6.2-Astra');
    assert.equal(listed.configured.backend, 'codex');
    assert.equal(listed.configured.model, 'cpa/GPT-6.2-Astra');

    // 1. codex::default omits -m (model === '') and resolves displayModel from defaultModel
    const defRun = await service.runWorker({
      prompt: 'Audit workspace',
      cwd: ws,
      permission: 'workspace-exec'
    });
    assert.equal(defRun.ok, true);
    assert.equal(defRun.backend, 'codex');
    assert.equal(defRun.codexSource, 'codex-desktop');
    assert.equal(defRun.model, 'cpa/GPT-6.2-Astra');
    assert.equal(defRun.reasoningEffort, 'xhigh');
    assert.equal(defRun.permission, 'workspace-write');
    assert.equal(defRun.permissionClamped, true);
    assert.equal(defRun.resumeCommand, '"C:\\Codex\\codex.exe" resume thr_codex_9876');
    assert.equal(defRun.contextWindow.usedPercent, 23.3);
    assert.equal(defRun.contextWindow.maxTokens, 500000);
    assert.equal(defRun.speedTps, 139.5);
    assert.equal(codexCalls[0].model, '');
    assert.equal(codexCalls[0].reasoningEffort, 'xhigh');
    assert.equal(codexCalls[0].sessionId, '');

    // Verify live-status.json and persisted session both contain Codex metadata + telemetry
    const liveStatus = service.getWorkerStatus({ sessionId: defRun.sessionId });
    assert.equal(liveStatus.worker.backend, 'codex');
    assert.equal(liveStatus.worker.codexSource, 'codex-desktop');
    assert.equal(liveStatus.worker.contextWindow.usedPercent, 23.3);
    assert.equal(liveStatus.worker.speedTps, 139.5);
    assert.equal(liveStatus.worker.resumeCommand, '"C:\\Codex\\codex.exe" resume thr_codex_9876');

    const detail1 = service.getSessionDetail({ sessionId: defRun.sessionId });
    assert.equal(detail1.session.backend, 'codex');
    assert.equal(detail1.session.codexThreadId, 'thr_codex_9876');
    assert.equal(detail1.session.contextWindow.usedPercent, 23.3);
    assert.equal(detail1.session.speedTps, 139.5);

    // 2. continueWorker auto-routes to runCodexExec with persisted codexThreadId
    const cont = await service.continueWorker({
      sessionId: defRun.sessionId,
      prompt: 'Now add extra.mjs'
    });
    assert.equal(cont.ok, true);
    assert.equal(cont.backend, 'codex');
    assert.equal(cont.text, 'Codex resumed ok.');
    assert.equal(codexCalls[1].sessionId, 'thr_codex_9876');
    assert.equal(cont.contextWindow.usedTokens, 150000);
    assert.equal(cont.contextWindow.usedPercent, 30);
    assert.deepEqual(cont.touchedFiles, [
      { path: 'index.mjs', added: 4, removed: 1 },
      { path: 'extra.mjs', added: 2, removed: 0 }
    ]);

    // 3. Explicit exact-case Codex model slug + explicit reasoningEffort override
    const slugRun = await service.runWorker({
      target: 'codex::cpa/gpt-6.2-astra',
      prompt: 'Check slug casing',
      cwd: ws,
      reasoningEffort: 'ultra'
    });
    assert.equal(slugRun.ok, true);
    assert.equal(slugRun.model, 'cpa/gpt-6.2-astra');
    assert.equal(codexCalls[2].model, 'cpa/gpt-6.2-astra');
    assert.equal(codexCalls[2].reasoningEffort, 'ultra');

    // 4. ask() also supports Native Codex targets in read-only mode
    const askCodex = await service.ask({
      target: 'codex::cpa/gpt-6.2-astra',
      prompt: 'Explain this architecture',
      reasoningEffort: 'max'
    });
    assert.equal(askCodex.ok, true);
    assert.equal(askCodex.backend, 'codex');
    assert.equal(askCodex.model, 'cpa/gpt-6.2-astra');
    assert.equal(askCodex.reasoningEffort, 'max');
    assert.equal(codexCalls[3].permission, 'read-only');
    assert.equal(codexCalls[3].model, 'cpa/gpt-6.2-astra');
    assert.equal(codexCalls[3].reasoningEffort, 'max');
  } finally {
    tmp.clean();
  }
});

test('Direct-API ask, runWorker, and continueWorker enable provider web search by default, support overrides, and persist serverToolCalls into v2 session steps', async () => {
  const tmp = makeTempDir('agy-websearch-worker-');
  try {
    const dataDir = join(tmp.dir, 'data');
    const ws = join(tmp.dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'notes.txt'), 'local workspace note\n', 'utf8');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_ws::gpt-4.1',
      externalPermission: 'read-only'
    }), 'utf8');

    const providerStore = {
      list: () => [{ id: 'prov_ws', name: 'Responses API', protocol: 'openai-responses', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-ws', models: ['gpt-4.1'] }],
      get: id => (id === 'prov_ws' ? { id: 'prov_ws', name: 'Responses API', protocol: 'openai-responses', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-ws', models: ['gpt-4.1'] } : null),
      resolveModel: ref => {
        const [pid, model] = ref.split('::');
        if (pid !== 'prov_ws') return { ok: false, code: 'provider-not-found', error: 'Not found' };
        return {
          ok: true,
          provider: { id: 'prov_ws', name: 'Responses API', protocol: 'openai-responses' },
          protocol: 'openai-responses',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-ws',
          model
        };
      },
      resolveModelAsync: async ref => providerStore.resolveModel(ref)
    };

    const recordedCalls = [];
    let callSeq = 0;

    const service = createExternalAgentService({
      dataDir,
      providerStore,
      completeAgentTurnFn: async callOpts => {
        callSeq += 1;
        recordedCalls.push({
          enableProviderWebSearch: callOpts.enableProviderWebSearch,
          systemPrompt: callOpts.systemPrompt,
          toolCount: callOpts.tools.length,
          messages: structuredClone(callOpts.messages)
        });

        // 1. ask() with default web search
        if (callSeq === 1) {
          return {
            ok: true,
            text: 'Latest release is v2.0.',
            thinking: '',
            toolCalls: [],
            serverToolCalls: [{
              id: 'ws_ask_1',
              name: 'web_search',
              args: { query: 'latest release version' },
              ok: true,
              summary: 'latest release version',
              output: 'Release Notes - https://example.com/releases'
            }],
            usage: { inputTokens: 120, outputTokens: 25, cachedInputTokens: 0 }
          };
        }

        // 2. ask() with explicit enableProviderWebSearch: false
        if (callSeq === 2) {
          return {
            ok: true,
            text: 'Offline reply.',
            thinking: '',
            toolCalls: [],
            serverToolCalls: [],
            usage: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 0 }
          };
        }

        // 3. runWorker() Step 1: BOTH serverToolCalls (web_search) AND client workspace toolCall (read_file)
        if (callSeq === 3) {
          return {
            ok: true,
            thinking: 'Search external docs and inspect local notes.txt.',
            text: 'Checking docs and notes.',
            toolCalls: [{ id: 'tc_local_1', name: 'read_file', arguments: { path: 'notes.txt' } }],
            serverToolCalls: [{
              id: 'ws_step_1',
              name: 'web_search',
              args: { query: 'example spec' },
              ok: true,
              summary: 'example spec',
              output: 'Spec - https://docs.example.com/spec'
            }],
            usage: { inputTokens: 300, outputTokens: 40, cachedInputTokens: 0 }
          };
        }

        // 4. runWorker() Step 2: ONLY serverToolCalls (web_search) and final text (no client toolCalls)
        if (callSeq === 4) {
          return {
            ok: true,
            thinking: 'Verify one more detail online before answering.',
            text: 'Combined local notes with online spec.',
            toolCalls: [],
            serverToolCalls: [{
              id: 'ws_step_2',
              name: 'web_search',
              args: { query: 'example spec changelog' },
              ok: true,
              summary: 'example spec changelog',
              output: 'Changelog - https://docs.example.com/changelog'
            }],
            usage: { inputTokens: 420, outputTokens: 60, cachedInputTokens: 100 }
          };
        }

        // 5. continueWorker() with explicit enableProviderWebSearch: false
        return {
          ok: true,
          thinking: '',
          text: 'Continued without web search.',
          toolCalls: [],
          serverToolCalls: [],
          usage: { inputTokens: 500, outputTokens: 20, cachedInputTokens: 200 }
        };
      }
    });

    // 1. ask() enables provider web search by default and returns normalized serverToolCalls
    const askRes = await service.ask({ prompt: 'What is the latest release?' });
    assert.equal(askRes.ok, true);
    assert.equal(askRes.text, 'Latest release is v2.0.');
    assert.equal(recordedCalls[0].enableProviderWebSearch, true);
    assert.equal(recordedCalls[0].toolCount, 0);
    assert.deepEqual(askRes.serverToolCalls, [{
      id: 'ws_ask_1',
      name: 'web_search',
      args: { query: 'latest release version' },
      ok: true,
      summary: 'latest release version',
      output: 'Release Notes - https://example.com/releases',
      path: '',
      added: 0,
      removed: 0,
      durationMs: 0
    }]);

    // 2. ask() allows overriding enableProviderWebSearch: false
    const askOff = await service.ask({ prompt: 'No search', enableProviderWebSearch: false });
    assert.equal(askOff.ok, true);
    assert.equal(recordedCalls[1].enableProviderWebSearch, false);

    // 3. runWorker() passes enableProviderWebSearch: true, updates system prompt, persists serverToolCalls in both mixed and final steps
    const runRes = await service.runWorker({
      prompt: 'Compare notes.txt against online spec',
      cwd: ws
    });
    assert.equal(runRes.ok, true);
    assert.equal(recordedCalls[2].enableProviderWebSearch, true);
    assert.match(recordedCalls[2].systemPrompt, /web search/i);
    assert.match(recordedCalls[2].systemPrompt, /fabricat/i);

    // Verify step 2 did NOT send ws_step_1 as a client tool_call in messages[]
    const assistantHistoryMsg = recordedCalls[3].messages.find(m => m.role === 'assistant');
    assert.deepEqual(assistantHistoryMsg.toolCalls.map(c => c.name), ['read_file']);

    // Verify persisted v2 session timeline includes normalized serverToolCalls alongside local toolCalls
    const detail = service.getSessionDetail({ sessionId: runRes.sessionId });
    assert.equal(detail.ok, true);
    assert.equal(detail.session.turns.length, 1);
    assert.equal(detail.session.turns[0].steps.length, 2);

    const step1Calls = detail.session.turns[0].steps[0].toolCalls;
    assert.equal(step1Calls.length, 2);
    assert.deepEqual(step1Calls[0], {
      id: 'ws_step_1',
      name: 'web_search',
      args: { query: 'example spec' },
      ok: true,
      summary: 'example spec',
      output: 'Spec - https://docs.example.com/spec',
      path: '',
      added: 0,
      removed: 0,
      durationMs: 0
    });
    assert.equal(step1Calls[1].name, 'read_file');
    assert.equal(step1Calls[1].ok, true);

    const step2Calls = detail.session.turns[0].steps[1].toolCalls;
    assert.deepEqual(step2Calls, [{
      id: 'ws_step_2',
      name: 'web_search',
      args: { query: 'example spec changelog' },
      ok: true,
      summary: 'example spec changelog',
      output: 'Changelog - https://docs.example.com/changelog',
      path: '',
      added: 0,
      removed: 0,
      durationMs: 0
    }]);

    // 4. continueWorker() forwards enableProviderWebSearch override cleanly
    const contRes = await service.continueWorker({
      sessionId: runRes.sessionId,
      prompt: 'Follow up offline',
      enableProviderWebSearch: false
    });
    assert.equal(contRes.ok, true);
    assert.equal(recordedCalls[4].enableProviderWebSearch, false);

    // 5. Real end-to-end ask() via default aiProvider.completeAgentTurn + custom fetcher sends web_search_preview
    let wirePayload = null;
    const wiredService = createExternalAgentService({
      dataDir,
      providerStore,
      fetcher: async (_url, init) => {
        wirePayload = JSON.parse(init.body);
        const body = JSON.stringify({
          id: 'resp_live_1',
          status: 'completed',
          output: [
            { id: 'ws_live_1', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'live query' } },
            {
              type: 'message',
              content: [{
                type: 'output_text',
                text: 'Live web answer.',
                annotations: [{ type: 'url_citation', url: 'https://example.com/live', title: 'Live Source' }]
              }]
            }
          ],
          usage: { input_tokens: 80, output_tokens: 15 }
        });
        return new Response(body, { headers: { 'content-type': 'application/json' } });
      }
    });
    const wiredAsk = await wiredService.ask({ prompt: 'Search live' });
    assert.equal(wiredAsk.ok, true, wiredAsk.error);
    assert.equal(wiredAsk.text, 'Live web answer.');
    assert.deepEqual(wirePayload.tools, [{ type: 'web_search_preview' }]);
    assert.equal(wiredAsk.serverToolCalls.length, 1);
    assert.equal(wiredAsk.serverToolCalls[0].name, 'web_search');
    assert.equal(wiredAsk.serverToolCalls[0].summary, 'live query');
    assert.equal(wiredAsk.serverToolCalls[0].output, 'Live Source - https://example.com/live');
  } finally {
    tmp.clean();
  }
});

test('Direct-API worker passes full remaining timeout with idleTimeoutMs, retries transient 502/TIMEOUT errors, and repairs dangling toolCalls on abort', async () => {
  const tmp = makeTempDir('agy-stream-retry-');
  try {
    const dataDir = join(tmp.dir, 'data');
    const workspaceDir = join(tmp.dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const store = {
      list: () => [{ id: 'prov_stream', name: 'StreamRelay', protocol: 'openai-responses', baseUrl: 'https://relay.example/v1', apiKey: 'sk-relay', models: ['gpt-6.2-sol'] }],
      get: id => (id === 'prov_stream' ? { id: 'prov_stream', name: 'StreamRelay', protocol: 'openai-responses', baseUrl: 'https://relay.example/v1', apiKey: 'sk-relay', models: ['gpt-6.2-sol'] } : null),
      resolveModel: ref => {
        const [pid, model] = ref.split('::');
        if (pid !== 'prov_stream') return { ok: false, code: 'provider-not-found', error: 'Not found' };
        return {
          ok: true,
          provider: { id: 'prov_stream', name: 'StreamRelay', protocol: 'openai-responses' },
          protocol: 'openai-responses',
          baseUrl: 'https://relay.example/v1',
          apiKey: 'sk-relay',
          model
        };
      },
      resolveModelAsync: async ref => store.resolveModel(ref)
    };
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      enabled: true,
      externalSubagents: true,
      externalWorkerTarget: 'prov_stream::gpt-6.2-sol',
      externalPermission: 'workspace-exec'
    }), 'utf8');

    // 1. No 120s hard cap on per-turn timeoutMs + automatic transient retry (502 -> TIMEOUT -> success)
    const seenRequests = [];
    let attemptCount = 0;
    const service = createExternalAgentService({
      dataDir,
      providerStore: store,
      completeAgentTurnFn: async req => {
        seenRequests.push({ timeoutMs: req.timeoutMs, firstByteTimeoutMs: req.firstByteTimeoutMs, idleTimeoutMs: req.idleTimeoutMs, stream: req.stream });
        attemptCount += 1;
        if (attemptCount === 1) {
          return { ok: false, code: 'http-error', status: 502, error: 'HTTP 502: Bad Gateway' };
        }
        if (attemptCount === 2) {
          return { ok: false, code: 'TIMEOUT', error: 'Request timed out after 120000ms of inactivity' };
        }
        req.onThinkingDelta?.('Analyzing ', 'Analyzing ');
        req.onDelta?.('Recovered ', 'Recovered ');
        return {
          ok: true,
          thinking: 'Analyzing carefully',
          text: 'Recovered cleanly after transient errors.',
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 50 }
        };
      }
    });

    const res = await service.runWorker({
      prompt: 'Write large module',
      cwd: workspaceDir,
      timeoutMs: 480_000
    });
    assert.equal(res.ok, true);
    assert.equal(attemptCount, 3);
    assert.equal(res.text, 'Recovered cleanly after transient errors.');
    assert.ok(seenRequests[0].timeoutMs > 400_000, `Expected full remaining timeout (>400s), got ${seenRequests[0].timeoutMs}`);
    assert.equal(seenRequests[0].firstByteTimeoutMs, 300_000);
    assert.equal(seenRequests[0].idleTimeoutMs, 180_000);
    assert.equal(seenRequests[0].stream, true);

    // 2. Non-retryable 400 fails immediately on first attempt without wasting retries
    let badReqAttempts = 0;
    const badService = createExternalAgentService({
      dataDir,
      providerStore: store,
      completeAgentTurnFn: async () => {
        badReqAttempts += 1;
        return { ok: false, code: 'http-error', status: 400, error: 'HTTP 400: invalid schema' };
      }
    });
    const badRes = await badService.runWorker({ prompt: 'Trigger 400', cwd: workspaceDir, timeoutMs: 300_000 });
    assert.equal(badRes.ok, false);
    assert.equal(badReqAttempts, 1);

    // 3. Aborting mid-tool leaves no dangling assistant.toolCalls in persisted messages
    const abortCtrl = new AbortController();
    let abortCall = 0;
    const abortService = createExternalAgentService({
      dataDir,
      providerStore: store,
      completeAgentTurnFn: async () => {
        abortCall += 1;
        if (abortCall === 1) {
          setTimeout(() => abortCtrl.abort(new Error('Stop now')), 5);
          return {
            ok: true,
            text: '',
            toolCalls: [{ id: 'tc_abort_1', name: 'run_command', arguments: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'] } }]
          };
        }
        return { ok: true, text: 'Resumed safely without 400.' };
      }
    });
    const aborted = await abortService.runWorker({
      prompt: 'Run slow command',
      cwd: workspaceDir,
      permission: 'workspace-exec',
      signal: abortCtrl.signal
    });
    assert.equal(aborted.ok, false);
    const diskRec = JSON.parse(readFileSync(join(dataDir, 'external-workers', 'sessions', `${aborted.sessionId}.json`), 'utf8'));
    const hasDangling = diskRec.messages.some((m, idx) =>
      m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0
      && diskRec.messages[idx + 1]?.role !== 'tool'
    );
    assert.equal(hasDangling, false, 'Aborted session must not retain dangling assistant.toolCalls');
  } finally {
    tmp.clean();
  }
});

test('last tool is visible with a stable ID and user cancellation cannot complete a maxSteps: 1 run', async t => {
  const id = 'slow-command';
  const { cwd, service, readSession } = makeWorkerFixture(t, {
    permission: 'workspace-exec',
    completeAgentTurnFn: async () => ({
      text: 'Command started',
      toolCalls: [{ id, name: 'run_command', arguments: {
        command: process.execPath,
        args: ['-e', "require('node:fs').writeFileSync('started.flag', 'ready'); setTimeout(() => {}, 5000)"]
      } }]
    })
  });
  const launched = await service.startWorker({ prompt: 'Run a slow command', cwd, maxSteps: 1 });
  const marker = join(cwd, 'started.flag');
  // When run alone on Windows, this test can pay for the cold Job host compile.
  const stopWaitingAt = Date.now() + (process.platform === 'win32' ? 15_000 : 4_000);
  while (!existsSync(marker) && Date.now() < stopWaitingAt) await sleep(20);
  try {
    assert.ok(existsSync(marker), 'The child must actually be running when canceled');
    const live = readSession(launched.sessionId);
    assert.equal(live.status, 'running');
    assert.equal(live.phase, 'tool');
    const [record] = live.turns[0].steps[0].toolCalls;
    assert.deepEqual([record.id, record.status, record.ok, record.output], [id, 'running', null, '']);
  } finally {
    service.abortWorker({ sessionId: launched.runId });
    const result = await service.waitForWorkers({ sessionId: launched.runId, waitMs: 5_000 });
    assert.equal(result.worker.status, 'aborted');
    assert.equal(result.worker.code, 'ABORT_ERR');
  }
  const disk = readSession(launched.sessionId);
  assert.equal(disk.status, 'aborted');
  assert.equal(disk.turns[0].status, 'aborted');
  assert.deepEqual(disk.turns[0].steps[0].toolCalls.map(call => [call.id, call.status, call.ok]), [[id, 'failed', false]]);
  assert.equal(disk.messages.at(-1).toolCallId, id);
});

test('last tool cannot complete a maxSteps: 1 run after the total deadline', async t => {
  let modelCalls = 0;
  const { cwd, service, readSession } = makeWorkerFixture(t, {
    permission: 'workspace-exec',
    completeAgentTurnFn: async () => {
      modelCalls++;
      return { toolCalls: [{ id: 'timed-tool', name: 'run_command', arguments: {
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 5000)'], timeoutMs: 10_000
      } }] };
    }
  });
  const phases = [];
  const result = await service.runWorker({
    prompt: 'Run beyond the total deadline', cwd, maxSteps: 1, timeoutMs: 400,
    onProgress: event => phases.push(event.phase)
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'timeout');
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(modelCalls, 1);
  assert.ok(phases.includes('tool'));
  assert.ok(!phases.includes('completed'));
  const disk = readSession(result.sessionId);
  assert.equal(disk.status, 'timeout');
  assert.equal(disk.turns[0].status, 'timeout');
  assert.equal(disk.turns[0].steps[0].toolCalls[0].id, 'timed-tool');
  assert.equal(disk.turns[0].steps[0].toolCalls[0].status, 'failed');
});

test('atomicWriteFile stops before rename and removes its temporary file, including on a Windows retry', t => {
  const { dir, clean } = makeTempDir();
  t.after(clean);
  const file = join(dir, 'target.txt');
  writeFileSync(file, 'original');
  const timeout = Object.assign(new Error('Deadline expired before rename'), { code: 'TIMEOUT' });
  assert.throws(() => atomicWriteFile(file, 'replacement', {
    beforeCommit() {
      const pending = readdirSync(dir).filter(name => name.endsWith('.tmp'));
      assert.equal(pending.length, 1);
      assert.equal(readFileSync(join(dir, pending[0]), 'utf8'), 'replacement');
      throw timeout;
    }
  }), err => err === timeout);
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(readdirSync(dir), ['target.txt']);

  if (process.platform === 'win32') {
    const blocker = join(dir, 'existing-directory');
    mkdirSync(blocker);
    const original = join(blocker, 'keep.txt');
    writeFileSync(original, 'keep');
    let attempts = 0;
    assert.throws(() => atomicWriteFile(blocker, 'replacement', {
      beforeCommit() {
        // 文件不能替换非空目录，Windows 的首次 rename 会触发重试。
        if (++attempts === 2) throw timeout;
      }
    }), err => err === timeout);
    assert.equal(attempts, 2);
    assert.equal(readFileSync(original, 'utf8'), 'keep');
    assert.ok(readdirSync(dir).every(name => !name.endsWith('.tmp')));
  }
});

test('Direct workspace writes recheck the original absolute worker deadline at commit', async t => {
  for (const [name, args] of [
    ['write_file', { path: 'target.txt', content: 'replacement' }],
    ['edit_file', { path: 'target.txt', target: 'original', replacement: 'replacement' }]
  ]) {
    await t.test(name, async sub => {
      const base = 10_000;
      const timeoutMs = 5_000;
      let toolPhase = false;
      let clockReads = 0;
      let sawTemp = false;
      const { cwd, service, readSession } = makeWorkerFixture(sub, {
        permission: 'workspace-write',
        now: () => {
          if (!toolPhase) return base;
          if (readdirSync(cwd).some(file => file.endsWith('.tmp'))) sawTemp = true;
          // 若工具再用 now 加上剩余时长重算，提交期限会被多延长 100ms。
          return sawTemp ? base + timeoutMs : base + (++clockReads <= 2 ? 0 : 100);
        },
        completeAgentTurnFn: async () => ({ toolCalls: [{ id: 'write-at-deadline', name, arguments: args }] })
      });
      const path = join(cwd, args.path);
      writeFileSync(path, 'original');
      const result = await service.runWorker({
        prompt: 'Write only before the deadline', cwd, timeoutMs, maxSteps: 1,
        onProgress: event => {
          if (event.phase === 'tool' && event.detail.includes(`: ${name}:`)) toolPhase = true;
        }
      });
      assert.equal(result.code, 'TIMEOUT');
      assert.equal(sawTemp, true, 'The deadline must be reached after staging the file');
      assert.equal(readFileSync(path, 'utf8'), 'original');
      assert.deepEqual(readdirSync(cwd), [args.path]);
      assert.deepEqual(readSession(result.sessionId).touchedFiles, []);
    });
  }
});

function isTestProcessRunning(pid) {
  try { process.kill(pid, 0); } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
  if (process.platform === 'win32') return true;
  // Linux 容器的 PID 1 不一定及时回收孤儿进程，僵尸进程已无法执行或持有管道。
  const status = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000 });
  if (status.error) throw status.error;
  return status.status === 0 && !status.stdout.trim().startsWith('Z');
}

test('MCP external_list_workers cancellation stops a cold Codex probe and its pipe-holding child', { timeout: process.platform === 'win32' ? 30_000 : 12_000 }, async () => {
  const { dir, clean } = makeTempDir('agy-mcp-cold-');
  const windows = process.platform === 'win32';
  const preload = join(dir, 'probe.cjs');
  const readPid = name => {
    const path = join(dir, name);
    return existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;
  };
  let child, closed, replies;
  try {
    // Node 响应 --version，预加载脚本模拟 app-server，探测仍经过真实的进程托管。
    if (windows) copyFileSync(process.execPath, join(dir, 'codex.exe'));
    else writeFileSync(join(dir, 'codex'), '#!/bin/sh\nexec "$AGY_TEST_NODE" "$@"\n', { mode: 0o755 });
    writeFileSync(preload, `
      const { basename, join } = require('node:path');
      if (basename(process.argv[1] || '') === 'app-server') {
        require('node:fs').writeFileSync(join(__dirname, 'launcher.pid'), String(process.pid));
        require('node:child_process').spawn(process.env.AGY_TEST_NODE, [join(__dirname, 'leaf.cjs')], {
          stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true
        }).unref();
        process.exit(0);
      }
    `);
    writeFileSync(join(dir, 'leaf.cjs'), `
      process.on('SIGTERM', () => {});
      require('node:fs').writeFileSync(require('node:path').join(__dirname, 'leaf.pid'), String(process.pid));
      setTimeout(() => {}, 15_000);
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    child = spawn(process.execPath, [resolve('scripts/external-agent-mcp.mjs')], {
      env: {
        ...env,
        PATH: [dir, ...(windows ? [] : ['/usr/bin', '/bin'])].join(delimiter),
        PLUGIN_DATA: dir,
        CODEX_HOME: dir,
        AGY_TEST_NODE: process.execPath,
        NODE_OPTIONS: '--require "' + preload.replaceAll('\\', '/') + '"'
      },
      stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true
    });
    closed = once(child, 'close');
    void closed.catch(() => {});
    replies = createInterface({ input: child.stdout });
    const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    send({ id: 1, method: 'tools/call', params: { name: 'external_list_workers', arguments: { forceCodexCatalog: true } } });

    const stopWaitingAt = Date.now() + (windows ? 24_000 : 6_000);
    let leafPid = 0;
    while (Date.now() < stopWaitingAt) {
      const launcherPid = readPid('launcher.pid');
      if (launcherPid && !isTestProcessRunning(launcherPid) && (leafPid = readPid('leaf.pid'))) break;
      await sleep(15);
    }
    assert.ok(leafPid && isTestProcessRunning(leafPid), '启动器退出后叶进程必须仍持有探测管道');
    const reply = once(replies, 'line', { signal: AbortSignal.timeout(2_000) });
    const reason = '取消 MCP 模型发现';
    send({ method: 'notifications/cancelled', params: { requestId: 1, reason } });
    const [line] = await reply;
    const response = JSON.parse(line);
    assert.equal(response.id, 1);
    assert.equal(response.result.isError, true);
    assert.deepEqual(JSON.parse(response.result.content[0].text), { ok: false, code: 'ABORT_ERR', error: reason });
    assert.equal(isTestProcessRunning(leafPid), false, '返回取消结果前应终止叶进程');
  } finally {
    replies?.close();
    child?.stdin.end();
    child?.kill();
    try { await closed; } finally {
      for (const name of ['launcher.pid', 'leaf.pid']) {
        const pid = readPid(name);
        if (pid && isTestProcessRunning(pid)) process.kill(pid, 'SIGKILL');
      }
      clean();
    }
  }
});

test('run_command times out and kills the pipe-holding leaf after the launcher and wrapper have exited', { timeout: 20_000 }, async t => {
  const { dir: cwd, clean } = makeTempDir();
  const readPid = file => {
    const path = join(cwd, file);
    return existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;
  };
  const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { stdio: 'ignore', windowsHide: true });
  const unrelatedExit = once(unrelated, 'close');
  t.after(async () => {
    const leafPid = readPid('leaf.pid');
    if (leafPid && isTestProcessRunning(leafPid)) process.kill(leafPid, 'SIGKILL');
    unrelated.kill('SIGKILL');
    await unrelatedExit;
    clean();
  });
  writeFileSync(join(cwd, 'leaf.cjs'), `
    process.on("SIGTERM", () => {});
    require("node:fs").writeFileSync("leaf.pid", String(process.pid));
    setTimeout(() => {}, 20_000);
  `);
  for (const [name, next] of [['launcher', 'wrapper'], ['wrapper', 'leaf']]) {
    writeFileSync(join(cwd, `${name}.cjs`), `
      require("node:fs").writeFileSync(${JSON.stringify(name + ".pid")}, String(process.pid));
      require("node:child_process").spawn(process.execPath, [${JSON.stringify(next + ".cjs")}], {
        stdio: ["ignore", "inherit", "inherit"], detached: process.platform === "win32", windowsHide: true
      }).unref();
      process.exit(0);
    `);
  }
  const startedAt = Date.now();
  const timeoutMs = process.platform === 'win32' ? 10_000 : 1_800;
  const pending = executeWorkspaceTool({
    name: 'run_command', args: { command: process.execPath, args: ['launcher.cjs'], timeoutMs },
    workspaceRoot: cwd, permission: 'workspace-exec'
  });
  try {
    let leafPid;
    while (Date.now() < startedAt + timeoutMs - 100) {
      const launcherPid = readPid('launcher.pid');
      const wrapperPid = readPid('wrapper.pid');
      if (launcherPid && wrapperPid && !isTestProcessRunning(launcherPid) && !isTestProcessRunning(wrapperPid)) {
        leafPid = readPid('leaf.pid');
        if (leafPid) break;
      }
      await sleep(20);
    }
    assert.ok(leafPid, 'Both ancestors must exit before timeout');
    assert.ok(isTestProcessRunning(leafPid), 'The leaf must still hold the inherited pipes');
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.code, 'TIMEOUT');
    assert.ok(Date.now() - startedAt < timeoutMs + 2_000, 'Process and pipe cleanup must finish promptly');
    assert.equal(isTestProcessRunning(leafPid), false, 'The leaf itself must be terminated');
    assert.ok(isTestProcessRunning(unrelated.pid), 'Cleanup must not kill an unrelated Node process');
  } finally {
    await pending;
  }
});

test('Windows cold Codex discovery never launches where.exe or PowerShell from a SystemRoot junction into the worker workspace', {
  skip: process.platform !== 'win32', timeout: 20_000
}, async t => {
  const { dir, clean } = makeTempDir('agy-codex-job-host-');
  t.after(clean);
  const cwd = join(dir, 'workspace');
  const fakeRoot = join(cwd, 'fake-system');
  const alias = join(dir, 'system-alias');
  const trustedRoot = join(dir, 'trusted-system');
  const appx = join(dir, 'appx-package');
  const codex = join(appx, 'app', 'resources', 'codex.exe');
  const hostFile = root => join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const whereFile = root => join(root, 'System32', 'where.exe');
  for (const file of [whereFile(fakeRoot), hostFile(fakeRoot), whereFile(trustedRoot), hostFile(trustedRoot), codex]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  symlinkSync(fakeRoot, alias, 'junction');
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(fakeRoot));
  const rel = win32.relative(fs.realpathSync.native(process.cwd()), fs.realpathSync.native(cwd));
  assert.ok(rel === '..' || rel.startsWith('..\\') || win32.isAbsolute(rel), '工作区必须在服务工作目录之外');

  // Populate the real DLL cache when this test runs in isolation, before installing placeholder hosts.
  const warmup = spawnManagedProcess(process.execPath, ['--version'], { stdio: 'ignore' });
  t.after(warmup.terminate);
  assert.deepEqual(await once(warmup.child, 'close'), [0, null]);

  const launches = [];
  const saved = [process.env.SystemRoot, process.env.WINDIR];
  // 保留真实的路径校验，只拦截最终进程启动，不执行占位文件。
  const spawnHost = t.mock.method(childProcess, 'spawn', () => {
    const [stdin, stdout, stderr, control] = Array.from({ length: 4 }, () => new PassThrough());
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, stdio: [stdin, stdout, stderr, control] });
    control.once('data', payload => {
      const [file, argv, probeCwd, ...env] = payload.subarray(4).toString('utf16le').split('\0');
      launches.push({ file, argv, probeCwd, env });
      queueMicrotask(() => {
        if (argv.includes('Get-AppxPackage')) stdout.write(`${appx}\n`);
        if (argv.endsWith(' --version')) stdout.write('codex 1.2.3\n');
        if (argv.endsWith(' debug models')) stdout.write('{"models":[{"model":"trusted-model","isDefault":true}]}\n');
        const code = argv.endsWith(' $PATH:codex') ? 1 : 0;
        stdout.end();
        stderr.end();
        child.emit('exit', code);
        child.emit('close', code);
      });
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    process.env.SystemRoot = alias;
    process.env.WINDIR = trustedRoot;
    const result = await runCodexWorker({
      target: 'codex::default', prompt: '冷启动模型发现', cwd, home: dir, dataDir: join(dir, 'data'),
      env: { LOCALAPPDATA: dir, PATH: '' }, runCodexExecFn: async () => ({ text: '探测完成' })
    });
    const realTrustedRoot = fs.realpathSync.native(trustedRoot);
    const trustedHost = fs.realpathSync.native(hostFile(trustedRoot));
    const trustedWhere = fs.realpathSync.native(whereFile(trustedRoot));
    assert.deepEqual(spawnHost.mock.calls.map(({ arguments: [host] }) => host), Array(5).fill(trustedHost));
    assert.deepEqual(launches.map(({ file }) => file), [trustedWhere, trustedHost, codex, codex, codex]);
    assert.ok(launches.every(({ probeCwd }) => probeCwd === process.cwd()));
    assert.match(launches[0].argv, / \$PATH:codex$/);
    assert.match(launches[1].argv, /Get-AppxPackage/);
    assert.match(launches[2].argv, / --version$/);
    assert.match(launches[3].argv, / app-server --listen stdio:\/\/$/);
    assert.match(launches[4].argv, / debug models$/);
    for (const { env } of launches.slice(0, 2)) {
      assert.deepEqual(env.filter(entry => /^(systemroot|windir)=/i.test(entry)), [
        `SystemRoot=${realTrustedRoot}`, `WINDIR=${realTrustedRoot}`
      ]);
    }
    assert.equal(result.model, 'trusted-model');
  } finally {
    for (const [index, key] of ['SystemRoot', 'WINDIR'].entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
    spawnHost.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Codex worker waits for cold discovery cleanup before reporting abort or timeout', { timeout: process.platform === 'win32' ? 35_000 : 12_000 }, async t => {
  for (const expected of ['ABORT_ERR', 'TIMEOUT']) {
    await t.test(expected, { timeout: process.platform === 'win32' ? 17_000 : 7_000 }, async sub => {
      const { service, cwd, readSession } = makeWorkerFixture(sub, {
        listCodexModelsFn: opts => listCodexModels({
          ...opts, force: true,
          env: { ...opts.env, NODE_OPTIONS: '--require "' + join(cwd, 'launcher.cjs').replaceAll('\\', '/') + '"' },
          detectFn: () => ({ available: true, path: process.execPath })
        }),
        runCodexExecFn: () => assert.fail('冷启动取消后不得执行 Codex')
      });
      const readPid = name => Number(existsSync(join(cwd, name)) && readFileSync(join(cwd, name), 'utf8'));
      const ctrl = new AbortController();
      let pending;
      sub.after(async () => {
        ctrl.abort();
        for (const name of ['leaf.pid', 'middle.pid', 'launcher.pid']) {
          const pid = readPid(name);
          if (pid && isTestProcessRunning(pid)) process.kill(pid, 'SIGKILL');
        }
        await pending?.catch(() => {});
      });

      // Node 通过预加载脚本模拟 app-server，仍走真实的启动器与 Job。
      writeFileSync(join(cwd, 'launcher.cjs'), `
        if (require('node:path').basename(process.argv[1] || '') === 'app-server') {
          require('node:fs').writeFileSync(require('node:path').join(__dirname, 'launcher.pid'), String(process.pid));
          require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'middle.cjs')], {
            stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true
          }).unref();
          process.exit(0);
        }
      `);
      writeFileSync(join(cwd, 'middle.cjs'), `
        require('node:fs').writeFileSync(require('node:path').join(__dirname, 'middle.pid'), String(process.pid));
        require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'leaf.cjs')], {
          stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true
        }).unref();
        process.exit(0);
      `);
      writeFileSync(join(cwd, 'leaf.cjs'), `
        process.on('SIGTERM', () => {});
        require('node:fs').writeFileSync(require('node:path').join(__dirname, 'leaf.pid'), String(process.pid));
        setTimeout(() => {}, 20_000);
      `);
      const startedAt = Date.now();
      const timeoutMs = process.platform === 'win32' ? 10_000 : 2_300;
      pending = service.runWorker({
        target: 'codex::default', prompt: '冷启动 Codex', cwd,
        timeoutMs: expected === 'TIMEOUT' ? timeoutMs : 0, signal: ctrl.signal
      });
      void pending.catch(() => {});
      let leafPid = 0;
      while (Date.now() < startedAt + timeoutMs) {
        if (['launcher.pid', 'middle.pid'].every(name => {
          const pid = readPid(name);
          return pid && !isTestProcessRunning(pid);
        }) && (leafPid = readPid('leaf.pid'))) break;
        await sleep(15);
      }
      assert.ok(leafPid, '启动器和中间层必须先退出');
      assert.ok(isTestProcessRunning(leafPid), '叶进程仍持有 stdout');
      const interruptedAt = expected === 'TIMEOUT' ? startedAt + timeoutMs : Date.now();
      if (expected === 'ABORT_ERR') ctrl.abort('取消模型发现');
      const result = await pending;
      assert.equal(result.code, expected, result.error);
      assert.ok(Date.now() - interruptedAt < 2_000, '探测清理不能无限等待管道关闭');
      assert.equal(isTestProcessRunning(leafPid), false, '结算时叶进程必须已经退出');
      assert.equal(readSession(result.sessionId).status, expected === 'TIMEOUT' ? 'timeout' : 'aborted');
    });
  }
});

test('runWorker resumes in the saved cwd unless it is explicitly overridden', async t => {
  const { cwd: dirA, dataDir, service, readSession } = makeWorkerFixture(t, {
    completeAgentTurnFn: async ({ messages }) => {
      const last = messages.at(-1);
      if (last.role === 'tool') return { text: JSON.parse(last.content).content };
      if (last.content === 'Initial turn') return { text: 'Ready' };
      return { toolCalls: [{ id: 'marker', name: 'read_file', arguments: { path: 'marker.txt' } }] };
    }
  });
  const dirB = join(dataDir, 'alternate');
  mkdirSync(dirB);
  writeFileSync(join(dirA, 'marker.txt'), 'marker in A');
  writeFileSync(join(dirB, 'marker.txt'), 'marker in B');
  const first = await service.runWorker({ prompt: 'Initial turn', cwd: dirA });
  assert.equal(first.ok, true);

  const inherited = await service.runWorker({ sessionId: first.sessionId, prompt: 'Read marker' });
  assert.equal(inherited.ok, true, inherited.error);
  assert.match(inherited.text, /marker in A/);
  assert.equal(readSession(first.sessionId).cwd, resolveSafeWorkspacePath(dirA, '.'));

  const overridden = await service.runWorker({ sessionId: first.sessionId, prompt: 'Read marker again', cwd: dirB });
  assert.equal(overridden.ok, true, overridden.error);
  assert.match(overridden.text, /marker in B/);
  assert.equal(readSession(first.sessionId).cwd, resolveSafeWorkspacePath(dirB, '.'));
});

test('continueWorker repairs each dangling tool call ID from a crashed session on disk', async t => {
  let history;
  const { cwd, service, sessionPath, readSession } = makeWorkerFixture(t, {
    fetcher: async (_url, init) => {
      history = JSON.parse(init.body).messages.filter(msg => msg.role !== 'system');
      return Response.json({ choices: [{ message: { content: 'Continuation succeeded' } }] });
    }
  });
  const start = await service.runWorker({ prompt: 'Initial turn', cwd, enableProviderWebSearch: false });
  assert.equal(start.ok, true, start.error);
  const crashed = readSession(start.sessionId);
  const calls = (...ids) => ids.map(id => ({ id, name: 'read_file', arguments: { path: `${id}.txt` } }));
  const savedResult = JSON.stringify({ ok: true, content: 'preserved' });
  crashed.messages.push(
    { role: 'user', content: 'Partially executed' },
    { role: 'assistant', content: '', toolCalls: calls('one', 'two', 'three') },
    { role: 'tool', tool_call_id: 'two', name: 'read_file', content: savedResult },
    { role: 'user', content: 'Never executed' },
    { role: 'assistant', content: '', toolCalls: calls('four', 'five') },
    { role: 'user', content: 'Crashed immediately' },
    { role: 'assistant', content: '', toolCalls: calls('remove-this') }
  );
  crashed.status = 'running';
  writeFileSync(sessionPath(start.sessionId), JSON.stringify(crashed));

  const resumed = await service.continueWorker({ sessionId: start.sessionId, prompt: 'Resume', enableProviderWebSearch: false });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.text, 'Continuation succeeded');
  const repairedIds = [];
  const checkHistory = (messages, usesWireFormat) => {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const toolCalls = usesWireFormat ? msg.tool_calls : msg.toolCalls;
      if (!toolCalls?.length) continue;
      const results = messages.slice(i + 1, i + 1 + toolCalls.length);
      assert.deepEqual(results.map(m => [m.role, m.toolCallId ?? m.tool_call_id]), toolCalls.map(tc => ['tool', tc.id]));
      assert.notEqual(messages[i + 1 + toolCalls.length]?.role, 'tool');
      for (const [j, tc] of toolCalls.entries()) {
        if (usesWireFormat) repairedIds.push(tc.id);
        assert.deepEqual(JSON.parse(results[j].content), tc.id === 'two'
          ? JSON.parse(savedResult)
          : { ok: false, error: 'Tool execution interrupted before completion' });
      }
    }
  };
  checkHistory(history, true);
  assert.deepEqual(repairedIds, ['one', 'two', 'three', 'four', 'five']);
  assert.deepEqual(history.at(-1), { role: 'user', content: 'Resume' });
  assert.deepEqual(readSession(start.sessionId).messages.slice(0, crashed.messages.length), crashed.messages);
});

test('a cold continuation matches repeated tool call IDs one result at a time', async t => {
  const { cwd, dataDir, providerStore, service, sessionPath, readSession } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({ text: '第一次执行完成' })
  });
  const initial = await service.runWorker({ prompt: '准备历史', cwd });
  assert.equal(initial.ok, true, initial.error);
  const crashed = readSession(initial.sessionId);
  const saved = { role: 'tool', tool_call_id: 'same-id', name: 'read_file', content: JSON.stringify({ ok: true, content: '已落盘' }) };
  const calls = [
    { id: 'same-id', name: 'read_file', arguments: { path: 'one.txt' } },
    { id: 'same-id', name: 'glob_files', arguments: { pattern: '*.txt' } }
  ];
  crashed.messages.push({ role: 'assistant', content: '', toolCalls: calls }, saved);
  crashed.status = 'running';
  writeFileSync(sessionPath(initial.sessionId), JSON.stringify(crashed));

  let history;
  const cold = createExternalAgentService({ dataDir, providerStore, fetcher: async (_url, init) => {
    history = JSON.parse(init.body).messages;
    return Response.json({ choices: [{ message: { content: '已恢复' } }] });
  } });
  const resumed = await cold.continueWorker({ sessionId: initial.sessionId, prompt: '继续', enableProviderWebSearch: false });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.text, '已恢复');
  const at = history.findIndex(message => message.tool_calls?.length === 2);
  assert.notEqual(at, -1);
  assert.deepEqual(history[at].tool_calls.map(call => [call.id, call.function.name]), [
    ['same-id', 'read_file'], ['same-id', 'glob_files']
  ]);
  const results = history.slice(at + 1, at + 3);
  assert.deepEqual(results.map(msg => [msg.role, msg.tool_call_id]), [['tool', 'same-id'], ['tool', 'same-id']]);
  assert.equal(results[0].content, saved.content);
  assert.deepEqual(JSON.parse(results[1].content), { ok: false, error: 'Tool execution interrupted before completion' });
  assert.equal(history[at + 3].role, 'user');
  assert.deepEqual(readSession(initial.sessionId).messages.slice(0, crashed.messages.length), crashed.messages);
});

test('default maxSteps is unlimited (0) and default timeoutMs imposes no fixed total deadline while explicit caps still apply', async t => {
  let calls = 0;
  const seenTimeoutArgs = [];
  const { cwd, service } = makeWorkerFixture(t, {
    completeAgentTurnFn: async ({ timeoutMs, firstByteTimeoutMs, idleTimeoutMs }) => {
      calls += 1;
      seenTimeoutArgs.push({ timeoutMs, firstByteTimeoutMs, idleTimeoutMs });
      // 连续跑 15 步（超过旧版默认 12 步）验证默认不截断
      if (calls <= 15) {
        return {
          ok: true,
          text: '',
          thinking: '',
          toolCalls: [{ id: `c_${calls}`, name: 'read_file', arguments: { path: 'ping.txt' } }],
          serverToolCalls: [],
          usage: { inputTokens: 20, outputTokens: 10, cachedInputTokens: 0 }
        };
      }
      return {
        ok: true,
        text: 'Completed after 16 steps without hitting artificial cap',
        thinking: '',
        toolCalls: [],
        serverToolCalls: [],
        usage: { inputTokens: 20, outputTokens: 15, cachedInputTokens: 0 }
      };
    }
  });
  writeFileSync(join(cwd, 'ping.txt'), 'ok\n');

  const res = await service.runWorker({
    prompt: 'Run many steps',
    cwd,
    permission: 'read-only',
    enableProviderWebSearch: false
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.steps, 16);
  assert.equal(res.maxSteps, 0);
  assert.equal(res.truncatedByMaxSteps, false);
  assert.equal(seenTimeoutArgs[0].timeoutMs, 0);
  assert.ok(seenTimeoutArgs[0].firstByteTimeoutMs > 0);
  assert.ok(seenTimeoutArgs[0].idleTimeoutMs > 0);
});

test('HTTP 529 retries and clears stale partial draft while HTTP 400 fails immediately without retry', async t => {
  let attempt529 = 0;
  const { cwd, service: svc529 } = makeWorkerFixture(t, {
    completeAgentTurnFn: async ({ onDelta, onThinkingDelta }) => {
      attempt529 += 1;
      if (attempt529 === 1) {
        onThinkingDelta?.('stale thought', 'stale thought');
        onDelta?.('stale draft', 'stale draft');
        return { ok: false, code: 'http-error', status: 529, retryAfterMs: 5, error: 'HTTP 529: overloaded' };
      }
      return {
        ok: true,
        text: 'Fresh final answer',
        thinking: '',
        toolCalls: [],
        serverToolCalls: [],
        usage: { inputTokens: 40, outputTokens: 12, cachedInputTokens: 0 }
      };
    }
  });

  const res529 = await svc529.runWorker({
    prompt: 'Retry 529 cleanly',
    cwd,
    permission: 'read-only',
    enableProviderWebSearch: false
  });
  assert.equal(res529.ok, true, res529.error);
  assert.equal(attempt529, 2);
  assert.equal(res529.text, 'Fresh final answer');
  // 验证重试前已清空旧草稿且最终不含 stale draft
  const finalDetail = svc529.getSessionDetail({ sessionId: res529.sessionId }).session;
  assert.equal(finalDetail.turns[0].steps[0].text, 'Fresh final answer');
  assert.equal(finalDetail.turns[0].steps[0].thinking, '');

  let attempt400 = 0;
  const { cwd: cwd400, service: svc400 } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => {
      attempt400 += 1;
      return { ok: false, code: 'http-error', status: 400, error: 'HTTP 400: invalid schema' };
    }
  });
  const res400 = await svc400.runWorker({
    prompt: 'Fail fast on 400',
    cwd: cwd400,
    permission: 'read-only',
    enableProviderWebSearch: false
  });
  assert.equal(res400.ok, false);
  assert.equal(attempt400, 1, 'Permanent HTTP 400 must fail fast with zero retries');
});

test('Direct worker actually retries a terminated response with UND_ERR_SOCKET', async t => {
  let calls = 0;
  const { service, cwd } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ++calls === 1
      ? { ok: false, code: 'request-failed', transportCode: 'UND_ERR_SOCKET', error: 'terminated', retryAfterMs: 0 }
      : { ok: true, text: 'Recovered after socket interruption' }
  });
  const result = await service.runWorker({ prompt: 'Retry transient socket failure', cwd });
  assert.equal(calls, 2);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.text, 'Recovered after socket interruption');
});

test('Codex persists cwd confirmation and never infers it from a legacy cwd', async t => {
  let codexCalls = 0;
  const { service, readSession, sessionPath } = makeWorkerFixture(t, {
    permission: 'workspace-write',
    listCodexModelsFn: async () => ({ available: true, path: process.execPath, defaultModel: 'mock-codex' }),
    runCodexExecFn: async () => {
      codexCalls++;
      return { text: 'Mock Codex finished', threadId: 'thread_mock_1234', steps: [] };
    }
  });
  const pluginDir = process.cwd();
  const first = await service.runWorker({
    target: 'codex::default', prompt: 'Read at the default cwd', permission: 'read-only', requireExplicitCwdAt: pluginDir
  });
  assert.equal(first.ok, true, first.error);
  const persisted = readSession(first.sessionId);
  assert.equal(persisted.cwdConfirmed, false);
  assert.equal(persisted.cwd, resolveSafeWorkspacePath(pluginDir, '.'));
  const followUp = {
    sessionId: first.sessionId, prompt: 'Upgrade permission', permission: 'workspace-write', requireExplicitCwdAt: pluginDir
  };
  assert.equal((await service.continueWorker(followUp)).code, 'CWD_REQUIRED');
  delete persisted.cwdConfirmed;
  writeFileSync(sessionPath(first.sessionId), JSON.stringify(persisted));
  assert.equal((await service.continueWorker(followUp)).code, 'CWD_REQUIRED');
  writeFileSync(sessionPath(first.sessionId), JSON.stringify({ ...persisted, cwdConfirmed: 'true' }));
  assert.equal((await service.continueWorker(followUp)).code, 'CWD_REQUIRED');
  assert.equal(codexCalls, 1, 'Unconfirmed resumptions must not start Codex');

  const explicit = await service.continueWorker({ ...followUp, cwd: pluginDir });
  assert.equal(explicit.ok, true, explicit.error);
  assert.equal(readSession(first.sessionId).cwdConfirmed, true);
  const inherited = await service.continueWorker(followUp);
  assert.equal(inherited.ok, true, inherited.error);
  assert.equal(readSession(first.sessionId).cwdConfirmed, true);
});

test('early backend failures retain explicit and implicit cwd confirmation in the fallback record', async t => {
  const { service, cwd, readSession, dataDir } = makeWorkerFixture(t, {
    providerStore: { resolveModel: () => ({ ok: false, code: 'provider-unavailable', error: 'Provider discovery failed' }) },
    listCodexModelsFn: async () => ({ available: false })
  });
  const livePath = join(dataDir, 'external-workers', 'live-status.json');
  for (const [target, code, explicitCwd] of [
    ['codex::default', 'codex-unavailable', false],
    ['codex::default', 'codex-unavailable', true],
    ['prov_fixture::mock-model', 'provider-unavailable', false],
    ['prov_fixture::mock-model', 'provider-unavailable', true]
  ]) {
    const started = await service.startWorker({ target, prompt: 'Fail before the first turn', ...(explicitCwd ? { cwd } : {}) });
    assert.equal(started.ok, true, started.error);
    const result = await service.waitForWorkers({ sessionId: started.runId, waitMs: 1_000 });
    assert.equal(result.worker.errorCode, code);
    assert.equal(readSession(started.sessionId).cwdConfirmed, explicitCwd);
    const live = JSON.parse(readFileSync(livePath, 'utf8'));
    assert.equal(live.recent.find(record => record.runId === started.runId).cwdConfirmed, explicitCwd);
  }
});

test('a legacy session can still write outside the directory requiring explicit cwd', async t => {
  const { service, cwd, readSession, sessionPath } = makeWorkerFixture(t, {
    permission: 'workspace-write',
    completeAgentTurnFn: async ({ messages }) => messages.at(-1).content === 'Read initially'
      ? { text: 'Ready' }
      : { toolCalls: [{ id: 'legacy-write', name: 'write_file', arguments: { path: 'legacy.txt', content: 'written' } }] }
  });
  const first = await service.runWorker({ prompt: 'Read initially', cwd, permission: 'read-only' });
  assert.equal(first.ok, true);
  const saved = readSession(first.sessionId);
  assert.equal(saved.cwdConfirmed, true);
  delete saved.cwdConfirmed;
  writeFileSync(sessionPath(first.sessionId), JSON.stringify(saved));
  const resumed = await service.continueWorker({ sessionId: first.sessionId, prompt: 'Write in the ordinary workspace',
    permission: 'workspace-write', requireExplicitCwdAt: process.cwd(), maxSteps: 1 });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(readFileSync(join(cwd, 'legacy.txt'), 'utf8'), 'written');
  assert.equal(readSession(first.sessionId).cwdConfirmed, false);
});

test('cold getWorkerStatus and waitForWorkers return exactly the requested historical run', async t => {
  const answer = 'Full first-run answer. '.repeat(40).trim();
  const failure = 'Only the second run failed';
  const { service, cwd, dataDir } = makeWorkerFixture(t, {
    completeAgentTurnFn: async ({ messages }) => messages.at(-1).content === 'First run'
      ? { text: answer, toolCalls: [{ id: 'list-once', name: 'list_dir', arguments: {} }] }
      : { ok: false, code: 'request-failed', status: 400, error: failure }
  });
  const first = await service.runWorker({ prompt: 'First run', cwd, maxSteps: 1 });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.truncatedByMaxSteps, true);
  const second = await service.continueWorker({ sessionId: first.sessionId, prompt: 'Second run' });
  assert.equal(second.ok, false);
  assert.equal(second.error, failure);
  assert.notEqual(first.runId, second.runId);

  const cold = createExternalAgentService({ dataDir });
  const verifyFirstRun = async () => {
    const status = cold.getWorkerStatus({ sessionId: first.runId });
    const waited = await cold.waitForWorkers({ sessionId: first.runId });
    assert.equal(waited.done, true);
    for (const result of [status, waited]) {
      assert.equal(result.ok, true);
      assert.equal(result.found, true);
      assert.equal(result.worker.runId, first.runId);
      assert.equal(result.worker.sessionId, first.sessionId);
      assert.equal(result.worker.status, 'completed');
      assert.equal(result.worker.text, answer);
      assert.equal(result.worker.truncatedByMaxSteps, true);
      for (const field of ['code', 'errorCode', 'error']) assert.equal(Object.hasOwn(result.worker, field), false);
    }
  };
  await verifyFirstRun();
  // 历史索引不存在时也必须精确匹配会话中的 turn.runId。
  rmSync(join(dataDir, 'external-workers', 'status', first.sessionId, `${first.runId}.json`));
  await verifyFirstRun();
  for (const id of [second.runId, second.sessionId]) {
    const latest = cold.getWorkerStatus({ sessionId: id });
    assert.equal(latest.worker.runId, second.runId);
    assert.equal(latest.worker.error, failure);
    assert.equal(latest.worker.errorCode, second.code);
    assert.equal(latest.worker.truncatedByMaxSteps, false);
  }
});

test('a cold Codex status read recovers truncatedByMaxSteps for a historical run from the session alone', async t => {
  const { service, cwd, dataDir, readSession } = makeWorkerFixture(t, {
    listCodexModelsFn: async () => ({ available: true, path: process.execPath }),
    runCodexExecFn: async ({ prompt }) => ({ text: prompt, threadId: 'thread_mock_1234', steps: [] })
  });
  const first = await service.runWorker({ target: 'codex::default', prompt: 'First Codex answer', cwd, maxSteps: 1 });
  assert.equal(first.ok, true, first.error);
  const second = await service.continueWorker({ sessionId: first.sessionId, prompt: 'Second Codex answer' });
  assert.equal(second.ok, true, second.error);
  assert.notEqual(first.runId, second.runId);
  const stored = readSession(first.sessionId);
  assert.equal(stored.truncatedByMaxSteps, false);
  assert.deepEqual(stored.turns.map(turn => turn.truncatedByMaxSteps), [false, false]);

  const root = join(dataDir, 'external-workers');
  rmSync(join(root, 'status', first.sessionId), { recursive: true });
  rmSync(join(root, 'live-status.json'));
  const cold = createExternalAgentService({ dataDir });
  for (const result of [cold.getWorkerStatus({ sessionId: first.runId }), await cold.waitForWorkers({ sessionId: first.runId })]) {
    assert.equal(result.found, true);
    assert.equal(result.worker.runId, first.runId);
    assert.equal(result.worker.status, 'completed');
    assert.equal(result.worker.text, 'First Codex answer');
    assert.equal(result.worker.truncatedByMaxSteps, false);
  }
});

test('concurrent processes reserve a resumed session before backend discovery', { timeout: 15_000 }, async t => {
  const { dataDir, cwd, service, readSession } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({ text: 'Original turn' })
  });
  const parent = await service.runWorker({ prompt: 'Original turn', cwd });
  assert.equal(parent.ok, true, parent.error);
  const barrier = join(cwd, 'race');
  mkdirSync(barrier);
  const lockPath = join(dataDir, 'external-workers', 'live-status.lock');
  writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  const childScript = `
    import { createExternalAgentService } from './lib/external-agent.mjs';
    import { atomicWriteJson } from './lib/atomic-fs.mjs';
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { join } from 'node:path';
    const [dataDir, sessionId, barrier, id] = process.argv.slice(1);
    const service = createExternalAgentService({
      dataDir,
      providerStore: { resolveModel: () => ({ ok: true, model: 'mock-model' }) },
      completeAgentTurnFn: async () => {
        writeFileSync(join(barrier, 'entered-' + id), '');
        while (!existsSync(join(barrier, 'finish'))) await sleep(10);
        return { text: 'Winner ' + id };
      }
    });
    writeFileSync(join(barrier, 'ready-' + id), '');
    while (!existsSync(join(barrier, 'start'))) await sleep(5);
    writeFileSync(join(barrier, 'calling-' + id), '');
    let launched;
    try { launched = await service.continueWorker({ sessionId, prompt: 'Race ' + id, async: true }); }
    catch (err) { launched = { ok: false, code: err.code, error: err.message }; }
    atomicWriteJson(join(barrier, 'result-' + id), launched);
    if (launched.ok) {
      const result = await service.waitForWorkers({ sessionId: launched.runId, waitMs: 6_000 });
      if (result.worker?.status !== 'completed') process.exitCode = 1;
    }
  `;
  const children = ['a', 'b'].map(id => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', childScript, dataDir, parent.sessionId, barrier, id], {
      stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true
    });
    const closed = once(proc, 'close');
    void closed.catch(() => {});
    return { proc, closed };
  });
  const waitForFiles = async (...names) => {
    const stopAt = Date.now() + 5_000;
    while (names.some(name => !existsSync(join(barrier, name)))) {
      assert.ok(Date.now() < stopAt, `Missing barrier files: ${names.join(', ')}`);
      await sleep(10);
    }
  };
  let ownLock = true;
  try {
    await waitForFiles('ready-a', 'ready-b');
    writeFileSync(join(barrier, 'start'), '');
    await waitForFiles('calling-a', 'calling-b');
    // 预先持锁，让两个进程同时到达续跑入口，覆盖检查与写入之间的竞争。
    await sleep(150);
    rmSync(lockPath);
    ownLock = false;
    await waitForFiles('result-a', 'result-b');
    const outcomes = ['a', 'b'].map(id => JSON.parse(readFileSync(join(barrier, `result-${id}`), 'utf8')));
    const winners = outcomes.filter(run => run.ok);
    assert.equal(winners.length, 1, JSON.stringify(outcomes));
    assert.equal(outcomes.find(run => !run.ok).code, 'session-busy');
    const active = service.getWorkerStatus({ sessionId: parent.sessionId }).worker;
    assert.equal(active.runId, winners[0].runId);
    assert.equal(active.status, 'running');
    assert.equal(service.deleteSession({ sessionId: parent.sessionId }).code, 'session-active');
    assert.equal(service.markSessionError({ sessionId: parent.sessionId }).code, 'session-active');
    assert.equal(service.clearRecentWorkers().active.some(record => record.runId === active.runId), true);
    writeFileSync(join(barrier, 'finish'), '');
    for (const { closed } of children) assert.deepEqual(await closed, [0, null]);
    assert.equal(readSession(parent.sessionId).turns.length, 2);
    assert.deepEqual(readdirSync(barrier).filter(name => name.startsWith('entered-')).length, 1);
  } finally {
    if (ownLock) rmSync(lockPath, { force: true });
    for (const { proc } of children) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
    await Promise.allSettled(children.map(({ closed }) => closed));
  }
});

test('stale projection uses conservative PID probes and clears only unprotected sessions under lock', async t => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { cwd, service, dataDir, sessionPath } = makeWorkerFixture(t, {
    completeAgentTurnFn: async ({ messages }) => {
      if (messages.at(-1).content === 'Keep running') { entered.resolve(); await finish.promise; }
      return { text: 'Historical answer' };
    }
  });
  const done = await service.runWorker({ cwd, prompt: 'Finish' });
  const local = await service.startWorker({ cwd, prompt: 'Keep running' });
  assert.equal(local.ok, true, local.error);
  await entered.promise;
  try {
    const root = join(dataDir, 'external-workers');
    const livePath = join(root, 'live-status.json');
    const snapshot = JSON.parse(readFileSync(livePath, 'utf8'));
    const record = (name, pid, sessionId = `ext_${name}`) => ({
      sessionId, runId: `run_${name.padEnd(16, '0')}_${sessionId}`, pid,
      status: 'running', phase: 'running', updatedAt: 100
    });
    const stale = record('dead', 101);
    const live = record('live', 102);
    const oldRun = record('aaaa', 101, live.sessionId);
    const protectedEntries = [live, record('perm', 103), record('error', 104), record('missing'),
      record('invalid', -1), record('self', process.pid), { ...snapshot.active[0], pid: 101 }];
    const statusPath = id => join(root, 'status', id);
    mkdirSync(statusPath(stale.sessionId), { recursive: true });
    writeFileSync(join(statusPath(stale.sessionId), `${stale.runId}.json`), JSON.stringify({ ...stale, updatedAt: 500 }));
    writeFileSync(sessionPath(stale.sessionId), JSON.stringify({ ...stale, turns: [{ ...stale, finalText: 'Saved partial output' }] }));
    writeFileSync(sessionPath(live.sessionId), JSON.stringify(live));
    const payload = JSON.stringify({ ...snapshot, active: [stale, oldRun, ...protectedEntries], recent: [...snapshot.recent, ...snapshot.recent] });
    writeFileSync(livePath, payload);
    const probe = t.mock.method(process, 'kill', (pid, signal) => {
      assert.equal(signal, 0);
      assert.ok([101, 102, 103, 104].includes(pid), `Unexpected PID probe ${pid}`);
      if (pid !== 102) throw Object.assign(new Error('probe'), { code: { 101: 'ESRCH', 103: 'EPERM', 104: 'EIO' }[pid] });
    });
    try {
      const overview = service.getWorkerStatus();
      assert.deepEqual(overview.active.map(w => w.runId), protectedEntries.map(w => w.runId));
      assert.deepEqual(overview.recent.filter(w => w.status === 'stale').map(w => w.runId), [stale.runId, oldRun.runId]);
      assert.equal(service.getWorkerStatus({ sessionId: live.sessionId }).worker.runId, live.runId);
      assert.equal(service.getWorkerStatus({ sessionId: oldRun.runId }).worker.status, 'stale');
      assert.equal(service.getWorkerStatus({ sessionId: stale.sessionId }).worker.updatedAt, 100);
      const waited = await service.waitForWorkers({ sessionId: stale.runId, waitMs: 500 });
      assert.equal(waited.done, true);
      assert.equal(waited.worker.status, 'stale');
      assert.equal(waited.worker.running, false);
      const listed = await service.listWorkers();
      assert.deepEqual(listed.recentWorkers, overview.recent);
      const detail = service.getSessionDetail({ sessionId: stale.sessionId }).session;
      assert.equal(detail.status, 'stale');
      assert.equal(detail.turns[0].status, 'stale');
      assert.equal(detail.turns[0].finalText, 'Saved partial output');
      assert.equal(readFileSync(livePath, 'utf8'), payload, 'Read paths do not publish projections');

      for (const corrupt of ['{truncated', 'null', '{"active":[null],"recent":[]}']) {
        writeFileSync(livePath, corrupt);
        assert.equal(service.clearRecentWorkers().code, 'corrupt-live-status');
        assert.equal(readFileSync(livePath, 'utf8'), corrupt);
        assert.ok(existsSync(sessionPath(done.sessionId)));
        assert.ok(existsSync(statusPath(stale.sessionId)));
      }
      writeFileSync(livePath, payload);
      const cleared = service.clearRecentWorkers();
      assert.equal(cleared.clearedCount, 3);
      assert.equal(cleared.deletedFiles, 2);
      assert.deepEqual(cleared.active.map(w => w.runId), protectedEntries.map(w => w.runId));
      for (const id of [stale.sessionId, done.sessionId]) {
        assert.equal(existsSync(sessionPath(id)), false);
        assert.equal(existsSync(statusPath(id)), false);
      }
      assert.ok(existsSync(sessionPath(live.sessionId)));
      assert.equal((await service.waitForWorkers({ sessionId: done.runId })).found, false);
      assert.equal(service.clearRecentWorkers().clearedCount, 0);
      assert.equal(service.clearRecentWorkers().deletedFiles, 0);
    } finally { probe.mock.restore(); }
  } finally {
    finish.resolve();
    await service.waitForWorkers({ sessionId: local.runId, waitMs: 2000 });
  }
});

test('live status mutators time out without touching a snapshot protected by a live lock', { timeout: 18_000 }, async t => {
  const { dataDir, cwd, service, sessionPath } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({ text: 'Unchanged' })
  });
  const run = await service.runWorker({ prompt: 'Create a completed session', cwd });
  assert.equal(run.ok, true, run.error);
  const lockPath = join(dataDir, 'external-workers', 'live-status.lock');
  const livePath = join(dataDir, 'external-workers', 'live-status.json');
  const previousLive = readFileSync(livePath, 'utf8');
  const previousSession = readFileSync(sessionPath(run.sessionId), 'utf8');
  const lockedAt = new Date(Date.now() - 60_000);
  writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  utimesSync(lockPath, lockedAt, lockedAt);
  try {
    for (const operation of [
      () => service.clearRecentWorkers(),
      () => service.deleteSession({ sessionId: run.sessionId }),
      () => service.markSessionError({ sessionId: run.sessionId })
    ]) {
      const started = performance.now();
      assert.throws(operation, { code: 'LOCK_TIMEOUT' });
      assert.ok(performance.now() - started >= 2_400 && performance.now() - started < 4_500);
    }
    await assert.rejects(service.continueWorker({ sessionId: run.sessionId, prompt: 'Must not start' }), { code: 'LOCK_TIMEOUT' });
    assert.equal(readFileSync(lockPath, 'utf8'), String(process.pid));
    assert.equal(readFileSync(livePath, 'utf8'), previousLive);
    assert.equal(readFileSync(sessionPath(run.sessionId), 'utf8'), previousSession);
  } finally {
    rmSync(lockPath, { force: true });
  }
  const lockOwner = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await once(lockOwner, 'close');
  writeFileSync(lockPath, String(lockOwner.pid), { flag: 'wx' });
  assert.equal(service.clearRecentWorkers().deletedFiles, 1);
  assert.equal(existsSync(lockPath), false);
});

test('new runs, continuations, deletion and cleanup recover dead and expired lock reapers', { timeout: 12_000 }, async t => {
  const owner = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  assert.deepEqual(await once(owner, 'close'), [0, null]);
  const token = 'a'.repeat(32);
  const deadPayload = `${owner.pid}:${token}`;
  for (const [name, reaperPid] of [['exited PID', owner.pid], ['reused live PID', process.pid]]) {
    await t.test(name, async sub => {
      const { dataDir, cwd, service, readSession } = makeWorkerFixture(sub, {
        completeAgentTurnFn: async ({ messages }) => ({ text: messages.at(-1).content })
      });
      const root = join(dataDir, 'external-workers');
      const lockPaths = ['live-status.lock', 'run-status.lock'].map(name => join(root, name));
      mkdirSync(root, { recursive: true });
      const leaveDamagedLocks = (contents = ['', '']) => {
        const stale = new Date(Date.now() - 10_000);
        for (const [index, path] of lockPaths.entries()) {
          writeFileSync(path, contents[index], { flag: 'wx' });
          utimesSync(path, stale, stale);
          writeFileSync(`${path}.reap`, index === 0 ? '' : deadPayload, { flag: 'wx' });
          const ticket = `${path}.reaping.${reaperPid}.${token}`;
          mkdirSync(ticket);
          // 同时覆盖移动主锁之前和之后崩溃留下的凭据。
          if (index === 1) writeFileSync(join(ticket, 'lock'), deadPayload);
          // 用当前进程的存活 PID 模拟复用，只让这种凭据超过回收时限。
          if (reaperPid === process.pid) utimesSync(ticket, stale, stale);
        }
      };
      const assertRecovered = () => {
        assert.deepEqual(readdirSync(root).filter(name => name.includes('.lock')), []);
      };
      const assertCompleted = run => {
        assert.equal(run.ok, true, run.error);
        const index = JSON.parse(readFileSync(join(root, 'status', run.sessionId, `${run.runId}.json`), 'utf8'));
        assert.equal(index.status, 'completed');
        assertRecovered();
      };

      leaveDamagedLocks();
      const first = await service.runWorker({ cwd, prompt: '新建会话' });
      assertCompleted(first);

      leaveDamagedLocks();
      const second = await service.continueWorker({ sessionId: first.sessionId, prompt: '续跑会话' });
      assertCompleted(second);
      assert.notEqual(second.runId, first.runId);
      assert.deepEqual(readSession(first.sessionId).turns.map(turn => turn.status), ['completed', 'completed']);

      leaveDamagedLocks();
      const deleted = service.deleteSession({ sessionId: first.sessionId });
      assert.equal(deleted.ok, true, deleted.error);
      assert.equal(deleted.deleted, true);
      assert.equal(service.getSessionDetail({ sessionId: first.sessionId }).code, 'session-not-found');
      assertRecovered();

      leaveDamagedLocks(['0', deadPayload]);
      assert.equal(service.clearRecentWorkers().ok, true);
      assertRecovered();
    });
  }
});

test('status lock creation falls back to wx when hard links fail with EISDIR', t => {
  const { dataDir, service } = makeWorkerFixture(t);
  const root = join(dataDir, 'external-workers');
  const locks = ['live-status.lock', 'run-status.lock'].map(name => join(root, name));
  const { linkSync, openSync, renameSync } = fs;
  const temps = new Map();
  const creates = [];
  const payloads = [];
  const link = t.mock.method(fs, 'linkSync', (from, to) => {
    if (!locks.includes(to)) return linkSync(from, to);
    temps.set(to, from);
    throw Object.assign(new Error('模拟 exFAT 硬链接失败'), { code: 'EISDIR' });
  });
  const open = t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    if (locks.includes(path)) creates.push([path, flags, existsSync(temps.get(path))]);
    return openSync(path, flags, ...args);
  });
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === join(root, 'live-status.json')) {
      for (const path of locks) payloads.push(readFileSync(path, 'utf8'));
    }
    return renameSync(from, to);
  });
  syncBuiltinESMExports();
  try { assert.equal(service.clearRecentWorkers().ok, true); }
  finally {
    for (const mock of [link, open, rename]) mock.mock.restore();
    syncBuiltinESMExports();
  }

  assert.deepEqual([...temps.keys()], locks);
  assert.deepEqual(creates, locks.map(path => [path, 'wx', false]));
  assert.equal(payloads.length, locks.length);
  for (const payload of payloads) assert.match(payload, new RegExp(`^${process.pid}:[a-f0-9]{32}$`));
  assert.deepEqual(readdirSync(root), ['live-status.json']);
});

test('a paused fallback lock creator cannot write through or release a successor lock', { timeout: 12_000 }, async t => {
  const { dataDir, cwd, service, sessionPath } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({ text: '会话保留到继任者提交' })
  });
  const run = await service.runWorker({ cwd, prompt: '创建待清理会话' });
  assert.equal(run.ok, true, run.error);
  const root = join(dataDir, 'external-workers');
  const lock = join(root, 'live-status.lock');
  const live = join(root, 'live-status.json');
  const before = readFileSync(live, 'utf8');
  const opened = join(cwd, 'creator-open');
  const resume = join(cwd, 'resume-creator');
  const result = join(cwd, 'creator-result');
  const source = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { atomicWriteJson } from './lib/atomic-fs.mjs';
    import { createExternalAgentService } from './lib/external-agent.mjs';
    const [dataDir, lock, opened, resume, result] = process.argv.slice(1);
    const { linkSync, openSync } = fs;
    let paused = false;
    fs.linkSync = (from, to) => {
      if (to === lock) throw Object.assign(new Error('不支持硬链接'), { code: 'ENOTSUP' });
      return linkSync(from, to);
    };
    fs.openSync = (path, flags, ...args) => {
      const fd = openSync(path, flags, ...args);
      if (!paused && path === lock && flags === 'wx') {
        paused = true;
        fs.writeFileSync(opened, '');
        const waiting = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 5_000;
        while (!fs.existsSync(resume)) {
          if (Date.now() >= deadline) throw Error('未收到创建者继续信号');
          Atomics.wait(waiting, 0, 0, 5);
        }
      }
      return fd;
    };
    syncBuiltinESMExports();
    const service = createExternalAgentService({ dataDir });
    let outcome;
    try { outcome = service.clearRecentWorkers(); }
    catch (err) { outcome = { code: err.code, error: err.message }; }
    atomicWriteJson(result, { paused, ...outcome });
  `;
  const creator = spawn(process.execPath, ['--input-type=module', '-e', source, dataDir, lock, opened, resume, result], {
    stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true
  });
  const closed = once(creator, 'close');
  void closed.catch(() => {});
  try {
    const deadline = Date.now() + 4_000;
    while (!existsSync(opened)) {
      assert.ok(Date.now() < deadline, '创建者未打开回退锁');
      await sleep(5);
    }
    assert.equal(readFileSync(lock, 'utf8'), '');
    // 将空锁提前标记为超过宽限期，不依赖宿主实际暂停时长。
    const stale = new Date(Date.now() - 10_000);
    utimesSync(lock, stale, stale);
    const read = fs.readFileSync;
    let successorEntered = false;
    const mock = t.mock.method(fs, 'readFileSync', (path, ...args) => {
      if (path === live && !successorEntered) {
        successorEntered = true;
        const payload = read(lock, 'utf8');
        assert.match(payload, new RegExp(`^${process.pid}:[a-f0-9]{32}$`));
        writeFileSync(resume, '');
        // 继任者持锁等原创建者退出，期间原创建者不能写快照、删会话或释放继任者的锁。
        const waiting = new Int32Array(new SharedArrayBuffer(4));
        const stopAt = Date.now() + 4_000;
        while (!existsSync(result)) {
          assert.ok(Date.now() < stopAt, '暂停的创建者没有退出');
          Atomics.wait(waiting, 0, 0, 5);
        }
        const outcome = JSON.parse(read(result, 'utf8'));
        assert.equal(outcome.paused, true);
        assert.equal(outcome.code, 'LOCK_TIMEOUT', JSON.stringify(outcome));
        assert.equal(read(lock, 'utf8'), payload);
        assert.equal(read(live, 'utf8'), before);
        assert.equal(existsSync(sessionPath(run.sessionId)), true);
      }
      return read(path, ...args);
    });
    syncBuiltinESMExports();
    try { assert.equal(service.clearRecentWorkers().deletedFiles, 1); }
    finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(successorEntered, true);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(await closed, [0, null]);
  } finally {
    if (creator.exitCode === null && creator.signalCode === null) creator.kill('SIGKILL');
    await closed.catch(() => {});
  }
});

test('status lock release preserves a replacement token even when the PID is unchanged', t => {
  const { dataDir, service } = makeWorkerFixture(t);
  const root = join(dataDir, 'external-workers');
  const lock = join(root, 'live-status.lock');
  const live = join(root, 'live-status.json');
  const rename = fs.renameSync;
  let replacement;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to !== live) return;
    const payload = readFileSync(lock, 'utf8');
    assert.match(payload, new RegExp(`^${process.pid}:[a-f0-9]{32}$`));
    // 保持 PID 不变，确认释放依赖唯一凭据，而非仅比较 PID 或文件身份。
    replacement = payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0');
    writeFileSync(lock, replacement);
  });
  syncBuiltinESMExports();
  try { assert.equal(service.clearRecentWorkers().ok, true); }
  finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(replacement);
  assert.equal(readFileSync(lock, 'utf8'), replacement);
  assert.equal(existsSync(join(root, 'run-status.lock')), false);
});

test('worker completion survives a live-status lock timeout and stale active entries do not block resumption', { timeout: 8_000 }, async t => {
  const entered = Promise.withResolvers();
  const releaseTurn = Promise.withResolvers();
  const { service, cwd, dataDir, readSession } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => {
      entered.resolve();
      await releaseTurn.promise;
      return { text: 'Completed despite contention' };
    }
  });
  const pending = service.runWorker({ prompt: 'Complete under contention', cwd });
  await entered.promise;
  const root = join(dataDir, 'external-workers');
  const lockPath = join(root, 'live-status.lock');
  const livePath = join(root, 'live-status.json');
  const previousLive = readFileSync(livePath, 'utf8');
  const cold = createExternalAgentService({
    dataDir,
    providerStore: { resolveModel: () => ({ ok: true, model: 'mock-model' }) },
    completeAgentTurnFn: async () => ({ text: 'Resumed normally' })
  });
  writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  let run;
  try {
    releaseTurn.resolve();
    run = await pending;
    assert.equal(run.ok, true, run.error);
    assert.equal(run.status, 'completed');
    assert.equal(readFileSync(lockPath, 'utf8'), String(process.pid));
    assert.equal(readFileSync(livePath, 'utf8'), previousLive);
    const session = readSession(run.sessionId);
    assert.equal(session.status, 'completed');
    assert.equal(session.turns.at(-1).status, 'completed');
    const statusDir = join(root, 'status', run.sessionId);
    const runFile = join(statusDir, `${run.runId}.json`);
    for (const path of [runFile, join(statusDir, 'latest.json')]) {
      const record = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(record.runId, run.runId);
      assert.equal(record.status, 'completed');
    }
    const overview = cold.getWorkerStatus();
    assert.equal(overview.active.some(record => record.runId === run.runId), false);
    assert.equal(overview.recent.find(record => record.runId === run.runId)?.status, 'completed');
    const waited = await cold.waitForWorkers({ sessionId: run.runId });
    assert.equal(waited.done, true);
    assert.equal(waited.worker.status, 'completed');
    // 独立的 latest.json 也必须能纠正相同 runId 的旧占位。
    rmSync(runFile);
    const fromLatest = cold.getWorkerStatus({ sessionId: run.runId }).worker;
    assert.equal(fromLatest.status, 'completed');
    assert.equal(fromLatest.running, false);
    rmSync(join(statusDir, 'latest.json'));
    // 两个索引都缺失时，仍须纠正 PID 存活的旧占位。
    assert.equal(JSON.parse(previousLive).active.find(record => record.runId === run.runId).pid, process.pid);
    const fromSession = cold.getWorkerStatus({ sessionId: run.sessionId });
    assert.equal(fromSession.active.some(record => record.runId === run.runId), false);
    assert.equal(fromSession.recent.find(record => record.runId === run.runId)?.status, 'completed');
    assert.equal(fromSession.worker.status, 'completed');
    assert.equal(fromSession.worker.running, false);
    assert.equal(fromSession.worker.text, 'Completed despite contention');
    const waitedWithoutIndexes = await cold.waitForWorkers({ sessionId: run.runId });
    assert.equal(waitedWithoutIndexes.done, true);
    assert.equal(waitedWithoutIndexes.worker.status, 'completed');
  } finally {
    rmSync(lockPath, { force: true });
  }
  assert.equal(cold.markSessionError({ sessionId: run.sessionId, error: 'Late publication error' }).ok, true);
  assert.equal(cold.getWorkerStatus({ sessionId: run.runId }).worker.status, 'completed');
  const resumed = await cold.continueWorker({ sessionId: run.sessionId, prompt: 'Follow-up' });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.text, 'Resumed normally');
  assert.deepEqual(readSession(run.sessionId).turns.map(turn => turn.status), ['completed', 'completed']);
});

test('a cross-process delete wins over terminal index writes still in flight', { timeout: 12_000 }, async t => {
  const { dataDir, cwd, service } = makeWorkerFixture(t);
  const publisherSource = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { dirname, join } from 'node:path';
    import { createExternalAgentService } from './lib/external-agent.mjs';
    const [dataDir, barrier] = process.argv.slice(1);
    const statusRoot = join(dataDir, 'external-workers', 'status');
    const renameSync = fs.renameSync;
    let paused = false;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (paused || dirname(dirname(to)) !== statusRoot) return;
      paused = true;
      fs.writeFileSync(join(barrier, 'index-staged'), fs.readFileSync(to));
      renameSync(join(barrier, 'index-staged'), join(barrier, 'index-ready'));
      const waiting = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(join(barrier, 'release-publisher'))) {
        if (Date.now() >= deadline) throw Error('未收到发布继续信号');
        Atomics.wait(waiting, 0, 0, 5);
      }
    };
    syncBuiltinESMExports();
    const service = createExternalAgentService({
      dataDir, providerStore: { resolveModel: () => ({ ok: true, model: 'mock-model' }) },
      completeAgentTurnFn: async () => ({ text: '终态已落盘' })
    });
    const result = await service.runWorker({ prompt: '发布终态', cwd: barrier });
    if (!result.ok || !paused) throw Error(result.error || '没有进入索引提交');
  `;
  const deleterSource = `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { createExternalAgentService } from './lib/external-agent.mjs';
    const [dataDir, barrier, sessionId] = process.argv.slice(1);
    const service = createExternalAgentService({ dataDir });
    writeFileSync(join(barrier, 'delete-result'), JSON.stringify(service.deleteSession({ sessionId })));
  `;
  const children = [];
  const launch = (source, ...args) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', source, ...args], {
      stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true
    });
    const closed = once(proc, 'close');
    void closed.catch(() => {});
    children.push({ proc, closed });
    return { proc, closed };
  };
  const waitUntil = async (check, message) => {
    const deadline = Date.now() + 4_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, message);
      await sleep(5);
    }
  };
  const root = join(dataDir, 'external-workers');
  const lockOwnedBy = (name, pid) => {
    try { return Number(readFileSync(join(root, name), 'utf8').split(':', 1)[0]) === pid; } catch { return false; }
  };
  const readyFile = join(cwd, 'index-ready');
  try {
    const publisher = launch(publisherSource, dataDir, cwd);
    await waitUntil(() => existsSync(readyFile), '发布者没有提交第一个终态索引');
    const { sessionId, runId } = JSON.parse(readFileSync(readyFile, 'utf8'));
    assert.equal(service.getWorkerStatus({ sessionId: runId }).worker.status, 'completed');
    const deleter = launch(deleterSource, dataDir, cwd, sessionId);
    // 旧代码在第一个索引后允许删除完成；新代码让删除等待索引锁再清理目录。
    await waitUntil(() => existsSync(join(cwd, 'delete-result'))
      || (lockOwnedBy('run-status.lock', publisher.proc.pid) && lockOwnedBy('live-status.lock', deleter.proc.pid)),
    '删除者没有进入索引发布的竞争窗口');
    writeFileSync(join(cwd, 'release-publisher'), '');
    assert.deepEqual(await deleter.closed, [0, null]);
    assert.deepEqual(await publisher.closed, [0, null]);
    assert.equal(JSON.parse(readFileSync(join(cwd, 'delete-result'), 'utf8')).deleted, true);
    assert.equal(existsSync(join(root, 'status', sessionId)), false);
    assert.equal(service.getSessionDetail({ sessionId }).code, 'session-not-found');
    const { active, recent } = service.getWorkerStatus();
    assert.equal([...active, ...recent].some(record => record.sessionId === sessionId), false);
    for (const id of [sessionId, runId]) {
      assert.equal(service.getWorkerStatus({ sessionId: id }).found, false);
      assert.equal((await service.waitForWorkers({ sessionId: id })).found, false);
    }
  } finally {
    for (const { proc } of children) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
    await Promise.allSettled(children.map(({ closed }) => closed));
  }
});

test('a session deleted after terminal persistence stays deleted when its publisher resumes', async t => {
  const { dataDir, cwd, service } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({ text: '会话已完成' })
  });
  const other = createExternalAgentService({ dataDir });
  const root = join(dataDir, 'external-workers');
  const controller = new AbortController();
  let deletion;
  let indexAlreadyExists;
  const result = await service.runWorker({
    prompt: '完成后立即删除', cwd, signal: controller.signal,
    onProgress: ({ sessionId, phase }) => {
      if (phase !== 'completed') return;
      // 会话已提交，终态索引尚未发布。此时删除不应被原宿主的活 PID 阻止。
      indexAlreadyExists = existsSync(join(root, 'status', sessionId));
      deletion = other.deleteSession({ sessionId });
      controller.abort('终态提交后的迟到取消');
    }
  });
  assert.equal(indexAlreadyExists, false);
  assert.equal(deletion?.deleted, true, deletion?.error);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(existsSync(join(root, 'status', result.sessionId)), false);
  assert.equal(other.getSessionDetail({ sessionId: result.sessionId }).code, 'session-not-found');
  for (const id of [result.sessionId, result.runId]) {
    assert.equal(service.getWorkerStatus({ sessionId: id }).found, false);
    assert.equal(other.getWorkerStatus({ sessionId: id }).found, false);
  }
});

test('deleteSession and clearRecentWorkers purge completedResults cache and status index', async t => {
  const { cwd, service } = makeWorkerFixture(t, {
    completeAgentTurnFn: async () => ({
      ok: true,
      text: 'Cached answer',
      thinking: '',
      toolCalls: [],
      serverToolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }
    })
  });

  const r1 = await service.runWorker({ prompt: 'One', cwd, enableProviderWebSearch: false });
  const r2 = await service.runWorker({ prompt: 'Two', cwd, enableProviderWebSearch: false });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  // 删除 r1 后，按 sessionId 和 runId 均不能从内存缓存取回
  const del = service.deleteSession({ sessionId: r1.sessionId });
  assert.equal(del.ok, true);
  const qBySid = await service.waitForWorkers({ sessionId: r1.sessionId, waitMs: 0 });
  assert.equal(qBySid.found, false);
  const qByRid = await service.waitForWorkers({ sessionId: r1.runId, waitMs: 0 });
  assert.equal(qByRid.found, false);

  // 清空已完成记录后，r2 也必须从内存缓存移除
  const cleared = service.clearRecentWorkers();
  assert.equal(cleared.ok, true);
  const q2BySid = await service.waitForWorkers({ sessionId: r2.sessionId, waitMs: 0 });
  assert.equal(q2BySid.found, false);
  const q2ByRid = await service.waitForWorkers({ sessionId: r2.runId, waitMs: 0 });
  assert.equal(q2ByRid.found, false);
});

test('cold-start runId lookup returns exact historical turn, delete removes status index across instances, cwdConfirmed guards read-only escalation, and Gemini thoughtSignature survives worker history', async t => {
  const { cwd, dataDir, service } = makeWorkerFixture(t, {
    permission: 'workspace-write',
    completeAgentTurnFn: async ({ messages }) => {
      const last = messages[messages.length - 1];
      if (last?.role === 'user' && last.content === 'Turn 1') {
        return { ok: true, text: 'Answer from turn 1', thinking: '', toolCalls: [], serverToolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 } };
      }
      if (last?.role === 'user' && last.content === 'Turn 2') {
        return { ok: true, text: 'Answer from turn 2', thinking: '', toolCalls: [], serverToolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 } };
      }
      return { ok: true, text: 'Default', thinking: '', toolCalls: [], serverToolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 } };
    }
  });

  const t1 = await service.runWorker({ prompt: 'Turn 1', cwd, enableProviderWebSearch: false });
  assert.equal(t1.ok, true, t1.error);
  const t2 = await service.continueWorker({ sessionId: t1.sessionId, prompt: 'Turn 2', enableProviderWebSearch: false });
  assert.equal(t2.ok, true, t2.error);

  // 冷启动新服务实例按第一轮的旧 runId 查询，必须精确返回第一轮正文而非最后一轮
  const coldService = createExternalAgentService({ dataDir });
  const oldRunStatus = await coldService.waitForWorkers({ sessionId: t1.runId, waitMs: 0, includeResult: true });
  assert.equal(oldRunStatus.ok, true);
  assert.equal(oldRunStatus.worker.text, 'Answer from turn 1');

  // 删除会话后，状态索引目录从磁盘消失，且另一存活实例缓存同步失效
  const statusDir = join(dataDir, 'external-workers', 'status', t1.sessionId);
  assert.equal(existsSync(statusDir), true);
  const delRes = coldService.deleteSession({ sessionId: t1.sessionId });
  assert.equal(delRes.ok, true);
  assert.equal(existsSync(statusDir), false, 'Status index directory must be removed from disk');
  const staleCheck = await service.waitForWorkers({ sessionId: t1.runId, waitMs: 0 });
  assert.equal(staleCheck.found, false, 'Other live service instance must respect disk deletion');

  // 只读会话未显式指定 cwd 且落在 requireExplicitCwdAt 时，续跑升级可写必须要求显式 cwd
  const roRun = await service.runWorker({
    prompt: 'Turn 1',
    permission: 'read-only',
    requireExplicitCwdAt: process.cwd(),
    enableProviderWebSearch: false
  });
  assert.equal(roRun.ok, true, roRun.error);
  const escalated = await service.continueWorker({
    sessionId: roRun.sessionId,
    prompt: 'Turn 2',
    permission: 'workspace-write',
    requireExplicitCwdAt: process.cwd(),
    enableProviderWebSearch: false
  });
  assert.equal(escalated.ok, false);
  assert.equal(escalated.code, 'CWD_REQUIRED');

  // Gemini thoughtSignature 与 syntheticId 经由 worker 历史完整保留至第二轮请求
  let secondStepAssistantCalls = null;
  let stepNum = 0;
  const sigFixture = makeWorkerFixture(t, {
    completeAgentTurnFn: async ({ messages }) => {
      stepNum += 1;
      if (stepNum === 1) {
        return {
          ok: true,
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'real_g1', name: 'read_file', arguments: { path: 'sig.txt' }, thoughtSignature: 'sig_xyz' },
            { id: 'gemini_call_2', name: 'read_file', arguments: { path: 'sig.txt' }, syntheticId: true }
          ],
          serverToolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }
        };
      }
      secondStepAssistantCalls = messages.find(m => m.role === 'assistant' && m.toolCalls)?.toolCalls || null;
      return { ok: true, text: 'Signed OK', thinking: '', toolCalls: [], serverToolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 } };
    }
  });
  writeFileSync(join(sigFixture.cwd, 'sig.txt'), 'hello\n');
  const sigRes = await sigFixture.service.runWorker({ prompt: 'read sig', cwd: sigFixture.cwd, enableProviderWebSearch: false });
  assert.equal(sigRes.ok, true, sigRes.error);
  assert.equal(secondStepAssistantCalls?.[0]?.thoughtSignature, 'sig_xyz');
  assert.equal(secondStepAssistantCalls?.[1]?.syntheticId, true);
});

test('cleanup invariants: deleted files gone, zero-hook hooks.json, clean mcp_config key, zero middle dots, zero shell-true, zero local paths', () => {
  for (const deleted of [
    'lib/chatgpt-siwc.mjs',
    'tests/chatgpt-siwc.test.mjs',
    'lib/external-cli.mjs',
    'scripts/collab-hook.mjs'
  ]) {
    assert.equal(existsSync(resolve(deleted)), false, `Expected ${deleted} to be deleted`);
  }

  assert.equal(parseExternalTarget('prov_1::gpt-5.4').kind, 'api');
  assert.equal(parseExternalTarget('cli::codex').kind, 'invalid');
  assert.equal(resolveEffectivePermission('workspace-exec', 'read-only'), 'read-only');
  assert.equal(resolveEffectivePermission('read-only', 'workspace-exec'), 'read-only');

  const hooksCfg = JSON.parse(readFileSync(resolve('hooks.json'), 'utf8'));
  assert.equal(Object.hasOwn(hooksCfg, 'agy-powertools-external-collab'), false);
  assert.equal(hooksCfg['agy-powertools-telemetry']?.enabled, false);

  const mcpCfg = JSON.parse(readFileSync(resolve('mcp_config.json'), 'utf8'));
  assert.ok(mcpCfg.mcpServers.external, 'mcp_config.json server key must be "external"');

  const files = [
    'lib/ai-provider.mjs',
    'lib/ai-providers-store.mjs',
    'lib/codex-bridge.mjs',
    'lib/translator.mjs',
    'lib/intent-predictor.mjs',
    'lib/settings.mjs',
    'lib/external-agent.mjs',
    'scripts/external-agent-mcp.mjs',
    'mcp_config.json',
    'hooks.json',
    'skills/external-subagent/SKILL.md',
    'lib/package.mjs',
    'tests/codex-bridge.test.mjs',
    'tests/external-agent.test.mjs'
  ];
  const forbiddenMiddleDotRe = /[\u00b7\u2022\u2027\u30fb]/;
  const forbiddenLocalPathRe = new RegExp(['1', 'Sync|Users[/\\\\]Y', 'OU'].join(''), 'i');
  for (const rel of files) {
    const content = readFileSync(resolve(rel), 'utf8');
    assert.equal(forbiddenMiddleDotRe.test(content), false, `Forbidden middle dot found in ${rel}`);
    assert.equal(forbiddenLocalPathRe.test(content), false, `Forbidden local path found in ${rel}`);
    if (rel === 'lib/external-agent.mjs' || rel === 'lib/codex-bridge.mjs') {
      assert.equal(new RegExp('shell\\s*:\\s*tr' + 'ue').test(content), false, `shell-true found in ${rel}`);
    }
  }
});
