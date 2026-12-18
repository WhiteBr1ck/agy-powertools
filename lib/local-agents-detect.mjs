import { homedir, tmpdir } from 'node:os';
import {
  clearAgyCaches,
  detectAgyBinary,
  isValidAgyModel,
  listAgyModels,
  mergeAgyModels,
  normalizeAgyExecEffort,
  runAgyExec
} from './agy-bridge.mjs';
import {
  clearCodexCaches,
  detectCodexBinary,
  isValidCodexModel,
  isValidReasoningEffort,
  listCodexModels,
  runCodexExec
} from './codex-bridge.mjs';
import {
  CLAUDE_EFFORTS,
  clearClaudeCaches,
  detectClaudeBinary,
  isValidClaudeModel,
  listClaudeModels,
  runClaudeExec
} from './claude-bridge.mjs';
import {
  clearOrcaCaches,
  detectOrcaHost,
  isValidOrcaModelId,
  isValidOrcaSubAgentId,
  listOrcaAgentModels
} from './orca-bridge.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';

export const LOCAL_AGENT_IDS = Object.freeze(['antigravity', 'codex', 'claude', 'orca']);

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MAX_REF_LENGTH = 240;

export function clearLocalAgentsCaches() {
  clearAgyCaches();
  clearCodexCaches();
  clearClaudeCaches();
  clearOrcaCaches();
}

export function parseLocalAgentModelRef(rawRef) {
  if (typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.length > MAX_REF_LENGTH || CONTROL_CHARS.test(rawRef)) return null;

  if (trimmed.startsWith('antigravity::')) {
    const modelId = trimmed.slice('antigravity::'.length).trim();
    if (!isValidAgyModel(modelId)) return null;
    return {
      kind: 'antigravity',
      agentId: 'antigravity',
      subAgentId: '',
      modelId,
      canonical: `antigravity::${modelId}`
    };
  }

  if (trimmed.startsWith('codex::')) {
    const modelId = trimmed.slice('codex::'.length).trim();
    if (!modelId || (modelId !== 'default' && !isValidCodexModel(modelId))) return null;
    return {
      kind: 'codex',
      agentId: 'codex',
      subAgentId: '',
      modelId,
      canonical: `codex::${modelId}`
    };
  }

  if (trimmed.startsWith('claude::')) {
    const modelId = trimmed.slice('claude::'.length).trim();
    if (!isValidClaudeModel(modelId)) return null;
    return {
      kind: 'claude',
      agentId: 'claude',
      subAgentId: '',
      modelId,
      canonical: `claude::${modelId}`
    };
  }

  if (trimmed.startsWith('orca:')) {
    const sep = trimmed.indexOf('::');
    if (sep <= 5) return null;
    const subAgentId = trimmed.slice(5, sep).trim();
    const modelId = trimmed.slice(sep + 2).trim();
    if (!isValidOrcaSubAgentId(subAgentId) || !isValidOrcaModelId(modelId)) return null;
    return {
      kind: 'orca',
      agentId: 'orca',
      subAgentId,
      modelId,
      canonical: `orca:${subAgentId}::${modelId}`
    };
  }

  return null;
}

export function isLocalAgentModelRef(rawRef) {
  if (typeof rawRef !== 'string') return false;
  const trimmed = rawRef.trim();
  return trimmed.startsWith('antigravity::')
    || trimmed.startsWith('codex::')
    || trimmed.startsWith('claude::')
    || trimmed.startsWith('orca:');
}

export function isValidLocalAgentModelRef(rawRef) {
  return parseLocalAgentModelRef(rawRef) !== null;
}

function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.model || raw.modelId || '').trim();
  if (!id || CONTROL_CHARS.test(id)) return null;
  const label = String(raw.label || raw.displayName || raw.name || id).trim();
  const supportedReasoningEfforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
        .map(item => (typeof item === 'string' ? item.trim() : String(item?.reasoningEffort || item?.value || '').trim()))
        .filter(Boolean)
    : [];
  const effort = typeof raw.effort === 'string' ? raw.effort.trim().toLowerCase() : '';
  return {
    id,
    model: id,
    label,
    ...(effort ? { effort } : {}),
    ...(raw.isDefault ? { isDefault: true } : {}),
    ...(raw.source ? { source: String(raw.source) } : {}),
    ...(supportedReasoningEfforts.length ? { supportedReasoningEfforts } : {})
  };
}

