import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_CLI_BRIDGE_BASE_URL,
  buildAgyCliPrompt,
  buildAgyRunArgs,
  completeAgyCliText,
  isAgyCliBridgeUrl,
  listAgyCliModels,
  parseAgyModelsOutput,
  streamAgyCliText
} from '../lib/agy-cli-bridge.mjs';
import { calibrateModelReasoningEffort, completeText, listModels, streamText, testConnection } from '../lib/ai-provider.mjs';
import { detectLocalAiProviders } from '../lib/ai-provider-detect.mjs';

function makeFakeBin(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binPath = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  writeFileSync(binPath, '');
  return binPath;
}

function makeFakeSpawn({ stdoutChunks = [], stderrText = '', exitCode = 0, hang = false } = {}) {
  let captured = null;
  const spawnFn = (bin, args, opts) => {
    captured = { bin, args, opts };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit('close', null));
      return true;
    };
    if (!hang) {
      queueMicrotask(() => {
        for (const chunk of stdoutChunks) child.stdout.emit('data', chunk);
        if (stderrText) child.stderr.emit('data', stderrText);
        child.emit('close', exitCode);
      });
    }
    return child;
  };
  return { spawnFn, getCaptured: () => captured };
}

test('isAgyCliBridgeUrl accepts only loopback HTTP /agy-cli/v1 without custom port', () => {
  assert.equal(isAgyCliBridgeUrl(AGY_CLI_BRIDGE_BASE_URL), true);
  assert.equal(isAgyCliBridgeUrl('http://localhost/agy-cli/v1/'), true);
  assert.equal(isAgyCliBridgeUrl('http://127.0.0.1:3425/v1'), false);
  assert.equal(isAgyCliBridgeUrl('http://127.0.0.1:3425/agy-cli/v1'), false);
  assert.equal(isAgyCliBridgeUrl('https://127.0.0.1/agy-cli/v1'), false);
  assert.equal(isAgyCliBridgeUrl('http://example.com/agy-cli/v1'), false);
});

test('parseAgyModelsOutput deduplicates combined model+effort rows and preserves ordered efforts', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
    'gemini-4-neon-medium\tGemini Neon (Medium)',
    'gemini-4-neon-low\tGemini Neon (Low)',
    'gemini-4-carbon-medium\tGemini Carbon (Medium)',
    'gemini-4-carbon-high\tGemini Carbon (High)',
    'gemini-4-carbon-low\tGemini Carbon (Low)',
    'gemini-helium-low\tGemini Helium (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-4-neon-low\tGemini Neon (Low)'
  ].join('\n');
  const parsed = parseAgyModelsOutput(sample, { now: 42 });
  assert.deepEqual(parsed.models, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-pro-orchestrator-neon'
  ]);
  assert.deepEqual(parsed.modelMeta['gemini-4-neon'].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(parsed.modelMeta['gemini-4-carbon'].reasoningEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(parsed.modelMeta['gemini-helium'].reasoningEfforts, ['low']);
  assert.deepEqual(parsed.modelMeta['gemini-pro-orchestrator-neon'].reasoningEfforts, []);
  assert.equal(parsed.modelMeta['gemini-4-neon'].fetchedAt, 42);
});

test('buildAgyCliPrompt wraps system instructions and caps argv length cleanly', () => {
  const wrapped = buildAgyCliPrompt('Output JSON only.', 'Hello');
  assert.ok(wrapped.includes('<instructions>\nOutput JSON only.\n</instructions>'));
  assert.ok(wrapped.includes('<input>\nHello\n</input>'));
  const big = 'A'.repeat(20000) + 'B'.repeat(20000);
  const capped = buildAgyCliPrompt('', big, { maxChars: 26000 });
  assert.ok(capped.length <= 26000);
  assert.ok(capped.includes('...[truncated]...'));
  assert.ok(capped.startsWith('AAAA'));
  assert.ok(capped.endsWith('BBBB'));
});

test('buildAgyRunArgs handles effort forwarding, Auto omission, and fixed-suffix legacy ids', () => {
  const withEffort = buildAgyRunArgs({ model: 'gemini-helium', prompt: 'hi', reasoningEffort: 'low', outputFormat: 'json' });
  assert.equal(withEffort.includes('--effort'), true);
  assert.equal(withEffort[withEffort.indexOf('--effort') + 1], 'low');
  assert.equal(withEffort.includes('--disable-slash-commands'), true);

  const autoEffort = buildAgyRunArgs({ model: 'gemini-helium', prompt: 'hi', reasoningEffort: '', outputFormat: 'json' });
  assert.equal(autoEffort.includes('--effort'), false);

  const fixedLegacy = buildAgyRunArgs({ model: 'gemini-helium-low', prompt: 'hi', reasoningEffort: 'high', outputFormat: 'json' });
  assert.equal(fixedLegacy.includes('--effort'), false);
});

