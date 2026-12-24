import assert from 'node:assert/strict';
import http from 'node:http';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BUILTIN_COMPOSER_MODEL,
  BUILTIN_PROVIDER_ID,
  completeWithBuiltinModel,
  fetchBuiltinModels,
  findBuiltinByLabel,
  findBuiltinLevel,
  firstEnabledBuiltin,
  isBuiltinModelRef,
  listHubs,
  lsCall,
  parseBuiltinModelRef,
  parseBuiltinModels,
  pickHub,
  serializeSingleTurnPrompt
} from '../lib/antigravity-ls.mjs';
import { createIntentPredictor, PREDICT_TIMEOUT_MS } from '../lib/intent-predictor.mjs';
import { createPromptEnhancer, ENHANCE_TIMEOUT_MS } from '../lib/prompt-enhancer.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings.mjs';

test('model ref helpers validate antigravity-builtin prefix and control chars', () => {
  assert.equal(isBuiltinModelRef('antigravity-builtin::composer'), true);
  assert.equal(isBuiltinModelRef('antigravity-builtin::claude-sonnet-4'), true);
  assert.equal(isBuiltinModelRef('openai::gpt-4o'), false);
  assert.equal(isBuiltinModelRef(''), false);

  assert.deepEqual(parseBuiltinModelRef('antigravity-builtin::claude-4-high'), {
    ok: true,
    providerId: BUILTIN_PROVIDER_ID,
    model: 'claude-4-high'
  });
  assert.equal(parseBuiltinModelRef('antigravity-builtin::').ok, false);
  assert.equal(parseBuiltinModelRef('antigravity-builtin::bad\nname').ok, false);
  assert.equal(parseBuiltinModelRef('custom::abc').ok, false);
});

test('listHubs filters dead pids, invalid files, oversized files, and sorts by mtimeMs desc', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-ls-hubs-'));
  try {
    const dir = join(home, '.gemini', 'antigravity', 'daemon');
    mkdirSync(dir, { recursive: true });

    const oldFile = join(dir, 'hub_1001.json');
    const newFile = join(dir, 'hub_1002.json');
    const deadFile = join(dir, 'hub_1003.json');
    const badJson = join(dir, 'hub_1004.json');
    const bigFile = join(dir, 'hub_1005.json');
    const noToken = join(dir, 'hub_1006.json');
    const otherName = join(dir, 'other.json');
    const symlinkTarget = join(home, 'target_hub.json');
    const symlinkFile = join(dir, 'hub_1008.json');

    writeFileSync(oldFile, JSON.stringify({ pid: 101, httpPort: 1001, httpsPort: 2001, csrfToken: 'tok-old' }));
    writeFileSync(newFile, JSON.stringify({ pid: 102, httpPort: 1002, httpsPort: 2002, csrfToken: 'tok-new' }));
    writeFileSync(deadFile, JSON.stringify({ pid: 999, httpPort: 1003, csrfToken: 'tok-dead' }));
    writeFileSync(badJson, '{not-json');
    writeFileSync(bigFile, 'x'.repeat(70 * 1024));
    writeFileSync(noToken, JSON.stringify({ pid: 104, httpPort: 1006, csrfToken: '' }));
    writeFileSync(otherName, JSON.stringify({ pid: 105, httpPort: 1007, csrfToken: 'tok-other' }));
    writeFileSync(symlinkTarget, JSON.stringify({ pid: 106, httpPort: 1008, csrfToken: 'tok-sym' }));
    let createdSymlink = false;
    try {
      symlinkSync(symlinkTarget, symlinkFile);
      createdSymlink = lstatSync(symlinkFile).isSymbolicLink();
    } catch {
      // Windows 未开启开发者模式/管理员权限时 symlinkSync 可能报 EPERM
    }

    const now = Date.now() / 1000;
    utimesSync(oldFile, now - 100, now - 100);
    utimesSync(newFile, now - 10, now - 10);

    const alive = pid => pid === 101 || pid === 102 || pid === 104 || pid === 105 || (createdSymlink && pid === 106);
    const hubs = listHubs({ home, alive });
    assert.equal(hubs.length, 2);
    assert.equal(hubs[0].httpPort, 1002);
    assert.equal(hubs[1].httpPort, 1001);

    assert.equal(pickHub(hubs, 2001)?.httpPort, 1001);
    assert.equal(pickHub(hubs, 1001)?.httpPort, 1001);
    assert.equal(pickHub(hubs, 55555)?.httpPort, 1002);
    assert.equal(pickHub([], 1001), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseBuiltinModels handles grouped and ungrouped payloads and label normalization', () => {
  const groupedData = {
    clientModelConfigs: [
      {
        modelId: 'gemini-4-neon-xhigh',
        label: 'Gemini 4 Neon (XHigh)',
        modelOrAlias: { model: 'MODEL_GEMINI_4_NEON_XHIGH' },
        quotaInfo: { remainingFraction: 0.754 }
      },
      {
        modelId: 'claude-sonnet-4-high',
        label: 'Claude Sonnet 4 (High)',
        modelOrAlias: { model: 'MODEL_CLAUDE_SONNET_4_HIGH' },
        disabled: true,
        quotaInfo: { remainingFraction: 0 }
      }
    ],
    groupedModels: {
      'gemini-4-neon': {
        displayName: 'Gemini 4 Neon',
        supportedThinkingLevels: [{ thinkingSuffix: 'xhigh', thinkingDisplayName: 'XHigh' }]
      },
      'claude-sonnet-4': {
        displayName: 'Claude Sonnet 4',
        supportedThinkingLevels: [{ thinkingSuffix: 'high', thinkingDisplayName: 'High' }]
      }
    }
  };
  const groups = parseBuiltinModels(groupedData);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].levels[0].remaining, 0.754);
  assert.equal(groups[1].levels[0].disabled, true);

  assert.equal(findBuiltinLevel(groups, 'claude-sonnet-4-high')?.level.model, 'MODEL_CLAUDE_SONNET_4_HIGH');
  assert.equal(findBuiltinByLabel(groups, 'Gemini 4 Neon Extra High')?.level.modelId, 'gemini-4-neon-xhigh');
  assert.equal(firstEnabledBuiltin(groups)?.level.modelId, 'gemini-4-neon-xhigh');

  const ungrouped = parseBuiltinModels({
    clientModelConfigs: [
      { modelId: 'm1', label: 'Model One', modelOrAlias: { model: 'ENUM_1' } }
    ]
  });
  assert.equal(ungrouped.length, 1);
  assert.equal(ungrouped[0].levels[0].modelId, 'm1');
});