// Strip local filesystem binary paths before crossing IPC boundaries or UI state.
export function sanitizeLocalAgentForIpc(agent) {
  if (!agent || typeof agent !== 'object') return null;
  const out = {
    id: String(agent.id || ''),
    name: String(agent.name || ''),
    available: Boolean(agent.available),
    version: typeof agent.version === 'string' ? agent.version : '',
    source: typeof agent.source === 'string' ? agent.source : '',
    modelsLoaded: Boolean(agent.modelsLoaded),
    models: Array.isArray(agent.models) ? agent.models.map(normalizeModelEntry).filter(Boolean) : [],
    capabilities: agent.capabilities && typeof agent.capabilities === 'object' ? { ...agent.capabilities } : {}
  };
  if (typeof agent.defaultModel === 'string' && agent.defaultModel) out.defaultModel = agent.defaultModel;
  if (typeof agent.defaultEffort === 'string' && agent.defaultEffort) out.defaultEffort = agent.defaultEffort;
  if (typeof agent.runtimeReady === 'boolean') out.runtimeReady = agent.runtimeReady;
  if (Array.isArray(agent.subAgents)) {
    out.subAgents = agent.subAgents.map(sub => ({
      id: String(sub.id || ''),
      name: String(sub.name || sub.id || ''),
      isDefault: Boolean(sub.isDefault)
    })).filter(sub => sub.id);
  }
  if (Array.isArray(agent.subAgentIds)) out.subAgentIds = [...agent.subAgentIds];
  if (agent.subAgentModels && typeof agent.subAgentModels === 'object') {
    out.subAgentModels = Object.fromEntries(
      Object.entries(agent.subAgentModels).map(([subId, entry]) => [
        subId,
        {
          loaded: Boolean(entry?.loaded),
          origin: typeof entry?.origin === 'string' ? entry.origin : '',
          models: Array.isArray(entry?.models) ? entry.models.map(normalizeModelEntry).filter(Boolean) : [],
          ...(entry?.error ? { error: String(entry.error) } : {})
        }
      ])
    );
  }
  if (typeof agent.error === 'string' && agent.error) out.error = agent.error;
  return out;
}

async function probeAntigravityAgent({
  home,
  env,
  platform,
  force,
  includeModels = true,
  capabilityModels = [],
  agyBridge
}) {
  const detectFn = agyBridge?.detectAgyBinary || detectAgyBinary;
  const listFn = agyBridge?.listAgyModels || listAgyModels;
  const result = includeModels
    ? await listFn({ home, env, platform, force })
    : { ...(await detectFn({ home, env, platform, force })), modelsLoaded: false, models: [], error: '' };
  const merged = mergeAgyModels(capabilityModels, result.models || []);
  const hasCapabilities = Array.isArray(capabilityModels) && capabilityModels.length > 0;
  const source = hasCapabilities && result.modelsLoaded
    ? 'capabilities+cli'
    : (hasCapabilities ? 'capabilities' : (result.available ? 'cli' : ''));
  return sanitizeLocalAgentForIpc({
    id: 'antigravity',
    name: 'Antigravity',
    available: Boolean(result.available || hasCapabilities),
    version: result.version || '',
    source,
    modelsLoaded: Boolean(result.modelsLoaded || hasCapabilities),
    models: merged,
    capabilities: { textAssist: true, subagent: true, fastText: false, processMode: true },
    error: result.error || ''
  });
}

