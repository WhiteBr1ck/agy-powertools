import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, watch } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './atomic-fs.mjs';
import {
  DEFAULT_PROXY_ALLOWLIST,
  DEFAULT_PROXY_BYPASS,
  DEFAULT_PROXY_RULE_MODE,
  isLoopbackHost,
  markProxyAddressHealth,
  maskProxyUrl,
  normalizeProxyAllowlist,
  normalizeProxyBypass,
  normalizeProxyRuleMode,
  normalizeProxyUrl,
  openUpstreamTunnel,
  resolveOrderedProxyAddresses,
  shouldUseProxyForTarget
} from './proxy.mjs';

export const PROXY_ROUTER_ID = 'agy-powertools-proxy-router';
export const PROXY_ROUTER_STATE_FILE = 'proxy-router.json';

const CONTROL_PREFIX = '/__agy_router/';
const HOP_BY_HOP_HEADERS = new Set([
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'keep-alive'
]);

function safeDecodeUriComponent(raw = '') {
  try {
    return decodeURIComponent(raw);
  } catch {
    return String(raw || '');
  }
}

function defaultPortForProtocol(protocol) {
  if (protocol === 'https:') return 443;
  if (protocol === 'socks5:' || protocol === 'socks5h:') return 1080;
  return 80;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function buildCleanChildEnv(baseEnv = process.env) {
  const env = { ...(baseEnv || {}) };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'NODE_OPTIONS' ||
      upper === 'NODE_USE_ENV_PROXY' ||
      upper === 'HTTP_PROXY' ||
      upper === 'HTTPS_PROXY' ||
      upper === 'ALL_PROXY' ||
      upper === 'NO_PROXY'
    ) {
      delete env[key];
    }
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

export function isSameModulePath(a, b) {
  if (!a || !b) return false;
  let ra = resolve(a);
  let rb = resolve(b);
  try { ra = realpathSync(ra); } catch {}
  try { rb = realpathSync(rb); } catch {}
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function proxyRouterStatePath(dataDir) {
  return join(dataDir, PROXY_ROUTER_STATE_FILE);
}

export function readProxyRouterState(dataDir, { checkAlive = true, isAlive = isPidAlive } = {}) {
  if (!dataDir) return null;
  const statePath = proxyRouterStatePath(dataDir);
  if (!existsSync(statePath)) return null;
  try {
    const record = JSON.parse(readFileSync(statePath, 'utf8'));
    if (
      !record ||
      typeof record !== 'object' ||
      record.id !== PROXY_ROUTER_ID ||
      !Number.isInteger(record.pid) ||
      record.pid <= 0 ||
      record.host !== '127.0.0.1' ||
      !Number.isInteger(record.port) ||
      record.port < 1 ||
      record.port > 65535 ||
      typeof record.token !== 'string' ||
      !/^[a-f\d]{48}$/.test(record.token)
    ) {
      return null;
    }
    if (checkAlive && !isAlive(record.pid)) return null;
    return {
      ...record,
      url: `http://127.0.0.1:${record.port}`,
      statePath
    };
  } catch {
    return null;
  }
}

export function removeProxyRouterStateIfOwned(dataDir, { pid, token } = {}) {
  if (!dataDir) return false;
  const statePath = proxyRouterStatePath(dataDir);
  try {
    if (!existsSync(statePath)) return false;
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    if (raw?.id !== PROXY_ROUTER_ID) return false;
    if (pid !== undefined && raw.pid !== pid) return false;
    if (token !== undefined && raw.token !== token) return false;
    unlinkSync(statePath);
    return true;
  } catch {
    return false;
  }
}

function normalizeRouterConfig(raw = {}) {
  const proxyUrl = normalizeProxyUrl(raw?.proxyUrl || '') || '';
  const enabled = Boolean(raw?.proxyEnabled !== undefined ? raw.proxyEnabled : raw?.enabled) && Boolean(proxyUrl);
  const ruleMode = normalizeProxyRuleMode(raw?.proxyRuleMode ?? raw?.ruleMode ?? DEFAULT_PROXY_RULE_MODE);
  const bypass = normalizeProxyBypass(raw?.proxyBypass ?? raw?.bypass ?? DEFAULT_PROXY_BYPASS) || DEFAULT_PROXY_BYPASS;
  const normalizedAllowlist = normalizeProxyAllowlist(raw?.proxyAllowlist ?? raw?.allowlist ?? DEFAULT_PROXY_ALLOWLIST);
  const allowlist = normalizedAllowlist !== null ? normalizedAllowlist : DEFAULT_PROXY_ALLOWLIST;
  return {
    enabled,
    proxyUrl,
    ruleMode,
    bypass,
    allowlist
  };
}

function parseConnectTarget(rawUrl = '') {
  const authority = String(rawUrl || '').trim();
  if (!authority) return null;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return null;
    const host = authority.slice(1, closeIdx);
    const rest = authority.slice(closeIdx + 1);
    let port = 443;
    if (rest) {
      if (!rest.startsWith(':')) return null;
      port = Number(rest.slice(1));
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = authority.lastIndexOf(':');
  if (colonIdx !== -1 && authority.indexOf(':') === colonIdx) {
    const host = authority.slice(0, colonIdx).trim();
    const port = Number(authority.slice(colonIdx + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  return { host: authority, port: 443 };
}

function openDirectTcp(host, port, { timeoutMs = 15000, signal } = {}) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('已取消'));
      return;
    }
    let settled = false;
    const socket = net.createConnection({ host, port });
    const onConnect = () => done(null, socket);
    const onTimeout = () => done(new Error('目标连接超时'));
    const onError = err => done(err);
    const onAbort = () => done(signal.reason || new Error('已取消'));
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('timeout', onTimeout);
      socket.off('error', onError);
      if (err) {
        try { socket.destroy(); } catch {}
        reject(err);
      } else {
        socket.setTimeout(0);
        resolvePromise(sock);
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs);
    socket.once('connect', onConnect);
    socket.once('timeout', onTimeout);
    socket.once('error', onError);
  });
}

function sanitizeForwardHeaders(rawHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    if (v === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function requestRouterControl(state, method, path, { timeoutMs = 800 } = {}) {
  return new Promise((resolvePromise, reject) => {
    if (!state?.port || !state?.token) {
      reject(new Error('invalid-router-state'));
      return;
    }
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolvePromise(value);
    };
    const req = http.request({
      host: '127.0.0.1',
      port: state.port,
      path,
      method,
      headers: {
        authorization: `Bearer ${state.token}`,
        connection: 'close'
      },
      timeout: timeoutMs
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = text ? JSON.parse(text) : {}; } catch { body = null; }
        finish(null, { statusCode: res.statusCode || 0, body });
      });
      res.on('error', err => finish(err));
    });
    req.on('timeout', () => {
      req.destroy(new Error('router-control-timeout'));
    });
    req.on('error', err => finish(err));
    req.end();
  });
}