test('listAgyCliModels parses stdout and handles missing binary cleanly', async t => {
  const missing = await listAgyCliModels({ home: tmpdir(), env: { PATH: '' } });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'agy-cli-not-found');

  const binPath = makeFakeBin(t);
  const listed = await listAgyCliModels({
    env: { AGY_CLI_BIN: binPath },
    execFileFn: async () => ({ stdout: 'gemini-helium-low\tGemini Helium (Low)\ngemini-helium-high\tGemini Helium (High)\n' })
  });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.models, ['gemini-helium']);
  assert.deepEqual(listed.modelMeta['gemini-helium'].reasoningEfforts, ['low', 'high']);
});

test('completeAgyCliText handles JSON success, error status, and abort signal', async t => {
  const binPath = makeFakeBin(t);
  const okSpawn = makeFakeSpawn({
    stdoutChunks: [JSON.stringify({ status: 'SUCCESS', response: '  OK  ', finished_reason: 'stop' }) + '\n']
  });
  const res = await completeAgyCliText({
    model: 'gemini-helium',
    prompt: 'Say OK',
    reasoningEffort: 'low',
    includeResponseMetadata: true,
    env: { AGY_CLI_BIN: binPath },
    spawnFn: okSpawn.spawnFn
  });
  assert.deepEqual(res, { text: 'OK', finishReason: 'stop' });
  assert.equal(okSpawn.getCaptured().args.includes('--effort'), true);

  const errSpawn = makeFakeSpawn({
    stdoutChunks: [JSON.stringify({ status: 'ERROR', error: 'quota exceeded' }) + '\n'],
    exitCode: 1
  });
  await assert.rejects(
    completeAgyCliText({ model: 'gemini-helium', prompt: 'Say OK', env: { AGY_CLI_BIN: binPath }, spawnFn: errSpawn.spawnFn }),
    /quota exceeded/
  );

  const ac = new AbortController();
  const hangSpawn = makeFakeSpawn({ hang: true });
  const p = completeAgyCliText({ model: 'gemini-helium', prompt: 'Say OK', env: { AGY_CLI_BIN: binPath }, signal: ac.signal, spawnFn: hangSpawn.spawnFn });
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, err => err.code === 'ABORT_ERR');
});

test('streamAgyCliText emits NDJSON agent_response text_delta chunks and returns combined text', async t => {
  const binPath = makeFakeBin(t);
  const deltas = [];
  const fake = makeFakeSpawn({
    stdoutChunks: [
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hel' } }) + '\n',
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'lo' } }) + '\n',
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Hello' } }) + '\n'
    ]
  });
  const full = await streamAgyCliText({
    model: 'gemini-helium',
    prompt: 'Say Hello',
    env: { AGY_CLI_BIN: binPath },
    onDelta: chunk => deltas.push(chunk),
    spawnFn: fake.spawnFn
  });
  assert.equal(full, 'Hello');
  assert.deepEqual(deltas, ['Hel', 'lo']);
});

test('ai-provider routes AGY_CLI_BRIDGE_BASE_URL without HTTP calls and drops unsupported effort', async () => {
  assert.equal(calibrateModelReasoningEffort('gemini-4-carbon', 'xhigh', { reasoningEfforts: ['low', 'medium', 'high'] }), '');
  const missingEnv = { PATH: '' };
  const listed = await listModels({ protocol: 'openai', baseUrl: AGY_CLI_BRIDGE_BASE_URL, home: tmpdir(), env: missingEnv });
  assert.equal(listed.code, 'agy-cli-not-found');
  const tested = await testConnection({ protocol: 'openai', baseUrl: AGY_CLI_BRIDGE_BASE_URL, home: tmpdir(), env: missingEnv });
  assert.equal(tested.ok, false);
  assert.equal(tested.code, 'agy-cli-not-found');
  await assert.rejects(
    completeText({ protocol: 'openai', baseUrl: AGY_CLI_BRIDGE_BASE_URL, model: 'gemini-helium', prompt: 'hi', home: tmpdir(), env: missingEnv }),
    err => err.code === 'agy-cli-not-found'
  );
  await assert.rejects(
    streamText({ protocol: 'openai', baseUrl: AGY_CLI_BRIDGE_BASE_URL, model: 'gemini-helium', prompt: 'hi', home: tmpdir(), env: missingEnv }),
    err => err.code === 'agy-cli-not-found'
  );
});

test('detectLocalAiProviders includes antigravity-cli only when explicitly injected or unmocked', async () => {
  const skipped = await detectLocalAiProviders({
    home: tmpdir(),
    readFile: async () => { throw new Error('ENOENT'); },
    fetcher: async () => ({ status: 404, ok: false, async text() { return ''; } })
  });
  assert.equal(skipped.providers.some(p => p.id === 'antigravity-cli'), false);

  const detected = await detectLocalAiProviders({
    home: tmpdir(),
    readFile: async () => { throw new Error('ENOENT'); },
    fetcher: async () => ({ status: 404, ok: false, async text() { return ''; } }),
    listAgyCliModelsFn: async () => ({
      ok: true,
      models: ['gemini-helium'],
      modelMeta: { 'gemini-helium': { reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] } }
    })
  });
  assert.equal(detected.providers.length, 1);
  assert.equal(detected.providers[0].id, 'antigravity-cli');
  assert.equal(detected.providers[0].baseUrl, AGY_CLI_BRIDGE_BASE_URL);
  assert.deepEqual(detected.providers[0].models, ['gemini-helium']);
});
