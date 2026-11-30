import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkForUpdates, compareVersions, createUpdateCheckStore, extractChangelogSection, extractReleaseNotesForLanguage, githubRepository, isSameMajorVersion } from '../lib/updates.mjs';

test('release comparison uses version numbers and stable/prerelease ordering',()=>{
  assert.equal(compareVersions('v2.11.0','2.9.9'),1);assert.equal(compareVersions('2.11.0','2.11.0'),0);
  assert.equal(compareVersions('2.10.0','2.11.0'),-1);assert.equal(compareVersions('2.11.0','2.11.0-rc.1'),1);
  assert.equal(compareVersions('2.11.0-rc.10','2.11.0-rc.2'),1);assert.equal(compareVersions('garbage','2.11.0'),null);
});

test('unconfigured or invalid repositories make no network request',async()=>{
  const fetcher=()=>{throw Error('Unexpected request');};
  assert.equal((await checkForUpdates({currentVersion:'2.11.0',project:{githubUrl:''},fetcher})).status,'unconfigured');
  for(const githubUrl of ['https://example.com/owner/repo','http://github.com/owner/repo','https://token@github.com/owner/repo']){
    assert.equal((await checkForUpdates({currentVersion:'2.11.0',project:{githubUrl},fetcher})).status,'invalid-config');
  }
  assert.deepEqual(githubRepository('https://github.com/owner/repo.git'),{owner:'owner',repo:'repo'});
});

test('update check queries only published releases and reports unavailable versions and failures honestly',async()=>{
  const options={currentVersion:'2.11.0',project:{githubUrl:'https://github.com/owner/repo'}};
  const fetcher=async(url,config)=>{assert.equal(url,'https://api.github.com/repos/owner/repo/releases/latest');assert.ok(config.signal);return new Response(JSON.stringify({tag_name:'v2.12.0',body:'Release notes',html_url:'https://untrusted.example/download'}));};
  const result=await checkForUpdates({...options,fetcher});assert.equal(result.status,'available');assert.equal(result.version,'2.12.0');assert.equal(result.notes,'Release notes');assert.equal(result.releaseUrl,'https://github.com/owner/repo/releases/tag/v2.12.0');
  for(const [code,status] of [[404,'no-release'],[429,'rate-limited'],[403,'rate-limited']])assert.equal((await checkForUpdates({...options,fetcher:async()=>new Response('',{status:code})})).status,status);
  assert.equal((await checkForUpdates({...options,fetcher:async()=>new Response(JSON.stringify({tag_name:'v2.11.0'}))})).status,'current');
  assert.equal((await checkForUpdates({...options,fetcher:async()=>new Response(JSON.stringify({tag_name:'v2.12.0',prerelease:true}))})).status,'unsupported-release');
  await assert.rejects(()=>checkForUpdates({...options,fetcher:async()=>{throw Error('offline');}}),/offline/);
  await assert.rejects(()=>checkForUpdates({...options,fetcher:async()=>new Response('{bad json')}));
});