export async function probeProxyRouter(stateOrDataDir, { timeoutMs = 800 } = {}) {
  const state = typeof stateOrDataDir === 'string'
    ? readProxyRouterState(stateOrDataDir)
    : stateOrDataDir;
  if (!state?.port || !state?.token) {
    return { ok: false, error: 'not-running' };
  }
  try {
    const res = await requestRouterControl(state, 'GET', `${CONTROL_PREFIX}health`, { timeoutMs });
    if (res.statusCode === 200 && res.body?.ok && res.body?.id === PROXY_ROUTER_ID) {
      return {
        ...res.body,
        ok: true,
        host: '127.0.0.1',
        port: state.port,
        pid: state.pid,
        url: `http://127.0.0.1:${state.port}`
      };
    }
    return { ok: false, statusCode: res.statusCode, error: 'unhealthy' };
  } catch (err) {
    return { ok: false, error: err?.code || err?.message || 'probe-failed' };
  }
}

export async function reloadProxyRouter(dataDir, { timeoutMs = 800 } = {}) {
  const state = readProxyRouterState(dataDir);
  if (!state) return { ok: false, running: false, error: 'not-running' };
  try {
    const res = await requestRouterControl(state, 'POST', `${CONTROL_PREFIX}reload`, { timeoutMs });
    if (res.statusCode === 200 && res.body?.ok) {
      return { ...res.body, ok: true, running: true, port: state.port, pid: state.pid };
    }
    return { ok: false, running: true, statusCode: res.statusCode, error: 'reload-failed' };
  } catch (err) {
    return { ok: false, running: false, error: err?.code || err?.message || 'reload-failed' };
  }
}

