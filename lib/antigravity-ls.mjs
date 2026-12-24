import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const BUILTIN_PROVIDER_ID = 'antigravity-builtin';
export const BUILTIN_COMPOSER_MODEL = 'composer';
export const LS_SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/';
export const MAX_LS_BYTES = 8 * 1024 * 1024;
export const DEFAULT_LS_CALL_TIMEOUT_MS = 15_000;
export const DEFAULT_BUILTIN_GENERATE_TIMEOUT_MS = 90_000;

const MAX_HUB_FILE_BYTES = 64 * 1024;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const HUB_FILE_RE = /^hub_\d+\.json$/;

function makeLsError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function makeAbortError(reason) {
  if (reason && typeof reason === 'object' && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request aborted');
  err.name = 'AbortError';
  err.code = 'aborted';
  return err;
}

function stripToken(text, token) {
  const raw = typeof text === 'string' ? text : String(text || '');
  const secret = typeof token === 'string' ? token.trim() : '';
  return secret && secret.length >= 4 ? raw.split(secret).join('[REDACTED]') : raw;
}

function isValidPort(value) {
  return Number.isInteger(value) && value > 0 && value < 65536;
}

export function isBuiltinModelRef(ref) {
  if (typeof ref !== 'string') return false;
  return ref.trim().startsWith(`${BUILTIN_PROVIDER_ID}::`);
}

export function parseBuiltinModelRef(ref) {
  const trimmed = typeof ref === 'string' ? ref.trim() : '';
  const prefix = `${BUILTIN_PROVIDER_ID}::`;
  if (!trimmed.startsWith(prefix)) return { ok: false, providerId: '', model: '' };
  const model = trimmed.slice(prefix.length).trim();
  if (!model || CONTROL_CHARS_RE.test(model)) return { ok: false, providerId: BUILTIN_PROVIDER_ID, model: '' };
  return { ok: true, providerId: BUILTIN_PROVIDER_ID, model };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 列出本机仍在运行的 Antigravity 语言服务器登记（按修改时间倒序）。
 * 注意：返回对象仅在宿主进程内存中使用，严禁将 csrfToken 写入日志或返回前端。
 */
export function listHubs({ home = homedir(), alive = isPidAlive } = {}) {
  const dir = join(home, '.gemini', 'antigravity', 'daemon');
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  const out = [];
  for (const name of names) {
    if (!HUB_FILE_RE.test(name)) continue;
    try {
      const file = join(dir, name);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_HUB_FILE_BYTES) continue;
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object') continue;
      const { pid, httpPort, httpsPort, csrfToken } = data;
      if (!Number.isInteger(pid) || !isValidPort(httpPort)) continue;
      if (typeof csrfToken !== 'string' || !csrfToken.trim() || CONTROL_CHARS_RE.test(csrfToken)) continue;
      if (!alive(pid)) continue;
      out.push({
        pid,
        httpPort,
        httpsPort: isValidPort(httpsPort) ? httpsPort : 0,
        csrfToken: csrfToken.trim(),
        mtimeMs: st.mtimeMs
      });
    } catch {
      // 跳过写入中或损坏的登记文件
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 优先选择与当前窗口同源端口匹配的语言服务器，匹配不到时回退最新存活实例。
 */
export function pickHub(hubs, pagePort = 0) {
  if (!Array.isArray(hubs) || !hubs.length) return null;
  const p = Number(pagePort) || 0;
  if (p > 0) {
    const matched = hubs.find(h => h && (h.httpPort === p || h.httpsPort === p));
    if (matched) return matched;
  }
  return hubs[0];
}

/**
 * 回环直连调用 Antigravity 语言服务器 Connect JSON RPC（agent: false，绝不走代理）。
 */
export function lsCall(hub, method, body = {}, { timeoutMs = DEFAULT_LS_CALL_TIMEOUT_MS, signal } = {}) {
  if (!hub || !isValidPort(hub.httpPort) || typeof hub.csrfToken !== 'string' || !hub.csrfToken.trim() || CONTROL_CHARS_RE.test(hub.csrfToken)) {
    return Promise.reject(makeLsError('ls-no-hub', '未检测到运行中的 Antigravity 语言服务器'));
  }
  if (typeof method !== 'string' || !method || CONTROL_CHARS_RE.test(method) || /[/\\?#]/.test(method)) {
    return Promise.reject(makeLsError('ls-error', '非法的语言服务器方法名'));
  }
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const finishResolve = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const payload = JSON.stringify(body || {});
    const req = http.request({
      host: '127.0.0.1',
      port: hub.httpPort,
      method: 'POST',
      path: `${LS_SERVICE_PATH}${method}`,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-codeium-csrf-token': hub.csrfToken,
        connection: 'close'
      }
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_LS_BYTES) {
          req.destroy(makeLsError('ls-bad-response', `${method} 响应体超过上限`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          parsed = null;
        }
        if (res.statusCode === 200 && parsed && typeof parsed === 'object') {
          finishResolve(parsed);
          return;
        }
        if (res.statusCode === 200) {
          finishReject(makeLsError('ls-bad-response', `${method} 返回了非 JSON 响应`));
          return;
        }
        const detail = stripToken(
          `${method} HTTP ${res.statusCode} ${parsed?.message || parsed?.code || ''}`.trim(),
          hub.csrfToken
        );
        const code = parsed?.code === 'unimplemented' ? 'ls-unsupported' : 'ls-error';
        finishReject(makeLsError(code, detail));
      });
      res.on('error', err => {
        if (signal?.aborted) {
          finishReject(makeAbortError(signal.reason));
          return;
        }
        if (timedOut) {
          finishReject(makeLsError('timeout', '提示词增强请求超时'));
          return;
        }
        finishReject(makeLsError(err?.code || 'ls-error', stripToken(err?.message, hub.csrfToken)));
      });
    });

    const onAbort = () => {
      req.destroy(makeAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(makeLsError('timeout', '提示词增强请求超时'));
    }, timeoutMs);
    timer.unref?.();

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.on('error', err => {
      if (signal?.aborted || err?.name === 'AbortError') {
        finishReject(makeAbortError(signal?.reason || err));
        return;
      }
      if (timedOut || err?.code === 'timeout') {
        finishReject(makeLsError('timeout', '提示词增强请求超时'));
        return;
      }
      if (err?.code === 'ECONNREFUSED') {
        finishReject(makeLsError('ls-no-hub', 'Antigravity 语言服务器连接被拒绝'));
        return;
      }
      if (err?.code === 'ls-bad-response' || err?.code === 'ls-unsupported' || err?.code === 'ls-error') {
        finishReject(err);
        return;
      }
      finishReject(makeLsError('ls-error', stripToken(err?.message, hub.csrfToken)));
    });
    req.end(payload);
  });
}

/**
 * 解析 GetCascadeModelConfigData 返回的内置模型分组与思考等级清单。
 */
export function parseBuiltinModels(data) {
  const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
  const byId = new Map();
  for (const c of configs) {
    const model = c?.modelOrAlias && typeof c.modelOrAlias.model === 'string' ? c.modelOrAlias.model : '';
    const modelId = typeof c?.modelId === 'string' ? c.modelId : '';
    if (model && modelId) byId.set(modelId, { ...c, model });
  }

  const toLevel = (c, id, label) => ({
    id,
    label,
    configLabel: String(c.label || c.modelId),
    modelId: String(c.modelId),
    model: c.model,
    disabled: c.disabled === true,
    remaining: typeof c?.quotaInfo?.remainingFraction === 'number' && Number.isFinite(c.quotaInfo.remainingFraction)
      ? Math.max(0, Math.min(1, c.quotaInfo.remainingFraction))
      : null
  });

  const grouped = data?.groupedModels && typeof data.groupedModels === 'object' ? data.groupedModels : null;
  const groups = [];
  if (grouped) {
    for (const [gid, g] of Object.entries(grouped)) {
      const levels = [];
      const rawLevels = Array.isArray(g?.supportedThinkingLevels) ? g.supportedThinkingLevels : [];
      for (const item of rawLevels) {
        const suffix = String(item?.thinkingSuffix || '');
        const matched = byId.get(`${gid}-${suffix}`);
        if (matched) {
          levels.push(toLevel(matched, suffix, String(item?.thinkingDisplayName || suffix)));
        }
      }
      if (levels.length) {
        groups.push({ id: gid, name: String(g?.displayName || gid), levels });
      }
    }
  }
  if (!groups.length) {
    for (const c of byId.values()) {
      groups.push({
        id: c.modelId,
        name: String(c.label || c.modelId),
        levels: [toLevel(c, '', '')]
      });
    }
  }
  return groups;
}

export function findBuiltinLevel(groups, modelId) {
  const want = String(modelId || '').trim();
  if (!want || !Array.isArray(groups)) return null;
  for (const g of groups) {
    for (const level of Array.isArray(g?.levels) ? g.levels : []) {
      if (level?.modelId === want) return { group: g, level };
    }
  }
  return null;
}

const normModelLabel = s => String(s || '')
  .toLowerCase()
  .replace(/extra[\s-]*high/g, 'xhigh')
  .replace(/[^a-z0-9]+/g, '');

export function findBuiltinByLabel(groups, label) {
  const want = normModelLabel(label);
  if (!want || !Array.isArray(groups)) return null;
  for (const g of groups) {
    for (const level of Array.isArray(g?.levels) ? g.levels : []) {
      if (normModelLabel(level?.configLabel) === want) return { group: g, level };
    }
  }
  for (const g of groups) {
    const gn = normModelLabel(g?.name);
    if (!gn || !want.startsWith(gn)) continue;
    const rest = want.slice(gn.length);
    const level = (Array.isArray(g?.levels) ? g.levels : []).find(
      item => rest === normModelLabel(item?.label) || rest === normModelLabel(item?.id)
    );
    if (level) return { group: g, level };
  }
  return null;
}

export function firstEnabledBuiltin(groups) {
  if (!Array.isArray(groups)) return null;
  for (const g of groups) {
    for (const level of Array.isArray(g?.levels) ? g.levels : []) {
      if (level && level.disabled !== true) return { group: g, level };
    }
  }
  return null;
}

export async function fetchBuiltinModels(hub, { signal, timeoutMs = DEFAULT_LS_CALL_TIMEOUT_MS, lsCallFn = lsCall } = {}) {
  const data = await lsCallFn(hub, 'GetCascadeModelConfigData', {}, { timeoutMs, signal });
  return parseBuiltinModels(data);
}

export function serializeSingleTurnPrompt(system, prompt) {
  const head = system ? `${system}\n\n` : '';
  return `${head}${prompt ?? ''}`;
}

/**
 * 通过本机 Antigravity 语言服务器的 GetModelResponse 执行单轮提示词增强/意图预测生成。
 */
export async function completeWithBuiltinModel({
  modelId = BUILTIN_COMPOSER_MODEL,
  system = '',
  prompt = '',
  composerModelLabel = '',
  pagePort = 0,
  home = homedir(),
  signal,
  timeoutMs = DEFAULT_BUILTIN_GENERATE_TIMEOUT_MS,
  listHubsFn = listHubs,
  lsCallFn = lsCall
} = {}) {
  const hubs = listHubsFn({ home });
  const hub = pickHub(hubs, pagePort);
  if (!hub) {
    throw makeLsError('ls-no-hub', '未检测到运行中的 Antigravity 语言服务器');
  }

  const groups = await fetchBuiltinModels(hub, { signal, lsCallFn });
  const cleanId = String(modelId || '').trim();
  const isFollowComposer = !cleanId || cleanId === BUILTIN_COMPOSER_MODEL;
  const hit = isFollowComposer
    ? (findBuiltinByLabel(groups, composerModelLabel) || firstEnabledBuiltin(groups))
    : findBuiltinLevel(groups, cleanId);

  if (!hit) {
    throw makeLsError(
      'ls-model-missing',
      `当前账号的模型列表中找不到内置模型：${isFollowComposer ? (composerModelLabel || 'composer') : cleanId}`
    );
  }
  if (hit.level.disabled === true) {
    throw makeLsError(
      'ls-model-disabled',
      `内置模型当前不可用：${hit.level.configLabel || hit.level.modelId}`
    );
  }

  const fullPrompt = serializeSingleTurnPrompt(system, prompt);
  const res = await lsCallFn(
    hub,
    'GetModelResponse',
    { prompt: fullPrompt, model: hit.level.model },
    { timeoutMs, signal }
  );
  const text = typeof res?.response === 'string' ? res.response : '';
  if (!text.trim()) {
    throw makeLsError('empty-result', '内置模型未返回有效内容');
  }
  return text;
}
