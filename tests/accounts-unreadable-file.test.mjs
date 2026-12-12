import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAccountsStore } from '../lib/accounts.mjs';

// The on-disk shape a v2 accounts list has, with two records the user annotated.
const twoAccounts = {
  version: 2,
  activeId: 'alpha',
  accounts: [
    { id: 'alpha', email: 'alpha@example.com', note: 'A' },
    { id: 'beta', email: 'beta@example.com', note: 'B' }
  ]
};

function storeIn(dir) {
  return createAccountsStore(dir, { home: dir, userDataDir: dir, env: {}, vault: { supported: false }, appStoragePath: null });
}

function idsAndNotes(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return parsed.accounts.map(({ id, note }) => `${id}:${note ?? ''}`).sort();
}

test('a UTF-8 BOM on accounts.json does not make syncActive overwrite the account list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-accounts-bom-'));
  const path = join(dir, 'accounts.json');
  try {
    // Control: the same file without a BOM survives a sync.
    writeFileSync(path, JSON.stringify(twoAccounts));
    let store = storeIn(dir);
    store.syncActive({ email: 'alpha@example.com' });
    assert.deepEqual(idsAndNotes(path), ['alpha:A', 'beta:B']);

    // Windows editors (Notepad, PowerShell 5 `Out-File`) write a BOM by default.
    writeFileSync(path, '\uFEFF' + JSON.stringify(twoAccounts));
    store = storeIn(dir);
    const synced = store.syncActive({ email: 'alpha@example.com' });
    assert.deepEqual(idsAndNotes(path), ['alpha:A', 'beta:B'], 'the existing ids and notes are kept');
    assert.equal(synced.accounts.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a truncated accounts.json is left alone instead of being replaced by a fresh list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-accounts-truncated-'));
  const path = join(dir, 'accounts.json');
  try {
    writeFileSync(path, '{"version":2,"accounts":[{"id":"alpha","email":"alp');
    const before = readFileSync(path, 'utf8');
    const store = storeIn(dir);
    assert.throws(() => store.syncActive({ email: 'alpha@example.com' }), /accounts\.json is unreadable/, 'sync says why instead of silently starting a new list');
    assert.equal(readFileSync(path, 'utf8'), before, 'the unreadable file is not written over');

    // Once the user fixes the file, the store works again on the next call.
    writeFileSync(path, JSON.stringify(twoAccounts));
    const synced = store.syncActive({ email: 'alpha@example.com' });
    assert.deepEqual(idsAndNotes(path), ['alpha:A', 'beta:B']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