export async function stopProxyRouter(dataDir, { timeoutMs = 1500, isAlive = isPidAlive } = {}) {
  const state = readProxyRouterState(dataDir, { checkAlive: false });
  if (!state) return { ok: true, stopped: false, reason: 'not-running' };
  if (!isAlive(state.pid)) {
    removeProxyRouterStateIfOwned(dataDir, { pid: state.pid, token: state.token });
    return { ok: true, stopped: false, reason: 'stale-cleaned' };
  }
  try {
    await requestRouterControl(state, 'POST', `${CONTROL_PREFIX}stop`, { timeoutMs: Math.min(800, timeoutMs) });
  } catch {}
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isAlive(state.pid)) {
    await new Promise(r => setTimeout(r, 40));
  }
  if (!isAlive(state.pid)) {
    removeProxyRouterStateIfOwned(dataDir, { pid: state.pid, token: state.token });
    return { ok: true, stopped: true, pid: state.pid };
  }
  return { ok: false, stopped: false, pid: state.pid, reason: 'still-alive' };
}

export async function createProxyRouterServer({
  settingsPath = '',
  getConfig,
  host = '127.0.0.1',
  port = 0,
  token = randomBytes(24).toString('hex'),
  connectTimeoutMs = 15000,
  perAttemptTimeoutMs = 2500,
  lookup,
  tlsOptions,
  watchSettings = Boolean(settingsPath),
  onStop
} = {}) {
  if (host !== '127.0.0.1') {
    throw new Error('Local proxy router must bind strictly to 127.0.0.1');
  }

  let cachedConfig = normalizeRouterConfig({});
  let reloadedAt = 0;
  let lastStatKey = '';
  let lastStatCheckedAt = 0;

  const loadConfigFromDisk = (force = false) => {
    if (typeof getConfig === 'function') {
      cachedConfig = normalizeRouterConfig(getConfig());
      reloadedAt = Date.now();
      return cachedConfig;
    }
    if (!settingsPath) return cachedConfig;
    const now = Date.now();
    if (!force && now - lastStatCheckedAt < 150) {
      return cachedConfig;
    }
    lastStatCheckedAt = now;
    try {
      if (!existsSync(settingsPath)) {
        if (lastStatKey !== 'missing' || force) {
          lastStatKey = 'missing';
          cachedConfig = normalizeRouterConfig({});
          reloadedAt = now;
        }
        return cachedConfig;
      }
      const st = statSync(settingsPath);
      const statKey = `${st.mtimeMs}:${st.size}`;
      if (!force && statKey === lastStatKey) return cachedConfig;
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      lastStatKey = statKey;
      cachedConfig = normalizeRouterConfig(parsed);
      reloadedAt = now;
    } catch {
      // Keep previous valid config on transient/corrupt read
    }
    return cachedConfig;
  };

  loadConfigFromDisk(true);

  const activeSockets = new Set();
  let watcher = null;
  let closed = false;
  let listeningPort = 0;

  const isSelfTarget = (targetHost, targetPort) =>
    listeningPort > 0 && Number(targetPort) === listeningPort && isLoopbackHost(targetHost);

  const handleControlRequest = (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
      return;
    }
    const route = req.url.split('?')[0];
    if (req.method === 'GET' && route === `${CONTROL_PREFIX}health`) {
      const cfg = loadConfigFromDisk(false);
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({
        ok: true,
        id: PROXY_ROUTER_ID,
        pid: process.pid,
        host,
        port: listeningPort,
        enabled: cfg.enabled,
        ruleMode: cfg.ruleMode,
        allowlist: cfg.allowlist,
        displayUpstream: maskProxyUrl(cfg.proxyUrl),
        reloadedAt
      }));
      return;
    }
    if (req.method === 'POST' && route === `${CONTROL_PREFIX}reload`) {
      const cfg = loadConfigFromDisk(true);
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({
        ok: true,
        id: PROXY_ROUTER_ID,
        enabled: cfg.enabled,
        ruleMode: cfg.ruleMode,
        allowlist: cfg.allowlist,
        displayUpstream: maskProxyUrl(cfg.proxyUrl),
        reloadedAt
      }));
      return;
    }
    if (req.method === 'POST' && route === `${CONTROL_PREFIX}stop`) {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => {
        void close().then(() => onStop?.());
      }, 20).unref?.();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ ok: false, error: 'not-found' }));
  };

  const server = http.createServer(async (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (typeof req.url === 'string' && req.url.startsWith(CONTROL_PREFIX)) {
      handleControlRequest(req, res);
      return;
    }
    let parsedTarget;
    try {
      if (!req.url || req.url.startsWith('/')) {
        res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
        res.end('Bad Request');
        return;
      }
      parsedTarget = new URL(req.url);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Bad Request');
      return;
    }
    if (parsedTarget.protocol !== 'http:') {
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Unsupported protocol');
      return;
    }
    const targetHost = parsedTarget.hostname.replace(/^\[|\]$/g, '');
    const targetPort = parsedTarget.port ? Number(parsedTarget.port) : 80;
    if (isSelfTarget(targetHost, targetPort)) {
      res.writeHead(508, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Loop Detected');
      return;
    }

    const cfg = loadConfigFromDisk(false);
    const useUpstream = Boolean(
      cfg.enabled &&
      cfg.proxyUrl &&
      shouldUseProxyForTarget({
        host: targetHost,
        port: targetPort,
        ruleMode: cfg.ruleMode,
        bypass: cfg.bypass,
        allowlist: cfg.allowlist
      })
    );

    const outHeaders = sanitizeForwardHeaders(req.headers);
    if (!outHeaders.host && !outHeaders.Host) {
      outHeaders.host = parsedTarget.host;
    }

    const abortCtrl = new AbortController();
    let upstreamReq = null;
    let tunnelAgent = null;
    let tunnelSocket = null;
    const failBadGateway = () => {
      try { tunnelAgent?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      if (!res.headersSent && !res.destroyed) {
        try {
          res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
          res.end('Bad Gateway');
        } catch {
          try { res.destroy(); } catch {}
        }
      } else if (!res.destroyed) {
        try { res.destroy(); } catch {}
      }
    };
    const cleanupClientAbort = () => {
      if (!abortCtrl.signal.aborted) {
        try { abortCtrl.abort(new Error('client-closed')); } catch {}
      }
      try { upstreamReq?.destroy(); } catch {}
      try { tunnelAgent?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
    };
    req.on('aborted', cleanupClientAbort);
    res.on('close', () => {
      if (!res.writableEnded) cleanupClientAbort();
    });

    const wireUpstreamResponse = (activeReq, { onHealth } = {}) => {
      activeReq.on('response', upstreamRes => {
        activeReq.setTimeout(0);
        onHealth?.(true);
        if (res.destroyed) {
          upstreamRes.destroy();
          return;
        }
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
        upstreamRes.on('error', () => {
          try { res.destroy(); } catch {}
        });
        upstreamRes.on('end', () => {
          try { tunnelAgent?.destroy(); } catch {}
        });
      });
    };

    try {
      if (useUpstream) {
        const parsedProxy = new URL(cfg.proxyUrl);
        const proxyHost = parsedProxy.hostname.replace(/^\[|\]$/g, '');
        const proxyPort = parsedProxy.port ? Number(parsedProxy.port) : defaultPortForProtocol(parsedProxy.protocol);
        if (isSelfTarget(proxyHost, proxyPort)) {
          res.writeHead(508, { 'content-type': 'text/plain', connection: 'close' });
          res.end('Loop Detected');
          return;
        }
        if (parsedProxy.protocol === 'socks5:' || parsedProxy.protocol === 'socks5h:') {
          tunnelSocket = await openUpstreamTunnel(cfg.proxyUrl, {
            targetHost,
            targetPort,
            timeoutMs: connectTimeoutMs,
            perAttemptTimeoutMs,
            signal: abortCtrl.signal,
            lookup,
            tlsOptions
          });
          tunnelSocket.on('error', failBadGateway);
          if (res.destroyed || abortCtrl.signal.aborted) {
            try { tunnelSocket.destroy(); } catch {}
            return;
          }
          tunnelAgent = new http.Agent({ keepAlive: false });
          tunnelAgent.createConnection = () => tunnelSocket;
          upstreamReq = http.request({
            hostname: targetHost,
            port: targetPort,
            path: parsedTarget.pathname + parsedTarget.search,
            method: req.method,
            headers: outHeaders,
            agent: tunnelAgent
          });
          upstreamReq.once('socket', sock => {
            if (sock?.isPaused?.()) sock.resume();
          });
        } else {
          if (parsedProxy.username || parsedProxy.password) {
            const creds = `${safeDecodeUriComponent(parsedProxy.username)}:${safeDecodeUriComponent(parsedProxy.password)}`;
            outHeaders['proxy-authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
          }
          const reqFn = parsedProxy.protocol === 'https:' ? https.request : http.request;
          const candidates = await resolveOrderedProxyAddresses(proxyHost, proxyPort, { lookup });
          if (res.destroyed || abortCtrl.signal.aborted) return;
          const trackHealth = candidates.length > 1 || net.isIP(proxyHost) === 0;
          const canRetryMethod = ['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(String(req.method || 'GET').toUpperCase())
            && !req.headers['content-length']
            && !req.headers['transfer-encoding'];
          const tlsSni = parsedProxy.protocol === 'https:' && net.isIP(proxyHost) === 0 ? { servername: proxyHost } : {};

          if (canRetryMethod && candidates.length > 1) {
            req.resume();
            const deadline = Date.now() + connectTimeoutMs;
            const tryCandidate = idx => {
              if (res.destroyed || abortCtrl.signal.aborted) return;
              const cand = candidates[idx];
              const hasMore = idx < candidates.length - 1;
              const remainingMs = Math.max(50, deadline - Date.now());
              const attemptTimeout = hasMore ? Math.max(50, Math.min(remainingMs, perAttemptTimeoutMs)) : remainingMs;
              const attemptReq = reqFn({
                hostname: cand.address,
                ...(cand.family ? { family: cand.family } : {}),
                port: proxyPort,
                path: parsedTarget.href,
                method: req.method,
                headers: outHeaders,
                ...(parsedProxy.protocol === 'https:' ? { ...(tlsOptions || {}), ...tlsSni } : {})
              });
              upstreamReq = attemptReq;
              let gotResponse = false;
              let failed = false;
              attemptReq.setTimeout(attemptTimeout, () => {
                attemptReq.destroy(new Error('upstream-timeout'));
              });
              attemptReq.on('error', () => {
                if (failed || gotResponse) return;
                failed = true;
                if (trackHealth) markProxyAddressHealth(proxyHost, proxyPort, cand.address, false);
                if (hasMore && Date.now() < deadline && !res.destroyed && !abortCtrl.signal.aborted) {
                  tryCandidate(idx + 1);
                  return;
                }
                failBadGateway();
              });
              wireUpstreamResponse(attemptReq, {
                onHealth: ok => {
                  gotResponse = true;
                  if (trackHealth) markProxyAddressHealth(proxyHost, proxyPort, cand.address, ok);
                }
              });
              attemptReq.end();
            };
            tryCandidate(0);
            return;
          }

          const primary = candidates[0] || { address: proxyHost, family: 0 };
          upstreamReq = reqFn({
            hostname: primary.address,
            ...(primary.family ? { family: primary.family } : {}),
            port: proxyPort,
            path: parsedTarget.href,
            method: req.method,
            headers: outHeaders,
            ...(parsedProxy.protocol === 'https:' ? { ...(tlsOptions || {}), ...tlsSni } : {})
          });
          upstreamReq.setTimeout(connectTimeoutMs, () => {
            upstreamReq.destroy(new Error('upstream-timeout'));
          });
          upstreamReq.on('error', () => {
            if (trackHealth) markProxyAddressHealth(proxyHost, proxyPort, primary.address, false);
            failBadGateway();
          });
          wireUpstreamResponse(upstreamReq, {
            onHealth: ok => {
              if (trackHealth) markProxyAddressHealth(proxyHost, proxyPort, primary.address, ok);
            }
          });
          if (res.destroyed || abortCtrl.signal.aborted) {
            cleanupClientAbort();
            return;
          }
          req.pipe(upstreamReq);
          return;
        }
      } else {
        upstreamReq = http.request({
          hostname: targetHost,
          port: targetPort,
          path: parsedTarget.pathname + parsedTarget.search,
          method: req.method,
          headers: outHeaders
        });
      }
    } catch {
      failBadGateway();
      return;
    }

    upstreamReq.setTimeout(connectTimeoutMs, () => {
      upstreamReq.destroy(new Error('upstream-timeout'));
    });
    upstreamReq.on('error', failBadGateway);
    wireUpstreamResponse(upstreamReq);
    if (res.destroyed || abortCtrl.signal.aborted) {
      cleanupClientAbort();
      return;
    }
    req.pipe(upstreamReq);
  });

  server.on('connection', socket => {
    activeSockets.add(socket);
    socket.on('error', () => {
      try { socket.destroy(); } catch {}
    });
    socket.once('close', () => activeSockets.delete(socket));
  });

  server.on('clientError', (_err, socket) => {
    try {
      if (socket && !socket.destroyed) {
        if (socket.writable) {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        }
        socket.destroy();
      }
    } catch {}
  });

  server.on('connect', async (req, clientSocket, head) => {
    const abortCtrl = new AbortController();
    let upstreamSocket = null;
    const teardown = () => {
      if (!abortCtrl.signal.aborted) {
        try { abortCtrl.abort(new Error('client-closed')); } catch {}
      }
      if (clientSocket && !clientSocket.destroyed) { try { clientSocket.destroy(); } catch {} }
      if (upstreamSocket && !upstreamSocket.destroyed) { try { upstreamSocket.destroy(); } catch {} }
    };
    activeSockets.add(clientSocket);
    clientSocket.on('error', teardown);
    const onClientEndBeforeTunnel = () => {
      if (!upstreamSocket) teardown();
    };
    clientSocket.once('end', onClientEndBeforeTunnel);
    clientSocket.once('close', () => {
      activeSockets.delete(clientSocket);
      if (!abortCtrl.signal.aborted) {
        try { abortCtrl.abort(new Error('client-closed')); } catch {}
      }
      if (upstreamSocket && !upstreamSocket.destroyed) {
        try { upstreamSocket.destroy(); } catch {}
      }
    });

    const target = parseConnectTarget(req.url);
    if (!target) {
      if (!clientSocket.destroyed) {
        try { clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch {}
        try { clientSocket.destroy(); } catch {}
      }
      return;
    }
    if (isSelfTarget(target.host, target.port)) {
      if (!clientSocket.destroyed) {
        try { clientSocket.write('HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\n'); } catch {}
        try { clientSocket.destroy(); } catch {}
      }
      return;
    }

    const cfg = loadConfigFromDisk(false);
    const useUpstream = Boolean(
      cfg.enabled &&
      cfg.proxyUrl &&
      shouldUseProxyForTarget({
        host: target.host,
        port: target.port,
        ruleMode: cfg.ruleMode,
        bypass: cfg.bypass,
        allowlist: cfg.allowlist
      })
    );

    if (useUpstream) {
      let parsedProxy = null;
      try { parsedProxy = new URL(cfg.proxyUrl); } catch {}
      const proxyHost = parsedProxy ? parsedProxy.hostname.replace(/^\[|\]$/g, '') : '';
      const proxyPort = parsedProxy
        ? (parsedProxy.port ? Number(parsedProxy.port) : defaultPortForProtocol(parsedProxy.protocol))
        : 0;
      if (parsedProxy && isSelfTarget(proxyHost, proxyPort)) {
        if (!clientSocket.destroyed) {
          try { clientSocket.write('HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\n'); } catch {}
          try { clientSocket.destroy(); } catch {}
        }
        return;
      }
    }

    try {
      upstreamSocket = useUpstream
        ? await openUpstreamTunnel(cfg.proxyUrl, {
            targetHost: target.host,
            targetPort: target.port,
            timeoutMs: connectTimeoutMs,
            perAttemptTimeoutMs,
            signal: abortCtrl.signal,
            lookup,
            tlsOptions
          })
        : await openDirectTcp(target.host, target.port, {
            timeoutMs: connectTimeoutMs,
            signal: abortCtrl.signal
          });
    } catch {
      if (!clientSocket.destroyed) {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch {}
        try { clientSocket.destroy(); } catch {}
      }
      return;
    }

    clientSocket.off('end', onClientEndBeforeTunnel);
    upstreamSocket.on('error', teardown);
    activeSockets.add(upstreamSocket);
    upstreamSocket.once('close', () => {
      activeSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) {
        try { clientSocket.destroy(); } catch {}
      }
    });

    if (clientSocket.destroyed || abortCtrl.signal.aborted) {
      teardown();
      return;
    }

    try {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) {
        upstreamSocket.write(head);
      }
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    } catch {
      teardown();
    }
  });

  await new Promise((resolvePromise, reject) => {
    const onListenError = err => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onListenError);
      listeningPort = server.address().port;
      resolvePromise();
    };
    server.once('error', onListenError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  server.on('error', () => {});

  if (watchSettings && settingsPath) {
    try {
      const dir = dirname(settingsPath);
      mkdirSync(dir, { recursive: true });
      const base = basename(settingsPath);
      watcher = watch(dir, (_eventType, filename) => {
        if (!filename || String(filename) === base) {
          loadConfigFromDisk(true);
        }
      });
      watcher.on?.('error', () => {});
      watcher.unref?.();
    } catch {}
  }

  const close = async () => {
    if (closed) return;
    closed = true;
    try { watcher?.close(); } catch {}
    watcher = null;
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch {}
    }
    activeSockets.clear();
    await new Promise(done => server.close(() => done()));
  };

  return {
    server,
    host,
    port: listeningPort,
    url: `http://${host}:${listeningPort}`,
    token,
    reload: () => loadConfigFromDisk(true),
    getState: () => ({ ...cachedConfig, reloadedAt }),
    close
  };
}

function normalizePreferredPort(raw) {
  const num = Number(raw);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : 0;
}

async function spawnRouterDaemon({
  dataDir,
  scriptPath,
  execPath,
  port = 0,
  timeoutMs = 4000,
  spawnProcess = spawn,
  env = process.env
}) {
  const args = [scriptPath, '--serve', '--data-dir', dataDir];
  if (port > 0) args.push('--port', String(port));
  const child = spawnProcess(execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: buildCleanChildEnv(env)
  });
  let spawnErr = null;
  let childExited = false;
  let childExitCode = null;
  child?.on?.('error', err => { spawnErr = err; });
  child?.once?.('exit', code => {
    childExited = true;
    childExitCode = code;
  });
  child?.unref?.();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnErr) {
      return { ok: false, error: spawnErr.message || 'spawn-failed' };
    }
    const candidate = readProxyRouterState(dataDir);
    if (candidate && (!child?.pid || candidate.pid === child.pid)) {
      const health = await probeProxyRouter(candidate, { timeoutMs: 500 });
      if (health.ok) {
        return {
          ok: true,
          reused: false,
          host: candidate.host,
          port: candidate.port,
          pid: candidate.pid,
          token: candidate.token,
          url: candidate.url,
          statePath: candidate.statePath
        };
      }
    }
    if (childExited) {
      return {
        ok: false,
        error: port > 0 ? 'preferred-port-unavailable' : `router-exit-${childExitCode ?? 'unknown'}`
      };
    }
    await new Promise(r => setTimeout(r, 40));
  }
  return { ok: false, error: 'router-start-timeout' };
}

