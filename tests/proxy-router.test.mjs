import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteJson } from '../lib/atomic-fs.mjs';
import { clearProxyAddressHealth } from '../lib/proxy.mjs';
import {
  PROXY_ROUTER_ID,
  createProxyRouterServer,
  ensureProxyRouter,
  ensureProxyRouterSync,
  probeProxyRouter,
  proxyRouterStatePath,
  readProxyRouterState,
  reloadProxyRouter,
  stopProxyRouter
} from '../lib/proxy-router.mjs';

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
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algId = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(primary, 'utf8')))));
  const now = new Date();
  const notBefore = new Date(now.getTime() - 3600_000);
  const notAfter = new Date(now.getTime() + 86400_000);
  const sanEntries = names.map(h => {
    if (net.isIP(h) === 4) {
      return derTag(0x87, Buffer.from(h.split('.').map(Number)));
    }
    return derTag(0x82, Buffer.from(h, 'ascii'));
  });
  const sanExt = derSeq(derOid('2.5.29.17'), derTag(0x04, derSeq(...sanEntries)));
  const extensions = derTag(0xa3, derSeq(sanExt));
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(BigInt(`0x${crypto.randomBytes(8).toString('hex')}`)),
    algId,
    name,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    name,
    spki,
    extensions
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, algId, derBitString(sig));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { cert: certPem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

function httpViaProxy(proxyPort, targetUrl, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: targetUrl,
      method,
      headers: { connection: 'close', ...headers }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolvePromise({
        statusCode: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function connectViaProxy(proxyPort, authority, payload = '') {
  return new Promise((resolvePromise, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: proxyPort });
    let headerBuf = Buffer.alloc(0);
    let established = false;
    let statusCode = 0;
    const bodyChunks = [];
    const finish = (err) => {
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolvePromise({ statusCode, body: Buffer.concat(bodyChunks).toString('utf8') });
    };
    socket.once('connect', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    socket.on('data', chunk => {
      if (!established) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const line = headerBuf.subarray(0, headerBuf.indexOf('\r\n')).toString('latin1');
        const m = line.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        statusCode = m ? Number(m[1]) : 0;
        const leftover = headerBuf.subarray(idx + 4);
        if (statusCode !== 200) {
          finish(null);
          return;
        }
        established = true;
        if (leftover.length) bodyChunks.push(leftover);
        if (payload) socket.write(payload);
        socket.end();
      } else {
        bodyChunks.push(chunk);
      }
    });
    socket.on('end', () => finish(null));
    socket.on('error', err => finish(err));
  });
}

test('createProxyRouterServer enforces 127.0.0.1 binding and self-loop protection', async () => {
  await assert.rejects(
    () => createProxyRouterServer({ host: '0.0.0.0', getConfig: () => ({}) }),
    /127\.0\.0\.1/
  );

  let cfg = { proxyEnabled: false, proxyUrl: '' };
  const router = await createProxyRouterServer({
    getConfig: () => cfg
  });
  try {
    const httpLoop = await httpViaProxy(router.port, `http://127.0.0.1:${router.port}/test`);
    assert.equal(httpLoop.statusCode, 508);

    const connectLoop = await connectViaProxy(router.port, `127.0.0.1:${router.port}`);
    assert.equal(connectLoop.statusCode, 508);

    // Upstream self-loop guard: proxyUrl pointing to router's own port must return 508 for HTTP & CONNECT
    cfg = {
      proxyEnabled: true,
      proxyUrl: `http://127.0.0.1:${router.port}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: 'loop.example.test'
    };
    const upstreamHttpLoop = await httpViaProxy(router.port, 'http://loop.example.test/check');
    assert.equal(upstreamHttpLoop.statusCode, 508);
    const upstreamConnectLoop = await connectViaProxy(router.port, 'loop.example.test:443');
    assert.equal(upstreamConnectLoop.statusCode, 508);
    cfg = { proxyEnabled: false, proxyUrl: '' };

    const badRel = await httpViaProxy(router.port, '/random-relative-path');
    assert.equal(badRel.statusCode, 400);

    // Control endpoint requires valid bearer token
    const unauth = await httpViaProxy(router.port, '/__agy_router/health');
    assert.equal(unauth.statusCode, 403);
    const wrongAuth = await httpViaProxy(router.port, '/__agy_router/health', {
      headers: { authorization: 'Bearer wrong' }
    });
    assert.equal(wrongAuth.statusCode, 403);
    const okAuth = await httpViaProxy(router.port, '/__agy_router/health', {
      headers: { authorization: `Bearer ${router.token}` }
    });
    assert.equal(okAuth.statusCode, 200);
    const parsed = JSON.parse(okAuth.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, PROXY_ROUTER_ID);
    assert.equal(parsed.port, router.port);
  } finally {
    await router.close();
  }
});

test('local proxy router routes allowlisted HTTP and CONNECT via upstream HTTP/HTTPS/SOCKS5 and keeps non-matching & loopback DIRECT', async () => {
  // 1. Direct local echo HTTP server (used for direct loopback tests)
  const directHttp = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`DIRECT_HTTP:${req.url}`);
  });
  await new Promise(r => directHttp.listen(0, '127.0.0.1', r));
  const directHttpPort = directHttp.address().port;

  // 2. Direct TCP echo server (used for direct CONNECT tests)
  const directTcp = net.createServer(sock => {
    sock.once('data', chunk => {
      sock.end(`DIRECT_TCP:${chunk.toString('utf8')}`);
    });
  });
  await new Promise(r => directTcp.listen(0, '127.0.0.1', r));
  const directTcpPort = directTcp.address().port;

  // 3. Mock upstream HTTP proxy (handles both plain HTTP forwarding and CONNECT, verifies Basic Auth)
  const upstreamHttpSeen = [];
  const upstreamHttp = http.createServer((req, res) => {
    upstreamHttpSeen.push({ type: 'http', url: req.url, auth: req.headers['proxy-authorization'] || '' });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`UPSTREAM_HTTP:${req.url}`);
  });
  upstreamHttp.on('connect', (req, clientSock) => {
    upstreamHttpSeen.push({ type: 'connect', target: req.url, auth: req.headers['proxy-authorization'] || '' });
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    clientSock.once('data', chunk => {
      clientSock.end(`UPSTREAM_CONNECT:${req.url}:${chunk.toString('utf8')}`);
    });
  });
  await new Promise(r => upstreamHttp.listen(0, '127.0.0.1', r));
  const upstreamHttpPort = upstreamHttp.address().port;

  // 4. Mock upstream HTTPS proxy (TLS)
  const { cert, key } = createSelfSignedCert(['127.0.0.1', 'localhost']);
  const upstreamHttpsSeen = [];
  const upstreamHttps = https.createServer({ cert, key }, (req, res) => {
    upstreamHttpsSeen.push({ type: 'http', url: req.url });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`UPSTREAM_HTTPS_HTTP:${req.url}`);
  });
  upstreamHttps.on('connect', (req, clientSock) => {
    upstreamHttpsSeen.push({ type: 'connect', target: req.url });
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    clientSock.once('data', chunk => {
      clientSock.end(`UPSTREAM_HTTPS_CONNECT:${req.url}:${chunk.toString('utf8')}`);
    });
  });
  await new Promise(r => upstreamHttps.listen(0, '127.0.0.1', r));
  const upstreamHttpsPort = upstreamHttps.address().port;

  // 5. Mock upstream SOCKS5 proxy (handles auth + CONNECT + plain HTTP over tunnel)
  const upstreamSocksSeen = [];
  const upstreamSocks = net.createServer(sock => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    let targetLabel = '';
    sock.on('data', chunk => {
      if (stage === 'tunnel') {
        const text = chunk.toString('utf8');
        if (text.startsWith('GET ')) {
          const respBody = `SOCKS5_HTTP:${targetLabel}`;
          sock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(respBody)}\r\nConnection: close\r\n\r\n${respBody}`);
        } else {
          sock.end(`SOCKS5_TUNNEL:${targetLabel}:${text}`);
        }
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting' && buf.length >= 2) {
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        const methods = buf.subarray(2, 2 + nmethods);
        buf = buf.subarray(2 + nmethods);
        if (methods.includes(0x02)) {
          stage = 'auth';
          sock.write(Buffer.from([0x05, 0x02]));
        } else {
          stage = 'connect';
          sock.write(Buffer.from([0x05, 0x00]));
        }
      }
      if (stage === 'auth' && buf.length >= 2) {
        const ulen = buf[1];
        if (buf.length < 3 + ulen) return;
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString('utf8');
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buf = buf.subarray(3 + ulen + plen);
        upstreamSocksSeen.push({ auth: `${user}:${pass}` });
        stage = 'connect';
        sock.write(Buffer.from([0x01, 0x00]));
      }
      if (stage === 'connect' && buf.length >= 5) {
        const atyp = buf[3];
        if (atyp === 0x03) {
          const dlen = buf[4];
          if (buf.length < 7 + dlen) return;
          const host = buf.subarray(5, 5 + dlen).toString('ascii');
          const port = buf.readUInt16BE(5 + dlen);
          targetLabel = `${host}:${port}`;
          upstreamSocksSeen.push({ target: targetLabel });
          buf = buf.subarray(7 + dlen);
          stage = 'tunnel';
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
          if (buf.length) sock.emit('data', buf);
        }
      }
    });
  });
  await new Promise(r => upstreamSocks.listen(0, '127.0.0.1', r));
  const upstreamSocksPort = upstreamSocks.address().port;

  let currentConfig = {
    proxyEnabled: true,
    proxyUrl: `http://alice:secret@127.0.0.1:${upstreamHttpPort}`,
    proxyRuleMode: 'allowlist',
    proxyAllowlist: '.googleapis.com,api.example.test'
  };

  const router = await createProxyRouterServer({
    getConfig: () => currentConfig,
    tlsOptions: { ca: cert }
  });

  try {
    // A. Upstream HTTP proxy: allowlisted plain HTTP + CONNECT go via upstream with Basic auth
    const expectedAuth = `Basic ${Buffer.from('alice:secret', 'utf8').toString('base64')}`;
    const proxiedHttp = await httpViaProxy(router.port, 'http://api.example.test/v1/ping');
    assert.equal(proxiedHttp.statusCode, 200);
    assert.equal(proxiedHttp.body, 'UPSTREAM_HTTP:http://api.example.test/v1/ping');
    assert.equal(upstreamHttpSeen[0].auth, expectedAuth);

    const proxiedConnect = await connectViaProxy(router.port, 'daily-cloudcode-pa.googleapis.com:443', 'hello');
    assert.equal(proxiedConnect.statusCode, 200);
    assert.equal(proxiedConnect.body, 'UPSTREAM_CONNECT:daily-cloudcode-pa.googleapis.com:443:hello');
    assert.equal(upstreamHttpSeen[1].auth, expectedAuth);

    // B. Loopback ALWAYS goes direct (even when allowlist is '*')
    const prevUpstreamCount = upstreamHttpSeen.length;
    currentConfig = { ...currentConfig, proxyAllowlist: '*' };
    const loopbackHttp = await httpViaProxy(router.port, `http://127.0.0.1:${directHttpPort}/local`);
    assert.equal(loopbackHttp.statusCode, 200);
    assert.equal(loopbackHttp.body, 'DIRECT_HTTP:/local');

    const loopbackConnect = await connectViaProxy(router.port, `127.0.0.1:${directTcpPort}`, 'ping-local');
    assert.equal(loopbackConnect.statusCode, 200);
    assert.equal(loopbackConnect.body, 'DIRECT_TCP:ping-local');
    assert.equal(upstreamHttpSeen.length, prevUpstreamCount, 'loopback must NEVER hit upstream proxy');

    // C. Upstream HTTPS proxy
    currentConfig = {
      proxyEnabled: true,
      proxyUrl: `https://127.0.0.1:${upstreamHttpsPort}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: 'secure-target.test'
    };
    const httpsHttp = await httpViaProxy(router.port, 'http://secure-target.test/hello');
    assert.equal(httpsHttp.statusCode, 200);
    assert.equal(httpsHttp.body, 'UPSTREAM_HTTPS_HTTP:http://secure-target.test/hello');

    const httpsConnect = await connectViaProxy(router.port, 'secure-target.test:443', 'tls-data');
    assert.equal(httpsConnect.statusCode, 200);
    assert.equal(httpsConnect.body, 'UPSTREAM_HTTPS_CONNECT:secure-target.test:443:tls-data');
    assert.equal(upstreamHttpsSeen.length, 2);

    // D. Upstream SOCKS5 proxy (with auth) for both CONNECT and plain HTTP
    currentConfig = {
      proxyEnabled: true,
      proxyUrl: `socks5h://bob:pw@127.0.0.1:${upstreamSocksPort}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: 'socks-target.test'
    };
    const socksConnect = await connectViaProxy(router.port, 'socks-target.test:443', 'socks-payload');
    assert.equal(socksConnect.statusCode, 200);
    assert.equal(socksConnect.body, 'SOCKS5_TUNNEL:socks-target.test:443:socks-payload');

    const socksHttp = await httpViaProxy(router.port, 'http://socks-target.test:8080/items');
    assert.equal(socksHttp.statusCode, 200);
    assert.equal(socksHttp.body, 'SOCKS5_HTTP:socks-target.test:8080');
    assert.ok(upstreamSocksSeen.some(e => e.auth === 'bob:pw'));
    assert.ok(upstreamSocksSeen.some(e => e.target === 'socks-target.test:443'));
    assert.ok(upstreamSocksSeen.some(e => e.target === 'socks-target.test:8080'));
  } finally {
    await router.close();
    directHttp.closeAllConnections?.();
    upstreamHttp.closeAllConnections?.();
    upstreamHttps.closeAllConnections?.();
    await new Promise(r => directHttp.close(r));
    await new Promise(r => directTcp.close(r));
    await new Promise(r => upstreamHttp.close(r));
    await new Promise(r => upstreamHttps.close(r));
    await new Promise(r => upstreamSocks.close(r));
  }
});

