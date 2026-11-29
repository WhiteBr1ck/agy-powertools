import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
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
  resolveSafeWorkspacePath
} from '../lib/external-agent.mjs';

function makeTempDir(prefix = 'agy-ext-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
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
      assert.equal(cmdDirect.ok, true);
      const parsed = JSON.parse(cmdDirect.output.trim());
      assert.equal(parsed.openai, false);
      assert.equal(parsed.aws, false);

      // Command string executed cleanly via pwsh/powershell on Windows or /bin/sh on POSIX
      const cmdString = await executeWorkspaceTool({
        name: 'run_command',
        args: { command: 'node -e "console.log(1+1)"' },
        workspaceRoot: ws,
        permission: 'workspace-exec'
      });
      assert.equal(cmdString.ok, true);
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
      maxTokens: 258400,
      usedPercent: 23.3,
      cachedTokens: 30100,
      newInputTokens: 30100,
      cacheHitPercent: 50
    });
    assert.equal(runRes.speedTps, 139.3);
    assert.deepEqual(seenToolNames[0], ['list_dir', 'glob_files', 'search_files', 'read_file', 'edit_file', 'write_file']);

    // Verify live-status.json persisted contextWindow & speedTps
    const liveAfterRun = service.getWorkerStatus({ sessionId: runRes.sessionId });
    assert.equal(liveAfterRun.worker.contextWindow.usedPercent, 23.3);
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
    assert.equal(detailAfterRun.session.contextWindow.usedPercent, 23.3);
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

test('scripts/external-agent-mcp.mjs exposes exact 4 clean Direct-API/async tools and enforces disabled state over stdio JSON-RPC', async () => {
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
      const timer = setTimeout(() => rejectPromise(new Error(`RPC timeout for ${msg.method}`)), 8000);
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
  assert.equal(estimateModelContextWindow('cpa/gpt-6.2-astra'), 258_400);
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
      maxTokens: 258400,
      usedPercent: 23.3,
      cachedTokens: 30100,
      newInputTokens: 30100,
      cacheHitPercent: 50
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
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/json' },
          async json() { return JSON.parse(body); },
          async text() { return body; }
        };
      }
    });
    const wiredAsk = await wiredService.ask({ prompt: 'Search live' });
    assert.equal(wiredAsk.ok, true);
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
        seenRequests.push({ timeoutMs: req.timeoutMs, idleTimeoutMs: req.idleTimeoutMs, stream: req.stream });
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
    assert.equal(seenRequests[0].idleTimeoutMs, 120_000);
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
