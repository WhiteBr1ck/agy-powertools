import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PROXY_ALLOWLIST,
  DEFAULT_PROXY_BYPASS,
  DEFAULT_PROXY_RULE_MODE,
  PROXY_RULE_MODES,
  checkProxyPortOpen,
  chromiumProxyArgs,
  clearProxyAddressHealth,
  createProxyFetcher,
  httpsGetThroughProxy,
  httpsRequestThroughProxy,
  inspectProxyRuntime,
  isLoopbackHost,
  isValidProxyAllowlist,
  isValidProxyBypass,
  isValidProxyUrl,
  isWildcardAllowlist,
  markProxyAddressHealth,
  maskProxyUrl,
  matchesHostRules,
  needsLocalProxyRouter,
  normalizeProxyAllowlist,
  normalizeProxyBypass,
  normalizeProxyRuleMode,
  normalizeProxyUrl,
  openUpstreamTunnel,
  probeProxyConnectivity,
  proxySpecFromSettings,
  resolveEffectiveProxyConfig,
  resolveOrderedProxyAddresses,
  shouldBypassProxy,
  shouldProxyUrl,
  shouldUseProxyForTarget
} from '../lib/proxy.mjs';

function listenTcp(onConnection) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      onConnection(socket);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise(done => {
          server.close(() => done());
          for (const socket of sockets) socket.destroy();
        })
      });
    });
  });
}

test('normalizeProxyUrl, normalizeProxyBypass, and chromiumProxyArgs sanitize safely and reject injections', () => {
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7897/'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrl('socks5h://127.0.0.1:1080'), 'socks5h://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('http://user:pass@127.0.0.1:7890'), 'http://user:pass@127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://user:secret@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(isValidProxyUrl(''), true);

  for (const bad of [
    'ftp://127.0.0.1:21',
    'http://127.0.0.1:7897/path',
    'http://127.0.0.1:7897?a=1',
    'http://127.0.0.1:7897;calc',
    'http://127.0.0.1:7897" --foo',
    'http://127.0.0.1:99999',
    'not a url'
  ]) {
    assert.equal(isValidProxyUrl(bad), false, `expected invalid: ${bad}`);
  }

  assert.equal(normalizeProxyBypass('192.168.0.0/16; .internal.local, localhost'), 'localhost,127.0.0.1,::1,192.168.0.0/16,.internal.local');
  assert.equal(isValidProxyBypass('localhost,127.0.0.1,::1'), true);
  assert.equal(isValidProxyBypass('localhost"$(whoami)'), false);
  // Combined bypass string after prepending loopback entries must stay <= 480 chars (Issue #93)
  const overLimitBypass = Array.from({ length: 17 }, (_, i) => `internal-host-${String(i).padStart(2, '0')}.corp.local`).join(',');
  assert.ok(overLimitBypass.length <= 512 && `${DEFAULT_PROXY_BYPASS},${overLimitBypass}`.length > 480);
  assert.equal(normalizeProxyBypass(overLimitBypass), null);
  assert.equal(isValidProxyBypass(overLimitBypass), false);
  const okBypass = Array.from({ length: 15 }, (_, i) => `svc-${String(i).padStart(2, '0')}.corp.local`).join(',');
  assert.ok(normalizeProxyBypass(okBypass).length <= 480);

  const spec = proxySpecFromSettings({
    proxyEnabled: true,
    proxyUrl: 'socks5h://127.0.0.1:7897/',
    proxyBypass: '10.0.0.0/8',
    proxyForceHttp1: true
  });
  assert.equal(spec.enabled, true);
  assert.equal(spec.bypass, `${DEFAULT_PROXY_BYPASS},10.0.0.0/8`);
  assert.deepEqual(chromiumProxyArgs(spec), [
    '--proxy-server=socks5://127.0.0.1:7897',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1];10.0.0.0/8'
  ]);
});

