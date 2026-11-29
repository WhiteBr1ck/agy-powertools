import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountsStore } from '../lib/accounts.mjs';
import {
  parseOAuthCredential,
  exchangeRefreshToken,
  normalizeQuotaSummaryPayload,
  normalizeAvailableModelsPayload,
  fetchRemoteAccountQuota,
  refreshAccountsRemoteQuotas
} from '../lib/account-remote-quota.mjs';

function makeJsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text
  };
}

test('parseOAuthCredential unwraps direct JSON, go-keyring-base64, and WSL envelopes', () => {
  const payload = {
    id_token_email: 'User@Example.com',
    token: {
      access_token: 'ya29.abc',
      refresh_token: '1//rt-xyz',
      expiry: '2026-12-01T12:00:00Z'
    }
  };
  const direct = parseOAuthCredential(JSON.stringify(payload));
  assert.equal(direct.email, 'user@example.com');
  assert.equal(direct.accessToken, 'ya29.abc');
  assert.equal(direct.refreshToken, '1//rt-xyz');
  assert.equal(direct.expiryMs, Date.parse('2026-12-01T12:00:00Z'));

  const goKeyring = 'go-keyring-base64:' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const fromKeyring = parseOAuthCredential(goKeyring);
  assert.equal(fromKeyring.email, 'user@example.com');
  assert.equal(fromKeyring.refreshToken, '1//rt-xyz');

  const wslEnvelope = JSON.stringify({
    v: 1,
    token: Buffer.from(goKeyring, 'utf8').toString('base64'),
    scope: null
  });
  const fromWsl = parseOAuthCredential(wslEnvelope);
  assert.equal(fromWsl.email, 'user@example.com');
  assert.equal(fromWsl.accessToken, 'ya29.abc');
  assert.equal(fromWsl.refreshToken, '1//rt-xyz');
});

test('normalizeQuotaSummaryPayload handles proto3 omitted zero fraction and disabled buckets', () => {
  const nowMs = Date.parse('2026-11-29T00:00:00Z');
  const groups = normalizeQuotaSummaryPayload({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.74, resetTime: '2026-12-04T00:00:00Z' },
          { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-11-29T04:00:00Z' },
          { bucketId: 'gemini-disabled', window: '5h', disabled: true, remainingFraction: 0.5 }
        ]
      }
    ]
  }, { nowMs });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].buckets.length, 2);
  assert.equal(groups[0].buckets[0].remainingFraction, 0.74);
  assert.equal(groups[0].buckets[1].remainingFraction, 0);
  assert.equal(groups[0].buckets[1].resetTimeMs, Date.parse('2026-11-29T04:00:00Z'));
});

test('fetchRemoteAccountQuota exchanges expired token, sends Antigravity 2.x UA, and guards email mismatch', async () => {
  const nowMs = Date.parse('2026-11-29T00:00:00Z');
  const calls = [];
  const fetcher = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: opts.body });
    if (url.includes('oauth2.googleapis.com/token')) {
      return makeJsonResponse(200, { access_token: 'ya29.fresh', expires_in: 3600 });
    }
    if (url.includes(':loadCodeAssist')) {
      return makeJsonResponse(200, {
        cloudaicompanionProject: 'proj-123',
        currentTier: { id: 'free-tier', name: 'Antigravity' },
        paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' }
      });
    }
    if (url.includes(':retrieveUserQuotaSummary')) {
      return makeJsonResponse(200, {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: '2026-12-05T00:00:00Z' },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.95, resetTime: '2026-11-29T05:00:00Z' }
            ]
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.62, resetTime: '2026-12-04T00:00:00Z' },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 1.0 }
            ]
          }
        ]
      });
    }
    return makeJsonResponse(404, {});
  };

  const expiredCred = JSON.stringify({
    id_token_email: 'backup@example.com',
    token: { access_token: 'ya29.old', refresh_token: '1//rt-ok', expiry: '2026-11-28T00:00:00Z' }
  });

  const mismatch = await fetchRemoteAccountQuota({
    credentialText: expiredCred,
    expectedEmail: 'other@example.com',
    fetcher,
    now: () => nowMs
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.mismatch, true);

  const res = await fetchRemoteAccountQuota({
    credentialText: expiredCred,
    expectedEmail: 'backup@example.com',
    fetcher,
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    clientVersion: '2.36.0',
    now: () => nowMs
  });
  assert.equal(res.ok, true);
  assert.equal(res.groups.length, 2);
  assert.equal(res.tier?.id, 'g1-ultra-tier');
  assert.equal(calls.length, 3);
  assert.ok(calls[2].headers['User-Agent'].startsWith('antigravity/2.36.0 '));
  assert.equal(calls[2].headers.Authorization, 'Bearer ya29.fresh');
});

