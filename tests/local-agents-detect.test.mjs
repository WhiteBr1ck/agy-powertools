import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import {
  clearAgyCaches,
  detectAgyBinary,
  extractAgyEffortFromModel,
  formatAgyModelLabel,
  isValidAgyModel,
  listAgyModels,
  mergeAgyModels,
  normalizeAgyExecEffort,
  parseAgyModelsOutput,
  parseAgySemver,
  runAgyExec
} from '../lib/agy-bridge.mjs';
import {
  clearOrcaCaches,
  detectOrcaHost,
  isValidOrcaModelId,
  isValidOrcaSubAgentId,
  listOrcaAgentModels,
  parseOrcaInstalledOutput,
  parseOrcaModelsOutput,
  parseOrcaStatusOutput
} from '../lib/orca-bridge.mjs';
import {
  clearLocalAgentsCaches,
  completeViaLocalAgent,
  detectLocalAgents,
  detectLocalProvidersAndAgents,
  isLocalAgentModelRef,
  isValidLocalAgentModelRef,
  listLocalAgentModels,
  parseLocalAgentModelRef,
  sanitizeLocalAgentForIpc
} from '../lib/local-agents-detect.mjs';
import { createPromptEnhancer } from '../lib/prompt-enhancer.mjs';
import {
  createSettingsStore,
  exportSettingsPayload,
  NON_PORTABLE_SETTING_KEYS,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { portableSettings } from '../lib/webdav-snapshot.mjs';
import { collectPackage, validatePackage } from '../lib/package.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;

function createPanelsHarness(initialOpts = {}, hooks = {}) {
  const componentStates = new Map();
  let activeComponent = 'default';
  let hookIdx = 0;
  const effectRecords = new Map();
  const pendingEffects = [];
  const React = {
    Component: class Component {
      constructor(props) { this.props = props; this.state = {}; }
    },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'tip-local-agents',
    useRef: initial => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      return componentStates.get(activeComponent)[hookIdx++] ??= { current: initial };
    },
    useState: init => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], val => { states[i] = typeof val === 'function' ? val(states[i]) : val; }];
    },
    useEffect: (fn, deps) => {
      const key = `${activeComponent}:${hookIdx++}`;
      const prev = effectRecords.get(key);
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        effectRecords.set(key, { deps: Array.isArray(deps) ? [...deps] : null, cleanup: prev?.cleanup });
        pendingEffects.push({ key, fn });
      }
    },
    useSyncExternalStore: (_, getSnap) => getSnap()
  };

  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');

  const currentOpts = {
    enabled: true,
    language: 'zh-CN',
    externalSubagents: true,
    externalWorkerTarget: '',
    externalWorkerEffort: '',
    externalCodexEffort: '',
    externalClaudeEffort: '',
    externalCodexServiceTier: '',
    externalPermission: 'read-only',
    betaThinkingTranslate: true,
    betaThinkingEngine: 'ai',
    betaComposerPredict: true,
    betaPromptEnhance: true,
    betaAiModel: '',
    betaAiTranslateModel: '',
    betaAiPredictModel: '',
    betaAiEnhanceModel: '',
    ...initialOpts
  };

  const context = vm.createContext({
    React,
    Intl,
    URL,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: getLocalePack(currentOpts.language),
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    document: {
      nodeType: 9,
      createTreeWalker: () => ({ nextNode: () => null }),
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
      querySelector: () => null,
      querySelectorAll: () => []
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: hooks.setTimeout || (() => 1),
    clearTimeout: hooks.clearTimeout || (() => {}),
    UP: 'row',
    TP: 'card',
    VP: 'section',
    Uy: 'button',
    XP: 'switch',
    k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover',
    IC: 'popover-trigger',
    JC: 'popover-content',
    kT: 'select',
    lT: 'select-trigger',
    mT: 'select-menu',
    nT: 'select-item'
  });

  vm.runInContext(`(() => {
    ${dashboardCode}
    ${helperCode}
    globalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects };
    globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate, weeklyPaceSummary };
    globalThis.__agyQuota = { weeklyPaceSummary };
  })();`, context);
  vm.runInContext(i18nCode, context);
  vm.runInContext(panelsCode, context);

  const panels = context.__agyPanels({
    version: '2.21.0-beta.13',
    platform: 'win32',
    t: v => v,
    defaults: currentOpts,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => null,
    account: () => null,
    dashboard: () => null,
    proxyStatus: () => null,
    capabilities: () => hooks.capabilities || {},
    isRemoteSsh: () => Boolean(hooks.isRemoteSsh),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ ok: true }),
    change: patch => {
      Object.assign(currentOpts, patch);
      if (patch.language) context.__agyLocalePack = getLocalePack(patch.language);
      hooks.onChange?.(patch);
      return Promise.resolve();
    },
    betaProviders: () => hooks.providers || [],
    betaProvidersList: () => Promise.resolve({ ok: true, providers: hooks.providers || [] }),
    betaDetectLocalAgents: hooks.betaDetectLocalAgents,
    betaListLocalAgentModels: hooks.betaListLocalAgentModels,
    externalWorkers: () => hooks.initialExternalWorkers || null,
    listExternalWorkers: opts => (hooks.listExternalWorkers ? hooks.listExternalWorkers(opts) : Promise.resolve({ ok: true })),
    listCompanionMods: () => Promise.resolve({ ok: true, mods: [] })
  });

  const renderNode = (node, path = 'root') => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}[${idx}]`));
    if (typeof node.type === 'function') {
      const prevComp = activeComponent;
      const prevIdx = hookIdx;
      activeComponent = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      hookIdx = 0;
      const out = node.type(node.props);
      activeComponent = prevComp;
      hookIdx = prevIdx;
      return renderNode(out, `${path}>${node.type.name || 'fn'}`);
    }
    return {
      ...node,
      props: node.props ? Object.fromEntries(Object.entries(node.props).map(([k, v]) => [k, (v && typeof v === 'object' && ('type' in v || Array.isArray(v))) ? renderNode(v, `${path}.${k}`) : v])) : {},
      children: (node.children || []).map((c, idx) => renderNode(c, `${path}.${idx}`))
    };
  };

  const find = (node, testId) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const c of node) {
        const hit = find(c, testId);
        if (hit) return hit;
      }
      return null;
    }
    if (node.props?.['data-testid'] === testId) return node;
    if (node.props) {
      for (const v of Object.values(node.props)) {
        if (v && typeof v === 'object') {
          const hit = find(v, testId);
          if (hit) return hit;
        }
      }
    }
    for (const c of node.children || []) {
      const hit = find(c, testId);
      if (hit) return hit;
    }
    return null;
  };

  const findAll = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const c of node) findAll(c, predicate, out);
      return out;
    }
    if (predicate(node)) out.push(node);
    if (node.props) {
      for (const v of Object.values(node.props)) {
        if (v && typeof v === 'object') findAll(v, predicate, out);
      }
    }
    for (const c of node.children || []) findAll(c, predicate, out);
    return out;
  };

  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    let acc = '';
    if (node.props?.rightElement) acc += collectText(node.props.rightElement);
    if (node.props?.label) acc += collectText(node.props.label);
    if (node.props?.description) acc += collectText(node.props.description);
    if (node.children) acc += node.children.map(collectText).join('');
    return acc;
  };

  const flushEffects = async () => {
    while (pendingEffects.length > 0) {
      const item = pendingEffects.shift();
      const cleanup = item.fn();
      const rec = effectRecords.get(item.key);
      if (rec) rec.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
    await new Promise(r => setImmediate(r));
  };

  return {
    renderSettings: () => renderNode(React.createElement(panels.Settings, {})),
    find,
    findAll,
    collectText,
    flushEffects,
    setLanguage: lang => {
      currentOpts.language = lang;
      context.__agyLocalePack = getLocalePack(lang);
    },
    options: currentOpts
  };
}

test('agy-bridge: parses semver, effort suffixes, agy models output, and merges capabilities cleanly', async () => {
  clearAgyCaches();
  assert.equal(parseAgySemver('1.5.32')?.version, '1.5.32');
  assert.equal(parseAgySemver('v2.0.1-beta.2')?.version, '2.0.1-beta.2');
  assert.equal(isValidAgyModel('gemini-4-neon-high'), true);
  assert.equal(isValidAgyModel('--bad-flag'), false);
  assert.equal(isValidAgyModel(''), false);
  assert.equal(extractAgyEffortFromModel('gemini-4-neon-high'), 'high');
  assert.equal(extractAgyEffortFromModel('claude-opus-5-5', 'Claude Opus 5.5 (XHigh)'), 'xhigh');
  assert.equal(formatAgyModelLabel('gemini-4-hydrogen-medium'), 'Gemini 4 Hydrogen (Medium)');

  const parsed = parseAgyModelsOutput([
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)',
    'gemini-4-neon-high\tDuplicate Should Skip',
    '--inject-flag\tBad',
    'claude-opus-5-5-thinking-high\tClaude Opus 5.5 Thinking (High)',
    'Error: trailing warning'
  ].join('\n'));
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map(m => m.id), [
    'gemini-4-neon-high',
    'gemini-4-hydrogen-low',
    'claude-opus-5-5-thinking-high'
  ]);
  assert.equal(parsed[0].effort, 'high');
  assert.equal(parsed[1].effort, 'low');

  const merged = mergeAgyModels(
    [{ modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
    parsed
  );
  assert.equal(merged.length, 3);
  assert.equal(merged[0].source, 'capabilities');
  assert.equal(merged[1].source, 'cli');

  let calls = 0;
  let clock = 10_000;
  const fakeBin = resolve('/fake/bin/agy');
  const execFileFn = async (cmd, args) => {
    calls += 1;
    assert.equal(cmd, fakeBin);
    if (args[0] === '--version') return { stdout: '1.5.32\n', stderr: '' };
    if (args[0] === 'models') {
      return {
        stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n',
        stderr: ''
      };
    }
    throw new Error('Unexpected args: ' + args.join(' '));
  };
  const env = { PATH: resolve('/fake/bin') };
  const isRunnableFn = file => file === fakeBin;

  const first = await listAgyModels({
    platform: 'linux',
    env,
    isRunnableFn,
    execFileFn,
    now: () => clock
  });
  assert.equal(first.available, true);
  assert.equal(first.version, '1.5.32');
  assert.equal(first.modelsLoaded, true);
  assert.equal(first.models.length, 2);
  assert.equal(calls, 2);

  // Cache hit within TTL makes zero extra execFile calls
  clock += 30_000;
  const cached = await listAgyModels({
    platform: 'linux',
    env,
    isRunnableFn,
    execFileFn,
    now: () => clock
  });
  assert.equal(cached.models.length, 2);
  assert.equal(calls, 2);

  // Graceful error redaction when agy models fails
  const failed = await listAgyModels({
    platform: 'linux',
    env,
    force: true,
    isRunnableFn,
    execFileFn: async (cmd, args) => {
      if (args[0] === '--version') return { stdout: '1.5.32\n', stderr: '' };
      const err = new Error('Eligibility failed');
      err.stderr = 'Error: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist" ya29.secret_token_value: EOF';
      throw err;
    },
    now: () => clock
  });
  assert.equal(failed.available, true);
  assert.equal(failed.modelsLoaded, false);
  assert.deepEqual(failed.models, []);
  assert.doesNotMatch(failed.error, /ya29\.secret_token_value/);
  assert.doesNotMatch(failed.error, /https:\/\//);

  clearAgyCaches();
  const missing = await detectAgyBinary({
    platform: 'linux',
    env: { PATH: '/nonexistent' },
    isRunnableFn: () => false,
    execFileFn
  });
  assert.equal(missing.available, false);
});

test('orca-bridge: read-only status/installed discovery, lazy agent models, and NEVER calls orca open', async () => {
  clearOrcaCaches();
  assert.equal(isValidOrcaSubAgentId('dsh'), true);
  assert.equal(isValidOrcaSubAgentId('--open'), false);
  assert.equal(isValidOrcaSubAgentId('../bad'), false);
  assert.equal(isValidOrcaModelId('["magpie","workbuddy-ai/deepseek-v4.1-flash"]'), true);
  assert.equal(isValidOrcaModelId('--bad'), false);

  const statusParsed = parseOrcaStatusOutput(JSON.stringify({
    ok: true,
    result: { app: { running: true }, runtime: { state: 'ready', reachable: true, appVersion: '1.4.312' } }
  }));
  assert.equal(statusParsed.runtimeReady, true);
  assert.equal(statusParsed.version, '1.4.312');

  const installedParsed = parseOrcaInstalledOutput(JSON.stringify({
    ok: true,
    result: {
      agents: [
        { id: 'codex', name: 'Codex', default: true },
        { id: 'dsh', name: 'DeepSeek Harness', default: false },
        { id: '--bad', name: 'Bad' }
      ]
    }
  }));
  assert.deepEqual(installedParsed.map(a => a.id), ['codex', 'dsh']);

  const modelsParsed = parseOrcaModelsOutput(JSON.stringify({
    ok: true,
    result: {
      agent: 'dsh',
      origin: 'probe',
      models: [
        {
          id: '["magpie","workbuddy-ai/deepseek-v4.1-flash"]',
          label: 'DeepSeek V4.1 Flash',
          isDefault: true,
          efforts: [{ value: 'default' }, { value: 'low' }, { value: 'high' }]
        }
      ]
    }
  }), 'dsh');
  assert.equal(modelsParsed.ok, true);
  assert.equal(modelsParsed.models.length, 1);
  assert.deepEqual(modelsParsed.models[0].supportedReasoningEfforts, ['low', 'high']);

  const calls = [];
  let clock = 50_000;
  const execFileFn = async (cmd, args) => {
    calls.push({ cmd, args });
    assert.notEqual(args[0], 'open', 'orca-bridge must NEVER invoke orca open');
    if (args[0] === 'status') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { app: { running: true }, runtime: { state: 'ready', reachable: true, appVersion: '1.4.312' } }
        }),
        stderr: ''
      };
    }
    if (args[0] === 'agent' && args[1] === 'installed') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ id: 'codex', name: 'Codex', default: true }, { id: 'dsh', name: 'DeepSeek Harness', default: false }] }
        }),
        stderr: ''
      };
    }
    if (args[0] === 'agent' && args[1] === 'models') {
      assert.equal(args[2], '--agent');
      assert.equal(args[3], 'dsh');
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agent: 'dsh',
            origin: 'probe',
            models: [{ id: '["magpie","workbuddy-ai/deepseek-v4.1-flash"]', label: 'DeepSeek V4.1 Flash', isDefault: true, efforts: [{ value: 'high' }] }]
          }
        }),
        stderr: ''
      };
    }
    throw new Error('Unexpected orca args: ' + args.join(' '));
  };

  const host = await detectOrcaHost({ env: { ORCA_CLI_COMMAND: 'orca' }, execFileFn, now: () => clock });
  assert.equal(host.available, true);
  assert.equal(host.runtimeReady, true);
  assert.deepEqual(host.subAgentIds, ['codex', 'dsh']);
  // Must NOT eagerly probe `orca agent models` during detectOrcaHost
  assert.equal(calls.some(c => c.args[1] === 'models'), false);

  const dshModels = await listOrcaAgentModels({
    subAgentId: 'dsh',
    env: { ORCA_CLI_COMMAND: 'orca' },
    execFileFn,
    now: () => clock
  });
  assert.equal(dshModels.ok, true);
  assert.equal(dshModels.models.length, 1);
  assert.equal(dshModels.models[0].id, '["magpie","workbuddy-ai/deepseek-v4.1-flash"]');

  // Cache hit
  const callCountAfterFirst = calls.length;
  clock += 20_000;
  const cachedModels = await listOrcaAgentModels({
    subAgentId: 'dsh',
    env: { ORCA_CLI_COMMAND: 'orca' },
    execFileFn,
    now: () => clock
  });
  assert.equal(cachedModels.ok, true);
  assert.equal(calls.length, callCountAfterFirst);

  // Invalid sub-agent rejected cleanly
  const badSub = await listOrcaAgentModels({ subAgentId: '--open', env: { ORCA_CLI_COMMAND: 'orca' }, execFileFn });
  assert.equal(badSub.ok, false);

  // Stopped Orca runtime: reports available=true, runtimeReady=false without ever calling orca open
  clearOrcaCaches();
  const stoppedCalls = [];
  const stoppedHost = await detectOrcaHost({
    env: { ORCA_CLI_COMMAND: 'orca' },
    execFileFn: async (cmd, args) => {
      stoppedCalls.push(args);
      assert.notEqual(args[0], 'open');
      if (args[0] === 'status') {
        const err = new Error('Runtime unavailable');
        err.code = 1;
        err.stderr = 'Orca runtime is not running';
        throw err;
      }
      if (args[0] === '--version') return { stdout: '1.4.312\n', stderr: '' };
      throw new Error('Unexpected');
    }
  });
  assert.equal(stoppedHost.available, true);
  assert.equal(stoppedHost.runtimeReady, false);
  assert.equal(stoppedHost.version, '1.4.312');
  assert.equal(stoppedCalls.some(args => args[0] === 'open'), false);
});

test('local-agents-detect: model refs, path stripping, orchestration, and provider composition', async () => {
  clearLocalAgentsCaches();
  assert.deepEqual(parseLocalAgentModelRef('antigravity::gemini-4-hydrogen-high'), {
    kind: 'antigravity',
    agentId: 'antigravity',
    subAgentId: '',
    modelId: 'gemini-4-hydrogen-high',
    canonical: 'antigravity::gemini-4-hydrogen-high'
  });
  assert.deepEqual(parseLocalAgentModelRef('orca:dsh::["magpie","workbuddy-ai/deepseek-v4.1-flash"]'), {
    kind: 'orca',
    agentId: 'orca',
    subAgentId: 'dsh',
    modelId: '["magpie","workbuddy-ai/deepseek-v4.1-flash"]',
    canonical: 'orca:dsh::["magpie","workbuddy-ai/deepseek-v4.1-flash"]'
  });
  assert.equal(isLocalAgentModelRef('codex::gpt-6.3-astra'), true);
  assert.equal(isLocalAgentModelRef('prov_magpie::model'), false);
  assert.equal(isValidLocalAgentModelRef('antigravity::--bad'), false);
  assert.equal(isValidLocalAgentModelRef('orca:../evil::m'), false);
  assert.equal(isValidLocalAgentModelRef('claude::sonnet'), true);

  const sanitized = sanitizeLocalAgentForIpc({
    id: 'antigravity',
    name: 'Antigravity',
    available: true,
    path: 'C:\\Users\\secret\\AppData\\Local\\agy\\bin\\agy.exe',
    version: '1.5.32',
    modelsLoaded: true,
    models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]
  });
  assert.equal(Object.hasOwn(sanitized, 'path'), false, 'Local binary path must be stripped before IPC');

  let orcaModelsCalled = 0;
  const res = await detectLocalProvidersAndAgents({
    detectLocalProvidersFn: async () => ({ ok: true, providers: [{ id: 'prov_magpie', name: 'Magpie' }] }),
    agyBridge: {
      listAgyModels: async () => ({
        available: true,
        path: '/secret/agy',
        version: '1.5.32',
        modelsLoaded: true,
        models: [{ id: 'gemini-4-neon-high', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', effort: 'high' }]
      })
    },
    codexBridge: {
      listCodexModels: async () => ({
        available: true,
        path: '/secret/codex',
        version: '0.118.0',
        source: 'cli',
        defaultModel: 'gpt-6.3-astra',
        models: [{ model: 'gpt-6.3-astra', isDefault: true, supportedReasoningEfforts: ['low', 'high'] }]
      })
    },
    claudeBridge: {
      listClaudeModels: async () => ({
        available: true,
        path: '/secret/claude',
        version: '2.1.260',
        source: 'claude-cli',
        defaultModel: 'sonnet',
        models: [{ model: 'sonnet', isDefault: false, supportedReasoningEfforts: ['low', 'high'] }],
        capabilities: { permissionPromptsNone: true }
      })
    },
    orcaBridge: {
      detectOrcaHost: async () => ({
        available: true,
        path: '/secret/orca',
        version: '1.4.312',
        runtimeReady: true,
        subAgents: [{ id: 'dsh', name: 'DeepSeek Harness', isDefault: false }],
        subAgentIds: ['dsh']
      }),
      listOrcaAgentModels: async () => {
        orcaModelsCalled += 1;
        return { ok: true, subAgentId: 'dsh', origin: 'probe', models: [{ id: 'm1', label: 'M1' }] };
      }
    }
  });

  assert.equal(res.ok, true);
  assert.equal(res.providers.length, 1);
  assert.deepEqual(res.agents.map(a => a.id), ['antigravity', 'codex', 'claude', 'orca']);
  assert.equal(orcaModelsCalled, 0, 'Initial detection must NOT call orca agent models');
  for (const agent of res.agents) {
    assert.equal(Object.hasOwn(agent, 'path'), false);
  }

  const lazyOrca = await listLocalAgentModels({
    agentId: 'orca',
    subAgentId: 'dsh',
    orcaBridge: {
      listOrcaAgentModels: async ({ subAgentId }) => ({
        ok: true,
        available: true,
        runtimeReady: true,
        subAgentId,
        origin: 'probe',
        models: [{ id: '["magpie","workbuddy-ai/deepseek-v4.1-flash"]', label: 'DeepSeek V4.1 Flash' }]
      })
    }
  });
  assert.equal(lazyOrca.ok, true);
  assert.equal(lazyOrca.subAgentId, 'dsh');
  assert.equal(lazyOrca.models.length, 1);
});

test('settings, webdav-snapshot, and packaging enforce non-portable isolation and required modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-local-agents-settings-'));
  try {
    const store = createSettingsStore(dir);
    const saved = store.set({
      betaAiModel: 'antigravity::gemini-4-hydrogen-high',
      betaAiEnhanceModel: 'codex::gpt-6.3-astra',
      externalWorkerTarget: 'orca:dsh::["magpie","workbuddy-ai/deepseek-v4.1-flash"]'
    });
    assert.equal(saved.betaAiModel, 'antigravity::gemini-4-hydrogen-high');
    assert.equal(saved.betaAiEnhanceModel, 'codex::gpt-6.3-astra');
    assert.equal(saved.externalWorkerTarget, 'orca:dsh::["magpie","workbuddy-ai/deepseek-v4.1-flash"]');

    for (const invalidRef of ['antigravity::', 'antigravity::--bad', 'orca:../bad::m', 'orca:dsh::']) {
      assert.throws(() => store.set({ betaAiModel: invalidRef }), /设置选项无效/);
      assert.throws(() => store.set({ externalWorkerTarget: invalidRef }), /设置选项无效/);
    }

    for (const key of ['betaAiModel', 'betaAiTranslateModel', 'betaAiPredictModel', 'betaAiEnhanceModel', 'externalWorkerTarget']) {
      assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), true);
    }

    const exported = exportSettingsPayload(saved);
    assert.equal(Object.hasOwn(exported.settings, 'betaAiModel'), false);
    assert.equal(Object.hasOwn(exported.settings, 'betaAiEnhanceModel'), false);
    assert.equal(Object.hasOwn(exported.settings, 'externalWorkerTarget'), false);

    const imported = sanitizeImportedSettings({
      format: 'agy-powertools-settings',
      schemaVersion: 1,
      settings: {
        language: 'en',
        betaAiModel: 'antigravity::gemini-4-hydrogen-high',
        externalWorkerTarget: 'orca:dsh::m1'
      }
    });
    assert.equal(Object.hasOwn(imported.patch, 'betaAiModel'), false);
    assert.equal(Object.hasOwn(imported.patch, 'externalWorkerTarget'), false);
    assert.ok(imported.skippedKeys.includes('betaAiModel'));
    assert.ok(imported.skippedKeys.includes('externalWorkerTarget'));

    const portable = portableSettings({
      language: 'en',
      betaAiModel: 'antigravity::gemini-4-hydrogen-high',
      externalWorkerTarget: 'orca:dsh::m1'
    });
    assert.deepEqual(portable, { language: 'en' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const bundle = collectPackage(resolve('.'));
  for (const reqPath of ['lib/agy-bridge.mjs', 'lib/orca-bridge.mjs', 'lib/local-agents-detect.mjs']) {
    assert.ok(bundle.files.some(f => f.path === reqPath), `bundle must include ${reqPath}`);
    assert.throws(
      () => validatePackage({ ...bundle, files: bundle.files.filter(f => f.path !== reqPath) }),
      err => err.message.includes(reqPath)
    );
  }
});

test('native-host IPC exposes beta.detectLocalAgents, beta.listLocalAgentModels, beta.detectLocalProviders with SSH isolation', async t => {
  const runRpcScenario = async ({ sshKind = 'local', sshHost = '' }) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-local-agents-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const portFile = join(dataDir, 'DevToolsActivePort');
    writeFileSync(portFile, '54998');
    const target = {
      id: 'hub',
      type: 'page',
      url: 'https://127.0.0.1:54998',
      title: sshHost ? `Antigravity [SSH: ${sshHost}]` : 'Antigravity',
      webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub'
    };
    t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

    let receive;
    const replies = new Map();
    let seq = 0;
    const sendRpc = async (method, params = {}) => {
      const id = ++seq;
      await receive({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agyPowertoolsHost',
          executionContextId: 1,
          payload: JSON.stringify({ ...params, id, method })
        }
      });
      return replies.get(id);
    };

    let detectCalls = 0;
    let listModelsCalls = 0;
    let completeCalls = [];
    const settingsStore = createSettingsStore(dataDir);
    settingsStore.set({
      betaPromptEnhance: true,
      betaAiEnhanceModel: 'antigravity::gemini-4-hydrogen-high',
      betaAiEnhanceEffort: 'high',
      betaThinkingTranslate: true,
      betaThinkingEngine: 'ai',
      betaAiTranslateModel: 'antigravity::gemini-4-hydrogen-high'
    });
    const host = startNativeIntegration({
      dataDir,
      portFile,
      wsl: false,
      env: {},
      settings: settingsStore,
      parseSessionData: () => ({}),
      onStatus() {},
      discover: async () => [],
      detectLocalProviders: async () => ({ ok: true, providers: [{ id: 'magpie', name: 'Magpie' }] }),
      localAgentsDetect: {
        detectLocalAgents: async () => {
          detectCalls += 1;
          return { ok: true, agents: [{ id: 'antigravity', name: 'Antigravity', available: true, modelsLoaded: true, models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }] }] };
        },
        listLocalAgentModels: async ({ agentId, subAgentId }) => {
          listModelsCalls += 1;
          return { ok: true, agentId, subAgentId, models: [{ id: 'm1', label: 'M1' }] };
        },
        detectLocalProvidersAndAgents: async ({ includeAgents, detectLocalProvidersFn }) => {
          detectCalls += 1;
          const p = typeof detectLocalProvidersFn === 'function' ? await detectLocalProvidersFn() : { providers: [] };
          return {
            ok: true,
            providers: p.providers || [],
            agents: includeAgents ? [{ id: 'antigravity', name: 'Antigravity', available: true, modelsLoaded: true, models: [] }] : []
          };
        },
        completeViaLocalAgent: async opts => {
          completeCalls.push({ modelRef: opts.modelRef, reasoningEffort: opts.reasoningEffort });
          return { ok: true, agentId: 'antigravity', model: 'gemini-4-hydrogen-high', text: 'Rewritten concise prompt for unit test.', durationMs: 42 };
        }
      },
      connect: async () => ({
        socket: { addEventListener() {}, close() {} },
        onEvent(fn) { receive = fn; },
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
          if (method === 'Runtime.enable') {
            await receive({
              method: 'Runtime.executionContextCreated',
              params: { context: { id: 1, origin: 'https://127.0.0.1:54998', auxData: { isDefault: true, frameId: 'frame' } } }
            });
          }
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
          if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
            return { result: { value: { isHub: true, sshKind, sshHost, title: target.title } } };
          }
          if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
            vm.runInNewContext(params.expression, {
              __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
            });
          }
          return {};
        }
      })
    });
    t.after(async () => { await host(); });
    await host.ready;
    const r1 = await sendRpc('beta.detectLocalAgents', { force: true });
    const r2 = await sendRpc('beta.listLocalAgentModels', { agentId: 'orca', subAgentId: 'dsh' });
    const r3 = await sendRpc('beta.detectLocalProviders', { includeAgents: true });
    const r4 = await sendRpc('beta.aiTest', { model: 'antigravity::gemini-4-neon-high' });
    const r5 = await sendRpc('beta.aiTest', { model: 'orca:dsh::m1' });
    const r6 = await sendRpc('beta.enhancePrompt', { draft: 'make login faster', includeContext: false });
    const r7 = await sendRpc('beta.translateThinking', { text: 'hello world' });
    return { r1, r2, r3, r4, r5, r6, r7, detectCalls, listModelsCalls, completeCalls };
  };

  const localRes = await runRpcScenario({ sshKind: 'local', sshHost: '' });
  assert.equal(localRes.r1.ok, true);
  assert.equal(localRes.r1.agents.length, 1);
  assert.equal(localRes.r2.ok, true);
  assert.equal(localRes.r2.subAgentId, 'dsh');
  assert.equal(localRes.r3.ok, true);
  assert.equal(localRes.r3.providers.length, 1);
  assert.equal(localRes.r3.agents.length, 1);
  assert.equal(localRes.r4.ok, true, 'beta.aiTest should work for antigravity::* via completeViaLocalAgent');
  assert.equal(localRes.r5.ok, false, 'beta.aiTest must reject orca:* orchestrator models');
  assert.equal(localRes.r5.code, 'local-agent-execution-unsupported');
  assert.equal(localRes.r6.ok, true, 'beta.enhancePrompt should succeed via local agent adapter');
  assert.equal(localRes.r6.enhanced, 'Rewritten concise prompt for unit test.');
  assert.equal(localRes.r7.ok, false, 'beta.translateThinking must reject local agent CLI models');
  assert.equal(localRes.r7.code, 'local-agent-execution-unsupported');
  assert.equal(localRes.completeCalls.length, 2);

  const sshRes = await runRpcScenario({ sshKind: 'ssh', sshHost: 'prod-box' });
  assert.equal(sshRes.r1.ok, true);
  assert.equal(sshRes.r1.sshUnsupported, true);
  assert.deepEqual(sshRes.r1.agents, []);
  assert.equal(sshRes.r2.sshUnsupported, true);
  assert.equal(sshRes.r3.sshUnsupported, true);
  assert.equal(sshRes.r4.ok, false);
  assert.equal(sshRes.r4.code, 'ssh-unsupported');
  assert.equal(sshRes.r6.ok, false);
  assert.equal(sshRes.r6.code, 'ssh-unsupported');
  assert.equal(sshRes.detectCalls, 0, 'SSH window must never probe local agents');
  assert.equal(sshRes.listModelsCalls, 0, 'SSH window must never probe local Orca models');
  assert.equal(sshRes.completeCalls.length, 0, 'SSH window must never invoke local agent CLI');
});

test('Phase 2: runAgyExec, completeViaLocalAgent, and promptEnhancer execute headlessly with abort, timeout, and redaction', async () => {
  assert.equal(normalizeAgyExecEffort('minimal'), 'low');
  assert.equal(normalizeAgyExecEffort('persistent'), 'max');
  assert.equal(normalizeAgyExecEffort('high'), 'high');
  assert.equal(normalizeAgyExecEffort('unknown'), '');

  const makeChild = ({ onSpawn } = {}) => {
    const child = new EventEmitter();
    child.pid = 0;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = sig => {
      child.killed = true;
      setImmediate(() => child.emit('close', null, sig || 'SIGTERM'));
      return true;
    };
    setImmediate(() => onSpawn?.(child));
    return child;
  };

  // 1. runAgyExec passes documented flags in right order with shell: false
  let seenArgs = null;
  let seenOpts = null;
  const okRes = await runAgyExec({
    binPath: '/fake/agy',
    platform: 'linux',
    system: 'Rewrite clearly.',
    prompt: 'fix bug',
    model: 'gemini-4-hydrogen-high',
    reasoningEffort: 'minimal',
    spawnFn: (cmd, args, opts) => {
      seenArgs = args;
      seenOpts = opts;
      return makeChild({
        onSpawn: child => {
          child.stdout.end('Fix the authentication bug cleanly.\n');
          child.emit('close', 0);
        }
      });
    }
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.text, 'Fix the authentication bug cleanly.');
  assert.equal(seenOpts.shell, false);
  assert.ok(seenArgs.includes('--output-format'));
  assert.ok(seenArgs.includes('--disable-slash-commands'));
  assert.equal(seenArgs[seenArgs.indexOf('--model') + 1], 'gemini-4-hydrogen-high');
  assert.equal(seenArgs[seenArgs.indexOf('--effort') + 1], 'low');
  assert.equal(seenArgs[seenArgs.length - 2], '--print');
  assert.match(seenArgs[seenArgs.length - 1], /Rewrite clearly\.[\s\S]*fix bug/);

  // 2. runAgyExec honors AbortSignal and kills child
  const abortCtrl = new AbortController();
  let killedOnAbort = false;
  const abortPromise = runAgyExec({
    binPath: '/fake/agy',
    platform: 'linux',
    prompt: 'hello',
    signal: abortCtrl.signal,
    spawnFn: () => {
      const child = makeChild();
      const origKill = child.kill;
      child.kill = sig => {
        killedOnAbort = true;
        return origKill(sig);
      };
      setTimeout(() => abortCtrl.abort(), 15);
      return child;
    }
  });
  await assert.rejects(abortPromise, err => err.name === 'AbortError');
  assert.equal(killedOnAbort, true);

  // 3. runAgyExec redacts secrets/URLs on failure
  await assert.rejects(
    () => runAgyExec({
      binPath: '/fake/agy',
      platform: 'linux',
      prompt: 'hello',
      spawnFn: () => makeChild({
        onSpawn: child => {
          child.stderr.end('Error: Post "https://secret.example/v1" Bearer ya29.secret_token_999 failed\n');
          child.emit('close', 1);
        }
      })
    }),
    err => err.code === 'agy-exec-failed' && !err.message.includes('ya29.secret_token_999') && !err.message.includes('https://secret.example')
  );

  // 4. completeViaLocalAgent routes antigravity / codex / claude and blocks orca & SSH
  const codexCalls = [];
  const codexOut = await completeViaLocalAgent({
    modelRef: 'codex::gpt-6.3-astra',
    system: 'SYS',
    prompt: 'USR',
    reasoningEffort: 'high',
    codexBridge: {
      detectCodexBinary: async () => ({ available: true, path: '/fake/codex', fromPath: true }),
      runCodexExec: async opts => {
        codexCalls.push(opts);
        return { ok: true, text: 'Enhanced via Codex', durationMs: 120 };
      }
    }
  });
  assert.equal(codexOut.text, 'Enhanced via Codex');
  assert.equal(codexCalls[0].ephemeral, true);
  assert.equal(codexCalls[0].permission, 'read-only');
  assert.equal(codexCalls[0].model, 'gpt-6.3-astra');
  assert.equal(codexCalls[0].reasoningEffort, 'high');

  const claudeCalls = [];
  const claudeOut = await completeViaLocalAgent({
    modelRef: 'claude::sonnet',
    system: 'SYS',
    prompt: 'USR',
    reasoningEffort: 'minimal',
    claudeBridge: {
      detectClaudeBinary: async () => ({ available: true, path: '/fake/claude', version: '2.1.300', fromPath: true }),
      runClaudeExec: async opts => {
        claudeCalls.push(opts);
        return { text: 'Enhanced via Claude', durationMs: 95 };
      }
    }
  });
  assert.equal(claudeOut.text, 'Enhanced via Claude');
  assert.equal(claudeCalls[0].ephemeral, true);
  assert.equal(claudeCalls[0].permission, 'read-only');
  assert.equal(claudeCalls[0].permissionCeiling, 'read-only');
  assert.equal(claudeCalls[0].reasoningEffort, 'low');

  await assert.rejects(
    () => completeViaLocalAgent({ modelRef: 'orca:dsh::m1', prompt: 'hi' }),
    err => err.code === 'local-agent-execution-unsupported'
  );
  await assert.rejects(
    () => completeViaLocalAgent({ modelRef: 'antigravity::gemini-4-hydrogen-high', prompt: 'hi', isRemoteSsh: true }),
    err => err.code === 'ssh-unsupported'
  );

  // 5. createPromptEnhancer integrates local-agent mode with parseEnhancedPrompt & SSH guard
  const enhancer = createPromptEnhancer();
  const enhancedRes = await enhancer.enhance({
    draft: 'fix login crash',
    includeContext: false,
    aiConfig: {
      kind: 'local-agent',
      agentId: 'antigravity',
      modelRef: 'antigravity::gemini-4-hydrogen-high',
      model: 'gemini-4-hydrogen-high',
      completeLocalAgent: async () => ({
        ok: true,
        text: '<think>reasoning</think>\nEnhanced prompt:\n```text\nDiagnose and fix the login crash with a regression test.\n```'
      })
    }
  });
  assert.equal(enhancedRes.ok, true);
  assert.equal(enhancedRes.enhanced, 'Diagnose and fix the login crash with a regression test.');

  const sshBlocked = await enhancer.enhance({
    draft: 'fix login crash',
    includeContext: false,
    isRemoteSsh: true,
    aiConfig: {
      kind: 'local-agent',
      agentId: 'antigravity',
      modelRef: 'antigravity::gemini-4-hydrogen-high',
      model: 'gemini-4-hydrogen-high',
      completeLocalAgent: async () => { throw new Error('Should not be called in SSH'); }
    }
  });
  assert.equal(sshBlocked.ok, false);
  assert.equal(sshBlocked.code, 'ssh-unsupported');
});

test('UI: UnifiedModelPicker and Settings integrate Antigravity capabilities, explicit agent detection, Orca lazy load, SSH isolation, and 13 locales without middle dots', async () => {
  const detectCalls = [];
  const orcaLoadCalls = [];
  const changes = [];
  const providers = [{ id: 'prov_magpie', name: 'Magpie', protocol: 'openai', models: ['workbuddy-ai/deepseek-v4.1-flash'] }];
  const ui = createPanelsHarness(
    { language: 'zh-CN' },
    {
      providers,
      capabilities: {
        models: [
          { modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }
        ]
      },
      onChange: patch => changes.push(patch),
      betaDetectLocalAgents: async opts => {
        detectCalls.push(opts);
        return {
          ok: true,
          agents: [
            {
              id: 'antigravity',
              name: 'Antigravity',
              available: true,
              version: '1.5.32',
              source: 'cli',
              modelsLoaded: true,
              models: [
                { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', effort: 'high' },
                { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', effort: 'high' }
              ]
            },
            {
              id: 'codex',
              name: 'Codex',
              available: true,
              version: '0.118.0',
              source: 'cli',
              defaultModel: 'gpt-6.3-astra',
              modelsLoaded: true,
              models: [{ id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', label: 'gpt-6.3-astra' }]
            },
            {
              id: 'claude',
              name: 'Claude Code',
              available: true,
              version: '2.1.260',
              source: 'claude-cli',
              defaultModel: 'sonnet',
              modelsLoaded: true,
              models: [{ id: 'sonnet', model: 'sonnet', label: 'sonnet' }]
            },
            {
              id: 'orca',
              name: 'Orca',
              available: true,
              version: '1.4.312',
              runtimeReady: true,
              subAgents: [{ id: 'dsh', name: 'DeepSeek Harness', isDefault: false }],
              subAgentIds: ['dsh'],
              modelsLoaded: false,
              models: [],
              subAgentModels: {}
            }
          ]
        };
      },
      betaListLocalAgentModels: async ({ agentId, subAgentId }) => {
        orcaLoadCalls.push({ agentId, subAgentId });
        return {
          ok: true,
          agentId,
          subAgentId,
          origin: 'probe',
          models: [{ id: '["magpie","workbuddy-ai/deepseek-v4.1-flash"]', label: 'DeepSeek V4.1 Flash' }]
        };
      }
    }
  );

  // 1. Open Advanced tab: zero-overhead capabilities().models immediately exposes Antigravity rail with 0 IPC calls
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-beta').props.onClick();
  tree = ui.renderSettings();
  await ui.flushEffects();
  tree = ui.renderSettings();
  assert.equal(detectCalls.length, 0, 'Must not probe local agents automatically on mount');
  assert.ok(ui.find(tree, 'agy-local-agents-section'));
  assert.ok(ui.find(tree, 'agy-local-agent-row-antigravity'));

  // Open default picker: Antigravity rail is immediately available alongside Magpie
  ui.find(tree, 'agy-model-assign-trigger-default').props.onClick();
  tree = ui.renderSettings();
  let defPicker = ui.find(tree, 'agy-model-assign-picker-default');
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-antigravity'));
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-prov_magpie'));

  // 2. Click "Detect local agents" -> populates Antigravity CLI, Codex, Claude Code, Orca
  ui.find(tree, 'agy-local-agents-detect').props.onClick();
  await new Promise(r => setImmediate(r));
  tree = ui.renderSettings();
  assert.equal(detectCalls.length, 1);
  assert.ok(ui.find(tree, 'agy-local-agent-row-codex'));
  assert.ok(ui.find(tree, 'agy-local-agent-row-claude'));
  assert.ok(ui.find(tree, 'agy-local-agent-row-orca'));
  assert.equal(orcaLoadCalls.length, 0, 'Orca models remain lazy until clicked');

  // 3. Lazy-load Orca dsh sub-agent models
  ui.find(tree, 'agy-local-agent-orca-load-dsh').props.onClick();
  await new Promise(r => setImmediate(r));
  tree = ui.renderSettings();
  assert.deepEqual(orcaLoadCalls, [{ agentId: 'orca', subAgentId: 'dsh' }]);

  // Default picker now shows Antigravity, Codex, Claude, Orca, and Magpie rails
  defPicker = ui.find(tree, 'agy-model-assign-picker-default');
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-antigravity'));
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-codex'));
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-claude'));
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-orca'));
  assert.ok(ui.find(defPicker, 'agy-ext-picker-rail-prov_magpie'));

  // Select Orca rail and pick orca:dsh::[...]
  ui.find(defPicker, 'agy-ext-picker-rail-orca').props.onClick();
  tree = ui.renderSettings();
  defPicker = ui.find(tree, 'agy-model-assign-picker-default');
  assert.ok(ui.find(defPicker, 'agy-ext-picker-orca-notice'));
  const orcaOpt = ui.findAll(defPicker, n => n.props?.['data-model-ref'] === 'orca:dsh::["magpie","workbuddy-ai/deepseek-v4.1-flash"]')[0];
  assert.ok(orcaOpt);

  // 4. Translation picker (fast-text) shows latency notice on Antigravity and keeps Codex/Claude/Orca hidden
  ui.find(tree, 'agy-model-assign-trigger-translate').props.onClick();
  tree = ui.renderSettings();
  const translatePicker = ui.find(tree, 'agy-model-assign-picker-translate');
  assert.ok(ui.find(translatePicker, 'agy-ext-picker-rail-antigravity'));
  assert.ok(ui.find(translatePicker, 'agy-ext-picker-cli-latency-note'));
  assert.equal(ui.find(translatePicker, 'agy-ext-picker-rail-codex'), null);
  assert.equal(ui.find(translatePicker, 'agy-ext-picker-rail-claude'), null);
  assert.equal(ui.find(translatePicker, 'agy-ext-picker-rail-orca'), null);

  // 5. Enhance picker (assist) shows Antigravity, Codex, Claude, and Magpie, but keeps Orca out;
  // selecting claude::sonnet filters out "max" (invalid for betaAiEnhanceEffort)
  ui.find(tree, 'agy-model-assign-trigger-enhance').props.onClick();
  tree = ui.renderSettings();
  let enhancePicker = ui.find(tree, 'agy-model-assign-picker-enhance');
  assert.ok(ui.find(enhancePicker, 'agy-ext-picker-rail-antigravity'));
  assert.ok(ui.find(enhancePicker, 'agy-ext-picker-rail-codex'));
  assert.ok(ui.find(enhancePicker, 'agy-ext-picker-rail-claude'));
  assert.equal(ui.find(enhancePicker, 'agy-ext-picker-rail-orca'), null);
  const claudeSonnetOpt = ui.findAll(enhancePicker, n => n.props?.['data-model-ref'] === 'claude::sonnet')[0];
  assert.ok(claudeSonnetOpt);
  claudeSonnetOpt.props.onClick();
  assert.equal(changes.at(-1).betaAiEnhanceModel, 'claude::sonnet');
  tree = ui.renderSettings();
  enhancePicker = ui.find(tree, 'agy-model-assign-picker-enhance');
  assert.ok(ui.find(enhancePicker, 'agy-model-assign-effort-enhance-high'));
  assert.equal(ui.find(enhancePicker, 'agy-model-assign-effort-enhance-max'), null, 'max effort must be filtered out for betaAiEnhanceEffort');

  // 6. Clicking "Use default" on Antigravity writes antigravity::<modelId> directly without false missing warning
  ui.find(tree, 'agy-local-agent-use-antigravity').props.onClick();
  assert.equal(changes.at(-1).betaAiModel, 'antigravity::gemini-4-hydrogen-high');
  tree = ui.renderSettings();
  assert.equal(ui.find(tree, 'agy-model-assign-warning-default'), null);

  // 7. SSH remote window isolates local agent detection completely
  const sshUi = createPanelsHarness(
    { language: 'zh-CN' },
    {
      isRemoteSsh: true,
      capabilities: { models: [{ modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }] }
    }
  );
  let sshTree = sshUi.renderSettings();
  sshUi.find(sshTree, 'agy-settings-cat-beta').props.onClick();
  sshTree = sshUi.renderSettings();
  assert.ok(sshUi.find(sshTree, 'agy-local-agents-ssh-note'));
  assert.equal(sshUi.find(sshTree, 'agy-local-agents-detect').props.disabled, true);
  assert.equal(sshUi.find(sshTree, 'agy-local-agent-row-antigravity'), null);

  // 8. All 13 languages render Local Agents UI cleanly with ZERO forbidden middle dots
  for (const lang of SUPPORTED_LANGUAGES) {
    ui.setLanguage(lang);
    const rendered = ui.renderSettings();
    const sectionText = ui.collectText(ui.find(rendered, 'agy-ai-providers-section'));
    assert.doesNotMatch(sectionText, FORBIDDEN_DOT_RE, `${lang}: forbidden middle dot in local agents UI`);
    const pack = getLocalePack(lang);
    if (pack) {
      for (const key of [
        'Local installed agents',
        'Detect local agents',
        'Process mode',
        'Orchestrator catalog',
        'Load models',
        'Orca is not running and will not be launched automatically. Start Orca and detect again.'
      ]) {
        assert.ok(pack.uiEntries[key], `${lang}: missing translation for "${key}"`);
        assert.doesNotMatch(pack.uiEntries[key], FORBIDDEN_DOT_RE, `${lang}: forbidden middle dot in "${key}"`);
      }
    }
  }
});

test('static hygiene: new local-agent modules and locales contain zero forbidden middle dots', () => {
  for (const relPath of [
    'lib/agy-bridge.mjs',
    'lib/orca-bridge.mjs',
    'lib/local-agents-detect.mjs',
    'lib/locales/index.mjs'
  ]) {
    const src = readFileSync(resolve(relPath), 'utf8');
    assert.equal(FORBIDDEN_DOT_RE.test(src), false, `${relPath} must contain zero forbidden middle dot characters`);
  }
});