export async function ensureProxyRouter({
  dataDir,
  pluginDir = '',
  execPath = process.execPath,
  timeoutMs = 4000,
  preferredPort = 0,
  strictPort = false,
  spawnProcess = spawn,
  env = process.env
} = {}) {
  if (!dataDir) {
    return { ok: false, error: 'missing-data-dir' };
  }
  const targetPort = normalizePreferredPort(preferredPort);
  const existing = readProxyRouterState(dataDir);
  if (existing) {
    const health = await probeProxyRouter(existing, { timeoutMs: Math.min(800, timeoutMs) });
    if (health.ok) {
      if (strictPort && targetPort > 0 && existing.port !== targetPort) {
        return {
          ok: false,
          error: 'port-mismatch',
          existingPort: existing.port,
          requestedPort: targetPort
        };
      }
      await reloadProxyRouter(dataDir, { timeoutMs: Math.min(800, timeoutMs) }).catch(() => {});
      return {
        ok: true,
        reused: true,
        host: existing.host,
        port: existing.port,
        pid: existing.pid,
        token: existing.token,
        url: existing.url,
        statePath: existing.statePath
      };
    }
    await stopProxyRouter(dataDir, { timeoutMs: Math.min(800, timeoutMs) }).catch(() => {});
  } else {
    const stale = readProxyRouterState(dataDir, { checkAlive: false });
    if (stale && !isPidAlive(stale.pid)) {
      removeProxyRouterStateIfOwned(dataDir, { pid: stale.pid, token: stale.token });
    }
  }

  mkdirSync(dataDir, { recursive: true });
  const rootDir = pluginDir || dirname(dirname(fileURLToPath(import.meta.url)));
  const scriptPath = join(rootDir, 'scripts', 'proxy-router.mjs');
  const firstAttempt = await spawnRouterDaemon({
    dataDir,
    scriptPath,
    execPath,
    port: targetPort,
    timeoutMs,
    spawnProcess,
    env
  });
  if (firstAttempt.ok || targetPort === 0 || strictPort) {
    return firstAttempt;
  }
  return spawnRouterDaemon({
    dataDir,
    scriptPath,
    execPath,
    port: 0,
    timeoutMs,
    spawnProcess,
    env
  });
}

