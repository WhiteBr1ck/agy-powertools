import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createExternalQuotasStore,
  parseColabUsageOutput,
  parseGflowCreditsOutput,
  resolveCliBinary
} from '../lib/external-quotas.mjs';
import { getLocalePack } from '../lib/locales/index.mjs';

test('parseGflowCreditsOutput parses single and multi-profile JSON cleanly', () => {
  const stdout = JSON.stringify({
    status: 'ok',
    profiles: [
      {
        status: 'ok',
        profile: 'default',
        is_default: true,
        email: 'user@example.com',
        authenticated: true,
        credits: 10026,
        subscription_credits: null,
        user_paygate_tier: null
      }
    ],
    total_credits: 10026,
    count: 1
  });
  const res = parseGflowCreditsOutput({ stdout, stderr: '', exitCode: 0 });
  assert.equal(res.status, 'ok');
  assert.equal(res.totalCredits, 10026);
  assert.equal(res.profiles.length, 1);
  assert.equal(res.profiles[0].email, 'user@example.com');
  assert.equal(res.profiles[0].isDefault, true);
});

test('parseGflowCreditsOutput handles empty profiles, unauthenticated, and timeout states', () => {
  const empty = parseGflowCreditsOutput({
    stdout: JSON.stringify({ status: 'ok', profiles: [], total_credits: 0, count: 0 }),
    exitCode: 0
  });
  assert.equal(empty.status, 'unauthenticated');
  assert.equal(empty.hint, 'gflow auth login');

  const timedOut = parseGflowCreditsOutput({ stdout: '', stderr: '', exitCode: -1, timedOut: true });
  assert.equal(timedOut.status, 'error');
  assert.match(timedOut.error, /timed out/i);
});

test('parseColabUsageOutput parses live compute units and unauthenticated EOF cleanly', () => {
  const ok = parseColabUsageOutput({
    stdout: 'Current balance: 1998.66 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n',
    stderr: '',
    exitCode: 0
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.balance, 1998.66);
  assert.equal(ok.usageRateHourly, 0);
  assert.equal(ok.activeAssignments, 0);

  const unauth = parseColabUsageOutput({
    stdout: '',
    stderr: 'To authorize colab-cli, visit this URL in any browser:\nEnter the authorization code: [colab] Warning: failed to fetch compute-unit info: EOF when reading a line',
    exitCode: 1
  });
  assert.equal(unauth.status, 'unauthenticated');
  assert.equal(unauth.hint, 'colab usage');
});

test('resolveCliBinary falls back to ~/.local/bin when PATH is minimal', () => {
  const found = resolveCliBinary('gflow', {
    env: { PATH: '/usr/bin:/bin' },
    platform: 'darwin',
    home: '/Users/example',
    isExecutable: p => p === '/Users/example/.local/bin/gflow'
  });
  assert.equal(found, '/Users/example/.local/bin/gflow');
});

test('createExternalQuotasStore deduplicates concurrent calls, caches to disk, and preserves lastKnown on errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ext-quotas-'));
  try {
    let gflowCalls = 0;
    let colabCalls = 0;
    let failGflow = false;
    let clock = 2_000_000;

    const store = createExternalQuotasStore({
      dataDir: dir,
      ttlMs: 60_000,
      now: () => clock,
      resolveBin: name => `/mock/bin/${name}`,
      runCommand: async (bin) => {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (bin.endsWith('gflow')) {
          gflowCalls += 1;
          if (failGflow) return { stdout: '', stderr: 'connection reset', exitCode: 1, timedOut: false };
          return {
            stdout: JSON.stringify({
              status: 'ok',
              profiles: [{ profile: 'default', is_default: true, email: 'a@example.com', authenticated: true, credits: 8500 }],
              total_credits: 8500,
              count: 1
            }),
            stderr: '',
            exitCode: 0,
            timedOut: false
          };
        }
        colabCalls += 1;
        return {
          stdout: 'Current balance: 1500.25 compute units\nUsage rate: 1.50/hr\nActive assignments: 1\n',
          stderr: '',
          exitCode: 0,
          timedOut: false
        };
      }
    });

    await Promise.all([store.read({ target: 'all', force: true }), store.read({ target: 'all', force: true })]);
    assert.equal(gflowCalls, 1);
    assert.equal(colabCalls, 1);
    assert.equal(store.snapshot().gflow.totalCredits, 8500);
    assert.equal(store.snapshot().colab.balance, 1500.25);

    clock += 10_000;
    await store.read({ target: 'all', force: false });
    assert.equal(gflowCalls, 1);
    assert.equal(colabCalls, 1);

    failGflow = true;
    clock += 120_000;
    await store.read({ target: 'gflow', force: true });
    assert.equal(store.snapshot().gflow.status, 'error');
    assert.equal(store.snapshot().gflow.lastKnown.totalCredits, 8500);

    const restored = createExternalQuotasStore({ dataDir: dir, resolveBin: () => '' });
    assert.equal(restored.snapshot().colab.balance, 1500.25);
    assert.equal(restored.snapshot().gflow.lastKnown.totalCredits, 8500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('external CLI quotas strings are translated across all locale packs without middle dots', () => {
  const keys = [
    'Show Google Flow & Colab quotas',
    'Disabled by default. Queries local gflow and colab CLIs on demand to show Google Flow credits and Colab compute units in the Quota tab.',
    'Google Flow & Colab',
    'Refreshing...',
    'Connected',
    'Sign-in required',
    'CLI not installed',
    'Fetch failed',
    'credits',
    'compute units',
    'Usage rate',
    'Active runtimes',
    'Run in terminal'
  ];
  for (const lang of ['fr', 'ja', 'ko', 'de', 'es', 'ru', 'vi', 'pt-BR', 'tr', 'th']) {
    const pack = getLocalePack(lang);
    for (const key of keys) {
      assert.equal(typeof pack.uiEntries[key], 'string', `missing ${lang} translation for ${key}`);
      assert.ok(pack.uiEntries[key].trim().length > 0, `empty ${lang} translation for ${key}`);
      assert.equal(pack.uiEntries[key].includes('\u00b7'), false, `unexpected middle dot in ${lang} translation for ${key}`);
    }
  }
  const source = readFileSync('lib/external-quotas.mjs', 'utf8');
  assert.equal(source.includes('\u00b7'), false);
});