test('inspectProxyRuntime classifies disabled, not-applied, active, config-changed, and needs-disable states', () => {
  const off = inspectProxyRuntime({ proxyEnabled: false, proxyUrl: '' }, {});
  assert.equal(off.reason, 'disabled');
  assert.equal(off.mismatch, false);

  // External OS proxy while plugin proxy is disabled must not trigger needs-disable prompt
  const osProxy = inspectProxyRuntime({ proxyEnabled: false, proxyUrl: '' }, { HTTPS_PROXY: 'http://127.0.0.1:7890' });
  assert.equal(osProxy.reason, 'disabled');
  assert.equal(osProxy.mismatch, false);

  // Cold start without proxy env while plugin proxy is enabled
  const cold = inspectProxyRuntime({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: false }, {});
  assert.equal(cold.reason, 'not-applied');
  assert.equal(cold.mismatch, true);
  assert.equal(cold.managedByPowertools, false);

  // External HTTP_PROXY matching proxyUrl WITHOUT AGY_POWERTOOLS_PROXY_SPEC is still 'not-applied' because Chromium missed --proxy-server (Issue #93)
  const externalSame = inspectProxyRuntime(
    { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: false },
    { HTTP_PROXY: 'http://127.0.0.1:7897' }
  );
  assert.equal(externalSame.reason, 'not-applied');
  assert.equal(externalSame.mismatch, true);
  assert.equal(externalSame.managedByPowertools, false);

  // External OS proxy conflicting with configured Powertools proxy reports 'config-changed' with managedByPowertools: false (Issue #93)
  const externalConflict = inspectProxyRuntime(
    { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: false },
    { HTTPS_PROXY: 'http://127.0.0.1:7890' }
  );
  assert.equal(externalConflict.reason, 'config-changed');
  assert.equal(externalConflict.mismatch, true);
  assert.equal(externalConflict.managedByPowertools, false);

  // Active managed session matches exactly
  const spec = proxySpecFromSettings({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: true });
  const active = inspectProxyRuntime(
    { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: true },
    { HTTPS_PROXY: 'http://127.0.0.1:7897', GODEBUG: 'http2client=0', AGY_POWERTOOLS_PROXY_SPEC: spec.specKey }
  );
  assert.equal(active.reason, 'active');
  assert.equal(active.mismatch, false);
  assert.equal(active.managedByPowertools, true);

  // User changes proxy port or HTTP/1.1 toggle
  const changed = inspectProxyRuntime(
    { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7898', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: true },
    { HTTPS_PROXY: 'http://127.0.0.1:7897', GODEBUG: 'http2client=0', AGY_POWERTOOLS_PROXY_SPEC: spec.specKey }
  );
  assert.equal(changed.reason, 'config-changed');
  assert.equal(changed.mismatch, true);

  // User turns proxy off while current window is still running Powertools proxy
  const needsDisable = inspectProxyRuntime(
    { proxyEnabled: false, proxyUrl: 'http://127.0.0.1:7897', proxyBypass: DEFAULT_PROXY_BYPASS, proxyForceHttp1: false },
    { HTTPS_PROXY: 'http://127.0.0.1:7897', AGY_POWERTOOLS_PROXY_SPEC: spec.specKey }
  );
  assert.equal(needsDisable.reason, 'needs-disable');
  assert.equal(needsDisable.mismatch, true);
});

test('probeProxyConnectivity verifies HTTP CONNECT, HTTP 407, SOCKS5 handshake, and closed ports', async () => {
  // 1. Mock HTTP CONNECT proxy returning 200
  const seenRequests = [];
  const httpProxy = await listenTcp(socket => {
    socket.once('data', chunk => {
      const req = chunk.toString('utf8');
      seenRequests.push(req);
      if (req.includes('Basic dXNlcjpwYXNz')) {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      } else if (req.includes('407.test')) {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      } else {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      }
    });
  });

  // 2. Mock SOCKS5 proxy returning success
  const socksProxy = await listenTcp(socket => {
    let step = 0;
    socket.on('data', chunk => {
      if (step === 0 && chunk[0] === 0x05) {
        step = 1;
        socket.write(Buffer.from([0x05, 0x00]));
      } else if (step === 1 && chunk[0] === 0x05 && chunk[1] === 0x01) {
        step = 2;
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
      }
    });
  });

  // 3. Allocate a closed loopback port
  const temp = await listenTcp(() => {});
  const closedPort = temp.port;
  await temp.close();

  try {
    const okHttp = await probeProxyConnectivity(`http://user:pass@127.0.0.1:${httpProxy.port}`, { targetHost: 'example.com', targetPort: 443 });
    assert.equal(okHttp.ok, true);
    assert.equal(okHttp.tunnelOk, true);
    assert.equal(okHttp.url, `http://***@127.0.0.1:${httpProxy.port}`);
    assert.ok(seenRequests[0].includes('CONNECT example.com:443 HTTP/1.1'));
    assert.ok(seenRequests[0].includes('Proxy-Authorization: Basic dXNlcjpwYXNz'));

    const authFail = await probeProxyConnectivity(`http://127.0.0.1:${httpProxy.port}`, { targetHost: '407.test', targetPort: 443 });
    assert.equal(authFail.ok, false);
    assert.equal(authFail.reachable, true);
    assert.ok(authFail.error.includes('407'));

    const okSocks = await probeProxyConnectivity(`socks5://127.0.0.1:${socksProxy.port}`, { targetHost: 'example.com', targetPort: 443 });
    assert.equal(okSocks.ok, true);
    assert.equal(okSocks.tunnelOk, true);

    const closed = await checkProxyPortOpen(`http://127.0.0.1:${closedPort}`, 500);
    assert.equal(closed.ok, false);
    assert.equal(closed.reachable, false);
  } finally {
    await httpProxy.close();
    await socksProxy.close();
  }
});

function createSelfSignedCert(hostnames) {
  const names = Array.isArray(hostnames) ? hostnames : [hostnames];
  const primary = names[0];
  const derLen = len => {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const derTag = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  const derSeq = (...items) => derTag(0x30, Buffer.concat(items));
  const derSet = (...items) => derTag(0x31, Buffer.concat(items));
  const derInt = num => {
    const bytes = [];
    let n = BigInt(num);
    do { bytes.unshift(Number(n & 0xffn)); n >>= 8n; } while (n > 0n);
    if (bytes[0] & 0x80) bytes.unshift(0x00);
    return derTag(0x02, Buffer.from(bytes));
  };
  const derOid = oid => {
    const parts = oid.split('.').map(Number);
    const out = [parts[0] * 40 + parts[1]];
    for (let i = 2; i < parts.length; i++) {
      let v = parts[i];
      const enc = [v & 0x7f];
      while ((v >>= 7) > 0) enc.unshift(0x80 | (v & 0x7f));
      out.push(...enc);
    }
    return derTag(0x06, Buffer.from(out));
  };
  const derBitString = buf => derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
  const derUtcTime = date => {
    const pad = n => String(n).padStart(2, '0');
    const s = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return derTag(0x17, Buffer.from(s, 'ascii'));
  };

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(primary, 'utf8')))));
  const now = Date.now();
  const validity = derSeq(derUtcTime(new Date(now - 86_400_000)), derUtcTime(new Date(now + 86_400_000)));
  const sanExt = derSeq(
    derOid('2.5.29.17'),
    derTag(0x04, derSeq(...names.map(h => derTag(0x82, Buffer.from(h, 'ascii')))))
  );
  const extensions = derTag(0xa3, derSeq(sanExt));
  const tbs = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(1),
    sigAlg,
    name,
    validity,
    name,
    spki,
    extensions
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`
  };
}

function listenHttps(options, handler) {
  return new Promise((resolve, reject) => {
    const server = https.createServer(options, handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise(done => {
          server.close(() => done());
          server.closeAllConnections?.();
        })
      });
    });
  });
}

test('createProxyFetcher tunnels HTTPS requests through HTTP CONNECT and SOCKS5 proxies without bypassing via direct connection', async () => {
  const targetHost = 'proxy-only.test';
  const { key, cert } = createSelfSignedCert(targetHost);
  const seenHttpsRequests = [];
  let slowBodyClosedResolve;
  const slowBodyClosed = new Promise(resolve => { slowBodyClosedResolve = resolve; });
  const slowTimers = new Set();

  const httpsServer = await listenHttps({ key, cert }, (req, res) => {
    seenHttpsRequests.push({ path: req.url, host: req.headers.host, accept: req.headers.accept });
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `https://${targetHost}/releases/latest` });
      res.end();
      return;
    }
    if (req.url === '/redirect-http') {
      res.writeHead(302, { Location: `http://${targetHost}/insecure` });
      res.end();
      return;
    }
    if (req.url === '/slow-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.write('chunk-1\n');
      const timer = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write('trickle\n');
      }, 2000);
      slowTimers.add(timer);
      const onClose = () => {
        clearInterval(timer);
        slowTimers.delete(timer);
        slowBodyClosedResolve?.();
      };
      res.once('close', onClose);
      req.once('close', onClose);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tag_name: 'v2.16.9' }));
  });

  const connectTargets = [];
  const httpProxy = await listenTcp(clientSocket => {
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const endIdx = buf.indexOf('\r\n\r\n');
      if (endIdx === -1) return;
      clientSocket.off('data', onData);
      const firstLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
      const match = firstLine.match(/^CONNECT\s+([^\s]+)\s+HTTP/i);
      if (!match) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      connectTargets.push(match[1]);
      const leftover = buf.subarray(endIdx + 4);
      const upstream = net.connect(httpsServer.port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (leftover.length) upstream.write(leftover);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
    };
    clientSocket.on('data', onData);
  });

  const socksTargets = [];
  const socksProxy = await listenTcp(clientSocket => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        buf = buf.subarray(2 + nmethods);
        stage = 1;
        clientSocket.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3];
        if (atyp !== 0x03) { clientSocket.destroy(); return; }
        const hostLen = buf[4];
        const needed = 5 + hostLen + 2;
        if (buf.length < needed) return;
        const host = buf.subarray(5, 5 + hostLen).toString('ascii');
        const port = buf.readUInt16BE(5 + hostLen);
        const leftover = buf.subarray(needed);
        socksTargets.push(`${host}:${port}`);
        clientSocket.off('data', onData);
        const upstream = net.connect(httpsServer.port, '127.0.0.1', () => {
          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.length) upstream.write(leftover);
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
      }
    };
    clientSocket.on('data', onData);
  });

  try {
    let fallbackCalls = 0;
    const forbiddenFallback = async () => {
      fallbackCalls++;
      throw new Error('direct fallback must not be invoked when proxy tunnel works');
    };

    // 1. HTTP CONNECT proxy request
    const httpFetcher = createProxyFetcher({
      home: '/nonexistent-home-for-proxy-test',
      env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      fallback: forbiddenFallback,
      tlsOptions: { ca: cert }
    });
    const res1 = await httpFetcher(`https://${targetHost}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      redirect: 'error',
      timeoutMs: 5000
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.status, 200);
    assert.deepEqual(JSON.parse(await res1.text()), { tag_name: 'v2.16.9' });
    assert.equal(fallbackCalls, 0);
    assert.deepEqual(connectTargets, [`${targetHost}:443`]);
    assert.equal(seenHttpsRequests[0].accept, 'application/vnd.github+json');

    // 2. Follow 302 redirect through HTTP CONNECT proxy
    const res2 = await httpFetcher(`https://${targetHost}/redirect`, {
      redirect: 'follow',
      timeoutMs: 5000
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.url, `https://${targetHost}/releases/latest`);
    assert.deepEqual(JSON.parse(await res2.text()), { tag_name: 'v2.16.9' });
    assert.equal(fallbackCalls, 0);

    // 3. Disallowed redirect fails cleanly without invoking direct fallback
    await assert.rejects(
      () => httpFetcher(`https://${targetHost}/redirect`, { redirect: 'error', timeoutMs: 5000 }),
      /不允许重定向/
    );
    assert.equal(fallbackCalls, 0);

    // 4. Redirect to non-HTTPS URL fails cleanly without invoking direct fallback
    await assert.rejects(
      () => httpFetcher(`https://${targetHost}/redirect-http`, { redirect: 'follow', timeoutMs: 5000 }),
      /仅支持 HTTPS 地址/
    );
    assert.equal(fallbackCalls, 0);

    // 5. Pre-aborted AbortSignal rejects immediately without hanging or falling back
    const ac = new AbortController();
    ac.abort(new Error('already aborted'));
    await assert.rejects(
      () => httpFetcher(`https://${targetHost}/releases/latest`, { signal: ac.signal, timeoutMs: 5000 }),
      /already aborted/
    );
    assert.equal(fallbackCalls, 0);

    // 6. Mid-body AbortSignal interrupts streaming response promptly and destroys tlsSocket cleanly
    const midAc = new AbortController();
    const slowRes = await httpFetcher(`https://${targetHost}/slow-body`, {
      signal: midAc.signal,
      timeoutMs: 10000
    });
    assert.equal(slowRes.status, 200);
    const receivedChunks = [];
    let abortedAt = 0;
    await assert.rejects(async () => {
      for await (const chunk of slowRes.body) {
        receivedChunks.push(Buffer.from(chunk).toString('utf8'));
        if (receivedChunks.length === 1) {
          abortedAt = Date.now();
          midAc.abort(new Error('mid-body cancel'));
        }
      }
    }, /mid-body cancel/);
    assert.deepEqual(receivedChunks, ['chunk-1\n']);
    assert.ok(abortedAt > 0 && Date.now() - abortedAt < 1500, 'mid-body abort must interrupt stream promptly');
    assert.equal(slowRes.body.destroyed, true);
    assert.equal(slowRes.body.socket?.destroyed ?? true, true);
    await Promise.race([
      slowBodyClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('upstream slow-body socket did not close after abort')), 1500))
    ]);
    assert.equal(fallbackCalls, 0);

    // 7. SOCKS5 proxy request
    const socksFetcher = createProxyFetcher({
      home: '/nonexistent-home-for-proxy-test',
      env: { HTTPS_PROXY: `socks5://127.0.0.1:${socksProxy.port}` },
      fallback: forbiddenFallback,
      tlsOptions: { ca: cert }
    });
    const res3 = await socksFetcher(`https://${targetHost}/releases/latest`, {
      redirect: 'error',
      timeoutMs: 5000
    });
    assert.equal(res3.status, 200);
    assert.deepEqual(JSON.parse(await res3.text()), { tag_name: 'v2.16.9' });
    assert.equal(fallbackCalls, 0);
    assert.deepEqual(socksTargets, [`${targetHost}:443`]);
  } finally {
    for (const timer of slowTimers) clearInterval(timer);
    await httpProxy.close();
    await socksProxy.close();
    await httpsServer.close();
  }
});

