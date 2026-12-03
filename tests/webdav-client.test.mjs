import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildBackupFileName,
  createWebdavClient,
  formatWebdavError,
  isBackupFileName,
  isEncryptedBackupFileName,
  normalizeRemoteDir,
  normalizeWebdavBaseUrl,
  parseBackupFileTimestamp,
  parseChildCollectionNames,
  parseWebdavPropfindXml
} from '../lib/webdav-client.mjs';

test('URL, remoteDir and backup filename validation enforce strict security boundaries', () => {
  const httpsRes = normalizeWebdavBaseUrl('https://dav.jianguoyun.com/dav///');
  assert.equal(httpsRes.baseUrl, 'https://dav.jianguoyun.com/dav');
  assert.equal(httpsRes.origin, 'https://dav.jianguoyun.com');
  assert.equal(httpsRes.isPlainHttp, false);

  const lanRes = normalizeWebdavBaseUrl('http://192.168.1.20:5005/webdav/');
  assert.equal(lanRes.baseUrl, 'http://192.168.1.20:5005/webdav');
  assert.equal(lanRes.isPlainHttp, true);

  assert.throws(() => normalizeWebdavBaseUrl(''), /不能为空/);
  assert.throws(() => normalizeWebdavBaseUrl('ftp://nas.local/dav'), /https:\/\/ 或 http:\/\//);
  assert.throws(() => normalizeWebdavBaseUrl('https://user:pass@dav.example.com/dav'), /嵌入用户名或密码/);
  assert.throws(() => normalizeWebdavBaseUrl('https://dav.example.com/dav?token=1'), /查询参数/);
  assert.throws(() => normalizeWebdavBaseUrl('https://dav.example.com/dav#frag'), /查询参数/);

  assert.equal(normalizeRemoteDir('/AgyPowertoolsBackups/'), 'AgyPowertoolsBackups');
  assert.equal(normalizeRemoteDir('我的坚果云/AgyPowertoolsBackups'), '我的坚果云/AgyPowertoolsBackups');
  assert.equal(normalizeRemoteDir('/'), '');
  assert.throws(() => normalizeRemoteDir('../etc'), /"\.\."/);
  assert.throws(() => normalizeRemoteDir('a\\b'), /反斜杠/);
  assert.throws(() => normalizeRemoteDir('a//b'), /空路径段/);
  assert.throws(() => normalizeRemoteDir('%2e%2e/secret'), /非法编码/);

  const plainName = buildBackupFileName(false, new Date(2026, 11, 3, 10, 30, 45));
  const encName = buildBackupFileName(true, new Date(2026, 11, 3, 10, 30, 45));
  assert.equal(plainName, 'agy-powertools-backup-2026-12-03_10-30-45.json.gz');
  assert.equal(encName, 'agy-powertools-backup-2026-12-03_10-30-45.enc.json.gz');
  assert.equal(isBackupFileName(plainName), true);
  assert.equal(isBackupFileName(encName), true);
  assert.equal(isEncryptedBackupFileName(plainName), false);
  assert.equal(isEncryptedBackupFileName(encName), true);
  assert.equal(isBackupFileName('../agy-powertools-backup-2026-12-03_10-30-45.json.gz'), false);
  assert.equal(isBackupFileName('random-file.txt'), false);
  assert.ok(Number.isFinite(parseBackupFileTimestamp(plainName)));
});

test('pure native XML parser handles namespaces, collections, and Nutstore priority ordering', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
  <!-- test multistatus -->
  <D:multistatus xmlns:D="DAV:">
    <D:response>
      <D:href>/dav/AgyPowertoolsBackups/</D:href>
      <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
    </D:response>
    <D:response>
      <D:href>/dav/AgyPowertoolsBackups/agy-powertools-backup-2026-12-01_08-00-00.json.gz</D:href>
      <D:propstat>
        <D:prop>
          <D:resourcetype/>
          <D:getcontentlength>1024</D:getcontentlength>
          <D:getlastmodified>Tue, 01 Dec 2026 08:00:00 GMT</D:getlastmodified>
          <D:getetag>"etag-1"</D:getetag>
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
    </D:response>
    <D:response>
      <D:href>/dav/AgyPowertoolsBackups/agy-powertools-backup-2026-12-03_09-15-00.enc.json.gz</D:href>
      <D:propstat>
        <D:prop>
          <D:getcontentlength>2048</D:getcontentlength>
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
      <D:propstat>
        <D:prop><D:getetag/></D:prop>
        <D:status>HTTP/1.1 404 Not Found</D:status>
      </D:propstat>
    </D:response>
    <D:response>
      <D:href>/dav/AgyPowertoolsBackups/unrelated-notes.txt</D:href>
      <D:propstat><D:prop><D:getcontentlength>50</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
    </D:response>
  </D:multistatus>`;

  const items = parseWebdavPropfindXml(xml, 'https://dav.example.com/dav/AgyPowertoolsBackups');
  assert.equal(items.length, 2);
  assert.equal(items[0].fileName, 'agy-powertools-backup-2026-12-03_09-15-00.enc.json.gz');
  assert.equal(items[0].encrypted, true);
  assert.equal(items[0].size, 2048);
  assert.equal(items[1].fileName, 'agy-powertools-backup-2026-12-01_08-00-00.json.gz');
  assert.equal(items[1].encrypted, false);
  assert.equal(items[1].etag, 'etag-1');

  const rootXml = `<multistatus xmlns="DAV:">
    <response><href>/dav/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
    <response><href>/dav/OtherFolder/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
    <response><href>/dav/${encodeURIComponent('我的坚果云')}/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
  </multistatus>`;
  const collections = parseChildCollectionNames(rootXml, 'https://dav.jianguoyun.com/dav/');
  assert.deepEqual(collections, ['我的坚果云', 'OtherFolder']);
});

test('WebDAV client executes full lifecycle, Nutstore 405 fallback, retention cleanup, and blocks cross-origin redirects', async () => {
  const dirs = new Set(['/dav', '/dav/我的坚果云']);
  const files = new Map();
  let nutstoreMode = false;
  let forceCrossOriginRedirect = false;

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Basic ${Buffer.from('alice:secret-app-pwd').toString('base64')}`) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    if (forceCrossOriginRedirect) {
      res.writeHead(302, { Location: 'https://evil.other-origin.example/steal' });
      res.end();
      return;
    }

    const rawPath = decodeURIComponent(req.url.split('?')[0]);
    const cleanPath = rawPath.replace(/\/+$/, '') || '/';

    if (req.method === 'PROPFIND') {
      const depth = req.headers.depth || '0';
      if (!dirs.has(cleanPath)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const entries = [];
      entries.push(`<d:response><d:href>${encodeURI(cleanPath)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
      if (depth === '1') {
        const prefix = `${cleanPath}/`;
        for (const d of dirs) {
          if (d !== cleanPath && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
            entries.push(`<d:response><d:href>${encodeURI(d)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
          }
        }
        for (const [fp, buf] of files.entries()) {
          if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/')) {
            entries.push(`<d:response><d:href>${encodeURI(fp)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${buf.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
          }
        }
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`);
      return;
    }

    if (req.method === 'MKCOL') {
      if (nutstoreMode && cleanPath === '/dav/AgyPowertoolsBackups') {
        res.writeHead(405);
        res.end('ancestors-not-found');
        return;
      }
      dirs.add(cleanPath);
      res.writeHead(201);
      res.end();
      return;
    }

    if (req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      files.set(cleanPath, Buffer.concat(chunks));
      res.writeHead(201);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      const buf = files.get(cleanPath);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(buf);
      return;
    }

    if (req.method === 'DELETE') {
      files.delete(cleanPath);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/dav`;
  const client = createWebdavClient({ fetcher: fetch });

  try {
    // 1. Nutstore root 405 fallback into 我的坚果云/AgyPowertoolsBackups
    nutstoreMode = true;
    const cfg = { url: baseUrl, username: 'alice', password: 'secret-app-pwd', remoteDir: 'AgyPowertoolsBackups', retentionDays: 7 };
    const testRes = await client.testConnection(cfg);
    assert.equal(testRes.ok, true);
    assert.equal(testRes.remoteDir, '我的坚果云/AgyPowertoolsBackups');

    // 2. Upload old + new backups and verify retention cleanup removes expired one
    const effectiveCfg = { ...cfg, remoteDir: testRes.remoteDir };
    const oldMs = Date.UTC(2026, 0, 1, 10, 0, 0);
    const newMs = Date.UTC(2026, 1, 1, 10, 0, 0);
    const oldUp = await client.uploadBackup(effectiveCfg, Buffer.from('old-data'), { encrypted: false, nowMs: oldMs });
    const newUp = await client.uploadBackup(effectiveCfg, Buffer.from('new-data'), { encrypted: false, nowMs: newMs });
    assert.deepEqual(newUp.deletedExpiredFiles, [oldUp.fileName]);

    // 3. List & download
    const listed = await client.listBackups(effectiveCfg);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].fileName, newUp.fileName);
    const downloaded = await client.downloadBackup(effectiveCfg, newUp.fileName);
    assert.equal(downloaded.toString('utf8'), 'new-data');

    // 4. Delete
    await client.deleteBackup(effectiveCfg, newUp.fileName);
    assert.equal((await client.listBackups(effectiveCfg)).length, 0);

    // 5. Wrong password produces friendly 401 message without leaking secret
    await assert.rejects(
      () => client.testConnection({ ...cfg, password: 'bad-secret-password' }),
      err => err.message.includes('401') && !err.message.includes('bad-secret-password')
    );

    // 6. Cross-origin redirect must be blocked
    forceCrossOriginRedirect = true;
    await assert.rejects(
      () => client.testConnection(cfg),
      err => /跨源|重定向/.test(err.message)
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  // Error formatting redacts secrets
  assert.equal(formatWebdavError(new Error('failed with my-top-secret'), 'my-top-secret').includes('my-top-secret'), false);
});

test('createWebdavClient retries once on transient ECONNRESET socket drops', async () => {
  let attempts = 0;
  const client = createWebdavClient({
    fetcher: async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('fetch failed');
        err.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        throw err;
      }
      return {
        status: 207,
        statusText: 'Multi-Status',
        headers: new Headers(),
        arrayBuffer: async () => new TextEncoder().encode('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>').buffer
      };
    }
  });
  const res = await client.testConnection({ url: 'https://dav.example.com/dav', username: 'u', password: 'p', remoteDir: 'Backups' });
  assert.equal(res.ok, true);
  assert.equal(attempts, 2);
});