test('lsCall and completeWithBuiltinModel work against loopback mock server and enforce error codes', async () => {
  const secretToken = 'mock-csrf-secret-987654';
  const requests = [];
  let mode = 'ok';

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push({
        method: req.method,
        url: req.url,
        csrf: req.headers['x-codeium-csrf-token'],
        body
      });

      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          clientModelConfigs: [
            {
              modelId: 'claude-sonnet-4-high',
              label: 'Claude Sonnet 4 (High)',
              modelOrAlias: { model: 'MODEL_CLAUDE_SONNET_4_HIGH' },
              quotaInfo: { remainingFraction: 0.62 }
            },
            {
              modelId: 'disabled-model-low',
              label: 'Disabled Model',
              modelOrAlias: { model: 'MODEL_DISABLED' },
              disabled: true
            }
          ]
        }));
        return;
      }

      if (req.url === '/exa.language_server_pb.LanguageServerService/GetModelResponse') {
        if (mode === 'empty') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ response: '   ' }));
          return;
        }
        if (mode === 'unimplemented') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'unimplemented', message: `err ${secretToken}` }));
          return;
        }
        if (mode === 'slow') {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ response: 'too late' }));
          }, 500);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ response: '<think>planning</think>\n```\nRefined prompt output\n```' }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found' }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const mockHub = { pid: process.pid, httpPort: port, httpsPort: 0, csrfToken: secretToken, mtimeMs: Date.now() };

  try {
    const groups = await fetchBuiltinModels(mockHub);
    assert.equal(groups.length, 2);

    const out = await completeWithBuiltinModel({
      modelId: 'claude-sonnet-4-high',
      system: 'SYS',
      prompt: 'USER',
      listHubsFn: () => [mockHub]
    });
    assert.equal(out, '<think>planning</think>\n```\nRefined prompt output\n```');
    const lastReq = requests.at(-1);
    assert.equal(lastReq.csrf, secretToken);
    assert.equal(lastReq.body.model, 'MODEL_CLAUDE_SONNET_4_HIGH');
    assert.equal(lastReq.body.prompt, serializeSingleTurnPrompt('SYS', 'USER'));

    const followOut = await completeWithBuiltinModel({
      modelId: BUILTIN_COMPOSER_MODEL,
      composerModelLabel: 'Claude Sonnet 4 (High)',
      system: 'S',
      prompt: 'P',
      listHubsFn: () => [mockHub]
    });
    assert.ok(followOut.includes('Refined prompt output'));

    await assert.rejects(
      () => completeWithBuiltinModel({ modelId: 'disabled-model-low', prompt: 'P', listHubsFn: () => [mockHub] }),
      err => err.code === 'ls-model-disabled'
    );
    await assert.rejects(
      () => completeWithBuiltinModel({ modelId: 'no-such-model', prompt: 'P', listHubsFn: () => [mockHub] }),
      err => err.code === 'ls-model-missing'
    );
    await assert.rejects(
      () => completeWithBuiltinModel({ modelId: 'claude-sonnet-4-high', prompt: 'P', listHubsFn: () => [] }),
      err => err.code === 'ls-no-hub'
    );

    mode = 'empty';
    await assert.rejects(
      () => completeWithBuiltinModel({ modelId: 'claude-sonnet-4-high', prompt: 'P', listHubsFn: () => [mockHub] }),
      err => err.code === 'empty-result'
    );

    mode = 'unimplemented';
    await assert.rejects(
      () => completeWithBuiltinModel({ modelId: 'claude-sonnet-4-high', prompt: 'P', listHubsFn: () => [mockHub] }),
      err => err.code === 'ls-unsupported' && !err.message.includes(secretToken)
    );

    await assert.rejects(
      () => lsCall({ ...mockHub, csrfToken: 'bad\r\ntoken' }, 'GetModelResponse', { prompt: 'P', model: 'M' }),
      err => err.code === 'ls-no-hub'
    );
    await assert.rejects(
      () => lsCall(mockHub, 'GetModelResponse?x=1', { prompt: 'P', model: 'M' }),
      err => err.code === 'ls-error'
    );
    await assert.rejects(
      () => lsCall(mockHub, 'GetModelResponse#frag', { prompt: 'P', model: 'M' }),
      err => err.code === 'ls-error'
    );
    await assert.rejects(
      () => lsCall(mockHub, 'GetModelResponse\\bad', { prompt: 'P', model: 'M' }),
      err => err.code === 'ls-error'
    );

    mode = 'slow';
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    await assert.rejects(
      () => lsCall(mockHub, 'GetModelResponse', { prompt: 'P', model: 'M' }, { signal: ctrl.signal, timeoutMs: 2000 }),
      err => err.name === 'AbortError'
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('promptEnhancer and intentPredictor support injected completeFn and expected defaults', async () => {
  assert.equal(ENHANCE_TIMEOUT_MS, 90_000);
  assert.equal(PREDICT_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_SETTINGS.betaAiPredictModel, '');
  assert.equal(DEFAULT_SETTINGS.betaAiEnhanceModel, '');
  assert.equal(normalizeSettings({}).betaAiPredictModel, '');

  const enhancer = createPromptEnhancer();
  const enhanceRes = await enhancer.enhance({
    draft: 'Fix login bug',
    includeWorkspaceContext: false,
    includeContext: false,
    aiConfig: { provider: BUILTIN_PROVIDER_ID, protocol: BUILTIN_PROVIDER_ID, model: 'claude-sonnet-4-high' },
    completeFn: async () => '<think>analyzing</think>\n```\nLocate and fix the login bug.\n```'
  });
  assert.equal(enhanceRes.ok, true);
  assert.equal(enhanceRes.enhanced, 'Locate and fix the login bug.');

  const predictor = createIntentPredictor();
  let calls = 0;
  const predictRes = await predictor.predict({
    conversationId: 'conv-1',
    turnId: 'turn-1',
    turns: [{ user: 'Center the login button', assistant: 'Done. Want me to run tests?' }],
    language: 'en',
    aiConfig: { provider: BUILTIN_PROVIDER_ID, providerId: BUILTIN_PROVIDER_ID, protocol: BUILTIN_PROVIDER_ID, baseUrl: '', apiKey: '', model: BUILTIN_COMPOSER_MODEL },
    completeFn: async () => {
      calls += 1;
      return '"Yes, please run the tests."';
    }
  });
  assert.equal(predictRes.ok, true);
  assert.equal(predictRes.suggestion, 'Yes, please run the tests.');
  assert.equal(calls, 1);

  const cachedRes = await predictor.predict({
    conversationId: 'conv-1',
    turnId: 'turn-1',
    turns: [{ user: 'Center the login button', assistant: 'Done. Want me to run tests?' }],
    language: 'en',
    aiConfig: { provider: BUILTIN_PROVIDER_ID, providerId: BUILTIN_PROVIDER_ID, protocol: BUILTIN_PROVIDER_ID, baseUrl: '', apiKey: '', model: BUILTIN_COMPOSER_MODEL },
    completeFn: async () => {
      calls += 1;
      return 'unexpected';
    }
  });
  assert.equal(cachedRes.cached, true);
  assert.equal(calls, 1);
});