test('shouldBypassProxy matches loopback, CIDR ranges, domain suffixes/wildcards, exact hosts, and handles empty inputs', () => {
  // Loopback is always bypassed even when bypassCsv is empty or omitted
  for (const loopbackUrl of [
    'http://localhost:11434/api/chat',
    'https://localhost/v1/models',
    'http://127.0.0.1:11434/api/generate',
    'http://[::1]:11434/api/tags',
    'http://ollama.localhost:8080/v1'
  ]) {
    assert.equal(shouldBypassProxy(loopbackUrl, ''), true, `loopback must bypass: ${loopbackUrl}`);
    assert.equal(shouldBypassProxy(loopbackUrl, undefined), true, `loopback must bypass with default: ${loopbackUrl}`);
    assert.equal(shouldBypassProxy(loopbackUrl, null), true, `loopback must bypass with null: ${loopbackUrl}`);
  }

  // Empty bypass does not bypass public hosts
  assert.equal(shouldBypassProxy('https://api.openai.com/v1/chat/completions', ''), false);
  assert.equal(shouldBypassProxy('https://api.openai.com/v1/chat/completions', null), false);
  assert.equal(shouldBypassProxy('not-a-valid-url', '*'), false);

  // Wildcard and leading-dot domain suffixes
  const domainRules = '*.internal, .corp.local; exact.lan, port-only.lan:11434';
  assert.equal(shouldBypassProxy('https://api.internal/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://a.b.internal/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://internal/v1', domainRules), false);
  assert.equal(shouldBypassProxy('https://notinternal/v1', domainRules), false);

  assert.equal(shouldBypassProxy('https://svc.corp.local/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://deep.svc.corp.local/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://corp.local/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://evilcorp.local/v1', domainRules), false);

  // Exact host and port-scoped host
  assert.equal(shouldBypassProxy('https://exact.lan/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://sub.exact.lan/v1', domainRules), false);
  assert.equal(shouldBypassProxy('https://port-only.lan:11434/v1', domainRules), true);
  assert.equal(shouldBypassProxy('https://port-only.lan:8443/v1', domainRules), false);

  // IPv4 CIDR ranges
  const cidrRules = '10.0.0.0/8, 192.168.0.0/16, 172.16.0.0/12';
  assert.equal(shouldBypassProxy('https://10.0.0.1/v1', cidrRules), true);
  assert.equal(shouldBypassProxy('https://10.255.255.254/v1', cidrRules), true);
  assert.equal(shouldBypassProxy('https://11.0.0.1/v1', cidrRules), false);

  assert.equal(shouldBypassProxy('https://192.168.1.42:8443/v1', cidrRules), true);
  assert.equal(shouldBypassProxy('https://192.169.1.42/v1', cidrRules), false);

  assert.equal(shouldBypassProxy('https://172.16.0.1/v1', cidrRules), true);
  assert.equal(shouldBypassProxy('https://172.31.255.254/v1', cidrRules), true);
  assert.equal(shouldBypassProxy('https://172.15.255.255/v1', cidrRules), false);
  assert.equal(shouldBypassProxy('https://172.32.0.1/v1', cidrRules), false);

  // Malformed CIDR must fail closed (never act as /0)
  assert.equal(shouldBypassProxy('https://8.8.8.8/', '10.0.0.0/, 10.0.0.0/33, 10..0.1/8'), false);
  assert.equal(shouldBypassProxy('https://any.example.com/', '*'), true);
});

