import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  buildClaudeChildEnv, buildClaudeResumeCommand, clearClaudeCaches, detectClaudeBinary,
  isValidClaudeEffort, isValidClaudeModel, isValidClaudeSessionId, listClaudeModels, runClaudeExec
} from '../lib/claude-bridge.mjs';

const fixtureProgram = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(readFileSync(process.env.AGY_TEST_VERSION, 'utf8') + ' (Claude Code)');
  process.exit(0);
}
const prompt = readFileSync(0, 'utf8');
writeFileSync(process.env.AGY_TEST_TRACE, JSON.stringify({
  args, prompt, cwd: process.cwd(), nested: process.env.CLAUDECODE,
  entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT, url: process.env.ANTHROPIC_BASE_URL,
  noColor: process.env.NO_COLOR
}));
const model = 'claude-sonnet-example';
const session_id = '00000000-0000-4000-8000-000000000001';
const emit = message => process.stdout.write(JSON.stringify({ session_id, ...message }) + '\\n');
const usage = { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 6 };
emit({ type: 'system', subtype: 'init', model });
if (prompt === 'wait') {
  setInterval(() => {}, 1000);
} else if (prompt === 'wait on child') {
  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  // Reap the descendant before exiting so the test can distinguish it from a zombie.
  process.on('SIGTERM', () => {});
  descendant.once('exit', () => process.exit(0));
  writeFileSync(process.env.AGY_TEST_DESCENDANT, String(descendant.pid));
  emit({ type: 'tool_progress' });
} else {
  process.stdout.write('non-JSON diagnostic\\n');
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', model, usage } } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial text' } } });
  emit({ type: 'assistant', message: { id: 'msg_1', model, usage, content: [
    { type: 'thinking', thinking: 'Thought' },
    { type: 'tool_use', id: 'edit_1', name: 'Edit', input: { file_path: 'src/updated.js' } },
    { type: 'tool_use', id: 'edit_2', name: 'Write', input: { file_path: 'failed.txt' } }
  ] } });
  emit({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'edit_1' },
    { type: 'tool_result', tool_use_id: 'edit_2', is_error: true, content: 'Denied' }
  ] } });
  emit({ type: 'assistant', message: { id: 'msg_2', model, usage, content: [{ type: 'text', text: 'Assistant answer' }] } });
  emit({ type: 'assistant', session_id: 'nested-session', parent_tool_use_id: 'agent_1',
    message: { id: 'msg_nested', model: 'haiku', usage: { input_tokens: 777, output_tokens: 888 },
      content: [{ type: 'text', text: 'Nested answer' }] } });
  const is_error = prompt === 'business error';
  process.stdout.write(JSON.stringify({
    type: 'result', subtype: is_error ? 'error_during_execution' : 'success',
    is_error, session_id, result: is_error ? 'Claude reported an error' : 'Final answer',
    duration_ms: 900, duration_api_ms: 600,
    usage: { input_tokens: 20, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 12 },
    modelUsage: { [model]: { contextWindow: 1000000 } }
  }));
}
`;

function fixture(t, { onPath = true } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-claude-')));
  t.after(() => {
    clearClaudeCaches();
    rmSync(home, { recursive: true, force: true });
  });
  const windows = process.platform === 'win32';
  const roaming = join(home, 'roaming');
  const bin = onPath ? join(home, 'test bin') : (windows ? join(roaming, 'npm') : join(home, '.local', 'bin'));
  mkdirSync(bin, { recursive: true });
  const binPath = join(bin, windows ? 'claude.cmd' : 'claude');
  if (windows) {
    writeFileSync(binPath, '@exit /b 99');
    const entry = join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, fixtureProgram);
  } else {
    writeFileSync(binPath, fixtureProgram, { mode: 0o755 });
  }
  const versionFile = join(home, 'version');
  const trace = join(home, 'trace.json');
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: join(home, 'local'),
    PATH: [onPath ? bin : '', dirname(process.execPath), '/usr/bin', '/bin'].filter(Boolean).join(delimiter),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk', ANTHROPIC_BASE_URL: 'https://example.test',
    AGY_TEST_VERSION: versionFile, AGY_TEST_TRACE: trace,
    AGY_TEST_DESCENDANT: join(home, 'descendant')
  };
  writeFileSync(versionFile, '2.1.259');
  return { binPath, cwd: home, env, home, versionFile, readTrace: () => JSON.parse(readFileSync(trace, 'utf8')) };
}

test('Claude validates model, effort and session arguments and preserves the user environment', () => {
  for (const model of ['default', 'claude-sonnet-4[1m]', 'provider/CaseSensitive', 'a'.repeat(200)]) {
    assert.equal(isValidClaudeModel(model), true);
  }
  for (const model of ['', ' ', '--model', ' --model', 'x\n', 'x\u0080', 'a'.repeat(201), null]) {
    assert.equal(isValidClaudeModel(model), false);
  }
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) assert.equal(isValidClaudeEffort(level), true);
  assert.equal(isValidClaudeEffort('ultra'), false);
  assert.equal(isValidClaudeSessionId('a-b_123'), true);
  for (const sessionId of ['-a', 'a b', 'a\n', 'a;echo', 'a/b', 'a'.repeat(129)]) {
    assert.equal(buildClaudeResumeCommand(sessionId), '');
  }
  const base = { CLAUDECODE: '1', Claude_Code_Entrypoint: 'sdk', PATH: 'path', ANTHROPIC_BASE_URL: 'url', NO_COLOR: '0' };
  assert.deepEqual(buildClaudeChildEnv(base), { PATH: 'path', ANTHROPIC_BASE_URL: 'url', NO_COLOR: '1' });
  assert.equal(base.CLAUDECODE, '1');
});

test('Claude detects PATH and common installation paths and refreshes its cached version', async t => {
  const options = fixture(t);
  const first = await detectClaudeBinary(options);
  assert.deepEqual(first, { available: true, version: '2.1.259', path: options.binPath, fromPath: true, source: 'claude-cli' });
  writeFileSync(options.versionFile, '2.1.260-rc.1');
  assert.equal((await detectClaudeBinary(options)).version, '2.1.259');
  assert.equal((await detectClaudeBinary({ ...options, force: true })).version, '2.1.260-rc.1');
  clearClaudeCaches();
  writeFileSync(options.versionFile, '2.1.261');
  assert.equal((await detectClaudeBinary(options)).version, '2.1.261');

  const fallback = fixture(t, { onPath: false });
  const result = await detectClaudeBinary(fallback);
  assert.equal(result.path, fallback.binPath);
  assert.equal(result.fromPath, false);
});

test('Claude catalogs expose only supported model and effort preferences', async t => {
  const options = fixture(t);
  mkdirSync(options.env.CLAUDE_CONFIG_DIR);
  const settings = join(options.env.CLAUDE_CONFIG_DIR, 'settings.json');
  writeFileSync(settings, JSON.stringify({
    model: 'claude-sonnet-example', effortLevel: 'xhigh',
    env: { ANTHROPIC_API_KEY: 'fixture-secret' }, apiKeyHelper: 'fixture-helper'
  }));
  const catalog = await listClaudeModels(options);
  assert.equal(catalog.defaultModel, 'claude-sonnet-example');
  assert.equal(catalog.defaultEffort, 'xhigh');
  assert.deepEqual(catalog.models.map(m => m.model), ['default', 'opus', 'sonnet', 'haiku', 'claude-sonnet-example']);
  assert.deepEqual(catalog.models[0].supportedReasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.doesNotMatch(JSON.stringify(catalog), /fixture-secret|fixture-helper/);
  writeFileSync(settings, '{"model":"sonnet","effortLevel":"unsupported"}');
  assert.equal((await listClaudeModels(options)).models.length, 4);
  assert.equal((await listClaudeModels(options)).defaultEffort, '');
  writeFileSync(settings, '{ malformed JSON');
  assert.equal((await listClaudeModels(options)).defaultModel, '');
});

test('Claude streams native telemetry, preserves stdin literally, and denies failed edits', async t => {
  const options = fixture(t);
  const updates = [];
  const prompt = '--looks-like-an-option\nA multiline question';
  const result = await runClaudeExec({ ...options, model: 'default', prompt, onProgress: update => updates.push(update) });
  const trace = options.readTrace();
  assert.deepEqual(trace.args, [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', 'plan', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit'
  ]);
  assert.equal(trace.cwd, options.cwd);
  assert.equal(trace.prompt, prompt);
  assert.equal(trace.url, 'https://example.test');
  assert.equal(trace.noColor, '1');
  assert.equal(trace.nested, undefined);
  assert.equal(trace.entrypoint, undefined);
  assert.equal(result.text, 'Final answer');
  assert.equal(result.model, 'claude-sonnet-example');
  assert.equal(result.resumeCommand, 'claude --resume 00000000-0000-4000-8000-000000000001');
  assert.ok(updates.some(update => update.steps.some(step => step.text === 'Nested answer') && update.text === 'Assistant answer'));
  assert.deepEqual(result.usage, { inputTokens: 90, cachedInputTokens: 60, cacheCreationInputTokens: 10, outputTokens: 12, totalTokens: 102 });
  assert.equal(result.lastUsage.inputTokens, 45);
  assert.equal(result.durationMs, 900);
  assert.equal(result.contextWindow.usedTokens, 51);
  assert.equal(result.contextWindow.maxTokens, 1000000);
  assert.equal(result.speedTps, 20);
  assert.deepEqual(result.touchedFiles.map(file => file.path), [join('src', 'updated.js')]);
  assert.equal(result.steps[0].thinking, 'Thought');
  assert.equal(result.steps[2].toolCalls[0].ok, false);
  assert.ok(updates.some(update => update.phase === 'tool'));
  assert.ok(updates.some(update => update.phase === 'answering'));
  assert.ok(updates.some(update => update.eventType === 'user' && update.touchedFiles.length === 1));
});

test('Claude maps permission tiers exactly and passes model, effort, resume and ephemeral independently', async t => {
  const options = fixture(t);
  const common = { ...options, prompt: 'Run', model: 'opus', reasoningEffort: 'max' };
  await assert.rejects(runClaudeExec({ ...common, permission: 'full-access' }), { code: 'unsupported-permission' });
  await assert.rejects(runClaudeExec({ ...common, model: '--model' }), { code: 'invalid-model' });
  await assert.rejects(runClaudeExec({ ...common, sessionId: '--help' }), { code: 'invalid-session-id' });
  await assert.rejects(runClaudeExec({ ...common, reasoningEffort: 'ultra' }), { code: 'invalid-reasoning-effort' });
  for (const [permission, expected] of [
    ['workspace-write', ['--permission-mode', 'acceptEdits', '--disallowedTools', 'Bash']],
    ['workspace-exec', ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']],
    ['full-access', ['--dangerously-skip-permissions']]
  ]) {
    const result = await runClaudeExec({ ...common, permission, permissionCeiling: 'full-access', sessionId: 'safe-id' });
    assert.deepEqual(options.readTrace().args.slice(5), [...expected, '--model', 'opus', '--effort', 'max', '--resume', 'safe-id']);
    assert.ok(result.resumeCommand);
  }
  const ephemeral = await runClaudeExec({ ...common, sessionId: 'safe-id', ephemeral: true });
  assert.deepEqual(options.readTrace().args.slice(-3), ['--resume', 'safe-id', '--no-session-persistence']);
  assert.equal(ephemeral.resumeCommand, '');
});

test('Claude reports result errors, handles both timeouts, and aborts active processes', async t => {
  const options = fixture(t);
  await assert.rejects(runClaudeExec({ ...options, prompt: 'business error' }), { code: 'claude-error', message: 'Claude reported an error' });
  await assert.rejects(runClaudeExec({ ...options, prompt: 'wait', timeoutMs: 120, idleTimeoutMs: 5000 }),
    { code: 'TIMEOUT', message: 'Claude execution timed out' });
  await assert.rejects(runClaudeExec({ ...options, prompt: 'wait', timeoutMs: 5000, idleTimeoutMs: 120 }),
    { code: 'TIMEOUT', message: 'Claude execution stopped producing output' });
  const controller = new AbortController();
  await assert.rejects(runClaudeExec({
    ...options, prompt: 'wait', signal: controller.signal, onProgress: () => controller.abort()
  }), { code: 'ABORT_ERR' });
});

test('Claude abort terminates the POSIX process group and its descendants', { skip: process.platform === 'win32' }, async t => {
  const options = fixture(t);
  const controller = new AbortController();
  await assert.rejects(runClaudeExec({
    ...options, prompt: 'wait on child', signal: controller.signal,
    onProgress: update => {
      if (update.eventType === 'tool_progress') controller.abort();
    }
  }), { code: 'ABORT_ERR' });
  const pid = Number(readFileSync(options.env.AGY_TEST_DESCENDANT, 'utf8'));
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
