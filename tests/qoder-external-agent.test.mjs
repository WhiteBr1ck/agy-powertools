import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExternalAgentService, parseExternalTarget } from '../lib/external-agent.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeSettings(dataDir, settings) {
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(settings), 'utf8');
}

function readPersistedSession(dataDir, sessionId) {
  return JSON.parse(readFileSync(
    join(dataDir, 'external-workers', 'sessions', `${sessionId}.json`),
    'utf8'
  ));
}

function qoderCatalog(overrides = {}) {
  return {
    available: true,
    path: '/fake/bin/qodercli',
    version: '1.2.3',
    source: 'qoder-cli',
    fromPath: true,
    loggedIn: true,
    defaultModel: 'Auto',
    models: [
      { model: 'Auto', displayName: 'Auto', isDefault: true },
      { model: 'Efficient', displayName: 'Efficient', isDefault: false },
      { model: 'Qwen4-Max', displayName: 'Qwen4-Max', isDefault: false }
    ],
    ...overrides
  };
}

function codexCatalog() {
  return {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    hasCodexHome: false,
    defaultModel: '',
    defaultEffort: '',
    defaultServiceTier: '',
    defaultContextWindow: null,
    models: []
  };
}

const emptyProviderStore = { list: () => [], get: () => null };

async function waitForCondition(predicate, { attempts = 400, intervalMs = 5 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return false;
}

test('parseExternalTarget keeps Qoder slugs case-sensitive and rejects malformed Qoder targets', () => {
  assert.deepEqual(parseExternalTarget('qoder::default'), {
    kind: 'qoder',
    providerId: 'qoder',
    model: '',
    isDefault: true,
    raw: 'qoder::default',
    canonical: 'qoder::default'
  });

  const auto = parseExternalTarget('qoder::Auto');
  assert.equal(auto.kind, 'qoder');
  assert.equal(auto.model, 'Auto');
  assert.equal(auto.isDefault, false);
  assert.equal(auto.canonical, 'qoder::Auto');

  const qwen = parseExternalTarget('qoder::Qwen4-Max');
  assert.equal(qwen.kind, 'qoder');
  assert.equal(qwen.model, 'Qwen4-Max');
  assert.equal(qwen.canonical, 'qoder::Qwen4-Max');

  const empty = parseExternalTarget('qoder::');
  assert.equal(empty.kind, 'invalid');
  assert.equal(empty.canonical, '');
  assert.match(empty.error, /qoder::default or qoder::<model>/);

  const spaced = parseExternalTarget('qoder::bad model');
  assert.equal(spaced.kind, 'invalid');
  assert.equal(spaced.canonical, '');
  assert.match(spaced.error, /Invalid Qoder model slug: bad model/);
});

test('listWorkers reports the Qoder catalog, honors both force flags, and resolves the configured Qoder default', async () => {
  const tmp = makeTempDir('agy-qoder-list-');
  try {
  const dataDir = join(tmp.dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeSettings(dataDir, {
    enabled: true,
    externalSubagents: true,
    externalWorkerTarget: 'qoder::default',
    externalPermission: 'workspace-write'
  });

  let codexForce = null;
  let qoderForce = null;
  const service = createExternalAgentService({
    dataDir,
    providerStore: emptyProviderStore,
    listCodexModelsFn: async ({ force }) => {
      codexForce = force;
      return codexCatalog();
    },
    listQoderModelsFn: async ({ force }) => {
      qoderForce = force;
      return qoderCatalog();
    }
  });

  const viaQoderForce = await service.listWorkers({ forceQoderCatalog: true });
  assert.equal(viaQoderForce.ok, true);
  assert.equal(qoderForce, true);
  assert.equal(codexForce, false);
  assert.equal(viaQoderForce.qoder.available, true);
  assert.equal(viaQoderForce.qoder.path, '/fake/bin/qodercli');
  assert.equal(viaQoderForce.qoder.defaultModel, 'Auto');
  assert.deepEqual(viaQoderForce.qoder.models.map(entry => entry.model), ['Auto', 'Efficient', 'Qwen4-Max']);
  assert.equal(viaQoderForce.configured.backend, 'qoder');
  assert.equal(viaQoderForce.configured.providerName, 'Qoder CLI');
  assert.equal(viaQoderForce.configured.model, 'Auto');
  assert.equal(viaQoderForce.configured.permissionCeiling, 'workspace-write');
  assert.equal(viaQoderForce.configured.target, 'qoder::default');

  const viaCodexForce = await service.listWorkers({ forceCodexCatalog: true });
  assert.equal(viaCodexForce.ok, true);
  assert.equal(codexForce, true);
  assert.equal(qoderForce, true);
  assert.equal(viaCodexForce.qoder.available, true);
  assert.equal(viaCodexForce.configured.backend, 'qoder');
  assert.equal(viaCodexForce.configured.model, 'Auto');
  } finally {
    tmp.clean();
  }
});

test('ask routes Qoder targets, preserves exact model slugs, and surfaces login/unavailable states', async () => {
  const tmp = makeTempDir('agy-qoder-ask-');
  try {
  const dataDir = tmp.dir;
  writeSettings(dataDir, {
    enabled: true,
    externalSubagents: true,
    externalWorkerTarget: 'qoder::default'
  });

  let catalog = qoderCatalog();
  const execCalls = [];
  const service = createExternalAgentService({
    dataDir,
    providerStore: emptyProviderStore,
    listCodexModelsFn: async () => codexCatalog(),
    listQoderModelsFn: async () => catalog,
    runQoderExecFn: async options => {
      execCalls.push(options);
      return {
        ok: true,
        qoderSessionId: 'qoder-ask-native-1',
        resumeCommand: 'qodercli -r qoder-ask-native-1',
        text: '  Qoder answer  ',
        usage: { inputTokens: 30, outputTokens: 12, cachedInputTokens: 0, totalTokens: 42 }
      };
    }
  });

  const def = await service.ask({ target: 'qoder::default', prompt: 'hello' });
  assert.equal(def.ok, true);
  assert.equal(def.backend, 'qoder');
  assert.equal(def.providerName, 'Qoder CLI');
  assert.equal(def.model, 'Auto');
  assert.equal(def.qoderSessionId, 'qoder-ask-native-1');
  assert.equal(def.text, 'Qoder answer');
  assert.deepEqual(def.usage, { inputTokens: 30, outputTokens: 12, cachedInputTokens: 0, totalTokens: 42 });
  assert.equal(execCalls[0].mode, 'ask');
  assert.equal(execCalls[0].permission, 'read-only');
  assert.equal(execCalls[0].model, '');

  const efficient = await service.ask({ target: 'qoder::Efficient', prompt: 'hello' });
  assert.equal(efficient.ok, true);
  assert.equal(efficient.backend, 'qoder');
  assert.equal(efficient.model, 'Efficient');
  assert.equal(execCalls[1].model, 'Efficient');
  assert.equal(execCalls.length, 2);

  catalog = qoderCatalog({ loggedIn: false, error: 'Qoder CLI is not logged in. Run qodercli login to authenticate.' });
  const notLoggedIn = await service.ask({ target: 'qoder::default', prompt: 'hello' });
  assert.equal(notLoggedIn.ok, false);
  assert.equal(notLoggedIn.code, 'qoder-not-logged-in');
  assert.equal(execCalls.length, 2);

  catalog = qoderCatalog({ available: false, path: '', loggedIn: false, defaultModel: '', models: [] });
  const unavailable = await service.ask({ target: 'qoder::default', prompt: 'hello' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'qoder-unavailable');
  assert.equal(execCalls.length, 2);
  } finally {
    tmp.clean();
  }
});

test('Qoder runWorker/continueWorker persist v2 metadata, resume the native session, and clamp permissions', async () => {
  const tmp = makeTempDir('agy-qoder-worker-');
  try {
  const dataDir = join(tmp.dir, 'data');
  const ws = join(tmp.dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const baseSettings = {
    enabled: true,
    externalSubagents: true,
    externalWorkerTarget: 'qoder::default',
    externalPermission: 'workspace-write',
    externalCodexEffort: 'high'
  };
  writeSettings(dataDir, baseSettings);

  const execCalls = [];
  const service = createExternalAgentService({
    dataDir,
    providerStore: emptyProviderStore,
    listCodexModelsFn: async () => codexCatalog(),
    listQoderModelsFn: async () => qoderCatalog(),
    runQoderExecFn: async options => {
      execCalls.push(options);
      const isResume = Boolean(options.sessionId);
      const nativeSessionId = options.sessionId || 'qoder-native-1';
      return {
        ok: true,
        qoderSessionId: nativeSessionId,
        resumeCommand: `qodercli -r ${nativeSessionId}`,
        text: isResume ? 'resumed ok' : 'initial ok',
        touchedFiles: [{
          path: isResume ? 'src/extra.mjs' : 'src/app.mjs',
          added: isResume ? 1 : 2,
          removed: isResume ? 0 : 1
        }],
        usage: isResume
          ? { inputTokens: 50, outputTokens: 10, cachedInputTokens: 0, totalTokens: 60 }
          : { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, totalTokens: 120 },
        contextWindow: 200000,
        durationMs: 5
      };
    }
  });

  const run = await service.runWorker({ prompt: 'audit workspace', cwd: ws, permission: 'workspace-exec' });
  assert.equal(run.ok, true);
  assert.equal(run.backend, 'qoder');
  assert.equal(run.providerName, 'Qoder CLI');
  assert.equal(run.model, 'Auto');
  assert.equal(run.qoderSessionId, 'qoder-native-1');
  assert.match(run.sessionId, /^qoder_/);
  assert.equal(run.permission, 'workspace-write');
  assert.equal(run.permissionClamped, true);
  assert.equal(run.reasoningEffort, '');
  assert.equal(execCalls[0].model, '');
  assert.equal(execCalls[0].permission, 'workspace-write');
  assert.equal(execCalls[0].reasoningEffort, '');

  const persisted = readPersistedSession(dataDir, run.sessionId);
  assert.equal(persisted.version, 2);
  assert.equal(persisted.backend, 'qoder');
  assert.equal(persisted.qoderSessionId, 'qoder-native-1');
  assert.equal(persisted.resumeCommand, 'qodercli -r qoder-native-1');
  assert.deepEqual(persisted.touchedFiles, [{ path: 'src/app.mjs', added: 2, removed: 1 }]);
  assert.equal(persisted.usage.inputTokens, 100);
  assert.equal(persisted.usage.outputTokens, 20);
  assert.equal(persisted.usage.totalTokens, 120);

  const detail = service.getSessionDetail({ sessionId: run.sessionId });
  assert.equal(detail.ok, true);
  assert.equal(detail.session.backend, 'qoder');
  assert.equal(detail.session.providerName, 'Qoder CLI');
  assert.equal(detail.session.qoderSessionId, 'qoder-native-1');
  assert.equal(detail.session.resumeCommand, 'qodercli -r qoder-native-1');
  assert.equal(detail.session.usage.inputTokens, 100);
  assert.equal(detail.session.usage.outputTokens, 20);
  assert.deepEqual(detail.session.touchedFiles, [{ path: 'src/app.mjs', added: 2, removed: 1 }]);

  const continued = await service.continueWorker({
    sessionId: run.sessionId,
    prompt: 'continue the task',
    permission: 'workspace-exec'
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.backend, 'qoder');
  assert.equal(continued.text, 'resumed ok');
  assert.equal(continued.sessionId, run.sessionId);
  assert.equal(continued.permission, 'workspace-write');
  assert.equal(continued.permissionClamped, true);
  assert.equal(execCalls[1].sessionId, 'qoder-native-1');
  assert.equal(execCalls[1].permission, 'workspace-write');
  assert.equal(execCalls[1].reasoningEffort, '');

  writeSettings(dataDir, { ...baseSettings, externalPermission: 'full-access' });
  const fullAccess = await service.continueWorker({
    sessionId: run.sessionId,
    prompt: 'use full access',
    permission: 'full-access'
  });
  assert.equal(fullAccess.ok, true);
  assert.equal(fullAccess.backend, 'qoder');
  assert.equal(fullAccess.permission, 'full-access');
  assert.equal(execCalls[2].permission, 'full-access');
  assert.equal(execCalls[2].reasoningEffort, '');
  } finally {
    tmp.clean();
  }
});

test('MCP Qoder tools forward forceQoderCatalog and support waitMs: 0 then waitOnly completion', { timeout: 15_000 }, async () => {
  const tmp = makeTempDir('agy-qoder-mcp-');
  try {
  const dataDir = join(tmp.dir, 'data');
  const ws = join(tmp.dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeSettings(dataDir, {
    enabled: true,
    externalSubagents: true,
    externalWorkerTarget: 'qoder::default',
    externalPermission: 'workspace-write'
  });

  let codexForceSeen = null;
  let qoderForceSeen = null;
  let releaseExec = null;
  const execCalls = [];
  const service = createExternalAgentService({
    dataDir,
    providerStore: emptyProviderStore,
    listCodexModelsFn: async ({ force }) => {
      codexForceSeen = force;
      return codexCatalog();
    },
    listQoderModelsFn: async ({ force }) => {
      qoderForceSeen = force;
      return qoderCatalog();
    },
    runQoderExecFn: options => {
      execCalls.push(options);
      return new Promise(resolve => {
        releaseExec = () => resolve({
          ok: true,
          qoderSessionId: 'qoder-mcp-native-1',
          resumeCommand: 'qodercli -r qoder-mcp-native-1',
          text: 'mcp done',
          touchedFiles: [],
          usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, totalTokens: 15 },
          durationMs: 1
        });
      });
    }
  });
  const mcp = createExternalAgentMcpServer({ service, dataDir });

  const listResult = await mcp.handleToolCall({
    name: 'external_list_workers',
    arguments: { forceQoderCatalog: true }
  });
  const listed = JSON.parse(listResult.content[0].text);
  assert.equal(listed.ok, true);
  assert.equal(qoderForceSeen, true);
  assert.equal(codexForceSeen, false);
  assert.equal(listed.qoder.available, true);
  assert.equal(listed.qoder.defaultModel, 'Auto');

  const launchResult = await mcp.handleToolCall({
    name: 'external_worker_run',
    arguments: { target: 'qoder::default', prompt: 'do the work', cwd: ws, waitMs: 0 }
  });
  const launch = JSON.parse(launchResult.content[0].text);
  assert.equal(launch.ok, true);
  assert.equal(launch.status, 'running');
  assert.equal(launch.stillRunning, true);
  assert.equal(launch.backend, 'qoder');
  assert.match(launch.sessionId, /^qoder_/);
  assert.equal(await waitForCondition(() => typeof releaseExec === 'function'), true);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].mode, 'worker');

  releaseExec();
  const waitResult = await mcp.handleToolCall({
    name: 'external_worker_run',
    arguments: { sessionId: launch.sessionId, waitOnly: true, waitMs: 5000 }
  });
  const finished = JSON.parse(waitResult.content[0].text);
  assert.equal(finished.ok, true);
  assert.equal(finished.backend, 'qoder');
  assert.equal(finished.sessionId, launch.sessionId);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.text, 'mcp done');
  assert.equal(finished.qoderSessionId, 'qoder-mcp-native-1');
  } finally {
    if (typeof releaseExec === 'function') releaseExec();
    tmp.clean();
  }
});