async function probeCodexAgent({ home, env, platform, force, codexBridge }) {
  const listFn = codexBridge?.listCodexModels || listCodexModels;
  const res = await listFn({ home, env, platform, force });
  const rawModels = Array.isArray(res?.models) ? res.models : [];
  const models = rawModels.map(m => ({
    id: String(m?.model || '').trim(),
    model: String(m?.model || '').trim(),
    label: String(m?.displayName || m?.model || '').trim(),
    isDefault: Boolean(m?.isDefault),
    supportedReasoningEfforts: Array.isArray(m?.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []
  })).filter(m => m.id);
  return sanitizeLocalAgentForIpc({
    id: 'codex',
    name: res?.source === 'codex-desktop' ? 'Codex Desktop' : 'Codex',
    available: Boolean(res?.available),
    version: res?.version || '',
    source: res?.source || '',
    defaultModel: res?.defaultModel || '',
    defaultEffort: res?.defaultEffort || '',
    modelsLoaded: Boolean(res?.available && models.length > 0),
    models,
    capabilities: { textAssist: true, subagent: true, fastText: false, processMode: true },
    error: res?.statusMessage || ''
  });
}

async function probeClaudeAgent({ home, env, platform, force, claudeBridge }) {
  const listFn = claudeBridge?.listClaudeModels || listClaudeModels;
  const res = await listFn({ home, env, platform, force });
  const rawModels = Array.isArray(res?.models) ? res.models : [];
  const models = rawModels.map(m => ({
    id: String(m?.model || '').trim(),
    model: String(m?.model || '').trim(),
    label: String(m?.model || '').trim(),
    isDefault: Boolean(m?.isDefault),
    supportedReasoningEfforts: Array.isArray(m?.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []
  })).filter(m => m.id);
  return sanitizeLocalAgentForIpc({
    id: 'claude',
    name: 'Claude Code',
    available: Boolean(res?.available),
    version: res?.version || '',
    source: res?.source || '',
    defaultModel: res?.defaultModel || '',
    defaultEffort: res?.defaultEffort || '',
    modelsLoaded: Boolean(res?.available && models.length > 0),
    models,
    capabilities: {
      textAssist: true,
      subagent: true,
      fastText: false,
      processMode: true,
      permissionPromptsNone: Boolean(res?.capabilities?.permissionPromptsNone)
    }
  });
}

async function probeOrcaAgent({ home, env, platform, force, orcaBridge }) {
  const detectFn = orcaBridge?.detectOrcaHost || detectOrcaHost;
  const host = await detectFn({ home, env, platform, force });
  return sanitizeLocalAgentForIpc({
    id: 'orca',
    name: 'Orca',
    available: Boolean(host?.available),
    version: host?.version || '',
    source: host?.available ? 'cli' : '',
    runtimeReady: Boolean(host?.runtimeReady),
    subAgents: Array.isArray(host?.subAgents) ? host.subAgents : [],
    subAgentIds: Array.isArray(host?.subAgentIds) ? host.subAgentIds : [],
    modelsLoaded: false,
    models: [],
    subAgentModels: {},
    capabilities: { textAssist: false, subagent: true, fastText: false, orchestrator: true },
    error: host?.error || ''
  });
}

export async function detectLocalAgents({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  force = false,
  includeAgyModels = true,
  capabilityModels = [],
  agyBridge,
  codexBridge,
  claudeBridge,
  orcaBridge
} = {}) {
  const settle = async (id, name, fn) => {
    try {
      return await fn();
    } catch {
      return sanitizeLocalAgentForIpc({
        id,
        name,
        available: false,
        version: '',
        source: '',
        modelsLoaded: false,
        models: [],
        capabilities: {}
      });
    }
  };

  const agents = await Promise.all([
    settle('antigravity', 'Antigravity', () => probeAntigravityAgent({
      home,
      env,
      platform,
      force,
      includeModels: includeAgyModels,
      capabilityModels,
      agyBridge
    })),
    settle('codex', 'Codex', () => probeCodexAgent({ home, env, platform, force, codexBridge })),
    settle('claude', 'Claude Code', () => probeClaudeAgent({ home, env, platform, force, claudeBridge })),
    settle('orca', 'Orca', () => probeOrcaAgent({ home, env, platform, force, orcaBridge }))
  ]);

  return {
    ok: true,
    agents
  };
}

export async function listLocalAgentModels({
  agentId,
  subAgentId = '',
  home = homedir(),
  env = process.env,
  platform = process.platform,
  force = false,
  capabilityModels = [],
  agyBridge,
  codexBridge,
  claudeBridge,
  orcaBridge
} = {}) {
  const cleanAgent = typeof agentId === 'string' ? agentId.trim().toLowerCase() : '';
  if (!LOCAL_AGENT_IDS.includes(cleanAgent)) {
    return {
      ok: false,
      code: 'invalid-agent',
      error: 'Unknown local agent id',
      agentId: cleanAgent,
      models: []
    };
  }

  if (cleanAgent === 'antigravity') {
    const agent = await probeAntigravityAgent({
      home,
      env,
      platform,
      force,
      includeModels: true,
      capabilityModels,
      agyBridge
    });
    return { ok: true, agentId: 'antigravity', agent, models: agent.models };
  }

  if (cleanAgent === 'codex') {
    const agent = await probeCodexAgent({ home, env, platform, force, codexBridge });
    return { ok: true, agentId: 'codex', agent, models: agent.models };
  }

  if (cleanAgent === 'claude') {
    const agent = await probeClaudeAgent({ home, env, platform, force, claudeBridge });
    return { ok: true, agentId: 'claude', agent, models: agent.models };
  }

  const cleanSub = typeof subAgentId === 'string' ? subAgentId.trim() : '';
  if (!isValidOrcaSubAgentId(cleanSub)) {
    return {
      ok: false,
      code: 'invalid-sub-agent',
      error: 'Orca sub-agent id is required',
      agentId: 'orca',
      subAgentId: '',
      models: []
    };
  }
  const listOrcaFn = orcaBridge?.listOrcaAgentModels || listOrcaAgentModels;
  const res = await listOrcaFn({ subAgentId: cleanSub, home, env, platform, force });
  const models = Array.isArray(res?.models)
    ? res.models.map(m => normalizeModelEntry(m)).filter(Boolean)
    : [];
  return {
    ok: Boolean(res?.ok),
    agentId: 'orca',
    subAgentId: res?.subAgentId || cleanSub,
    available: Boolean(res?.available),
    runtimeReady: Boolean(res?.runtimeReady),
    origin: res?.origin || '',
    models,
    ...(res?.error ? { error: res.error } : {})
  };
}

// Unified entry point designed to compose with ai-provider-detect.mjs when present.
export async function detectLocalProvidersAndAgents({
  includeProviders = true,
  includeAgents = true,
  detectLocalProvidersFn = null,
  ...options
} = {}) {
  const [providersRes, agentsRes] = await Promise.all([
    includeProviders && typeof detectLocalProvidersFn === 'function'
      ? Promise.resolve(detectLocalProvidersFn(options)).catch(() => ({ ok: true, providers: [] }))
      : Promise.resolve({ ok: true, providers: [] }),
    includeAgents
      ? detectLocalAgents(options)
      : Promise.resolve({ ok: true, agents: [] })
  ]);
  const providers = Array.isArray(providersRes?.providers)
    ? providersRes.providers
    : (Array.isArray(providersRes) ? providersRes : []);
  const agents = Array.isArray(agentsRes?.agents) ? agentsRes.agents : [];
  return {
    ok: true,
    providers,
    agents
  };
}

function makeLocalAgentExecError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sanitizeExecError(err, fallback = 'Local agent execution failed') {
  const raw = typeof err?.message === 'string' ? err.message : String(err || '');
  const clean = redactSensitiveText(raw)
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '[PATH]')
    .replace(/\/(?:Users|home|opt|usr|var|tmp|Applications)\/[^\s"'`]+/g, '[PATH]')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 260) || fallback;
}

function mapEffortForCodex(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!clean || clean === 'persistent' || clean === 'ultra') return '';
  return isValidReasoningEffort(clean) ? clean : '';
}

function mapEffortForClaude(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!clean || clean === 'none') return '';
  if (clean === 'minimal') return 'low';
  if (clean === 'ultra' || clean === 'persistent') return 'max';
  return CLAUDE_EFFORTS.includes(clean) ? clean : '';
}

function combineSystemAndPrompt(system, prompt) {
  const sys = typeof system === 'string' ? system.trim() : '';
  const body = typeof prompt === 'string' ? prompt.trim() : '';
  return sys ? `${sys}\n\n${body}` : body;
}

export async function completeViaLocalAgent({
  modelRef,
  system = '',
  prompt = '',
  reasoningEffort = '',
  timeoutMs = 45_000,
  signal,
  isRemoteSsh = false,
  cwd = tmpdir(),
  home = homedir(),
  env = process.env,
  platform = process.platform,
  proxySettings,
  readSystemProxies,
  agyBridge,
  codexBridge,
  claudeBridge
} = {}) {
  if (signal?.aborted) {
    const err = new Error('Request aborted');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    throw err;
  }
  if (isRemoteSsh) {
    throw makeLocalAgentExecError('ssh-unsupported', 'Local agent execution is isolated in remote SSH windows');
  }
  const parsed = parseLocalAgentModelRef(modelRef);
  if (!parsed) {
    throw makeLocalAgentExecError('invalid-model-ref', 'Invalid local agent model reference');
  }
  if (parsed.kind === 'orca') {
    throw makeLocalAgentExecError(
      'local-agent-execution-unsupported',
      'Orca orchestrator catalog models are intended for subagent routing and cannot be used for direct text rewrite'
    );
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeLocalAgentExecError('prompt-required', 'Prompt must be a non-empty string');
  }

  try {
    if (parsed.kind === 'antigravity') {
      const execFn = agyBridge?.runAgyExec || runAgyExec;
      const res = await execFn({
        system,
        prompt,
        model: parsed.modelId,
        reasoningEffort: normalizeAgyExecEffort(reasoningEffort),
        cwd,
        timeoutMs,
        signal,
        home,
        env,
        platform,
        proxySettings,
        readSystemProxies
      });
      const text = typeof res?.text === 'string' ? res.text.trim() : '';
      if (!text) throw makeLocalAgentExecError('empty-result', 'Antigravity returned an empty response');
      return {
        ok: true,
        agentId: 'antigravity',
        model: parsed.modelId,
        text,
        durationMs: Number(res?.durationMs) || 0
      };
    }

    const combinedPrompt = combineSystemAndPrompt(system, prompt);

    if (parsed.kind === 'codex') {
      const detectFn = codexBridge?.detectCodexBinary || detectCodexBinary;
      const execFn = codexBridge?.runCodexExec || runCodexExec;
      const bin = await detectFn({ home, env, platform });
      if (!bin?.available || !bin?.path) {
        throw makeLocalAgentExecError('codex-unavailable', 'Local Codex CLI is not detected');
      }
      const res = await execFn({
        binPath: bin.path,
        fromPath: Boolean(bin.fromPath),
        prompt: combinedPrompt,
        cwd,
        permission: 'read-only',
        model: parsed.modelId === 'default' ? '' : parsed.modelId,
        reasoningEffort: mapEffortForCodex(reasoningEffort),
        ephemeral: true,
        timeoutMs,
        idleTimeoutMs: timeoutMs,
        signal,
        home,
        env,
        platform,
        proxySettings,
        readSystemProxies
      });
      const text = typeof res?.text === 'string' ? res.text.trim() : '';
      if (!text) throw makeLocalAgentExecError('empty-result', 'Codex returned an empty response');
      return {
        ok: true,
        agentId: 'codex',
        model: parsed.modelId,
        text,
        durationMs: Number(res?.durationMs) || 0
      };
    }

    if (parsed.kind === 'claude') {
      const detectFn = claudeBridge?.detectClaudeBinary || detectClaudeBinary;
      const execFn = claudeBridge?.runClaudeExec || runClaudeExec;
      const bin = await detectFn({ home, env, platform });
      if (!bin?.available || !bin?.path) {
        throw makeLocalAgentExecError('claude-unavailable', 'Local Claude Code CLI is not detected');
      }
      const res = await execFn({
        binPath: bin.path,
        fromPath: Boolean(bin.fromPath),
        cliVersion: bin.version || '',
        prompt: combinedPrompt,
        cwd,
        permission: 'read-only',
        permissionCeiling: 'read-only',
        model: parsed.modelId === 'default' ? '' : parsed.modelId,
        reasoningEffort: mapEffortForClaude(reasoningEffort),
        ephemeral: true,
        timeoutMs,
        idleTimeoutMs: timeoutMs,
        signal,
        home,
        env,
        platform,
        proxySettings,
        readSystemProxies
      });
      const text = typeof res?.text === 'string' ? res.text.trim() : '';
      if (!text) throw makeLocalAgentExecError('empty-result', 'Claude Code returned an empty response');
      return {
        ok: true,
        agentId: 'claude',
        model: parsed.modelId,
        text,
        durationMs: Number(res?.durationMs) || 0
      };
    }

    throw makeLocalAgentExecError('local-agent-execution-unsupported', 'Unsupported local agent');
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }
    const rawCode = String(err?.code || '').trim();
    const code = rawCode.toLowerCase() === 'timeout' ? 'timeout' : (rawCode || 'local-agent-exec-failed');
    throw makeLocalAgentExecError(code, sanitizeExecError(err));
  }
}