test('local proxy router hot-reloads rules from settings.json on atomic write and /reload endpoint', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-router-reload-'));
  const settingsPath = join(dataDir, 'settings.json');
  const upstreamTargets = [];
  const upstream = http.createServer();
  upstream.on('connect', (req, sock) => {
    upstreamTargets.push(req.url);
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    sock.end('VIA_UPSTREAM');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  atomicWriteJson(settingsPath, {
    proxyEnabled: true,
    proxyUrl: `http://127.0.0.1:${upstreamPort}`,
    proxyRuleMode: 'allowlist',
    proxyAllowlist: 'alpha.test'
  });

  const router = await createProxyRouterServer({ settingsPath });
  try {
    const a1 = await connectViaProxy(router.port, 'alpha.test:443');
    assert.equal(a1.statusCode, 200);
    assert.equal(a1.body, 'VIA_UPSTREAM');
    assert.deepEqual(upstreamTargets, ['alpha.test:443']);

    // Update settings.json atomically to allowlist beta.test only, trigger /reload
    atomicWriteJson(settingsPath, {
      proxyEnabled: true,
      proxyUrl: `http://127.0.0.1:${upstreamPort}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: 'beta.test'
    });
    const reloadRes = await httpViaProxy(router.port, '/__agy_router/reload', {
      method: 'POST',
      headers: { authorization: `Bearer ${router.token}` }
    });
    assert.equal(reloadRes.statusCode, 200);
    assert.equal(JSON.parse(reloadRes.body).allowlist, 'beta.test');

    const b1 = await connectViaProxy(router.port, 'beta.test:443');
    assert.equal(b1.statusCode, 200);
    assert.equal(b1.body, 'VIA_UPSTREAM');
    assert.deepEqual(upstreamTargets, ['alpha.test:443', 'beta.test:443']);

    // Verify alpha.test is no longer sent to upstream (fails direct DNS -> 502, upstreamTargets unchanged)
    const a2 = await connectViaProxy(router.port, 'alpha.test:443');
    assert.equal(a2.statusCode, 502);
    assert.deepEqual(upstreamTargets, ['alpha.test:443', 'beta.test:443']);

    // Verify automatic mtime-based reload without calling /reload
    await new Promise(r => setTimeout(r, 200));
    atomicWriteJson(settingsPath, {
      proxyEnabled: true,
      proxyUrl: `http://127.0.0.1:${upstreamPort}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: 'gamma.test'
    });
    const g1 = await connectViaProxy(router.port, 'gamma.test:443');
    assert.equal(g1.statusCode, 200);
    assert.equal(g1.body, 'VIA_UPSTREAM');
    assert.deepEqual(upstreamTargets, ['alpha.test:443', 'beta.test:443', 'gamma.test:443']);
  } finally {
    await router.close();
    await new Promise(r => upstream.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('detached proxy router lifecycle: dryRun skips spawn, ensureProxyRouter / ensureProxyRouterSync reuse healthy PID, stale PID cleaned, and stopProxyRouter shuts down cleanly', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-router-daemon-'));
  try {
    atomicWriteJson(join(dataDir, 'settings.json'), {
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897',
      proxyRuleMode: 'allowlist',
      proxyAllowlist: '.googleapis.com'
    });

    // 1. dryRun does NOT spawn a daemon
    const dry = ensureProxyRouterSync({ dataDir, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.url, '');
    assert.equal(existsSync(proxyRouterStatePath(dataDir)), false);

    // 2. Write a stale state file with a dead PID; ensureProxyRouter replaces it cleanly
    writeFileSync(proxyRouterStatePath(dataDir), JSON.stringify({
      id: PROXY_ROUTER_ID,
      pid: 99999999,
      host: '127.0.0.1',
      port: 1,
      token: 'a'.repeat(48),
      settingsPath: join(dataDir, 'settings.json'),
      startedAt: Date.now() - 10000
    }));
    assert.equal(readProxyRouterState(dataDir), null);

    // 3. Start detached daemon via ensureProxyRouter
    const started = await ensureProxyRouter({ dataDir, timeoutMs: 5000 });
    assert.equal(started.ok, true, started.error || '');
    assert.equal(started.reused, false);
    assert.equal(started.host, '127.0.0.1');
    assert.ok(started.port > 0 && started.port < 65536);
    assert.equal(started.url, `http://127.0.0.1:${started.port}`);
    assert.equal(existsSync(proxyRouterStatePath(dataDir)), true);

    const state = readProxyRouterState(dataDir);
    assert.equal(state?.pid, started.pid);
    assert.equal(state?.port, started.port);

    // 4. Probe health
    const health = await probeProxyRouter(dataDir);
    assert.equal(health.ok, true);
    assert.equal(health.allowlist, '.googleapis.com');

    // 5. Second ensureProxyRouter & ensureProxyRouterSync reuse the same running PID
    const reusedAsync = await ensureProxyRouter({ dataDir, timeoutMs: 3000 });
    assert.equal(reusedAsync.ok, true);
    assert.equal(reusedAsync.reused, true);
    assert.equal(reusedAsync.pid, started.pid);
    assert.equal(reusedAsync.port, started.port);

    const reusedSync = ensureProxyRouterSync({ dataDir, timeoutMs: 3000 });
    assert.equal(reusedSync.ok, true);
    assert.equal(reusedSync.reused, true);
    assert.equal(reusedSync.pid, started.pid);
    assert.equal(reusedSync.port, started.port);

    // 6. Hot-reload via reloadProxyRouter after updating settings.json
    atomicWriteJson(join(dataDir, 'settings.json'), {
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897',
      proxyRuleMode: 'allowlist',
      proxyAllowlist: '.googleapis.com,.google.com'
    });
    const reloaded = await reloadProxyRouter(dataDir);
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.allowlist, '.googleapis.com,.google.com');

    // 7. Stop cleanly and verify state file removed
    const stopped = await stopProxyRouter(dataDir);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(existsSync(proxyRouterStatePath(dataDir)), false);
    assert.equal(readProxyRouterState(dataDir), null);
  } finally {
    await stopProxyRouter(dataDir).catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('local proxy router survives client ECONNRESET during pending/active CONNECT, HTTP forwarding, and malformed clientError bytes', async () => {
  const upstreamSockets = new Set();
  let pendingConnectClosed = false;
  let activeConnectClosed = false;
  let pendingUpstreamReady = null;
  const pendingReadyPromise = new Promise(resolvePromise => { pendingUpstreamReady = resolvePromise; });

  // Slow upstream HTTP/CONNECT proxy
  const upstream = http.createServer((req, res) => {
    if (req.url.includes('/slow')) {
      // Never respond immediately; client will reset
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200);
          res.end('late');
        }
      }, 5000);
      timer.unref?.();
      res.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('OK_AFTER_RESETS');
  });
  upstream.on('connect', (req, sock) => {
    upstreamSockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => upstreamSockets.delete(sock));
    if (req.url.startsWith('pending-reset.test:')) {
      // Stall CONNECT response while client resets socket
      sock.once('end', () => { pendingConnectClosed = true; sock.end(); });
      sock.once('close', () => { pendingConnectClosed = true; });
      sock.resume();
      pendingUpstreamReady?.();
      return;
    }
    if (req.url.startsWith('active-reset.test:')) {
      sock.once('end', () => { activeConnectClosed = true; sock.end(); });
      sock.once('close', () => { activeConnectClosed = true; });
      sock.resume();
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      return;
    }
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    sock.end('TUNNEL_OK');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const router = await createProxyRouterServer({
    getConfig: () => ({
      proxyEnabled: true,
      proxyUrl: `http://127.0.0.1:${upstreamPort}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: 'pending-reset.test,active-reset.test,healthy.test'
    })
  });

  try {
    // 1. ECONNRESET while CONNECT handshake to upstream is still pending
    const s1 = net.createConnection({ host: '127.0.0.1', port: router.port });
    s1.on('error', () => {});
    await new Promise(r => s1.once('connect', r));
    s1.write('CONNECT pending-reset.test:443 HTTP/1.1\r\nHost: pending-reset.test:443\r\n\r\n');
    await pendingReadyPromise;
    s1.resetAndDestroy();
    await new Promise(r => setTimeout(r, 80));
    assert.equal(pendingConnectClosed, true, 'router should abort pending upstream tunnel on client ECONNRESET');

    // 2. ECONNRESET during active established CONNECT tunnel
    const s2 = net.createConnection({ host: '127.0.0.1', port: router.port });
    s2.on('error', () => {});
    await new Promise(r => s2.once('connect', r));
    await new Promise(r => {
      s2.once('data', () => r());
      s2.write('CONNECT active-reset.test:443 HTTP/1.1\r\nHost: active-reset.test:443\r\n\r\n');
    });
    s2.resetAndDestroy();
    await new Promise(r => setTimeout(r, 80));
    assert.equal(activeConnectClosed, true, 'router should tear down active upstream tunnel on client ECONNRESET');

    // 3. ECONNRESET during plain HTTP forwarding
    const s3 = net.createConnection({ host: '127.0.0.1', port: router.port });
    s3.on('error', () => {});
    await new Promise(r => s3.once('connect', r));
    s3.write('GET http://healthy.test/slow HTTP/1.1\r\nHost: healthy.test\r\n\r\n');
    await new Promise(r => setTimeout(r, 40));
    s3.resetAndDestroy();
    await new Promise(r => setTimeout(r, 40));

    // 4. Malformed HTTP bytes triggering server 'clientError'
    const s4 = net.createConnection({ host: '127.0.0.1', port: router.port });
    s4.on('error', () => {});
    await new Promise(r => s4.once('connect', r));
    s4.write('NOT A VALID HTTP REQUEST \x00\xff\r\n\r\n');
    await new Promise(r => setTimeout(r, 40));
    s4.destroy();

    // 5. Router MUST remain completely healthy and serve subsequent HTTP & CONNECT requests
    const health = await probeProxyRouter({ port: router.port, token: router.token, pid: process.pid });
    assert.equal(health.ok, true);

    const httpOk = await httpViaProxy(router.port, 'http://healthy.test/ping');
    assert.equal(httpOk.statusCode, 200);
    assert.equal(httpOk.body, 'OK_AFTER_RESETS');

    const connectOk = await connectViaProxy(router.port, 'healthy.test:443');
    assert.equal(connectOk.statusCode, 200);
    assert.equal(connectOk.body, 'TUNNEL_OK');
  } finally {
    await router.close();
    for (const s of upstreamSockets) { try { s.destroy(); } catch {} }
    upstream.closeAllConnections?.();
    await new Promise(r => upstream.close(r));
  }
});

test('ensureProxyRouter supports preferredPort in-place same-port recovery and strictPort failure / non-strict fallback', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-router-preferred-port-'));
  const blocker = net.createServer();
  try {
    atomicWriteJson(join(dataDir, 'settings.json'), {
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897',
      proxyRuleMode: 'allowlist',
      proxyAllowlist: '.googleapis.com'
    });

    // 1. Start daemon on ephemeral port P, then stop it
    const first = await ensureProxyRouter({ dataDir, timeoutMs: 4000 });
    assert.equal(first.ok, true, first.error || '');
    const originalPort = first.port;
    const stopped = await stopProxyRouter(dataDir);
    assert.equal(stopped.ok, true);

    // 2. Recover in-place on the EXACT same port with preferredPort + strictPort: true
    const recovered = await ensureProxyRouter({
      dataDir,
      preferredPort: originalPort,
      strictPort: true,
      timeoutMs: 4000
    });
    assert.equal(recovered.ok, true, recovered.error || '');
    assert.equal(recovered.reused, false);
    assert.equal(recovered.port, originalPort);
    assert.equal(recovered.url, `http://127.0.0.1:${originalPort}`);

    // 3. Re-calling ensureProxyRouter with matching preferredPort reuses the running daemon
    const reused = await ensureProxyRouter({
      dataDir,
      preferredPort: originalPort,
      strictPort: true,
      timeoutMs: 3000
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.reused, true);
    assert.equal(reused.pid, recovered.pid);
    assert.equal(reused.port, originalPort);

    await stopProxyRouter(dataDir);

    // 4. When preferredPort is occupied: strictPort: true fails fast; strictPort: false falls back to ephemeral port
    await new Promise(r => blocker.listen(0, '127.0.0.1', r));
    const busyPort = blocker.address().port;

    const strictFail = await ensureProxyRouter({
      dataDir,
      preferredPort: busyPort,
      strictPort: true,
      timeoutMs: 3000
    });
    assert.equal(strictFail.ok, false);
    assert.equal(strictFail.error, 'preferred-port-unavailable');

    const nonStrictFallback = await ensureProxyRouter({
      dataDir,
      preferredPort: busyPort,
      strictPort: false,
      timeoutMs: 4000
    });
    assert.equal(nonStrictFallback.ok, true, nonStrictFallback.error || '');
    assert.notEqual(nonStrictFallback.port, busyPort);
    assert.ok(nonStrictFallback.port > 0);
  } finally {
    await stopProxyRouter(dataDir).catch(() => {});
    try { await new Promise(r => blocker.close(r)); } catch {}
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('local proxy router fails over multi-IP upstream VIPs for both CONNECT and plain HTTP GET and caches healthy VIP', async () => {
  clearProxyAddressHealth();
  let stalledHits = 0;
  let healthyHits = 0;

  // Bind stalled VIP on 127.0.0.1:P and healthy HTTP+CONNECT VIP on ::1:P
  let stalledServer = null;
  let healthyServer = null;
  let vipPort = 0;
  const stalledSockets = new Set();
  for (let attempt = 0; attempt < 5; attempt++) {
    const s4 = net.createServer(sock => {
      stalledHits++;
      stalledSockets.add(sock);
      sock.on('error', () => {});
      sock.once('close', () => stalledSockets.delete(sock));
      // Accept TCP and stall forever without responding
    });
    await new Promise((res, rej) => { s4.once('error', rej); s4.listen(0, '127.0.0.1', res); });
    const port = s4.address().port;
    const s6 = http.createServer((req, res) => {
      healthyHits++;
      res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
      res.end(`HEALTHY_VIP_HTTP:${req.url}`);
    });
    s6.on('connect', (req, sock) => {
      healthyHits++;
      sock.on('error', () => {});
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      sock.end(`HEALTHY_VIP_CONNECT:${req.url}`);
    });
    try {
      await new Promise((res, rej) => {
        s6.once('error', rej);
        s6.listen({ port, host: '::1', ipv6Only: true }, res);
      });
      stalledServer = s4;
      healthyServer = s6;
      vipPort = port;
      break;
    } catch {
      await new Promise(done => s4.close(() => done()));
    }
  }
  assert.ok(vipPort > 0, 'expected dual-stack test VIP port');

  const dualLookup = async () => [
    { address: '127.0.0.1', family: 4 },
    { address: '::1', family: 6 }
  ];

  const router = await createProxyRouterServer({
    getConfig: () => ({
      proxyEnabled: true,
      proxyUrl: `http://corp-vip.test:${vipPort}`,
      proxyRuleMode: 'allowlist',
      proxyAllowlist: '.googleapis.com,api.example.test'
    }),
    connectTimeoutMs: 3000,
    perAttemptTimeoutMs: 120,
    lookup: dualLookup
  });

  try {
    // 1. Plain HTTP GET hits stalled 127.0.0.1, times out fast, fails over to healthy ::1
    const httpRes1 = await httpViaProxy(router.port, 'http://api.example.test/v1/ok');
    assert.equal(httpRes1.statusCode, 200);
    assert.equal(httpRes1.body, 'HEALTHY_VIP_HTTP:http://api.example.test/v1/ok');
    assert.equal(stalledHits, 1);
    assert.equal(healthyHits, 1);

    // 2. Subsequent CONNECT uses cached healthy ::1 immediately with zero stalled hits!
    const connectRes1 = await connectViaProxy(router.port, 'oauth2.googleapis.com:443');
    assert.equal(connectRes1.statusCode, 200);
    assert.equal(connectRes1.body, 'HEALTHY_VIP_CONNECT:oauth2.googleapis.com:443');
    assert.equal(stalledHits, 1, 'cached healthy VIP should be used directly for CONNECT');
    assert.equal(healthyHits, 2);

    // 3. Subsequent HTTP GET also hits cached healthy ::1 directly!
    const httpRes2 = await httpViaProxy(router.port, 'http://api.example.test/v1/fast');
    assert.equal(httpRes2.statusCode, 200);
    assert.equal(httpRes2.body, 'HEALTHY_VIP_HTTP:http://api.example.test/v1/fast');
    assert.equal(stalledHits, 1);
    assert.equal(healthyHits, 3);
  } finally {
    clearProxyAddressHealth();
    await router.close();
    for (const s of stalledSockets) { try { s.destroy(); } catch {} }
    healthyServer?.closeAllConnections?.();
    await new Promise(r => stalledServer.close(r));
    await new Promise(r => healthyServer.close(r));
  }
});