test('remote HTTP uses absolute-form forwarding over HTTP and HTTPS proxies with auth, redirects and bypass rules', async () => {
  const target = 'http://remote.example:8080';
  const finalUrl = 'http://final.example/result?from=redirect';
  const localRedirect = 'http://service.internal/bridge';
  const calls = [];
  const onRequest = (req, res) => {
    calls.push({ url: req.url, method: req.method, ...req.headers });
    if (req.url.endsWith('/redirect')) {
      res.writeHead(303, { Location: finalUrl });
      res.end();
    } else if (req.url.endsWith('/redirect-via-bypass')) {
      res.writeHead(302, { Location: localRedirect });
      res.end();
    } else if (req.url.endsWith('/auth-failure')) {
      res.writeHead(407);
      res.end('proxy credentials rejected');
    } else if (!req.url.endsWith('/stall')) {
      res.end('proxied');
    }
  };
  const plain = http.createServer(onRequest);
  await new Promise(resolve => plain.listen(0, '127.0.0.1', resolve));
  const { key, cert } = createSelfSignedCert('localhost');
  const secure = await listenHttps({ key, cert }, onRequest);
  try {
    const direct = [];
    const strictFetcher = createProxyFetcher({
      home: '/nonexistent-home',
      env: {
        HTTP_PROXY: `http://user:p%40ss@127.0.0.1:${plain.address().port}`,
        HTTPS_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '.internal,198.18.0.0/15'
      },
      strictProxy: true,
      fallback: async (url, init) => {
        direct.push(url);
        if (url === localRedirect) {
          assert.equal(init.redirect, 'manual');
          assert.equal(init.headers.Authorization, undefined);
          return new Response(null, { status: 302, headers: { Location: finalUrl } });
        }
        return new Response('direct');
      }
    });
    const result = await strictFetcher(`${target}/redirect`, {
      method: 'POST', body: 'payload', headers: { Authorization: 'Bearer origin', 'Proxy-Authorization': 'overwrite' }
    });
    assert.equal(await result.text(), 'proxied');
    const [start, end] = calls;
    assert.equal(start.url, `${target}/redirect`);
    assert.equal(start.host, 'remote.example:8080');
    assert.equal(start.method, 'POST');
    assert.equal(start['content-length'], '7');
    assert.equal(start.authorization, 'Bearer origin');
    assert.equal(end.method, 'GET');
    assert.equal(end.url, finalUrl);
    assert.equal(end.authorization, undefined);
    for (const call of calls) assert.equal(call['proxy-authorization'], `Basic ${Buffer.from('user:p@ss').toString('base64')}`);
    for (const url of ['http://127.0.0.2/', 'http://192.168.1.21/', 'http://service.internal/', 'http://198.18.4.1/']) {
      assert.equal(await (await strictFetcher(url)).text(), 'direct');
    }
    assert.equal(await (await strictFetcher(`${target}/redirect-via-bypass`, { headers: { Authorization: 'Bearer origin' } })).text(), 'proxied');
    assert.equal(direct.at(-1), localRedirect);
    assert.equal(calls.at(-1).url, finalUrl);
    await assert.rejects(strictFetcher(`${target}/auth-failure`), error => /407/.test(error.message) && !/p%40ss|p@ss/.test(error.message));
    await assert.rejects(strictFetcher(`${target}/stall`, { timeoutMs: 50 }), /请求超时/);
    const controller = new AbortController();
    const pending = strictFetcher(`${target}/stall`, { signal: controller.signal });
    controller.abort(new Error('stop remote HTTP'));
    await assert.rejects(pending, /stop remote HTTP/);
    assert.equal(direct.length, 5);
    const secureFetcher = createProxyFetcher({
      proxyUrl: `https://localhost:${secure.port}`, strictProxy: true, tlsOptions: { ca: cert }
    });
    assert.equal(await (await secureFetcher(`${target}/tls-proxy#fragment`)).text(), 'proxied');
    assert.equal(calls.at(-1).url, `${target}/tls-proxy`);
  } finally {
    plain.closeAllConnections();
    await new Promise(resolve => plain.close(resolve));
    await secure.close();
  }
});

test('remote HTTP enters a SOCKS5 and SOCKS5h tunnel as an origin-form request', async () => {
  const targets = [];
  const proxy = await listenTcp(socket => {
    socket.once('data', greeting => {
      assert.deepEqual([...greeting], [5, 1, 0]);
      socket.write(Buffer.from([5, 0]));
      socket.once('data', connect => {
        assert.deepEqual([...connect.subarray(0, 4)], [5, 1, 0, 3]);
        const end = 5 + connect[4];
        targets.push([connect.subarray(5, end).toString(), connect.readUInt16BE(end)]);
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        socket.once('data', request => {
          assert.match(request.toString(), /^GET \/path\?key=value HTTP\/1\.1\r\n/);
          assert.doesNotMatch(request.toString(), /proxy-authorization/i);
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\ntunnel');
        });
      });
    });
  });
  try {
    for (const scheme of ['socks5', 'socks5h']) {
      const doFetch = createProxyFetcher({ proxyUrl: `${scheme}://127.0.0.1:${proxy.port}`, strictProxy: true });
      const res = await doFetch('http://remote.example:8081/path?key=value', { headers: { 'Proxy-Authorization': 'secret' } });
      assert.equal(await res.text(), 'tunnel');
    }
    assert.deepEqual(targets, [['remote.example', 8081], ['remote.example', 8081]]);
  } finally {
    await proxy.close();
  }
});

