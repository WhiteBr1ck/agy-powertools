import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  buildAgyChildEnv,
  clearAgyCaches,
  discoverAgyBinary,
  isValidAgyModel,
  listAgyModels,
  parseAgyModelsOutput,
  runAgyTitlePrompt
} from '../lib/agy-cli-bridge.mjs';

test('isValidAgyModel accepts valid agy slugs and rejects unsafe values', () => {
  assert.equal(isValidAgyModel('gemini-4-hydrogen-medium'), true);
  assert.equal(isValidAgyModel('claude-opus-5-5-low'), true);
  assert.equal(isValidAgyModel(''), false);
  assert.equal(isValidAgyModel('-bad-flag'), false);
  assert.equal(isValidAgyModel('bad\nmodel'), false);
  assert.equal(isValidAgyModel('model with spaces'), false);
});

test('buildAgyChildEnv strips Antigravity and Electron host variables and sets NO_COLOR=1', () => {
  const env = buildAgyChildEnv({
    PATH: '/usr/bin',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42000',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
    ANTIGRAVITY_PROJECT_ID: 'proj-1',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    HOME: '/home/tester'
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/tester');
  assert.equal(env.NO_COLOR, '1');
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_PROJECT_ID',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT'
  ]) {
    assert.equal(Object.hasOwn(env, key), false);
  }
});

test('parseAgyModelsOutput parses tab-separated model lines and ignores status headers', () => {
  const raw = [
    'Fetching available models...',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-4-hydrogen-medium\tDuplicate',
    '-invalid\tIgnored'
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(raw), [
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' }
  ]);
});

test('discoverAgyBinary and listAgyModels handle available and missing binaries', async () => {
  clearAgyCaches();
  const winMissing = await discoverAgyBinary({
    force: true,
    platform: 'win32',
    env: { PATH: '' },
    home: 'C:\\Users\\tester',
    isRunnableFn: () => false
  });
  assert.equal(winMissing.available, false);

  const calls = [];
  const winFound = await listAgyModels({
    force: true,
    platform: 'win32',
    env: { PATH: 'C:\\agy\\bin', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
    home: 'C:\\Users\\tester',
    isRunnableFn: p => p.toLowerCase().endsWith('agy.exe'),
    execFileFn: async (bin, args) => {
      calls.push([bin, args]);
      return { stdout: 'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n' };
    }
  });
  assert.equal(winFound.available, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ['models']);
  assert.deepEqual(winFound.models, [{ id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' }]);
});

test('runAgyTitlePrompt streams NDJSON input, parses structured_output, and cleans ephemeral conversation', async () => {
  const spawned = [];
  const cleaned = [];
  const convId = '11111111-2222-3333-4444-555555555555';

  const result = await runAgyTitlePrompt({
    binaryPath: '/usr/local/bin/agy',
    model: 'gemini-4-hydrogen-medium',
    system: 'Format title concisely.',
    prompt: 'Fix proxy startup failure',
    cwd: process.cwd(),
    env: { PATH: '/usr/local/bin', ELECTRON_RUN_AS_NODE: '1', ANTIGRAVITY_CSRF_TOKEN: 'secret' },
    spawnFn: (bin, args, opts) => {
      spawned.push({ bin, args, opts });
      const child = new EventEmitter();
      child.pid = 999999;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      let stdinBuf = '';
      child.stdin.on('data', chunk => { stdinBuf += chunk.toString('utf8'); });
      child.stdin.on('end', () => {
        spawned[0].stdinText = stdinBuf;
        child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId })}\n`);
        child.stdout.write(`${JSON.stringify({
          event: 'result',
          result: {
            conversation_id: convId,
            status: 'SUCCESS',
            response: '{"title":"修复代理启动失败"}',
            structured_output: { title: '修复代理启动失败' }
          }
        })}\n`);
        child.stdout.end();
        child.exitCode = 0;
        child.emit('exit', 0);
        child.emit('close', 0);
      });
      return child;
    },
    execFileFn: async (bin, args) => {
      cleaned.push([bin, args]);
      return { stdout: 'Deleted 1 conversation(s)', stderr: '' };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, '修复代理启动失败');
  assert.equal(result.conversationId, convId);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.shell, false);
  assert.equal(Object.hasOwn(spawned[0].opts.env, 'ELECTRON_RUN_AS_NODE'), false);
  assert.equal(Object.hasOwn(spawned[0].opts.env, 'ANTIGRAVITY_CSRF_TOKEN'), false);
  const sentTurn = JSON.parse(spawned[0].stdinText.trim());
  assert.equal(sentTurn.event, 'user');
  assert.match(sentTurn.message.content, /Fix proxy startup failure/);
  assert.deepEqual(cleaned, [['/usr/local/bin/agy', ['conversations', 'clean', '-y', convId]]]);
});

test('runAgyTitlePrompt returns agy-cli-unavailable when binary cannot be found', async () => {
  clearAgyCaches();
  const res = await runAgyTitlePrompt({
    model: 'gemini-4-hydrogen-medium',
    prompt: 'Hello',
    platform: 'linux',
    env: { PATH: '' },
    home: '/tmp/nonexistent-home',
    isRunnableFn: () => false
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'agy-cli-unavailable');
});

test('discoverAgyBinary honors isRunnableFn on PATH, ignores win32 .cmd, and skips cache for custom probe', async () => {
  clearAgyCaches();
  const onlyCmd = await discoverAgyBinary({
    platform: 'win32',
    env: { PATH: 'C:\\custom\\bin' },
    home: 'C:\\Users\\tester',
    isRunnableFn: p => p.toLowerCase().endsWith('agy.cmd')
  });
  assert.equal(onlyCmd.available, false);

  const pathExe = await discoverAgyBinary({
    platform: 'win32',
    env: { PATH: 'C:\\first\\bin;C:\\second\\bin', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
    home: 'C:\\Users\\tester',
    isRunnableFn: p => p === 'C:\\second\\bin\\agy.exe'
  });
  assert.equal(pathExe.available, true);
  assert.equal(pathExe.fromPath, true);
  assert.equal(pathExe.path, 'C:\\second\\bin\\agy.exe');

  const noCachePollute = await discoverAgyBinary({
    platform: 'win32',
    env: { PATH: 'C:\\second\\bin' },
    home: 'C:\\Users\\tester',
    isRunnableFn: () => false
  });
  assert.equal(noCachePollute.available, false);
});

test('runAgyTitlePrompt parses final result NDJSON line without trailing newline and still cleans up', async () => {
  const cleaned = [];
  const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const result = await runAgyTitlePrompt({
    binaryPath: '/usr/local/bin/agy',
    model: 'gemini-4-hydrogen-medium',
    prompt: 'Fix trailing line flush',
    cwd: process.cwd(),
    spawnFn: () => {
      const child = new EventEmitter();
      child.pid = 888888;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.emit('close', null); };
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: convId,
            status: 'SUCCESS',
            structured_output: { title: '修复尾行刷新' }
          }
        }));
        child.stdout.end();
        child.exitCode = 0;
        child.emit('exit', 0);
        child.emit('close', 0);
      });
      return child;
    },
    execFileFn: async (bin, args) => {
      cleaned.push([bin, args]);
      return { stdout: '', stderr: '' };
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, '修复尾行刷新');
  assert.deepEqual(cleaned, [['/usr/local/bin/agy', ['conversations', 'clean', '-y', convId]]]);
});