export function ensureProxyRouterSync({
  dataDir,
  pluginDir = '',
  execPath = process.execPath,
  timeoutMs = 4000,
  preferredPort = 0,
  strictPort = false,
  dryRun = false,
  skip = false,
  env = process.env,
  run = spawnSync
} = {}) {
  if (!dataDir) {
    return { ok: false, error: 'missing-data-dir' };
  }
  if (dryRun || skip) {
    const existing = readProxyRouterState(dataDir);
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      skipped: Boolean(skip),
      reused: Boolean(existing),
      host: '127.0.0.1',
      port: existing?.port || 0,
      pid: existing?.pid || null,
      url: existing?.url || ''
    };
  }
  const boundedTimeout = Math.max(500, Math.min(15000, Number(timeoutMs) || 4000));
  const targetPort = normalizePreferredPort(preferredPort);
  const rootDir = pluginDir || dirname(dirname(fileURLToPath(import.meta.url)));
  const scriptPath = join(rootDir, 'scripts', 'proxy-router.mjs');
  const cliArgs = [
    scriptPath,
    '--ensure',
    '--data-dir',
    dataDir,
    '--timeout-ms',
    String(boundedTimeout)
  ];
  if (targetPort > 0) cliArgs.push('--port', String(targetPort));
  if (strictPort) cliArgs.push('--strict-port');
  const res = run(execPath, cliArgs, {
    encoding: 'utf8',
    timeout: boundedTimeout + 1500,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildCleanChildEnv(env)
  });
  if (res?.error) {
    return { ok: false, error: res.error.message || 'router-ensure-failed' };
  }
  const stdout = String(res?.stdout || '').trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  const detail = String(res?.stderr || '').trim();
  return { ok: false, error: detail || `router-ensure-exit-${res?.status ?? 'unknown'}` };
}

