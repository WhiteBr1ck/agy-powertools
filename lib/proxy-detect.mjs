import { spawnSync } from 'node:child_process';
import { checkProxyPortOpen, probeProxyConnectivity, httpsRequestThroughProxy, normalizeProxyUrl } from './proxy.mjs';

// Read-only view of the per-user Windows proxy configuration. Never written to.
export const WINDOWS_PROXY_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;

// Well-known local proxy ports, ordered by how likely they are to be the user's actual proxy.
// The list is intentionally small: no full port scanning is ever performed.
export const FIXED_PROXY_PORTS = [
  7890, 7897, 10808, 10809, 1080, 1081, 7891, 8080, 8888, 8118, 6152, 1087
];

const MAX_CANDIDATES = 16;
// System / environment / current candidates describe proxies the user configured by hand and
// are usually near-duplicates of each other, so only a few of them are worth probing.
const MAX_NON_FIXED_CANDIDATES = 4;
const MAX_VERIFY = 3;
const PRESCREEN_TIMEOUT_MS = 200;
const PROBE_TIMEOUT_MS = 6000;
const VERIFY_TIMEOUT_MS = 8000;
const DETECT_DEADLINE_MS = 20000;
const VERIFY_TARGET_URL = 'https://daily-cloudcode-pa.googleapis.com/';

// Machine readable failure reasons plus their English descriptions. The backend never returns
// localized text: the panel maps `errorCode` to its own literal `text(...)` call, so every
// language pack stays the single source of truth for user facing wording.
const DETECT_ERRORS = Object.freeze({
  timeout: 'Detection timed out',
  no_usable_protocol: 'No usable proxy protocol detected',
  verification_failed: 'Verification failed',
  probe_failed: 'Proxy handshake failed',
  auth_required: 'Proxy requires authentication',
  detection_failed: 'Detection failed'
});

const PROTOCOL_ALIASES = new Map([
  ['http', 'http:'],
  ['http:', 'http:'],
  ['https', 'https:'],
  ['https:', 'https:'],
  ['socks', 'socks5:'],
  ['socks5', 'socks5:'],
  ['socks5:', 'socks5:'],
  ['socks5h', 'socks5:'],
  ['socks5h:', 'socks5:']
]);

function stripBrackets(host) {
  return String(host ?? '').replace(/^\[/, '').replace(/\]$/, '');
}

function formatHost(host) {
  const clean = stripBrackets(host);
  return clean.includes(':') ? `[${clean}]` : clean;
}

function isLoopbackLiteral(host) {
  const clean = stripBrackets(host).toLowerCase();
  return clean === '127.0.0.1' || clean === '::1';
}

function normalizeProtocol(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return PROTOCOL_ALIASES.get(key) || '';
}