test('createUpdateCheckStore throttles checks by TTL, triggers immediately on Antigravity client version upgrade, and persists dismissed versions (Issue #45)', async () => {
  assert.equal(isSameMajorVersion('2.16.2', '2.17.0'), true);
  assert.equal(isSameMajorVersion('2.16.2', '3.0.0'), false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-update-store-'));
  try {
    let clock = 1_795_000_000_000;
    let fetches = 0;
    let remoteVersion = '2.17.0';
    const store = createUpdateCheckStore(dir, {
      now: () => clock,
      ttlMs: 12 * 3600_000,
      check: async ({ currentVersion }) => {
        fetches++;
        return {
          status: compareVersions(remoteVersion, currentVersion) > 0 ? 'available' : 'current',
          currentVersion,
          version: remoteVersion,
          releaseUrl: `https://github.com/WhiteBr1ck/agy-powertools/releases/tag/v${remoteVersion}`,
          notes: '## 中文说明\n- 新增自动检查更新',
          canInstall: true
        };
      }
    });

    // 1. Cold check hits network once and persists latest
    const first = await store.autoCheck({ currentVersion: '2.16.2', clientVersion: '2.35.1', autoEnabled: true });
    assert.equal(fetches, 1);
    assert.equal(first.status, 'available');
    assert.equal(first.version, '2.17.0');
    assert.equal(first.cached, false);

    // 2. Within 12h TTL and same client version -> serves cached state without network call
    clock += 3 * 3600_000;
    const second = await store.autoCheck({ currentVersion: '2.16.2', clientVersion: '2.35.1', autoEnabled: true });
    assert.equal(fetches, 1);
    assert.equal(second.cached, true);
    assert.equal(second.version, '2.17.0');

    // 3. Antigravity client upgrades (2.35.1 -> 2.36.0) -> bypasses 12h TTL immediately
    clock += 60_000;
    remoteVersion = '2.17.1';
    const upgraded = await store.autoCheck({ currentVersion: '2.16.2', clientVersion: '2.36.0', autoEnabled: true });
    assert.equal(fetches, 2);
    assert.equal(upgraded.clientUpgraded, true);
    assert.equal(upgraded.version, '2.17.1');

    // 4. Dismiss persists across reloads and clears automatically once plugin catches up
    const dismissed = store.dismiss('2.17.1', '2.16.2');
    assert.equal(dismissed.dismissedVersion, '2.17.1');
    const reloaded = createUpdateCheckStore(dir, { now: () => clock });
    assert.equal(reloaded.snapshot('2.16.2').dismissedVersion, '2.17.1');
    const caughtUp = reloaded.snapshot('2.17.1');
    assert.equal(caughtUp.status, 'current');
    assert.equal(caughtUp.dismissedVersion, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkForUpdates falls back to GitHub web redirect and .sha256 verification on 403/429 without auth', async () => {
  const options = { currentVersion: '2.16.3', project: { githubUrl: 'https://github.com/owner/repo' } };
  const digest = 'b'.repeat(64);
  const pkg = 'agy-powertools-v2.17.1.bundle.gz';
  const calls = [];
  const timeouts = [];
  const res = await checkForUpdates({
    ...options,
    fetcher: async (url, init = {}) => {
      assert.equal(init.headers?.Authorization, undefined);
      calls.push(url);
      timeouts.push(init.timeoutMs);
      if (url.startsWith('https://api.github.com/')) return new Response('', { status: 403 });
      if (url === 'https://github.com/owner/repo/releases/latest') {
        assert.equal(init.method, 'HEAD');
        assert.equal(init.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location: 'https://github.com/owner/repo/releases/tag/v2.17.1' } });
      }
      if (url === `https://github.com/owner/repo/releases/download/v2.17.1/${pkg}.sha256`) {
        return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/checksum' } });
      }
      if (url === 'https://release-assets.githubusercontent.com/checksum') return new Response(`${digest}  ${pkg}\n`, { status: 200 });
      if (url === `https://github.com/owner/repo/releases/download/v2.17.1/${pkg}`) {
        assert.equal(init.method, 'HEAD');
        return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/bundle' } });
      }
      throw new Error('Unexpected URL: ' + url);
    }
  });
  assert.equal(res.status, 'available');
  assert.equal(res.version, '2.17.1');
  assert.equal(res.canInstall, true);
  assert.equal(res.asset?.sha256, digest);
  assert.equal(calls.length, 5);
  assert.equal(timeouts[0], 11000);
  assert.ok(timeouts[1] > 11000 && timeouts[1] <= 18000);

  // Already current skips asset probes; /releases redirect reports no-release
  const curCalls = [];
  const cur = await checkForUpdates({
    ...options,
    currentVersion: '2.17.1',
    fetcher: async url => {
      curCalls.push(url);
      return url.startsWith('https://api.github.com/')
        ? new Response('', { status: 429 })
        : new Response(null, { status: 302, headers: { location: '/owner/repo/releases/tag/v2.17.1' } });
    }
  });
  assert.equal(cur.status, 'current');
  assert.equal(curCalls.length, 2);

  const noRel = await checkForUpdates({
    ...options,
    fetcher: async url => url.startsWith('https://api.github.com/')
      ? new Response('', { status: 403 })
      : new Response(null, { status: 302, headers: { location: 'https://github.com/owner/repo/releases' } })
  });
  assert.equal(noRel.status, 'no-release');
});

test('web fallback enforces origin, tag, checksum, and transient-error guards', async () => {
  const options = { currentVersion: '2.16.3', project: { githubUrl: 'https://github.com/owner/repo' } };
  const digest = 'c'.repeat(64);
  const pkg = 'agy-powertools-v2.17.1.bundle.gz';

  for (const badLoc of ['https://evil.example/owner/repo/releases/tag/v2.17.1', 'https://github.com/other/repo/releases/tag/v2.17.1', 'https://github.com/owner/repo/releases/tag/v2.17.1?q=1']) {
    const res = await checkForUpdates({
      ...options,
      fetcher: async url => url.startsWith('https://api.github.com/')
        ? new Response('', { status: 403 })
        : new Response(null, { status: 302, headers: { location: badLoc } })
    });
    assert.equal(res.status, 'rate-limited');
  }

  const pre = await checkForUpdates({
    ...options,
    fetcher: async url => url.startsWith('https://api.github.com/')
      ? new Response('', { status: 403 })
      : new Response(null, { status: 302, headers: { location: 'https://github.com/owner/repo/releases/tag/v2.18.0-rc.1' } })
  });
  assert.equal(pre.status, 'unsupported-release');

  const withTag = fn => checkForUpdates({
    ...options,
    fetcher: async (url, init) => {
      if (url.startsWith('https://api.github.com/')) return new Response('', { status: 403 });
      if (url.endsWith('/releases/latest')) return new Response(null, { status: 302, headers: { location: 'https://github.com/owner/repo/releases/tag/v2.17.1' } });
      return fn(url, init);
    }
  });

  // Invalid checksum / oversized checksum / untrusted redirect -> available with canInstall=false
  const badSha = await withTag(() => new Response(`${digest}  wrong.bundle.gz\n`, { status: 200 }));
  assert.equal(badSha.status, 'available');
  assert.equal(badSha.canInstall, false);

  const badShaHop = await withTag(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/pkg.sha256' } }));
  assert.equal(badShaHop.status, 'available');
  assert.equal(badShaHop.canInstall, false);

  const oversizedHeader = await withTag(() => new Response(`${digest}  ${pkg}\n`, { status: 200, headers: { 'content-length': '8192' } }));
  assert.equal(oversizedHeader.status, 'available');
  assert.equal(oversizedHeader.canInstall, false);

  const oversizedStream = await withTag(() => new Response('x'.repeat(5000), { status: 200 }));
  assert.equal(oversizedStream.status, 'available');
  assert.equal(oversizedStream.canInstall, false);

  const badHop = await withTag(url => url.endsWith('.sha256')
    ? new Response(`${digest}  ${pkg}\n`, { status: 200 })
    : new Response(null, { status: 302, headers: { location: 'https://evil.example/pkg.gz' } }));
  assert.equal(badHop.status, 'available');
  assert.equal(badHop.canInstall, false);

  // Same-origin github.com asset redirect must be followed rather than blindly accepted
  const githubHop404 = await withTag(url => {
    if (url.endsWith('.sha256')) return new Response(`${digest}  ${pkg}\n`, { status: 200 });
    if (url === `https://github.com/owner/repo/releases/download/v2.17.1/${pkg}`) {
      return new Response(null, { status: 301, headers: { location: `https://github.com/Owner/Repo/releases/download/v2.17.1/${pkg}` } });
    }
    if (url === `https://github.com/Owner/Repo/releases/download/v2.17.1/${pkg}`) {
      return new Response('', { status: 404 });
    }
    throw new Error('Unexpected URL: ' + url);
  });
  assert.equal(githubHop404.status, 'available');
  assert.equal(githubHop404.canInstall, false);

  const githubHopOk = await withTag(url => {
    if (url.endsWith('.sha256')) return new Response(`${digest}  ${pkg}\n`, { status: 200 });
    if (url === `https://github.com/owner/repo/releases/download/v2.17.1/${pkg}`) {
      return new Response(null, { status: 301, headers: { location: `https://github.com/Owner/Repo/releases/download/v2.17.1/${pkg}` } });
    }
    if (url === `https://github.com/Owner/Repo/releases/download/v2.17.1/${pkg}`) {
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/bundle' } });
    }
    throw new Error('Unexpected URL: ' + url);
  });
  assert.equal(githubHopOk.status, 'available');
  assert.equal(githubHopOk.canInstall, true);

  // Transient 503 during checksum fetch or bundle HEAD probe -> rate-limited (does not falsely downgrade canInstall)
  const transientSha = await withTag(() => new Response('', { status: 503 }));
  assert.equal(transientSha.status, 'rate-limited');

  const transientAsset = await withTag(url => url.endsWith('.sha256')
    ? new Response(`${digest}  ${pkg}\n`, { status: 200 })
    : new Response('', { status: 503 }));
  assert.equal(transientAsset.status, 'rate-limited');
});

test('createUpdateCheckStore preserves cached release notes when web fallback returns empty notes for the same version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-update-notes-preserve-'));
  try {
    let clock = 1_796_000_000_000;
    const store = createUpdateCheckStore(dir, {
      now: () => clock,
      check: async ({ currentVersion }) => ({
        status: 'available',
        currentVersion,
        version: '2.17.2',
        releaseUrl: 'https://github.com/owner/repo/releases/tag/v2.17.2',
        notes: '',
        canInstall: true
      })
    });

    // Seed with full API notes
    const seeded = store.recordResult({
      status: 'available',
      version: '2.17.2',
      releaseUrl: 'https://github.com/owner/repo/releases/tag/v2.17.2',
      notes: '## Highlights\n- Fix rate limit fallback',
      canInstall: true
    }, { currentVersion: '2.17.1' });
    assert.equal(seeded.notes, '## Highlights\n- Fix rate limit fallback');

    // Web fallback result with empty notes for SAME version preserves cached notes via recordResult
    const afterRecord = store.recordResult({
      status: 'available',
      version: '2.17.2',
      releaseUrl: 'https://github.com/owner/repo/releases/tag/v2.17.2',
      notes: '',
      canInstall: true
    }, { currentVersion: '2.17.1' });
    assert.equal(afterRecord.notes, '## Highlights\n- Fix rate limit fallback');

    // Also preserved via forced autoCheck returning web fallback with empty notes for SAME version
    clock += 1000;
    const afterAuto = await store.autoCheck({ currentVersion: '2.17.1', force: true });
    assert.equal(afterAuto.notes, '## Highlights\n- Fix rate limit fallback');

    // Newer version with empty notes does NOT inherit stale notes from older version
    const newerEmpty = store.recordResult({
      status: 'available',
      version: '2.17.3',
      releaseUrl: 'https://github.com/owner/repo/releases/tag/v2.17.3',
      notes: '',
      canInstall: true
    }, { currentVersion: '2.17.1' });
    assert.equal(newerEmpty.version, '2.17.3');
    assert.equal(newerEmpty.notes, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractReleaseNotesForLanguage filters bilingual release bodies and preserves single-language notes', () => {
  const bilingual = [
    '## 中文更新说明',
    '- **新增功能**：支持子智能体',
    '',
    '---',
    '',
    '## English Release Notes',
    '- **Subagents**: Delegates tasks cleanly'
  ].join('\n');

  const zhCn = extractReleaseNotesForLanguage(bilingual, 'zh-CN');
  assert.match(zhCn, /^## 中文更新说明/);
  assert.doesNotMatch(zhCn, /English Release Notes/);

  const zhTw = extractReleaseNotesForLanguage(bilingual, 'zh-TW');
  assert.match(zhTw, /說明/);
  assert.doesNotMatch(zhTw, /English Release Notes/);

  for (const lang of ['en', 'vi', 'fr']) {
    const en = extractReleaseNotesForLanguage(bilingual, lang);
    assert.match(en, /^## English Release Notes/);
    assert.doesNotMatch(en, /中文更新说明/);
  }

  const single = '## 中文说明\n- 新增功能';
  assert.equal(extractReleaseNotesForLanguage(single, 'en'), single);
});

test('extractChangelogSection extracts exact version section from docs/README_VI.md without bleeding into older releases', () => {
  const guideVi = readFileSync(new URL('../docs/README_VI.md', import.meta.url), 'utf8');
  const section = extractChangelogSection(guideVi, '2.18.0');
  assert.match(section, /Tác nhân phụ \(Powertools\)/);
  assert.doesNotMatch(section, /###\s*v?2\.17\./);
  assert.equal(extractChangelogSection(guideVi, '2.99.99'), '');
  assert.equal(extractChangelogSection('### v2.18.01\n- Other', '2.18.0'), '');
});

test('checkForUpdates and createUpdateCheckStore fetch, cache, and fail-open localized release notes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-update-localize-'));
  try {
    const releasePayload = {
      tag_name: 'v2.18.0',
      body: '## 中文更新说明\n- 新增子智能体\n\n---\n\n## English Release Notes\n- Added Subagents',
      assets: []
    };
    const guidePayload = '## Lịch sử phiên bản\n\n### v2.18.0\n- **Tác nhân phụ**: Hỗ trợ đầy đủ Tiếng Việt.\n\n### v2.17.3\n- Bản cũ';

    let guideHits = 0;
    const okResult = await checkForUpdates({
      currentVersion: '2.17.3',
      language: 'vi',
      project: { githubUrl: 'https://github.com/WhiteBr1ck/agy-powertools' },
      fetcher: async url => {
        if (url === 'https://api.github.com/repos/WhiteBr1ck/agy-powertools/releases/latest') {
          return new Response(JSON.stringify(releasePayload), { status: 200 });
        }
        if (url === 'https://raw.githubusercontent.com/WhiteBr1ck/agy-powertools/v2.18.0/docs/README_VI.md') {
          guideHits++;
          return new Response(guidePayload, { status: 200 });
        }
        throw new Error('Unexpected URL: ' + url);
      }
    });
    assert.equal(guideHits, 1);
    assert.equal(okResult.status, 'available');
    assert.match(okResult.localizedNotes?.vi || '', /Tác nhân phụ/);

    // 404 from raw.githubusercontent.com must fail-open and still return available update
    const failOpen = await checkForUpdates({
      currentVersion: '2.17.3',
      language: 'vi',
      project: { githubUrl: 'https://github.com/WhiteBr1ck/agy-powertools' },
      fetcher: async url => {
        if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify(releasePayload), { status: 200 });
        return new Response('Not found', { status: 404 });
      }
    });
    assert.equal(failOpen.status, 'available');
    assert.equal(failOpen.localizedNotes, undefined);

    // Store caches localizedNotes and serves cached entry without extra network fetches
    let storeFetches = 0;
    const store = createUpdateCheckStore(dir);
    store.recordResult({
      status: 'available',
      version: '2.18.0',
      releaseUrl: 'https://github.com/WhiteBr1ck/agy-powertools/releases/tag/v2.18.0',
      notes: releasePayload.body,
      canInstall: true
    }, { currentVersion: '2.17.3' });

    const fetched = await store.localizeNotes({
      version: '2.18.0',
      language: 'vi',
      project: { githubUrl: 'https://github.com/WhiteBr1ck/agy-powertools' },
      fetcher: async () => {
        storeFetches++;
        return new Response(guidePayload, { status: 200 });
      }
    });
    assert.equal(storeFetches, 1);
    assert.match(fetched.notes, /Tác nhân phụ/);

    const cached = await store.localizeNotes({
      version: '2.18.0',
      language: 'vi',
      project: { githubUrl: 'https://github.com/WhiteBr1ck/agy-powertools' },
      fetcher: async () => { throw new Error('Should use cached localizedNotes'); }
    });
    assert.equal(cached.notes, fetched.notes);
    assert.match(store.snapshot('2.17.3').localizedNotes?.vi || '', /Tác nhân phụ/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