export function parseProxyRouterCliArgs(argv = process.argv.slice(2)) {
  const out = {
    mode: 'serve',
    dataDir: '',
    host: '127.0.0.1',
    port: 0,
    strictPort: false,
    timeoutMs: 4000
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--serve') { out.mode = 'serve'; continue; }
    if (arg === '--ensure') { out.mode = 'ensure'; continue; }
    if (arg === '--stop') { out.mode = 'stop'; continue; }
    if (arg === '--status') { out.mode = 'status'; continue; }
    if (arg === '--strict-port') { out.strictPort = true; continue; }
    if (arg === '--data-dir') { out.dataDir = String(argv[++i] || ''); continue; }
    if (arg.startsWith('--data-dir=')) { out.dataDir = arg.slice('--data-dir='.length); continue; }
    if (arg === '--host') { out.host = String(argv[++i] || '127.0.0.1'); continue; }
    if (arg.startsWith('--host=')) { out.host = arg.slice('--host='.length); continue; }
    if (arg === '--port') { out.port = Number(argv[++i] || 0); continue; }
    if (arg.startsWith('--port=')) { out.port = Number(arg.slice('--port='.length)); continue; }
    if (arg === '--timeout-ms') { out.timeoutMs = Number(argv[++i] || 4000); continue; }
    if (arg.startsWith('--timeout-ms=')) { out.timeoutMs = Number(arg.slice('--timeout-ms='.length)); continue; }
  }
  return out;
}