test('fetchRemoteAccountQuota supplements missing family from fetchAvailableModels and handles invalid_grant', async () => {
  const nowMs = Date.parse('2026-11-29T00:00:00Z');
  const badRes = await exchangeRefreshToken({
    refreshToken: '1//revoked',
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    fetcher: async () => makeJsonResponse(400, { error: 'invalid_grant' })
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.authError, true);

  const fetcher = async url => {
    if (url.includes(':loadCodeAssist')) return makeJsonResponse(200, { cloudaicompanionProject: 'p1' });
    if (url.includes(':retrieveUserQuotaSummary')) {
      return makeJsonResponse(200, {
        groups: [{
          displayName: 'Claude and GPT models',
          buckets: [{ bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: '2026-12-03T00:00:00Z' }]
        }]
      });
    }
    if (url.includes(':fetchAvailableModels')) {
      return makeJsonResponse(200, {
        models: {
          'gemini-3.5-pro': { quotaInfo: { remainingFraction: 0.91, resetTime: '2026-11-29T04:00:00Z' } }
        }
      });
    }
    return makeJsonResponse(404, {});
  };

  const freshCred = JSON.stringify({
    id_token_email: 'backup@example.com',
    token: { access_token: 'ya29.valid', refresh_token: '1//rt', expiry: '2026-11-29T05:00:00Z' }
  });
  const res = await fetchRemoteAccountQuota({
    credentialText: freshCred,
    expectedEmail: 'backup@example.com',
    fetcher,
    now: () => nowMs
  });
  assert.equal(res.ok, true);
  assert.equal(res.groups.length, 2);
  assert.ok(res.groups.some(g => g.displayName === 'Gemini Models' && g.buckets[0].remainingFraction === 0.91));
});

test('refreshAccountsRemoteQuotas updates inactive accounts without overwriting activeId, lastUsedAtMs, or existing tier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-remote-quota-'));
  try {
    let clock = Date.parse('2026-11-29T00:00:00Z');
    const saved = new Map();
    const credFor = email => JSON.stringify({
      id_token_email: email,
      token: { access_token: `tok-${email}`, refresh_token: `rt-${email}`, expiry: '2026-11-29T06:00:00Z' }
    });
    const hashFor = raw => {
      const email = JSON.parse(raw).id_token_email;
      return email.startsWith('backup') ? 'aaaaaaaaaaaa' : 'bbbbbbbbbbbb';
    };
    let activeCred = credFor('backup@example.com');
    const vault = {
      supported: true,
      backend: 'mock',
      probe: () => ({ supported: true, backend: 'mock', reason: '' }),
      inspectActive: () => ({ exists: true, hash: `H-${hashFor(activeCred)}`, email: JSON.parse(activeCred).id_token_email, refreshHash: hashFor(activeCred) }),
      inspectSaved: id => {
        const raw = saved.get(id);
        return raw ? { exists: true, hash: `H-${id}`, email: JSON.parse(raw).id_token_email, refreshHash: hashFor(raw) } : { exists: false, hash: '' };
      },
      saveActiveTo: id => {
        saved.set(id, activeCred);
        return { ok: true, hash: `H-${id}`, email: JSON.parse(activeCred).id_token_email, refreshHash: hashFor(activeCred) };
      },
      restoreToActive: id => {
        activeCred = saved.get(id);
        return { ok: true };
      },
      hasSaved: id => saved.has(id),
      readSavedRaw: id => saved.has(id) ? { ok: true, exists: true, text: saved.get(id) } : { ok: true, exists: false, text: '' },
      removeSaved: id => { saved.delete(id); return { ok: true }; }
    };

    const store = createAccountsStore(dir, { now: () => clock, vault, appStoragePath: null });
    store.syncActive({
      email: 'backup@example.com',
      name: 'Backup',
      tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTimeMs: clock + 86400_000 }] }]
    });
    const backupId = store.list().accounts[0].id;
    const origLastUsed = store.list().accounts[0].lastUsedAtMs;
    saved.set(backupId, credFor('backup@example.com'));

    // Switch active to active@example.com
    clock += 60_000;
    activeCred = credFor('active@example.com');
    store.syncActive({
      email: 'active@example.com',
      name: 'Active',
      tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTimeMs: clock + 86400_000 }] }]
    });
    const activeId = store.list().activeId;
    assert.notEqual(activeId, backupId);

    clock += 120_000;
    const fetcher = async url => {
      if (url.includes(':loadCodeAssist')) {
        return makeJsonResponse(200, { cloudaicompanionProject: 'p-backup', currentTier: { id: 'free-tier', name: 'Free' } });
      }
      if (url.includes(':retrieveUserQuotaSummary')) {
        return makeJsonResponse(200, {
          groups: [
            { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.77, resetTime: '2026-12-04T00:00:00Z' }] },
            { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.55, resetTime: '2026-12-04T00:00:00Z' }] }
          ]
        });
      }
      return makeJsonResponse(404, {});
    };

    const result = await refreshAccountsRemoteQuotas({
      accountsStore: store,
      fetcher,
      now: () => clock,
      staggerMs: 0
    });

    assert.equal(result.ok, true);
    assert.equal(result.refreshed, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.activeId, activeId);
    const updatedBackup = result.accounts.find(a => a.id === backupId);
    assert.equal(updatedBackup.tier.id, 'g1-ultra-tier');
    assert.equal(updatedBackup.lastUsedAtMs, origLastUsed);
    assert.equal(updatedBackup.syncedAtMs, clock);
    assert.equal(updatedBackup.groups[0].buckets[0].remainingFraction, 0.77);
    assert.equal(updatedBackup.groups[1].buckets[0].remainingFraction, 0.55);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