test('system proxy discovery shares a cache and skips bypassed or explicitly configured requests', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-system-proxy-'));
  const settings = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  mkdirSync(settings, { recursive: true });
  const proxy = await listenTcp(socket => {
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsystem'));
  });
  try {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    let discoveries = 0;
    const readSystemProxies = async () => { discoveries++; return [{ url: proxyUrl }]; };
    const options = { home, readSystemProxies, fallback: async () => new Response('direct') };
    const remote = 'http://remote.example/';
    const savedProxy = enabled => writeFileSync(join(settings, 'settings.json'), JSON.stringify({
      proxyEnabled: enabled, proxyUrl, proxyBypass: '*.lan'
    }));
    savedProxy(true);
    const fromSettings = createProxyFetcher({ ...options, env: {} });
    assert.equal(await (await fromSettings(remote)).text(), 'system');
    savedProxy(false);
    const fromEnv = createProxyFetcher({ ...options, env: { http_proxy: proxyUrl } });
    assert.equal(await (await fromEnv(remote)).text(), 'system');
    const fetchWithSystem = () => createProxyFetcher({ ...options, env: { NO_PROXY: '.internal' } });
    assert.equal(await (await fetchWithSystem()('http://api.internal/')).text(), 'direct');
    assert.equal(await (await fetchWithSystem()('http://api.lan/')).text(), 'direct');
    assert.equal(discoveries, 0);
    const results = await Promise.all([fetchWithSystem()(remote), fetchWithSystem()(remote)]);
    for (const res of results) assert.equal(await res.text(), 'system');
    assert.equal(await (await fetchWithSystem()(remote)).text(), 'system');
    assert.equal(discoveries, 1);
    now += 30_000;
    assert.equal(await (await fetchWithSystem()(remote)).text(), 'system');
    assert.equal(discoveries, 2);

    const abort = new AbortController();
    const cancelled = createProxyFetcher({ ...options, env: {}, readSystemProxies: () => new Promise(() => {}) });
    const pending = cancelled(remote, { signal: abort.signal });
    abort.abort(new Error('cancel system lookup'));
    await assert.rejects(pending, /cancel system lookup/);
  } finally {
    await proxy.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('an unreachable system proxy fails closed in strict mode and an empty discovery permits direct access', async () => {
  const dead = await listenTcp(socket => socket.destroy());
  try {
    let directCalls = 0;
    const options = {
      home: '/nonexistent-home',
      env: {},
      readSystemProxies: async () => [{ url: `http://127.0.0.1:${dead.port}` }],
      fallback: async () => { directCalls++; return new Response('direct'); }
    };
    const url = 'http://remote.example/';
    await assert.rejects(createProxyFetcher({ ...options, strictProxy: true })(url));
    assert.equal(directCalls, 0);
    assert.equal(await (await createProxyFetcher(options)(url)).text(), 'direct');
    const withoutProxy = createProxyFetcher({ ...options, strictProxy: true, readSystemProxies: async () => [] });
    assert.equal(await (await withoutProxy(url)).text(), 'direct');
    assert.equal(directCalls, 2);
  } finally {
    await dead.close();
  }
});

test('httpsRequestThroughProxy supports POST JSON, Fetch headers/arrayBuffer, SSE streaming, AbortSignal, cross-origin header stripping, and strictProxy', async () => {
  const hostA = 'origin-a.test';
  const hostB = 'origin-b.test';
  const { key, cert } = createSelfSignedCert([hostA, hostB]);
  const received = [];
  const sseTimers = new Set();

  const httpsServer = await listenHttps({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method,
        host: req.headers.host,
        url: req.url,
        headers: { ...req.headers },
        body: rawBody
      });

      if (req.url === '/api/chat' && req.method === 'POST') {
        const parsed = JSON.parse(rawBody);
        res.writeHead(200, 'OK', {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Request-Id': 'req-42'
        });
        res.end(JSON.stringify({
          echo: parsed.prompt,
          contentLength: req.headers['content-length'],
          auth: req.headers.authorization || ''
        }));
        return;
      }

      if (req.url === '/api/binary' && req.method === 'PUT') {
        res.writeHead(200, 'OK', { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
        return;
      }

      if (req.url === '/api/sse') {
        res.writeHead(200, 'OK', {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        res.write('data: {"delta":"你"}\n\n');
        const t1 = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) res.write('data: {"delta":"好"}\n\n');
        }, 25);
        const t2 = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 55);
        sseTimers.add(t1);
        sseTimers.add(t2);
        return;
      }

      if (req.url === '/api/sse-abort') {
        res.writeHead(200, 'OK', { 'Content-Type': 'text/event-stream' });
        res.write('data: first\n\n');
        const iv = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write('data: keepalive\n\n');
        }, 500);
        sseTimers.add(iv);
        res.once('close', () => clearInterval(iv));
        return;
      }

      if (req.url === '/redirect-cross-origin') {
        res.writeHead(302, { Location: `https://${hostB}/landing` });
        res.end();
        return;
      }

      if (req.url === '/redirect-same-origin') {
        res.writeHead(302, { Location: `https://${hostA}/landing` });
        res.end();
        return;
      }

      if (req.url === '/landing') {
        res.writeHead(200, 'OK', { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          method: req.method,
          host: req.headers.host,
          authorization: req.headers.authorization || null,
          xGoogApiKey: req.headers['x-goog-api-key'] || null,
          ocpKey: req.headers['ocp-apim-subscription-key'] || null,
          cookie: req.headers.cookie || null,
          traceId: req.headers['x-trace-id'] || null,
          body: rawBody
        }));
        return;
      }

      res.writeHead(200, 'OK', { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method }));
    });
  });

  const connectTargets = [];
  const httpProxy = await listenTcp(clientSocket => {
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const endIdx = buf.indexOf('\r\n\r\n');
      if (endIdx === -1) return;
      clientSocket.off('data', onData);
      const firstLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
      const match = firstLine.match(/^CONNECT\s+([^\s]+)\s+HTTP/i);
      if (!match) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      connectTargets.push(match[1]);
      const leftover = buf.subarray(endIdx + 4);
      const upstream = net.connect(httpsServer.port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (leftover.length) upstream.write(leftover);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
    };
    clientSocket.on('data', onData);
  });

  // Closed proxy port to test strictProxy fail-closed vs legacy fallback
  const deadProxy = await listenTcp(() => {});
  const deadPort = deadProxy.port;
  await deadProxy.close();

  const proxyUrl = `http://127.0.0.1:${httpProxy.port}`;

  try {
    // 1. POST JSON body with UTF-8 multi-byte characters, .json(), .headers.get(), plain header access, statusText
    const payload = JSON.stringify({ prompt: '翻译这段中文文本' });
    const postRes = await httpsRequestThroughProxy(`https://${hostA}/api/chat`, proxyUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk-proxy-test'
      },
      body: payload,
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    assert.equal(postRes.ok, true);
    assert.equal(postRes.status, 200);
    assert.equal(postRes.statusText, 'OK');
    assert.equal(postRes.headers.get('X-Request-Id'), 'req-42');
    assert.equal(postRes.headers.get('x-request-id'), 'req-42');
    assert.equal(postRes.headers.get('x-missing'), null);
    assert.equal(postRes.headers['x-request-id'], 'req-42');
    assert.equal(postRes.headers.has('Content-Type'), true);
    const postJson = await postRes.json();
    assert.equal(postJson.echo, '翻译这段中文文本');
    assert.equal(postJson.contentLength, String(Buffer.byteLength(payload, 'utf8')));
    assert.equal(postJson.auth, 'Bearer sk-proxy-test');

    // 2. PUT Uint8Array body + .arrayBuffer() + httpsGetThroughProxy alias
    const putRes = await httpsRequestThroughProxy(`https://${hostA}/api/binary`, proxyUrl, {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3, 4]),
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    const ab = await putRes.arrayBuffer();
    assert.deepEqual(Array.from(new Uint8Array(ab)), [0xde, 0xad, 0xbe, 0xef]);

    const aliasRes = await httpsGetThroughProxy(`https://${hostA}/ping`, proxyUrl, {
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    assert.deepEqual(await aliasRes.json(), { ok: true, method: 'GET' });

    // 3. SSE streaming over HTTP CONNECT proxy using Web ReadableStream getReader()
    const sseRes1 = await httpsRequestThroughProxy(`https://${hostA}/api/sse`, proxyUrl, {
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: JSON.stringify({ stream: true }),
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    assert.equal(sseRes1.ok, true);
    assert.equal(typeof sseRes1.body.getReader, 'function');
    const reader = sseRes1.body.getReader();
    const decoder = new TextDecoder();
    const sseChunks1 = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseChunks1.push(decoder.decode(value, { stream: true }));
    }
    assert.ok(sseChunks1.length >= 2, 'SSE chunks should arrive incrementally via getReader()');
    assert.equal(sseChunks1.join(''), 'data: {"delta":"你"}\n\ndata: {"delta":"好"}\n\ndata: [DONE]\n\n');

    // 4. SSE streaming using for-await async iteration
    const sseRes2 = await httpsRequestThroughProxy(`https://${hostA}/api/sse`, proxyUrl, {
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    let sseCombined = '';
    for await (const chunk of sseRes2.body) {
      sseCombined += Buffer.from(chunk).toString('utf8');
    }
    assert.equal(sseCombined, 'data: {"delta":"你"}\n\ndata: {"delta":"好"}\n\ndata: [DONE]\n\n');

    // 5. AbortSignal interrupts getReader() SSE stream promptly
    const sseAc = new AbortController();
    const abortSseRes = await httpsRequestThroughProxy(`https://${hostA}/api/sse-abort`, proxyUrl, {
      signal: sseAc.signal,
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    const abortReader = abortSseRes.body.getReader();
    const firstRead = await abortReader.read();
    assert.equal(Buffer.from(firstRead.value).toString('utf8'), 'data: first\n\n');
    sseAc.abort(new Error('sse aborted by user'));
    await assert.rejects(() => abortReader.read(), /sse aborted by user/);
    assert.equal(abortSseRes.body.destroyed, true);

    // 6. Cross-origin redirect strips Authorization, X-Goog-API-Key, Ocp-Apim-Subscription-Key, Cookie; downgrades POST->GET
    const crossRes = await httpsRequestThroughProxy(`https://${hostA}/redirect-cross-origin`, proxyUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer top-secret',
        'X-Goog-API-Key': 'goog-secret',
        'Ocp-Apim-Subscription-Key': 'azure-secret',
        Cookie: 'session=abc',
        'X-Trace-Id': 'trace-123'
      },
      body: '{"secret":true}',
      redirect: 'follow',
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    assert.equal(crossRes.url, `https://${hostB}/landing`);
    const crossData = await crossRes.json();
    assert.equal(crossData.method, 'GET');
    assert.equal(crossData.authorization, null);
    assert.equal(crossData.xGoogApiKey, null);
    assert.equal(crossData.ocpKey, null);
    assert.equal(crossData.cookie, null);
    assert.equal(crossData.traceId, 'trace-123');
    assert.equal(crossData.body, '');

    // 7. Same-origin redirect preserves Authorization
    const sameRes = await httpsRequestThroughProxy(`https://${hostA}/redirect-same-origin`, proxyUrl, {
      headers: {
        Authorization: 'Bearer same-origin-token',
        'X-Trace-Id': 'trace-456'
      },
      redirect: 'follow',
      tlsOptions: { ca: cert },
      timeoutMs: 5000
    });
    const sameData = await sameRes.json();
    assert.equal(sameData.authorization, 'Bearer same-origin-token');
    assert.equal(sameData.traceId, 'trace-456');

    // 8. createProxyFetcher respects shouldBypassProxy (localhost / *.internal skip proxy -> direct fallback)
    const directCalls = [];
    const mockFallback = async (url, opts) => {
      directCalls.push({ url, method: opts?.method || 'GET' });
      return { ok: true, status: 200, async json() { return { direct: true }; } };
    };
    const bypassEnv = {
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: 'localhost,127.0.0.1,::1,*.internal,10.0.0.0/8'
    };
    const cfg = resolveEffectiveProxyConfig({ home: '/nonexistent-home', env: bypassEnv });
    assert.equal(cfg.proxyUrl, proxyUrl);
    const fetcherWithBypass = createProxyFetcher({
      home: '/nonexistent-home',
      env: bypassEnv,
      fallback: mockFallback,
      tlsOptions: { ca: cert },
      strictProxy: true
    });
    const prevConnectCount = connectTargets.length;
    await fetcherWithBypass('http://127.0.0.1:11434/api/chat', { method: 'POST', body: '{}' });
    await fetcherWithBypass('https://localhost:8443/api/chat', { method: 'POST', body: '{}' });
    await fetcherWithBypass('https://ollama.internal/v1/models');
    await fetcherWithBypass('https://10.1.2.3/v1/models');
    assert.equal(connectTargets.length, prevConnectCount, 'bypassed URLs must never hit proxy');
    assert.equal(directCalls.length, 4);

    // 9. strictProxy: true fails closed when configured proxy fails (never leaks to direct fallback!)
    let strictFallbackHits = 0;
    const strictFetcher = createProxyFetcher({
      home: '/nonexistent-home',
      env: { HTTPS_PROXY: `http://127.0.0.1:${deadPort}` },
      fallback: async () => {
        strictFallbackHits++;
        return { ok: true, status: 200, async text() { return 'leaked'; } };
      },
      strictProxy: true
    });
    await assert.rejects(
      () => strictFetcher(`https://${hostA}/api/chat`, { method: 'POST', body: '{}', timeoutMs: 1500 }),
      /ECONNREFUSED|connect|代理|timeout/i
    );
    assert.equal(strictFallbackHits, 0, 'strictProxy: true must NEVER fall back to direct fetch');

    // 10. Default strictProxy: false still falls back to direct fetch when proxy is unreachable
    let legacyFallbackHits = 0;
    const legacyFetcher = createProxyFetcher({
      home: '/nonexistent-home',
      env: { HTTPS_PROXY: `http://127.0.0.1:${deadPort}` },
      fallback: async () => {
        legacyFallbackHits++;
        return { ok: true, status: 200, async text() { return 'fallback-ok'; } };
      }
    });
    const fallbackRes = await legacyFetcher(`https://${hostA}/api/chat`, { timeoutMs: 1500 });
    assert.equal(legacyFallbackHits, 1);
    assert.equal(await fallbackRes.text(), 'fallback-ok');
  } finally {
    for (const timer of sseTimers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    await httpProxy.close();
    await httpsServer.close();
  }
});

test('maskProxyUrl redacts whitespace and literal @ in credentials when URL parsing throws', () => {
  const whitespaceUrl = 'http://user:pa ss@127.0.0.1:99999';
  assert.throws(() => new URL(whitespaceUrl), TypeError);
  const maskedWhitespace = maskProxyUrl(whitespaceUrl);
  assert.equal(maskedWhitespace, 'http://***@127.0.0.1:99999');
  assert.doesNotMatch(maskedWhitespace, /pa ss/);

  const literalAtUrl = 'http://user:p@ss@127.0.0.1:99999';
  assert.throws(() => new URL(literalAtUrl), TypeError);
  const maskedLiteralAt = maskProxyUrl(literalAtUrl);
  assert.equal(maskedLiteralAt, 'http://***@127.0.0.1:99999');
  assert.doesNotMatch(maskedLiteralAt, /p@ss|ss@/);
});

test('proxy URL normalization preserves password-only auth, maskProxyUrl always redacts credentials, and IPv6/malformed-% handling is safe', async () => {
  // 1. Password-only auth must not be stripped by normalizeProxyUrl
  assert.equal(normalizeProxyUrl('http://:secret-token@127.0.0.1:7890'), 'http://:secret-token@127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://:secret-token@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');

  // 2. maskProxyUrl must never return plaintext credentials when normalizeProxyUrl rejects the input
  assert.equal(maskProxyUrl('http://user:p$ss;word&1@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://user:secret@127.0.0.1:7890/path?q=1'), 'http://***@127.0.0.1:7890/path?q=1');
  assert.equal(maskProxyUrl(`http://user:${'x'.repeat(260)}@127.0.0.1:7890`), 'http://***@127.0.0.1:7890');
  assert.equal(maskProxyUrl('ftp://admin:topsecret@proxy.example.com:2121'), 'ftp://***@proxy.example.com:2121');
  assert.doesNotMatch(maskProxyUrl('http://user:pa ss@127.0.0.1:7890'), /pa ss/);

  // 3. HTTP CONNECT with malformed percent-encoding in credentials and IPv6 target does not crash and brackets IPv6
  const receivedHeaders = [];
  const fakeHttpProxy = net.createServer(socket => {
    socket.once('data', chunk => {
      receivedHeaders.push(chunk.toString('latin1'));
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
  });
  await new Promise(resolve => fakeHttpProxy.listen(0, '127.0.0.1', resolve));
  const httpPort = fakeHttpProxy.address().port;

  // 4. SOCKS5 CONNECT sends ATYP=0x01 for IPv4 and ATYP=0x04 for IPv6 (and handles malformed %ZZ password safely)
  const socksConnectPackets = [];
  const fakeSocksProxy = net.createServer(socket => {
    let stage = 'greeting';
    socket.on('data', chunk => {
      if (stage === 'greeting') {
        stage = 'auth';
        socket.write(Buffer.from([0x05, 0x02]));
      } else if (stage === 'auth') {
        stage = 'connect';
        socket.write(Buffer.from([0x01, 0x00]));
      } else if (stage === 'connect') {
        socksConnectPackets.push(Buffer.from(chunk));
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x01, 0xbb]));
      }
    });
  });
  await new Promise(resolve => fakeSocksProxy.listen(0, '127.0.0.1', resolve));
  const socksPort = fakeSocksProxy.address().port;

  try {
    const httpProbe = await probeProxyConnectivity(`http://user:p%ZZss@127.0.0.1:${httpPort}`, {
      targetHost: '2001:db8::1',
      targetPort: 443,
      timeoutMs: 3000
    });
    assert.equal(httpProbe.ok, true);
    assert.match(receivedHeaders[0], /^CONNECT \[2001:db8::1\]:443 HTTP\/1\.1\r\nHost: \[2001:db8::1\]:443\r\n/);
    const expectedAuth = Buffer.from('user:p%ZZss', 'utf8').toString('base64');
    assert.ok(receivedHeaders[0].includes(`Proxy-Authorization: Basic ${expectedAuth}`));

    const socksV4 = await probeProxyConnectivity(`socks5://user:p%ZZss@127.0.0.1:${socksPort}`, {
      targetHost: '1.2.3.4',
      targetPort: 443,
      timeoutMs: 3000
    });
    assert.equal(socksV4.ok, true);
    assert.equal(socksConnectPackets[0][3], 0x01, 'SOCKS5 IPv4 must use ATYP=0x01');
    assert.deepEqual([...socksConnectPackets[0].subarray(4, 8)], [1, 2, 3, 4]);

    const socksV6 = await probeProxyConnectivity(`socks5://user:p%ZZss@127.0.0.1:${socksPort}`, {
      targetHost: '2001:db8::1',
      targetPort: 443,
      timeoutMs: 3000
    });
    assert.equal(socksV6.ok, true);
    assert.equal(socksConnectPackets[1][3], 0x04, 'SOCKS5 IPv6 must use ATYP=0x04');
    assert.equal(socksConnectPackets[1].length, 22);
    assert.equal(socksConnectPackets[1].readUInt16BE(4), 0x2001);
    assert.equal(socksConnectPackets[1].readUInt16BE(6), 0x0db8);
    assert.equal(socksConnectPackets[1].readUInt16BE(18), 0x0001);
  } finally {
    await new Promise(resolve => fakeHttpProxy.close(resolve));
    await new Promise(resolve => fakeSocksProxy.close(resolve));
  }
});

test('proxy allowlist normalization, rule matching, loopback protection, specKey, and runtime status', () => {
  assert.deepEqual([...PROXY_RULE_MODES], ['bypass', 'allowlist']);
  assert.equal(DEFAULT_PROXY_RULE_MODE, 'bypass');
  assert.equal(DEFAULT_PROXY_ALLOWLIST, '*');

  assert.equal(normalizeProxyRuleMode('allowlist'), 'allowlist');
  assert.equal(normalizeProxyRuleMode('bypass'), 'bypass');
  assert.equal(normalizeProxyRuleMode('invalid'), 'bypass');

  assert.equal(normalizeProxyAllowlist('*'), '*');
  assert.equal(normalizeProxyAllowlist(''), '');
  assert.equal(normalizeProxyAllowlist('   '), '');
  assert.equal(normalizeProxyAllowlist('.google.com; *.googleapis.com, .GOOGLE.COM [::1]'), '.google.com,*.googleapis.com,::1');
  assert.equal(isValidProxyAllowlist(''), true);
  assert.equal(isValidProxyAllowlist('*'), true);
  assert.equal(isValidProxyAllowlist('a.example.com"bad'), false);
  const longValid = Array.from({ length: 80 }, (_, i) => `svc-${String(i).padStart(2, '0')}.example.com`).join(',');
  assert.ok(longValid.length > 512 && longValid.length <= 2048);
  assert.equal(isValidProxyAllowlist(longValid), true);
  assert.equal(isValidProxyAllowlist('a'.repeat(2049)), false);

  assert.equal(isWildcardAllowlist('*'), true);
  assert.equal(isWildcardAllowlist('googleapis.com, *'), true);
  assert.equal(isWildcardAllowlist('*.googleapis.com'), false);
  assert.equal(isWildcardAllowlist(''), false);

  for (const h of ['localhost', '127.0.0.1', '::1', '[::1]', 'api.localhost']) {
    assert.equal(isLoopbackHost(h), true, `expected loopback: ${h}`);
    assert.equal(shouldUseProxyForTarget({ host: h, port: 443, ruleMode: 'allowlist', allowlist: '*' }), false);
    assert.equal(shouldUseProxyForTarget({ host: h, port: 443, ruleMode: 'bypass', bypass: '' }), false);
  }
  assert.equal(isLoopbackHost('example.com'), false);

  // Allowlist matching rules
  assert.equal(matchesHostRules('daily-cloudcode-pa.googleapis.com', 443, '*.googleapis.com'), true);
  assert.equal(matchesHostRules('googleapis.com', 443, '*.googleapis.com'), false);
  assert.equal(matchesHostRules('googleapis.com', 443, '.googleapis.com'), true);
  assert.equal(matchesHostRules('a.googleapis.com', 443, '.googleapis.com'), true);
  assert.equal(matchesHostRules('10.2.3.4', 8080, '10.0.0.0/8'), true);
  assert.equal(matchesHostRules('api.example.com', 8443, 'api.example.com:8443'), true);
  assert.equal(matchesHostRules('api.example.com', 443, 'api.example.com:8443'), false);

  assert.equal(shouldProxyUrl('https://daily-cloudcode-pa.googleapis.com/v1', { ruleMode: 'allowlist', allowlist: '.googleapis.com' }), true);
  assert.equal(shouldProxyUrl('https://github.com/org/repo', { ruleMode: 'allowlist', allowlist: '.googleapis.com' }), false);
  assert.equal(shouldProxyUrl('https://github.com/org/repo', { ruleMode: 'allowlist', allowlist: '*' }), true);
  assert.equal(shouldProxyUrl('https://localhost:8443/v1', { ruleMode: 'allowlist', allowlist: '*' }), false);
  assert.equal(shouldProxyUrl('https://github.com/org/repo', { ruleMode: 'allowlist', allowlist: '' }), false);

  // Wildcard fast path -> usesRouter: false, specKey stays safe & compact
  const PROXY_SPEC_VALUE_RE = /^[^\x00-\x1f\x7f'"`\\$&<>]{1,768}$/;
  const wildcardSpec = proxySpecFromSettings({
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:7897',
    proxyRuleMode: 'allowlist',
    proxyBypass: '192.168.0.0/16',
    proxyAllowlist: '*',
    proxyForceHttp1: false
  });
  assert.equal(wildcardSpec.usesRouter, false);
  assert.equal(needsLocalProxyRouter(wildcardSpec), false);
  assert.equal(wildcardSpec.bypass, DEFAULT_PROXY_BYPASS);
  assert.equal(wildcardSpec.specKey, 'http://127.0.0.1:7897|allowlist:*|auto');
  assert.match(wildcardSpec.specKey, PROXY_SPEC_VALUE_RE);

  // Specific allowlist -> usesRouter: true, specKey omits domain list for hot-reload
  const routerSpecA = proxySpecFromSettings({
    proxyEnabled: true,
    proxyUrl: 'http://user:secret@127.0.0.1:7897',
    proxyRuleMode: 'allowlist',
    proxyAllowlist: '.googleapis.com',
    proxyForceHttp1: true
  });
  const routerSpecB = proxySpecFromSettings({
    proxyEnabled: true,
    proxyUrl: 'http://user:secret@127.0.0.1:7897',
    proxyRuleMode: 'allowlist',
    proxyAllowlist: '.googleapis.com,.google.com,openai.com',
    proxyForceHttp1: true
  });
  assert.equal(routerSpecA.usesRouter, true);
  assert.equal(needsLocalProxyRouter({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897', proxyRuleMode: 'allowlist', proxyAllowlist: '.googleapis.com' }), true);
  assert.equal(routerSpecA.specKey, 'router|http://user:secret@127.0.0.1:7897|allowlist|h1');
  assert.equal(routerSpecA.specKey, routerSpecB.specKey);
  assert.match(routerSpecA.specKey, PROXY_SPEC_VALUE_RE);

  // chromiumProxyArgs substitutes local routerUrl when usesRouter is true
  assert.deepEqual(chromiumProxyArgs(routerSpecA, { routerUrl: 'http://127.0.0.1:54321' }), [
    '--proxy-server=http://127.0.0.1:54321',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1]'
  ]);

  // inspectProxyRuntime: hot-reloaded allowlist edit does NOT trigger mismatch; displays masked upstream URL
  const activeRouter = inspectProxyRuntime(
    {
      proxyEnabled: true,
      proxyUrl: 'http://user:secret@127.0.0.1:7897',
      proxyRuleMode: 'allowlist',
      proxyAllowlist: '.googleapis.com,.google.com',
      proxyForceHttp1: true
    },
    {
      HTTPS_PROXY: 'http://127.0.0.1:54321',
      GODEBUG: 'http2client=0',
      AGY_POWERTOOLS_PROXY_SPEC: routerSpecA.specKey
    }
  );
  assert.equal(activeRouter.reason, 'active');
  assert.equal(activeRouter.mismatch, false);
  assert.equal(activeRouter.usesLocalRouter, true);
  assert.equal(activeRouter.routerActive, true);
  assert.equal(activeRouter.configuredRuleMode, 'allowlist');
  assert.equal(activeRouter.activeDisplayUrl, 'http://***@127.0.0.1:7897');

  // Switching from router mode back to wildcard '*' or bypass mode triggers config-changed
  const switchToWildcard = inspectProxyRuntime(
    {
      proxyEnabled: true,
      proxyUrl: 'http://user:secret@127.0.0.1:7897',
      proxyRuleMode: 'allowlist',
      proxyAllowlist: '*',
      proxyForceHttp1: true
    },
    {
      HTTPS_PROXY: 'http://127.0.0.1:54321',
      GODEBUG: 'http2client=0',
      AGY_POWERTOOLS_PROXY_SPEC: routerSpecA.specKey
    }
  );
  assert.equal(switchToWildcard.reason, 'config-changed');
  assert.equal(switchToWildcard.mismatch, true);
  assert.equal(switchToWildcard.usesLocalRouter, false);
  assert.equal(switchToWildcard.routerActive, true);
});

test('createProxyFetcher and openUpstreamTunnel honor proxyRuleMode allowlist', async () => {
  const seenTargets = [];
  const mockHttpProxy = await listenTcp(socket => {
    socket.once('data', chunk => {
      const text = chunk.toString('utf8');
      const m = text.match(/^CONNECT\s+([^\s]+)\s+HTTP/i);
      if (m) seenTargets.push(m[1]);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.on('data', payload => socket.write(payload));
    });
  });

  try {
    const proxyUrl = `http://127.0.0.1:${mockHttpProxy.port}`;
    const tunnel = await openUpstreamTunnel(proxyUrl, { targetHost: 'tunnel.test', targetPort: 443, timeoutMs: 3000 });
    const echoed = await new Promise((resolvePromise, reject) => {
      tunnel.once('data', chunk => resolvePromise(chunk.toString('utf8')));
      tunnel.once('error', reject);
      tunnel.write('ping-tunnel');
    });
    tunnel.destroy();
    assert.equal(echoed, 'ping-tunnel');
    assert.equal(seenTargets[0], 'tunnel.test:443');

    const directHits = [];
    const fetcher = createProxyFetcher({
      proxyUrl,
      ruleMode: 'allowlist',
      allowlist: '.googleapis.com',
      fallback: async url => {
        directHits.push(String(url));
        return { ok: true, status: 200, async text() { return 'direct'; } };
      },
      strictProxy: true
    });
    await fetcher('https://github.com/org/repo');
    await fetcher('https://localhost:8443/v1');
    assert.deepEqual(directHits, ['https://github.com/org/repo', 'https://localhost:8443/v1']);
    assert.equal(seenTargets.length, 1, 'non-allowlisted URLs must stay direct');
  } finally {
    await mockHttpProxy.close();
  }
});

async function listenDualStackPair(onV4Connection, onV6Connection) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const v4Sockets = new Set();
    const v6Sockets = new Set();
    const s4 = net.createServer(sock => {
      v4Sockets.add(sock);
      sock.on('error', () => {});
      sock.once('close', () => v4Sockets.delete(sock));
      onV4Connection(sock);
    });
    await new Promise((res, rej) => { s4.once('error', rej); s4.listen(0, '127.0.0.1', res); });
    const { port } = s4.address();
    const s6 = net.createServer(sock => {
      v6Sockets.add(sock);
      sock.on('error', () => {});
      sock.once('close', () => v6Sockets.delete(sock));
      onV6Connection(sock);
    });
    try {
      await new Promise((res, rej) => {
        s6.once('error', rej);
        s6.listen({ port, host: '::1', ipv6Only: true }, res);
      });
      return {
        port,
        close: async () => {
          for (const s of v4Sockets) { try { s.destroy(); } catch {} }
          for (const s of v6Sockets) { try { s.destroy(); } catch {} }
          await new Promise(done => s4.close(() => done()));
          await new Promise(done => s6.close(() => done()));
        }
      };
    } catch {
      await new Promise(done => s4.close(() => done()));
    }
  }
  throw new Error('Could not bind matching 127.0.0.1 and ::1 test ports');
}

test('openUpstreamTunnel fails over across multi-IP VIPs, caches healthy IP, respects 407/403 noRetry, and honors AbortSignal', async () => {
  clearProxyAddressHealth();

  // 1. Address health ordering & 60s TTL
  const mockLookupOrder = async () => [
    { address: '10.0.0.1', family: 4 },
    { address: '10.0.0.2', family: 4 },
    { address: '10.0.0.3', family: 4 }
  ];
  const t0 = 1_000_000;
  markProxyAddressHealth('vip-order.test', 8118, '10.0.0.1', false, t0);
  markProxyAddressHealth('vip-order.test', 8118, '10.0.0.3', true, t0 + 10);
  const ordered = await resolveOrderedProxyAddresses('vip-order.test', 8118, { lookup: mockLookupOrder, now: t0 + 1000 });
  assert.deepEqual(ordered.map(c => c.address), ['10.0.0.3', '10.0.0.2', '10.0.0.1']);
  // Expired after 60s -> original DNS order restored
  const expired = await resolveOrderedProxyAddresses('vip-order.test', 8118, { lookup: mockLookupOrder, now: t0 + 70_000 });
  assert.deepEqual(expired.map(c => c.address), ['10.0.0.1', '10.0.0.2', '10.0.0.3']);

  // 2. Real multi-IP failover: 127.0.0.1 stalls on CONNECT, ::1 succeeds
  let stalledHits = 0;
  let healthyHits = 0;
  let v4Mode = 'stall';
  const pair = await listenDualStackPair(
    sock => {
      stalledHits++;
      if (v4Mode === '407') {
        sock.once('data', () => sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'));
      } else if (v4Mode === '403') {
        sock.once('data', () => sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
      }
      // In 'stall' mode, accept TCP and never reply to CONNECT
    },
    sock => {
      healthyHits++;
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        sock.on('data', chunk => sock.write(chunk));
      });
    }
  );

  const dualLookup = async () => [
    { address: '127.0.0.1', family: 4 },
    { address: '::1', family: 6 }
  ];

  try {
    // Attempt 1: hits stalled 127.0.0.1 -> times out in ~120ms -> fails over to ::1 and succeeds
    const sock1 = await openUpstreamTunnel(`http://multi-vip.test:${pair.port}`, {
      targetHost: 'oauth2.googleapis.com',
      targetPort: 443,
      timeoutMs: 2500,
      perAttemptTimeoutMs: 120,
      lookup: dualLookup
    });
    const echo1 = await new Promise((res, rej) => {
      sock1.once('data', d => res(d.toString('utf8')));
      sock1.once('error', rej);
      sock1.write('first');
    });
    sock1.destroy();
    assert.equal(echo1, 'first');
    assert.equal(stalledHits, 1);
    assert.equal(healthyHits, 1);

    // Attempt 2: cached healthy ::1 is tried FIRST, stalled 127.0.0.1 is NOT touched!
    const sock2 = await openUpstreamTunnel(`http://multi-vip.test:${pair.port}`, {
      targetHost: 'oauth2.googleapis.com',
      targetPort: 443,
      timeoutMs: 2500,
      perAttemptTimeoutMs: 120,
      lookup: dualLookup
    });
    const echo2 = await new Promise((res, rej) => {
      sock2.once('data', d => res(d.toString('utf8')));
      sock2.once('error', rej);
      sock2.write('second');
    });
    sock2.destroy();
    assert.equal(echo2, 'second');
    assert.equal(stalledHits, 1, 'cached healthy IP must be dialed on attempt #1 without hitting degraded IP');
    assert.equal(healthyHits, 2);

    // 3. HTTP 407 and 403 rejections must NOT retry remaining candidates
    clearProxyAddressHealth();
    v4Mode = '407';
    await assert.rejects(
      () => openUpstreamTunnel(`http://auth-reject.test:${pair.port}`, {
        targetHost: 'example.com',
        targetPort: 443,
        timeoutMs: 2000,
        perAttemptTimeoutMs: 200,
        lookup: dualLookup
      }),
      /407/
    );
    assert.equal(healthyHits, 2, '407 must not fail over to second candidate');

    v4Mode = '403';
    await assert.rejects(
      () => openUpstreamTunnel(`http://forbid-reject.test:${pair.port}`, {
        targetHost: 'example.com',
        targetPort: 443,
        timeoutMs: 2000,
        perAttemptTimeoutMs: 200,
        lookup: dualLookup
      }),
      /403/
    );
    assert.equal(healthyHits, 2, '403 must not fail over to second candidate');

    // 4. Caller AbortSignal aborts immediately without trying remaining candidates
    clearProxyAddressHealth();
    v4Mode = 'stall';
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('caller-cancelled')), 50);
    await assert.rejects(
      () => openUpstreamTunnel(`http://abort-vip.test:${pair.port}`, {
        targetHost: 'example.com',
        targetPort: 443,
        timeoutMs: 2000,
        perAttemptTimeoutMs: 500,
        signal: ac.signal,
        lookup: dualLookup
      }),
      /caller-cancelled/
    );
    assert.equal(healthyHits, 2, 'aborted call must not try fallback candidate');
  } finally {
    clearProxyAddressHealth();
    await pair.close();
  }
});