function unquote(value) {
  return String(value ?? '').trim().replace(/^['"]/, '').replace(/['"]$/, '').trim();
}

function normalizeHostPort(host, port) {
  const cleanHost = stripBrackets(host).trim();
  if (!cleanHost) return null;
  const portNumber = Number(String(port ?? '').trim());
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return null;
  return { host: cleanHost, port: portNumber };
}

function parseHostPort(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (text.startsWith('[')) {
    const match = text.match(/^\[([^\]]+)\]:(\d{1,5})$/);
    if (!match) return null;
    return normalizeHostPort(match[1], match[2]);
  }
  const separator = text.lastIndexOf(':');
  if (separator === -1) return null;
  // A bare IPv6 literal without brackets (e.g. "::1") has more than one colon and no
  // unambiguous port separator — reject it instead of splitting it into garbage.
  if (text.indexOf(':') !== separator) return null;
  return normalizeHostPort(text.slice(0, separator), text.slice(separator + 1));
}

function extractRegValue(text, name) {
  const match = String(text ?? '').match(new RegExp(`^\\s*${name}\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.*)$`, 'im'));
  return match ? match[1].trim() : null;
}

/**
 * Parses the `ProxyServer` registry value (or a raw server string).
 * Supports `host:port`, `http=host:port;https=host:port`, `socks=host:port` and mixed forms.
 */
export function parseWindowsProxyServer(raw = '') {
  const text = String(raw ?? '');
  if (!text.trim()) return [];
  const value = extractRegValue(text, 'ProxyServer') ?? text;
  const entries = [];
  for (const part of value.split(/[;,]/)) {
    const chunk = part.trim();
    if (!chunk) continue;
    let protocol = 'http:';
    let endpoint = chunk;
    const separator = chunk.indexOf('=');
    if (separator !== -1) {
      const key = chunk.slice(0, separator).trim().toLowerCase();
      endpoint = chunk.slice(separator + 1).trim();
      if (key === 'http') protocol = 'http:';
      else if (key === 'https') protocol = 'https:';
      else if (key === 'socks' || key === 'socks5') protocol = 'socks5:';
      else continue;
    }
    const parsed = parseHostPort(endpoint);
    if (!parsed) continue;
    entries.push({ protocol, host: parsed.host, port: parsed.port });
  }
  return entries;
}

/** Parses the `ProxyEnable` registry value; only an enabled (1) value counts. */
export function parseWindowsProxyEnable(text = '') {
  const raw = String(text ?? '');
  if (!raw.trim()) return false;
  const named = raw.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
  if (named) return Number.parseInt(named[1], 16) === 1;
  const loose = raw.match(/0x([0-9a-f]+)/i);
  if (loose) return Number.parseInt(loose[1], 16) === 1;
  return false;
}

function readScutilField(text, key) {
  const match = String(text ?? '').match(new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`, 'im'));
  if (!match) return null;
  const value = match[1].trim();
  return value || null;
}

/** Parses `scutil --proxy` output into proxy entries. */
export function parseScutilProxy(text = '') {
  const source = String(text ?? '');
  if (!source.trim()) return [];
  const groups = [
    { key: 'HTTP', protocol: 'http:' },
    { key: 'HTTPS', protocol: 'https:' },
    { key: 'SOCKS', protocol: 'socks5:' }
  ];
  const entries = [];
  for (const group of groups) {
    const host = readScutilField(source, `${group.key}Proxy`);
    const port = readScutilField(source, `${group.key}Port`);
    if (!host || !port) continue;
    const enable = readScutilField(source, `${group.key}Enable`);
    if (enable !== null && enable !== '1') continue;
    const parsed = normalizeHostPort(host, port);
    if (!parsed) continue;
    entries.push({ protocol: group.protocol, host: parsed.host, port: parsed.port });
  }
  return entries;
}

/**
 * Normalizes raw `gsettings get org.gnome.system.proxy ...` values.
 * Accepts an array of `{ scheme, host, port }` records (values may be quoted).
 */
export function parseGsettingsProxy(input) {
  const items = Array.isArray(input) ? input : (input && typeof input === 'object' ? [input] : []);
  const entries = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const protocol = normalizeProtocol(item.scheme ?? item.protocol ?? '');
    if (!protocol) continue;
    const parsed = normalizeHostPort(unquote(item.host), unquote(item.port));
    if (!parsed) continue;
    entries.push({ protocol, host: parsed.host, port: parsed.port });
  }
  return entries;
}

function normalizeCandidateItem(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const normalized = normalizeProxyUrl(item);
    if (!normalized) return null;
    let parsed;
    try { parsed = new URL(normalized); } catch { return null; }
    const port = parsed.port ? Number(parsed.port) : 0;
    if (!port) return null;
    return {
      protocol: normalizeProtocol(parsed.protocol) || 'http:',
      host: stripBrackets(parsed.hostname),
      port
    };
  }
  if (typeof item !== 'object') return null;
  const protocol = normalizeProtocol(item.protocol ?? item.scheme ?? '') || 'http:';
  const parsed = normalizeHostPort(item.host, item.port);
  if (!parsed) return null;
  return { protocol, host: parsed.host, port: parsed.port };
}

/**
 * Builds the ordered candidate list: system proxies, then environment proxies, then the
 * currently configured proxy, then the fixed well-known port table. Duplicates are removed
 * by `host:port` (case insensitive, IPv6 brackets ignored).
 */
export function buildCandidateList({
  systemProxies = [],
  envProxies = [],
  currentUrl = '',
  fixedPorts = FIXED_PROXY_PORTS,
  maxCandidates = MAX_CANDIDATES,
  maxNonFixed = MAX_NON_FIXED_CANDIDATES
} = {}) {
  const configured = [];
  const fixed = [];
  const seen = new Set();
  const push = (protocol, host, port, source) => {
    const parsed = normalizeHostPort(host, port);
    if (!parsed) return;
    const key = `${parsed.host.toLowerCase()}:${parsed.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    (source === 'fixed' ? fixed : configured).push({ protocol, host: parsed.host, port: parsed.port, source });
  };
  for (const item of systemProxies || []) {
    const parsed = normalizeCandidateItem(item);
    if (parsed) push(parsed.protocol, parsed.host, parsed.port, 'system');
  }
  for (const item of envProxies || []) {
    const parsed = normalizeCandidateItem(item);
    if (parsed) push(parsed.protocol, parsed.host, parsed.port, 'env');
  }
  const current = normalizeCandidateItem(currentUrl);
  if (current) push(current.protocol, current.host, current.port, 'current');
  for (const port of fixedPorts || []) push('http:', '127.0.0.1', port, 'fixed');
  // Cap the hand-configured candidates separately so the well-known port table stays
  // reachable: a plain slice would let them crowd out every fixed port.
  const cap = Math.max(0, Number(maxCandidates) || 0);
  const limited = configured.slice(0, Math.max(0, Number(maxNonFixed) || 0));
  const room = Math.max(0, cap - limited.length);
  return [...limited, ...fixed.slice(0, room)];
}

/** Reads the environment proxy variables (read-only). */
function readEnvProxies(env = process.env) {
  const entries = [];
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    const raw = env?.[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const parsed = normalizeCandidateItem(raw);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

function defaultRunCommand(command, args, options = {}) {
  try {
    const result = spawnSync(command, args, {
      timeout: 1500,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      ...options
    });
    return {
      stdout: result?.stdout ?? '',
      stderr: result?.stderr ?? '',
      status: typeof result?.status === 'number' ? result.status : null,
      error: result?.error ?? null
    };
  } catch (error) {
    return { stdout: '', stderr: '', status: null, error };
  }
}

function commandFailed(result) {
  if (!result) return true;
  if (result.error) return true;
  if (typeof result.status === 'number' && result.status !== 0) return true;
  return false;
}

/**
 * Reads the OS level proxy configuration (read-only). Any failure is skipped silently and
 * reported through `notes` instead of throwing.
 */
function readSystemProxies({ platform = process.platform, runCommand = defaultRunCommand } = {}) {
  const notes = [];
  const proxies = [];
  try {
    if (platform === 'win32') {
      const enableResult = runCommand('reg.exe', ['query', WINDOWS_PROXY_KEY, '/v', 'ProxyEnable']);
      if (commandFailed(enableResult)) {
        notes.push('Failed to read the system proxy switch; skipped');
        return { proxies, notes };
      }
      if (!parseWindowsProxyEnable(enableResult.stdout || '')) return { proxies, notes };
      const serverResult = runCommand('reg.exe', ['query', WINDOWS_PROXY_KEY, '/v', 'ProxyServer']);
      if (commandFailed(serverResult)) {
        notes.push('Failed to read the system proxy address; skipped');
        return { proxies, notes };
      }
      proxies.push(...parseWindowsProxyServer(serverResult.stdout || ''));
    } else if (platform === 'darwin') {
      // Absolute path first (matches how the launcher invokes macOS system tools), with the
      // bare command as a fallback for unusual PATH setups.
      let result = runCommand('/usr/sbin/scutil', ['--proxy']);
      if (commandFailed(result)) result = runCommand('scutil', ['--proxy']);
      if (commandFailed(result)) {
        notes.push('Failed to read the system proxy; skipped');
        return { proxies, notes };
      }
      proxies.push(...parseScutilProxy(result.stdout || ''));
    } else if (platform === 'linux') {
      const entries = [];
      for (const scheme of ['http', 'https', 'socks']) {
        const hostResult = runCommand('gsettings', ['get', 'org.gnome.system.proxy', scheme, 'host']);
        const portResult = runCommand('gsettings', ['get', 'org.gnome.system.proxy', scheme, 'port']);
        if (commandFailed(hostResult) || commandFailed(portResult)) {
          notes.push('Failed to read the system proxy; skipped');
          continue;
        }
        entries.push({ scheme, host: hostResult.stdout, port: portResult.stdout });
      }
      proxies.push(...parseGsettingsProxy(entries));
    }
  } catch {
    notes.push('Failed to read the system proxy; skipped');
  }
  return { proxies, notes };
}

function prescreenUrls(host, port) {
  const urls = [];
  const clean = stripBrackets(host);
  if (clean === '127.0.0.1') {
    urls.push(`http://127.0.0.1:${port}`);
    urls.push(`http://[::1]:${port}`);
  } else if (clean === '::1') {
    urls.push(`http://[::1]:${port}`);
    urls.push(`http://127.0.0.1:${port}`);
  }
  return urls;
}

function hostFromUrl(url) {
  try {
    return stripBrackets(new URL(url).hostname);
  } catch {
    return '';
  }
}

/**
 * Builds the failure fields shared by every candidate result.
 * `errorCode` is the stable machine readable reason, `error` is the English description and
 * `errorDetail` keeps a sanitized technical message for diagnostics only.
 * The upstream helpers report their failures in Chinese, so any CJK text is stripped: the
 * payload the panel receives must never contain wording the locale packs cannot translate.
 */
function detectError(code, detail) {
  const key = Object.hasOwn(DETECT_ERRORS, code) ? code : 'detection_failed';
  const raw = detail === undefined || detail === null ? '' : String(detail);
  const sanitized = raw.replace(/[\u3400-\u9fff]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return {
    errorCode: key,
    error: DETECT_ERRORS[key],
    errorDetail: sanitized.slice(0, 200)
  };
}

/**
 * Picks the failure reason of a probed candidate.
 * The upstream probe reports its failures in Chinese, so the raw message is only kept as a
 * non displayed diagnostic detail; the user facing wording comes from our own English catalog.
 */
function probeFailure(httpResult, socksResult) {
  const primary = httpResult?.errorCode ? httpResult : (socksResult?.errorCode ? socksResult : null);
  if (primary) {
    return {
      errorCode: primary.errorCode,
      error: DETECT_ERRORS[primary.errorCode] || DETECT_ERRORS.detection_failed,
      errorDetail: primary.errorDetail || ''
    };
  }
  const needsAuth = httpResult?.statusCode === 407 || socksResult?.statusCode === 407;
  if (needsAuth) return detectError('auth_required');
  const detail = httpResult?.error || socksResult?.error || '';
  return detectError('no_usable_protocol', detail);
}

async function settle(value) {
  try {
    return await value;
  } catch (error) {
    return { ok: false, tunnelOk: false, ...detectError('probe_failed', error?.message || String(error)) };
  }
}

/**
 * Detects usable local proxies. Only connects to loopback addresses and to hosts the user
 * configured themselves (the operating system proxy, the proxy environment variables, or the
 * proxy already saved in the plugin settings); never performs a full port scan.
 */
export async function detectProxies(options = {}) {
  const {
    currentUrl = '',
    env = process.env,
    platform = process.platform,
    runCommand = defaultRunCommand,
    checkPort = checkProxyPortOpen,
    probe = probeProxyConnectivity,
    verify = httpsRequestThroughProxy,
    fixedPorts = FIXED_PROXY_PORTS,
    maxCandidates = MAX_CANDIDATES,
    maxVerify = MAX_VERIFY,
    prescreenTimeoutMs = PRESCREEN_TIMEOUT_MS,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    verifyTimeoutMs = VERIFY_TIMEOUT_MS,
    deadlineMs = DETECT_DEADLINE_MS,
    verifyTarget = VERIFY_TARGET_URL,
    now = () => Date.now()
  } = options;

  const notes = [];
  const deadline = now() + Math.max(1, Number(deadlineMs) || DETECT_DEADLINE_MS);
  const remaining = () => deadline - now();

  const system = readSystemProxies({ platform, runCommand });
  notes.push(...system.notes);
  const envProxies = readEnvProxies(env);
  const list = buildCandidateList({
    systemProxies: system.proxies,
    envProxies,
    currentUrl,
    fixedPorts,
    maxCandidates
  });

  // Stage 1: cheap loopback prescreen. Only literal loopback IPs are probed, never host names.
  const prescreened = [];
  const skipped = [];
  for (const candidate of list) {
    if (candidate.source === 'system' || !isLoopbackLiteral(candidate.host)) {
      skipped.push(candidate);
      continue;
    }
    prescreened.push(candidate);
  }

  const alive = [];
  if (prescreened.length && remaining() > 0) {
    const timeout = Math.max(1, Math.min(prescreenTimeoutMs, remaining()));
    const results = await Promise.all(prescreened.map(async candidate => {
      const opened = [];
      await Promise.all(prescreenUrls(candidate.host, candidate.port).map(async url => {
        const result = await settle(checkPort(url, timeout));
        if (result?.ok) opened.push(url);
      }));
      return { candidate, opened };
    }));
    for (const { candidate, opened } of results) {
      if (!opened.length) continue;
      const preferred = prescreenUrls(candidate.host, candidate.port).find(url => opened.includes(url));
      const chosen = preferred || opened[0];
      alive.push({ ...candidate, host: hostFromUrl(chosen) || candidate.host });
    }
  }

  const toProbe = [...skipped, ...alive];
  const results = [];

  // Stage 2: identify the proxy protocol and verify the tunnel.
  if (toProbe.length && remaining() > 0) {
    const timeout = Math.max(1, Math.min(probeTimeoutMs, remaining()));
    // `probeProxyConnectivity` bounds the socket with an *idle* timeout, so a peer that
    // trickles bytes can keep a probe alive well past `timeout`. Race the whole stage
    // against a hard budget so detection can never hang the UI. The abandoned sockets
    // cannot be cancelled (the upstream probe takes no AbortSignal); they die on their
    // own socket timeout shortly after.
    const budget = Math.max(1, Math.min(remaining(), timeout + 1000));
    let guardTimer = null;
    const guard = new Promise(resolve => { guardTimer = setTimeout(() => resolve(null), budget); });
    let probed = null;
    try {
      probed = await Promise.race([
        Promise.all(toProbe.map(async candidate => {
          // Isolate each candidate: one throwing probe must not discard the whole batch.
          try {
            const host = formatHost(candidate.host);
            const httpUrl = `http://${host}:${candidate.port}`;
            const socksUrl = `socks5://${host}:${candidate.port}`;
            const [httpResult, socksResult] = await Promise.all([
              settle(probe(httpUrl, { timeoutMs: timeout })),
              settle(probe(socksUrl, { timeoutMs: timeout }))
            ]);
            return { candidate, httpResult, socksResult };
          } catch (error) {
            const failure = { ok: false, reachable: false, tunnelOk: false, error: error?.message || String(error) };
            return { candidate, httpResult: failure, socksResult: failure };
          }
        })),
        guard
      ]);
    } finally {
      if (guardTimer) clearTimeout(guardTimer);
    }
    if (!probed) {
      for (const candidate of toProbe) {
        results.push({
          url: '',
          protocol: '',
          host: candidate.host,
          port: candidate.port,
          source: candidate.source,
          tunnelOk: false,
          verified: false,
          usable: false,
          recommended: false,
          needsAuth: false,
          latencyMs: null,
          ...detectError('timeout')
        });
      }
    } else {
      for (const { candidate, httpResult, socksResult } of probed) {
        const httpOk = httpResult?.tunnelOk === true;
        const socksOk = socksResult?.tunnelOk === true;
        const protocol = httpOk ? 'http:' : (socksOk ? 'socks5:' : '');
        const needsAuth = httpResult?.statusCode === 407 || socksResult?.statusCode === 407;
        const winner = httpOk ? httpResult : (socksOk ? socksResult : null);
        const latency = Number.isFinite(winner?.latencyMs)
          ? winner.latencyMs
          : [httpResult?.latencyMs, socksResult?.latencyMs]
            .filter(value => Number.isFinite(value))
            .sort((a, b) => a - b)[0];
        results.push({
          url: protocol ? `${protocol}//${formatHost(candidate.host)}:${candidate.port}` : '',
          protocol,
          host: candidate.host,
          port: candidate.port,
          source: candidate.source,
          tunnelOk: protocol !== '',
          verified: false,
          usable: protocol !== '',
          recommended: false,
          needsAuth,
          latencyMs: Number.isFinite(latency) ? latency : null,
          ...(protocol
            ? { errorCode: '', error: '', errorDetail: '' }
            : probeFailure(httpResult, socksResult))
        });
      }
    }
  } else if (toProbe.length) {
    for (const candidate of toProbe) {
      results.push({
        url: '',
        protocol: '',
        host: candidate.host,
        port: candidate.port,
        source: candidate.source,
        tunnelOk: false,
        verified: false,
        usable: false,
        recommended: false,
        needsAuth: false,
        latencyMs: null,
        ...detectError('timeout')
      });
    }
  }

  // Stage 3: prove the tunnel really works with a real request.
  const verifiable = results.filter(item => item.tunnelOk).slice(0, Math.max(0, Number(maxVerify) || 0));
  if (verifiable.length && remaining() > 0) {
    const timeout = Math.max(1, Math.min(verifyTimeoutMs, remaining()));
    // `httpsRequestThroughProxy` only bounds its TLS phase with `timeoutMs`; the response wait is
    // unbounded. Abort the request and race a hard deadline so detection can never hang the UI.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(new Error('Detection timed out')), timeout);
    let guardTimer = null;
    const guard = new Promise(resolve => { guardTimer = setTimeout(() => resolve(null), timeout); });
    let verified = null;
    try {
      verified = await Promise.race([
        Promise.all(verifiable.map(async item => {
          // The whole callback body is guarded, so a synchronous throw inside `verify` is
          // isolated exactly like a rejected promise: one bad candidate never fails the batch.
          try {
            const response = await verify(verifyTarget, item.url, { method: 'GET', timeoutMs: timeout, signal: controller.signal });
            try { await response?.body?.cancel?.(); } catch { /* ignore */ }
            const status = Number(response?.status ?? response?.statusCode ?? 0);
            return { verified: status > 0, status };
          } catch (error) {
            return {
              verified: false,
              status: 0,
              ...detectError('verification_failed', error?.message || String(error))
            };
          }
        })),
        guard
      ]);
    } finally {
      clearTimeout(abortTimer);
      if (guardTimer) clearTimeout(guardTimer);
    }
    if (!verified) {
      for (const item of verifiable) Object.assign(item, detectError('timeout'));
    } else {
      verifiable.forEach((item, index) => {
        const outcome = verified[index];
        item.verified = outcome?.verified === true;
        if (!item.verified) {
          if (outcome?.errorCode) {
            item.errorCode = outcome.errorCode;
            item.error = outcome.error;
            item.errorDetail = outcome.errorDetail || '';
          } else {
            Object.assign(item, detectError('verification_failed'));
          }
        }
      });
    }
  } else if (verifiable.length) {
    for (const item of verifiable) Object.assign(item, detectError('timeout'));
  }

  for (const item of results) {
    item.usable = item.tunnelOk === true;
    item.recommended = item.usable === true && item.verified === true;
  }

  return {
    ok: true,
    candidates: results,
    scannedAt: new Date(now()).toISOString(),
    notes
  };
}