export async function runProxyRouterCli(argv = process.argv.slice(2)) {
  const cli = parseProxyRouterCliArgs(argv);
  if (!cli.dataDir) {
    console.error(JSON.stringify({ ok: false, error: 'missing-data-dir' }));
    return 1;
  }
  if (cli.mode === 'ensure') {
    const result = await ensureProxyRouter({
      dataDir: cli.dataDir,
      timeoutMs: cli.timeoutMs,
      preferredPort: cli.port,
      strictPort: cli.strictPort
    });
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  }
  if (cli.mode === 'stop') {
    const result = await stopProxyRouter(cli.dataDir, { timeoutMs: cli.timeoutMs });
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  }
  if (cli.mode === 'status') {
    const state = readProxyRouterState(cli.dataDir);
    const health = state ? await probeProxyRouter(state) : { ok: false, error: 'not-running' };
    console.log(JSON.stringify({ running: Boolean(health.ok), state, health }));
    return 0;
  }

  mkdirSync(cli.dataDir, { recursive: true });
  const settingsPath = join(cli.dataDir, 'settings.json');
  const token = randomBytes(24).toString('hex');
  let shuttingDown = false;
  let instance = null;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await instance?.close(); } catch {}
    removeProxyRouterStateIfOwned(cli.dataDir, { pid: process.pid, token });
    process.exit(0);
  };

  try {
    instance = await createProxyRouterServer({
      settingsPath,
      host: cli.host,
      port: cli.port,
      token,
      watchSettings: true,
      onStop: () => {
        removeProxyRouterStateIfOwned(cli.dataDir, { pid: process.pid, token });
        process.exit(0);
      }
    });
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err?.code || err?.message || 'router-bind-failed' }));
    return 1;
  }

  const stateRecord = {
    id: PROXY_ROUTER_ID,
    pid: process.pid,
    host: instance.host,
    port: instance.port,
    token: instance.token,
    settingsPath,
    startedAt: Date.now()
  };
  atomicWriteJson(proxyRouterStatePath(cli.dataDir), stateRecord, { mode: 0o600 });

  process.on('SIGHUP', () => {});
  process.on('uncaughtException', () => {});
  process.on('unhandledRejection', () => {});
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { void shutdown(); });
  }
  process.on('exit', () => {
    removeProxyRouterStateIfOwned(cli.dataDir, { pid: process.pid, token });
  });
  return 0;
}
