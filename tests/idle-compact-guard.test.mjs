import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  createIdleCompactGuard,
  evaluateConversationForIdleCompact,
  sanitizeIdleCompactTitle,
  IDLE_COMPACT_MINUTES_OPTIONS,
  IDLE_COMPACT_THRESHOLD_OPTIONS
} from '../lib/idle-compact-guard.mjs';
import {
  DEFAULT_SETTINGS,
  createSettingsStore,
  exportSettingsPayload,
  normalizeSettings,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const STATE_FILE = 'idle-compact-guard-state.json';
const FORBIDDEN_DOTS = /[\u00b7\u2022\u2027\u30fb]/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;
const packLanguages = SUPPORTED_LANGUAGES.filter(l => !['zh-CN', 'zh-TW', 'en'].includes(l));

const uiSource = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
const panelsSource = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');

const flush = async (ticks = 5) => {
  for (let i = 0; i < ticks; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

const guardSettings = (overrides = {}) => ({
  enabled: true,
  idleCompactGuard: true,
  idleCompactMinutes: 20,
  idleCompactThreshold: 85,
  contextLimit: 0,
  ...overrides
});

// ---------------------------------------------------------------- pure evaluator

const makeEntry = ({
  id = 'conv-a',
  lastActivityMs = T0,
  usedTokens = 900_000,
  maxTokens = 1_000_000,
  conversation = {},
  contextWindow = {},
  data = null,
  ...rest
} = {}) => ({
  conversationId: id,
  conversation: { conversationId: id, updateTime: lastActivityMs, ...conversation },
  contextWindow: { usedTokens, maxTokens, ...contextWindow },
  ...(data ? { data } : {}),
  ...rest
});

test('idle compact evaluator honours the exact 20 minute idle boundary', () => {
  const nowMs = T0 + 60 * MIN;

  const justUnder = evaluateConversationForIdleCompact(
    makeEntry({ lastActivityMs: nowMs - Math.round(19.9 * MIN) }),
    { nowMs }
  );
  assert.equal(justUnder.ok, false);
  assert.equal(justUnder.skipped, 'not-idle');

  const exactly = evaluateConversationForIdleCompact(makeEntry({ lastActivityMs: nowMs - 20 * MIN }), { nowMs });
  assert.equal(exactly.ok, true);
  assert.equal(exactly.skipped, '');
  assert.equal(exactly.candidate.effectivePercent, 90);
  assert.equal(exactly.candidate.idleMinutes, 20);
  assert.equal(exactly.candidate.thresholdMinutes, 20);
  assert.equal(exactly.candidate.conversationId, 'conv-a');

  // Custom idle window also uses an inclusive boundary.
  const fifteen = evaluateConversationForIdleCompact(makeEntry({ lastActivityMs: nowMs - 15 * MIN }), { nowMs, idleMinutes: 15 });
  assert.equal(fifteen.ok, true);
});

test('idle compact evaluator applies sessionContextLimit > globalContextLimit > contextWindow.maxTokens', () => {
  const nowMs = T0 + 60 * MIN;
  const entry = makeEntry({ usedTokens: 600_000, maxTokens: 1_000_000, lastActivityMs: nowMs - 30 * MIN });

  // 60% of the model window: below the default 85% threshold.
  assert.equal(evaluateConversationForIdleCompact(entry, { nowMs }).skipped, 'below-threshold');

  // Global limit wins over the model window.
  const globalWin = evaluateConversationForIdleCompact(entry, { nowMs, globalContextLimit: 500_000 });
  assert.equal(globalWin.ok, true);
  assert.equal(globalWin.candidate.maxTokens, 500_000);
  assert.equal(globalWin.candidate.effectivePercent, 120);

  // Session limit wins over the global limit.
  const sessionWins = evaluateConversationForIdleCompact(entry, {
    nowMs,
    sessionContextLimit: 1_000_000,
    globalContextLimit: 500_000
  });
  assert.equal(sessionWins.skipped, 'below-threshold', 'per-session 1M must shadow the 500K global target');
  assert.equal(sessionWins.ok, false);

  const sessionTighter = evaluateConversationForIdleCompact(entry, {
    nowMs,
    sessionContextLimit: 256_000,
    globalContextLimit: 1_000_000
  });
  assert.equal(sessionTighter.candidate.maxTokens, 256_000);

  // Session limit map behaves exactly like the scalar override.
  const fromMap = evaluateConversationForIdleCompact(entry, {
    nowMs,
    sessionLimits: { 'conv-a': 256_000 },
    globalContextLimit: 500_000
  });
  assert.equal(fromMap.candidate.maxTokens, 256_000);
});

test('idle compact evaluator skips activity before the enable watermark', () => {
  const nowMs = T0 + 40 * MIN;
  const entry = makeEntry({ lastActivityMs: T0 + 1000 });
  const before = evaluateConversationForIdleCompact(entry, { nowMs, enabledSince: T0 + 5000 });
  assert.equal(before.ok, false);
  assert.equal(before.skipped, 'before-watermark');

  const after = evaluateConversationForIdleCompact(entry, { nowMs, enabledSince: T0 });
  assert.equal(after.ok, true);
});

test('idle compact evaluator skips invalid, archived, killed, auto-commit, child and busy conversations', () => {
  const nowMs = T0 + 30 * MIN;
  const cases = [
    ['invalid-id', makeEntry({ id: '--as-user' })],
    ['invalid-id', makeEntry({ id: '../escape' })],
    ['invalid-id', makeEntry({ id: '' })],
    ['archived', makeEntry({ conversation: { archived: true } })],
    ['killed', makeEntry({ conversation: { killed: true } })],
    ['auto-commit', makeEntry({ conversation: { trajectoryType: 23 } })],
    ['subagent', makeEntry({ conversation: { parentConversationId: 'conv-parent' } })],
    ['subagent', makeEntry({ conversation: { nestingDepth: 1 } })],
    ['subagent', makeEntry({ conversation: { isSubagent: true } })],
    ['active', makeEntry({ conversation: { running: true } })],
    ['active', makeEntry({ conversation: { runState: 'RUNNING' } })],
    ['active', makeEntry({ conversation: { waiting: true } })],
    ['active', makeEntry({ conversation: { notFullyIdle: true } })],
    ['compacted-pending', makeEntry({ contextWindow: { compactedPending: true } })],
    ['no-usage', makeEntry({ usedTokens: 0 })],
    ['no-limit', makeEntry({ usedTokens: 1000, maxTokens: null })]
  ];
  for (const [reason, entry] of cases) {
    const result = evaluateConversationForIdleCompact(entry, { nowMs });
    assert.equal(result.ok, false, `expected skip for ${reason}`);
    assert.equal(result.skipped, reason);
    assert.equal(result.fingerprint, '');
  }
});

test('idle compact evaluator honours dismissed and snoozed fingerprints and re-triggers on a new turn', () => {
  const nowMs = T0 + 60 * MIN;
  const entry = makeEntry({ lastActivityMs: nowMs - 30 * MIN });
  const first = evaluateConversationForIdleCompact(entry, { nowMs });
  assert.equal(first.ok, true);
  const fingerprint = first.fingerprint;
  assert.equal(typeof fingerprint, 'string');
  assert.ok(fingerprint.length > 0);

  assert.equal(
    evaluateConversationForIdleCompact(entry, { nowMs, dismissed: { 'conv-a': { fingerprint } } }).skipped,
    'dismissed'
  );
  assert.equal(
    evaluateConversationForIdleCompact(entry, { nowMs, dismissed: new Map([['conv-a', { fingerprint }]]) }).skipped,
    'dismissed'
  );

  const snoozed = { 'conv-a': { fingerprint, untilMs: nowMs + 5 * MIN } };
  assert.equal(evaluateConversationForIdleCompact(entry, { nowMs, snoozed }).skipped, 'snoozed');
  // Snooze expires once now() passes untilMs.
  assert.equal(evaluateConversationForIdleCompact(entry, { nowMs: nowMs + 6 * MIN, snoozed }).ok, true);

  // A new turn changes the fingerprint so stale dismissals stop applying.
  const nextTurn = makeEntry({ lastActivityMs: nowMs - 25 * MIN, usedTokens: 950_000 });
  const second = evaluateConversationForIdleCompact(nextTurn, { nowMs });
  assert.equal(second.ok, true);
  assert.notEqual(second.fingerprint, fingerprint);
  assert.equal(
    evaluateConversationForIdleCompact(nextTurn, { nowMs, dismissed: { 'conv-a': { fingerprint } } }).ok,
    true
  );
});

test('idle compact titles are sanitized and invalid conversation ids are rejected', () => {
  const hostile = 'Title\n# Heading\r\n<script>x</script>\u0000```';
  const cleaned = sanitizeIdleCompactTitle(hostile);
  assert.equal(CONTROL_CHARS.test(cleaned), false);
  assert.equal(cleaned.includes('\n'), false);
  assert.equal(cleaned.includes('\r'), false);
  assert.equal(/\s{2,}/.test(cleaned), false);
  assert.ok(cleaned.startsWith('Title # Heading <script>x</script>'));
  assert.equal(FORBIDDEN_DOTS.test(cleaned), false);
  assert.equal(sanitizeIdleCompactTitle('   '), '');
  assert.equal(sanitizeIdleCompactTitle('x'.repeat(500)).length, 120);
  assert.equal(sanitizeIdleCompactTitle('abcdef', { maxChars: 3 }), 'abc');

  const nowMs = T0 + 60 * MIN;
  const result = evaluateConversationForIdleCompact(
    makeEntry({ lastActivityMs: nowMs - 30 * MIN, title: hostile }),
    { nowMs }
  );
  assert.equal(result.ok, true);
  assert.equal(result.candidate.title, cleaned);
  assert.equal(CONTROL_CHARS.test(result.candidate.title), false);

  for (const badId of ['--as-user', '../escape', '   ']) {
    const rejected = evaluateConversationForIdleCompact(makeEntry({ id: badId }), { nowMs });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.skipped, 'invalid-id');
  }
});

// ------------------------------------------------------------------ guard state

function makeGuard({
  dir,
  getSettings,
  clock,
  conversations = () => [],
  parseSessionData = async () => ({ contextWindow: { usedTokens: 900_000, maxTokens: 1_000_000 } }),
  ...rest
}) {
  return createIdleCompactGuard({
    getSettings,
    dataDir: dir,
    env: {},
    listConversations: async () => conversations(),
    parseSessionData,
    pollIntervalMs: 0,
    now: () => clock.value,
    ...rest
  });
}

test('idle compact guard is off by default and writes zero files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-off-'));
  const clock = { value: T0 };
  const guard = makeGuard({ dir, clock, getSettings: () => ({ enabled: true, idleCompactGuard: false }) });
  try {
    guard.sync();
    const polled = await guard.pollOnce();
    assert.equal(polled.ok, true);
    assert.equal(polled.skipped, 'disabled');
    assert.deepEqual(polled.candidates, []);
    assert.equal(guard.isRunning(), false);
    assert.equal(guard.hasCorruptState(), false);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    guard.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle compact guard persists state atomically with 0o600 and no leftover temp files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-state-'));
  const clock = { value: T0 };
  const settings = guardSettings();
  const conversations = () => [{ id: 'conv-a', updateTime: T0 + 5 * MIN }];
  const guard = makeGuard({ dir, clock, getSettings: () => settings, conversations });
  try {
    guard.sync();
    await flush();
    clock.value = T0 + 30 * MIN;

    const polled = await guard.pollOnce();
    assert.equal(polled.ok, true);
    assert.equal(polled.candidates.length, 1);
    const candidate = polled.candidates[0];
    assert.equal(candidate.conversationId, 'conv-a');
    assert.equal(candidate.effectivePercent, 90);
    assert.equal(candidate.effectiveMaxTokens, 1_000_000);

    assert.deepEqual(guard.dismiss(candidate.conversationId, candidate.fingerprint), { ok: true });

    assert.deepEqual(readdirSync(dir), [STATE_FILE], 'no leftover temp files');
    const statePath = join(dir, STATE_FILE);
    if (process.platform !== 'win32') {
      assert.equal(statSync(statePath).mode & 0o777, 0o600);
    }
    const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(persisted.version, 1);
    assert.equal(persisted.enabledSince, T0);
    assert.deepEqual(persisted.dismissed.map(item => item.id), ['conv-a']);
    assert.equal(persisted.dismissed[0].fingerprint, candidate.fingerprint);
    assert.deepEqual(persisted.snoozed, []);
  } finally {
    guard.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle compact guard reads corrupt state non-destructively and keeps evaluating in memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-corrupt-'));
  const statePath = join(dir, STATE_FILE);
  writeFileSync(statePath, '{not-json');
  const before = readFileSync(statePath);
  const clock = { value: T0 };
  const settings = guardSettings();
  const conversations = () => [{ id: 'conv-a', updateTime: T0 + 5 * MIN }];
  const guard = makeGuard({ dir, clock, getSettings: () => settings, conversations });
  try {
    guard.sync();
    const polled = await guard.pollOnce();

    assert.equal(guard.hasCorruptState(), true);
    assert.equal(polled.ok, true);
    assert.ok(Array.isArray(guard.getCandidates()));
    assert.equal(guard.trackedCount(), 0);

    // Safe in-memory evaluation still works with the corrupt payload on disk.
    const inMemory = evaluateConversationForIdleCompact(
      makeEntry({ lastActivityMs: clock.value - 30 * MIN }),
      { nowMs: clock.value }
    );
    assert.equal(inMemory.ok, true);

    // The corrupt bytes are never rewritten behind the user's back.
    assert.equal(readFileSync(statePath, 'utf8'), '{not-json');
    assert.deepEqual(readFileSync(statePath), before);
    assert.deepEqual(readdirSync(dir), [STATE_FILE]);
  } finally {
    guard.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle compact guard keeps dismissals across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-restart-'));
  const clock = { value: T0 };
  const settings = guardSettings();
  const conversations = () => [{ id: 'conv-a', updateTime: T0 + 5 * MIN }];
  let guard = makeGuard({ dir, clock, getSettings: () => settings, conversations });
  try {
    guard.sync();
    await flush();
    clock.value = T0 + 30 * MIN;
    const [candidate] = (await guard.pollOnce()).candidates;
    assert.ok(candidate, 'candidate must be surfaced before dismissing');
    assert.deepEqual(guard.dismiss(candidate.conversationId, candidate.fingerprint), { ok: true });
    guard.stop();

    clock.value = T0 + 31 * MIN;
    const restarted = makeGuard({ dir, clock, getSettings: () => settings, conversations });
    restarted.sync();
    await flush();
    assert.equal(restarted.hasCorruptState(), false);
    assert.equal(restarted.trackedCount(), 1);
    const polled = await restarted.pollOnce();
    assert.equal(polled.ok, true);
    assert.deepEqual(polled.candidates, []);
    restarted.stop();
    guard = restarted;
  } finally {
    try { guard.stop(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle compact guard keeps snoozes across restarts and re-triggers once the snooze expires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-snooze-'));
  const clock = { value: T0 };
  const settings = guardSettings();
  const conversations = () => [{ id: 'conv-a', updateTime: T0 + 5 * MIN }];
  const guard = makeGuard({ dir, clock, getSettings: () => settings, conversations });
  let restarted = null;
  try {
    guard.sync();
    await flush();
    clock.value = T0 + 30 * MIN;
    const [candidate] = (await guard.pollOnce()).candidates;
    assert.ok(candidate);
    assert.deepEqual(guard.snooze(candidate.conversationId, candidate.fingerprint, 5), { ok: true, minutes: 5 });
    assert.deepEqual(guard.getCandidates(), []);
    guard.stop();

    clock.value = T0 + 32 * MIN;
    restarted = makeGuard({ dir, clock, getSettings: () => settings, conversations });
    restarted.sync();
    await flush();
    assert.equal(restarted.trackedCount(), 1);
    assert.deepEqual((await restarted.pollOnce()).candidates, []);

    clock.value = T0 + 36 * MIN;
    const afterExpiry = await restarted.pollOnce();
    assert.equal(afterExpiry.candidates.length, 1, 'snooze must expire once now() passes untilMs');
    assert.equal(afterExpiry.candidates[0].conversationId, 'conv-a');
  } finally {
    try { guard.stop(); } catch {}
    try { restarted?.stop(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle compact guard prunes tracked entries to maxTracked with LRU order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-lru-'));
  const clock = { value: T0 };
  const settings = guardSettings();
  const guard = makeGuard({ dir, clock, getSettings: () => settings, maxTracked: 2 });
  try {
    guard.sync();
    await flush();
    assert.equal(guard.dismiss('conv-a', 'fp-a').ok, true);
    assert.equal(guard.dismiss('conv-b', 'fp-b').ok, true);
    assert.equal(guard.dismiss('conv-c', 'fp-c').ok, true);
    assert.equal(guard.trackedCount(), 2);
    const persisted = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'));
    assert.deepEqual(persisted.dismissed.map(item => item.id), ['conv-b', 'conv-c']);

    assert.deepEqual(guard.dismiss('--as-user', 'fp-x'), { ok: false, code: 'invalid-request' });
    assert.deepEqual(guard.snooze('../escape', 'fp-x', 20), { ok: false, code: 'invalid-request' });
    assert.equal(guard.trackedCount(), 2);
  } finally {
    guard.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle compact guard keeps the Phase 2 dispatcher seam inactive by default and re-verifies idleness when enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-guard-dispatch-'));
  const clock = { value: T0 };
  const settings = guardSettings();
  const conversations = () => [{ id: 'conv-a', updateTime: T0 + 5 * MIN }];
  const parseSessionData = async () => ({ contextWindow: { usedTokens: 900_000, maxTokens: 1_000_000 } });

  // 1. No canAutoCompact capability: the dispatcher is never consulted.
  const passive = [];
  const passiveGuard = makeGuard({
    dir,
    clock,
    getSettings: () => settings,
    conversations,
    parseSessionData,
    dispatcher: { compactConversation: async candidate => { passive.push(candidate); return { ok: true }; } },
    getConversation: async () => ({ conversationId: 'conv-a', updateTime: T0 + 5 * MIN })
  });
  try {
    passiveGuard.sync();
    await flush();
    clock.value = T0 + 30 * MIN;
    await passiveGuard.pollOnce();
    assert.deepEqual(passive, [], 'dispatcher seam must stay inactive unless canAutoCompact is granted');
    passiveGuard.stop();
  } finally {
    try { passiveGuard.stop(); } catch {}
  }

  // 2. canAutoCompact granted: idleness is re-verified via GetConversation before dispatch, and
  //    the dispatched fingerprint is dismissed so the same turn never dispatches twice.
  const dispatched = [];
  const getConversationCalls = [];
  const guard = makeGuard({
    dir,
    clock,
    getSettings: () => settings,
    conversations,
    parseSessionData,
    dispatcher: {
      canAutoCompact: () => true,
      compactConversation: async candidate => { dispatched.push(candidate); return { ok: true }; }
    },
    getConversation: async id => {
      getConversationCalls.push(id);
      return { conversationId: id, updateTime: T0 + 5 * MIN };
    }
  });
  try {
    guard.sync();
    await flush();
    clock.value = T0 + 30 * MIN;

    const first = await guard.pollOnce();
    // The dispatched fingerprint is dismissed by the guard itself, so the published list is empty.
    assert.deepEqual(first.candidates, []);
    assert.deepEqual(getConversationCalls, ['conv-a'], 'idleness is re-verified via GetConversation');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].conversationId, 'conv-a');

    const second = await guard.pollOnce();
    assert.deepEqual(second.candidates, []);
    assert.equal(dispatched.length, 1, 'duplicate dispatch must be suppressed');
  } finally {
    guard.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- settings

test('idle compact settings default off, validate values and round-trip portably', () => {
  assert.equal(DEFAULT_SETTINGS.idleCompactGuard, false);
  assert.equal(DEFAULT_SETTINGS.idleCompactMinutes, 20);
  assert.equal(DEFAULT_SETTINGS.idleCompactThreshold, 85);
  assert.deepEqual([...IDLE_COMPACT_MINUTES_OPTIONS], [5, 10, 15, 20, 30, 60]);
  assert.deepEqual([...IDLE_COMPACT_THRESHOLD_OPTIONS], [30, 40, 50, 65, 75, 85]);

  const rejected = normalizeSettings({ idleCompactGuard: 'yes', idleCompactMinutes: 7, idleCompactThreshold: 99 });
  assert.equal(rejected.idleCompactGuard, false);
  assert.equal(rejected.idleCompactMinutes, 20);
  assert.equal(rejected.idleCompactThreshold, 85);

  const accepted = normalizeSettings({ idleCompactGuard: true, idleCompactMinutes: 30, idleCompactThreshold: 65 });
  assert.equal(accepted.idleCompactGuard, true);
  assert.equal(accepted.idleCompactMinutes, 30);
  assert.equal(accepted.idleCompactThreshold, 65);

  const exported = exportSettingsPayload({ idleCompactGuard: true, idleCompactMinutes: 30, idleCompactThreshold: 65 });
  assert.equal(exported.settings.idleCompactGuard, true);
  assert.equal(exported.settings.idleCompactMinutes, 30);
  assert.equal(exported.settings.idleCompactThreshold, 65);

  const imported = sanitizeImportedSettings(exported);
  assert.equal(imported.patch.idleCompactGuard, true);
  assert.equal(imported.patch.idleCompactMinutes, 30);
  assert.equal(imported.patch.idleCompactThreshold, 65);
  assert.equal(normalizeSettings(imported.patch).idleCompactMinutes, 30);
});

// ------------------------------------------------------------------ host RPCs

test('native-host idleCompact RPCs answer status, dismiss, snooze, reject bad input and re-sync on settings writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-rpc-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12349\n/devtools/browser/test\n');
  const originalFetch = globalThis.fetch;
  const target = {
    id: 'idle-rpc-win',
    type: 'page',
    title: 'Local - Antigravity',
    url: 'https://127.0.0.1:5015/c/conv-a',
    webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/idle-rpc-win'
  };
  globalThis.fetch = async () => ({ ok: true, json: async () => [target] });

  const calls = { sync: 0, polls: 0, activity: [], limits: null, sessionLimitUpdates: [], dismissed: [], snoozed: [], stopped: 0 };
  const candidates = [{
    id: 'conv-a',
    conversationId: 'conv-a',
    fingerprint: '0:900000:1700000000000',
    title: 'Idle conversation',
    stepCount: 0,
    usedTokens: 900_000,
    maxTokens: 1_000_000,
    effectiveMaxTokens: 1_000_000,
    effectivePercent: 90,
    lastActivityMs: T0,
    idleMinutes: 25
  }];
  const fakeGuard = {
    sync() { calls.sync += 1; },
    pollOnce: async () => { calls.polls += 1; return { ok: true, candidates: candidates.map(item => ({ ...item })) }; },
    notifyActivity(id) { calls.activity.push(id); },
    getCandidates: () => candidates.map(item => ({ ...item })),
    setSessionLimit(id, limit, updatedAt) { calls.sessionLimitUpdates.push([id, limit, updatedAt]); return { ok: true, count: limit > 0 ? 1 : 0 }; },
    setSessionLimits(limits) { calls.limits = limits; },
    sessionLimitCount: () => 0,
    dismiss(id, fingerprint) { calls.dismissed.push([id, fingerprint]); return { ok: true }; },
    snooze(id, fingerprint, minutes) { calls.snoozed.push([id, fingerprint, minutes]); return { ok: true, minutes }; },
    stop() { calls.stopped += 1; },
    hasCorruptState: () => false,
    trackedCount: () => 0,
    isRunning: () => true
  };

  let capturedClient = null;
  let stop = null;
  try {
    const store = createSettingsStore(dataDir);
    store.set({ enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85, language: 'en' });

    stop = startNativeIntegration({
      portFile,
      dataDir,
      wsl: false,
      onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => ['sampleNativeName'],
      idleCompactGuard: fakeGuard,
      connect: async () => {
        const listeners = new Set();
        const replies = [];
        const client = {
          listeners,
          replies,
          onEvent(fn) { listeners.add(fn); },
          emit(event) { return Promise.all([...listeners].map(fn => fn(event))); },
          socket: { addEventListener() {}, close() {} },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
            if (method === 'Runtime.evaluate') {
              const expr = String(params.expression || '');
              if (expr.includes('navigator.userAgent')) {
                return { result: { value: { ua: 'Antigravity/2.35.2', isHub: true, sshKind: '', sshHost: '', title: target.title } } };
              }
              if (expr.includes('globalThis.__agyPowertoolsReceive')) {
                const match = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
                if (match) replies.push({ id: Number(match[1]), payload: JSON.parse(match[2]) });
                return { result: { value: true } };
              }
              return { result: { value: false } };
            }
            return {};
          }
        };
        capturedClient = client;
        return client;
      }
    });

    await stop.ready;
    await capturedClient.emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 10, origin: 'https://127.0.0.1:5015', auxData: { isDefault: true, frameId: 'main-frame' } } }
    });
    const rpc = async (id, body) => {
      await capturedClient.emit({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: 10, payload: JSON.stringify({ id, ...body }) }
      });
      return capturedClient.replies.find(reply => reply.id === id)?.payload;
    };

    assert.ok(calls.sync >= 1, 'guard is synced during host startup');

    const status = await rpc(1, { method: 'idleCompact.status', sessionLimits: { 'conv-a': 500_000 }, poll: true });
    assert.equal(status.ok, true);
    assert.equal(status.enabled, true);
    assert.equal(status.candidates.length, 1);
    assert.equal(status.candidates[0].conversationId, 'conv-a');
    assert.equal(calls.polls, 1);
    assert.deepEqual(calls.limits, { 'conv-a': 500_000 });

    const quietStatus = await rpc(2, { method: 'idleCompact.status' });
    assert.equal(quietStatus.ok, true);
    assert.equal(calls.polls, 1, 'poll:true is required to force a sweep');

    await rpc(20, { method: 'state', conversationId: 'conv-a' });
    assert.deepEqual(calls.activity, [], 'read-only state polls must NOT count as conversation activity');

    const limitUpdate = await rpc(21, { method: 'idleCompact.setSessionLimit', conversationId: 'conv-a', limit: 256_000, updatedAt: T0 + 5000 });
    assert.equal(limitUpdate.ok, true);
    assert.deepEqual(calls.sessionLimitUpdates, [['conv-a', 256_000, T0 + 5000]]);

    const badDismiss = await rpc(3, { method: 'idleCompact.dismiss', conversationId: '--as-user', fingerprint: 'fp-1' });
    assert.equal(badDismiss.ok, false);
    assert.equal(badDismiss.code, 'invalid-request');
    assert.deepEqual(calls.dismissed, []);

    const emptyFingerprint = await rpc(4, { method: 'idleCompact.dismiss', conversationId: 'conv-a', fingerprint: '   ' });
    assert.equal(emptyFingerprint.ok, false);
    assert.equal(emptyFingerprint.code, 'invalid-request');

    const dismissed = await rpc(5, { method: 'idleCompact.dismiss', conversationId: 'conv-a', fingerprint: 'fp-1' });
    assert.equal(dismissed.ok, true);
    assert.deepEqual(calls.dismissed, [['conv-a', 'fp-1']]);

    const badSnooze = await rpc(6, { method: 'idleCompact.snooze', conversationId: 'conv-a', fingerprint: 'fp-1', minutes: 7 });
    assert.equal(badSnooze.ok, false);
    assert.equal(badSnooze.code, 'invalid-request');
    assert.deepEqual(calls.snoozed, []);

    const snoozed = await rpc(7, { method: 'idleCompact.snooze', conversationId: 'conv-a', fingerprint: 'fp-1', minutes: 20 });
    assert.equal(snoozed.ok, true);
    assert.deepEqual(calls.snoozed, [['conv-a', 'fp-1', 20]]);

    const beforeSet = calls.sync;
    const patch = { idleCompactGuard: true, idleCompactMinutes: 30, idleCompactThreshold: 65 };
    const setReply = await rpc(8, { method: 'settings.set', patch, settings: patch, values: patch });
    assert.ok(setReply && typeof setReply === 'object');
    assert.ok(calls.sync > beforeSet, 'settings.set must re-sync the idle compact guard');

    const beforeReset = calls.sync;
    const resetReply = await rpc(9, { method: 'settings.reset', confirm: true });
    assert.ok(resetReply && typeof resetReply === 'object');
    assert.ok(calls.sync > beforeReset, 'settings.reset must re-sync the idle compact guard');
  } finally {
    globalThis.fetch = originalFetch;
    try { stop?.(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ renderer UI

function makeEl(tag) {
  const element = {
    tagName: String(tag).toUpperCase(),
    attrs: {},
    dataset: {},
    children: [],
    parentNode: null,
    textContent: '',
    type: '',
    removed: false,
    listeners: {},
    style: { cssText: '', setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    isConnected: true,
    setAttribute(key, value) { this.attrs[key] = String(value); },
    getAttribute(key) { return Object.hasOwn(this.attrs, key) ? this.attrs[key] : null; },
    removeAttribute(key) { delete this.attrs[key]; },
    toggleAttribute(key, force) {
      const on = force === undefined ? !Object.hasOwn(this.attrs, key) : Boolean(force);
      if (on) this.setAttribute(key, '');
      else this.removeAttribute(key);
      return on;
    },
    appendChild(child) {
      if (!child || typeof child !== 'object') return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) { for (const node of nodes) this.appendChild(node); },
    insertBefore(node) { return this.appendChild(node); },
    addEventListener(type, handler) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(handler);
    },
    removeEventListener() {},
    click() {
      for (const handler of this.listeners.click || []) handler({ preventDefault() {}, stopPropagation() {} });
    },
    remove() {
      this.removed = true;
      const parent = this.parentNode;
      if (parent) {
        const index = parent.children.indexOf(this);
        if (index >= 0) parent.children.splice(index, 1);
      }
      this.parentNode = null;
    },
    contains() { return false; },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  return element;
}

const walkElements = (node, visit) => {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const child of node.children || []) walkElements(child, visit);
};

const findAll = (root, predicate) => {
  const out = [];
  walkElements(root, node => { if (predicate(node)) out.push(node); });
  return out;
};

const elementTestId = node => node.dataset?.testid || node.attrs?.['data-testid'] || '';
const byTestId = (root, testId) => findAll(root, node => elementTestId(node) === testId);

const AUTOSWITCH_SELECTOR = '[data-testid="agy-autoswitch-banner"]';

// Drives the real renderer controller that lives inside lib/native-ui.js (createIdleCompactController).
function createUiHarness({
  settings = {
    enabled: true,
    language: 'en',
    contextRing: false,
    contextLimit: 0,
    sessionContextLimit: false,
    idleCompactGuard: true,
    idleCompactMinutes: 20,
    idleCompactThreshold: 85
  },
  candidate = null,
  candidates = null,
  draft = '',
  replaceResult = true,
  autoswitchMounted = false,
  pathname = '/c/conv-a',
  locationPath = pathname,
  composerCascadeId = 'conv-a'
} = {}) {
  const body = makeEl('body');
  const requests = [];
  const navigations = [];
  const prefills = [];
  const composerReads = [];
  const composerEl = makeEl('div');
  composerEl.dataset.testid = 'agy-composer';
  const autoswitchEl = autoswitchMounted ? makeEl('div') : null;
  if (autoswitchEl) autoswitchEl.dataset.testid = 'agy-autoswitch-banner';
  const documentRef = {
    body,
    head: makeEl('head'),
    documentElement: makeEl('html'),
    title: '',
    readyState: 'complete',
    createElement: tag => makeEl(tag),
    querySelector: selector => (selector === AUTOSWITCH_SELECTOR ? autoswitchEl : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };
  const ctx = vm.createContext({
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    Date,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Object,
    JSON,
    Promise,
    Error,
    RegExp,
    Symbol,
    AbortController,
    URL,
    location: { pathname: locationPath, assign() {} },
    getComputedStyle: () => ({ display: 'flex' }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    React: {
      Fragment: Symbol.for('react.fragment'),
      Component: class { constructor(props) { this.props = props; } },
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: value => ({ current: value }),
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useSyncExternalStore: (_, get) => get()
    },
    ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
    HC: ({ children }) => ({ type: 'HC', props: {}, children }),
    IC: ({ children }) => ({ type: 'IC', props: {}, children }),
    JC: ({ children, ...props }) => ({ type: 'JC', props, children }),
    Uy: ({ children, ...props }) => ({ type: 'button', props, children }),
    k0: ({ children, ...props }) => ({ type: 'disclosure', props, children }),
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: documentRef,
    __agyInitialSettings: { ...settings },
    __agyNativeAdapter: {
      composerCascadeId: () => composerCascadeId,
      findComposer: () => composerEl,
      readComposerDraft: element => { composerReads.push(element === composerEl); return draft; },
      replaceComposerText: (text, element) => {
        prefills.push({ text, sameComposer: element === composerEl });
        return replaceResult;
      },
      router: () => ({ navigate: args => navigations.push(args) }),
      wrap: element => element,
      executionState: () => null,
      capabilities: () => ({}),
      subagents: () => [],
      setEnabled() {},
      setStageUpdates() {},
      setEfficientIO() {},
      setContextLimit() {},
      setSessionContextLimit() {},
      hydrateSessionContextLimits() {},
      setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const message = JSON.parse(raw);
      requests.push(message);
      let reply = {};
      if (message.method === 'settings.get') {
        reply = { ...settings };
      } else if (message.method === 'state') {
        reply = {
          conversationId: 'conv-a',
          contextWindow: { usedTokens: 180000, maxTokens: 256000, reportedMaxTokens: 256000, usedPercent: 70.3, categories: [] },
          telemetry: { tps: 50 }
        };
      } else if (message.method === 'idleCompact.status') {
        reply = { ok: true, enabled: true, candidates: candidate ? [candidate] : [] };
      } else if (message.method === 'idleCompact.dismiss' || message.method === 'idleCompact.snooze') {
        reply = { ok: true, candidates: [] };
      }
      ctx.__agyPowertoolsReceive?.(message.id, reply);
    }
  });
  ctx.globalThis = ctx;
  vm.runInContext(uiSource, ctx);
  return {
    ctx,
    body,
    requests,
    navigations,
    prefills,
    composerReads,
    settings,
    api: () => ctx.__agyPowertools,
    idleRequests: () => requests.filter(request => typeof request.method === 'string' && request.method.startsWith('idleCompact.'))
  };
}

const idleCandidate = (title = 'Idle conversation') => ({
  id: 'conv-a',
  conversationId: 'conv-a',
  title,
  fingerprint: '0:900000:1700000000000',
  stepCount: 0,
  usedTokens: 900_000,
  maxTokens: 1_000_000,
  effectiveMaxTokens: 1_000_000,
  effectivePercent: 90,
  lastActivityMs: T0,
  idleMinutes: 25
});

test('idle compact banner stays hidden while the guard is off and never polls the host', async () => {
  const harness = createUiHarness({
    settings: { enabled: true, language: 'en', contextRing: false, contextLimit: 0, sessionContextLimit: false, idleCompactGuard: false, idleCompactMinutes: 20, idleCompactThreshold: 85 },
    candidate: idleCandidate()
  });
  await flush();
  assert.equal(byTestId(harness.body, 'agy-idle-compact-banner').length, 0);
  assert.deepEqual(harness.idleRequests(), []);
  harness.api().dispose();
});

test('idle compact banner renders the real native-ui markup through textContent only', async () => {
  const hostile = 'Title\n# Heading\r\n<script>x</script>\u0000```';
  const safeTitle = sanitizeIdleCompactTitle(hostile);
  const harness = createUiHarness({ candidate: idleCandidate(safeTitle) });
  await flush();

  const banners = byTestId(harness.body, 'agy-idle-compact-banner');
  assert.equal(banners.length, 1);
  const banner = banners[0];
  assert.equal(banner.dataset.agyPowertoolsRoot, 'idle-compact-banner');
  assert.equal(banner.getAttribute('role'), 'status');
  assert.equal(banner.getAttribute('aria-live'), 'polite');

  const statusRequest = harness.idleRequests().find(request => request.method === 'idleCompact.status');
  assert.ok(statusRequest, 'the controller sweeps the host on boot');
  assert.equal(statusRequest.poll, true);
  assert.deepEqual(statusRequest.sessionLimits, {}, 'session limits stay empty while the per-session switch is off');

  const titleEl = byTestId(banner, 'agy-idle-compact-title')[0];
  assert.ok(titleEl, 'title line must render');
  assert.equal(titleEl.textContent, safeTitle);
  assert.equal(CONTROL_CHARS.test(titleEl.textContent), false);
  assert.ok(titleEl.textContent.includes('<script>x</script>'), 'markup stays inert text');
  assert.equal(findAll(banner, node => node.tagName === 'SCRIPT').length, 0, 'no script element may be created');
  assert.equal(FORBIDDEN_DOTS.test(titleEl.textContent), false);

  const meta = byTestId(banner, 'agy-idle-compact-meta')[0];
  assert.ok(meta, 'meta line must render');
  assert.match(meta.textContent, /^Idle 25m \| 900(?:\.0)?[kK] \/ 1(?:\.0)?[mM] \(90%\)$/u);
  assert.equal(FORBIDDEN_DOTS.test(meta.textContent), false);

  for (const testId of ['agy-idle-compact-dismiss', 'agy-idle-compact-snooze', 'agy-idle-compact-fill']) {
    assert.equal(byTestId(banner, testId).length, 1, `${testId} must render`);
  }
  harness.api().dispose();
});

test('agy-idle-compact-fill prefills /compact only when the composer draft is empty', async () => {
  const empty = createUiHarness({ candidate: idleCandidate(), draft: '' });
  await flush();
  const fill = byTestId(empty.body, 'agy-idle-compact-fill')[0];
  assert.ok(fill, 'fill action must render');
  fill.click();
  await flush();
  assert.deepEqual(empty.composerReads, [true], 'the live composer draft is read before prefilling');
  assert.equal(empty.prefills.length, 1);
  assert.equal(empty.prefills[0].text, '/compact');
  assert.equal(empty.prefills[0].sameComposer, true);
  assert.deepEqual(empty.navigations, [], 'the active conversation is never re-navigated');
  const snooze = empty.idleRequests().find(request => request.method === 'idleCompact.snooze');
  assert.ok(snooze, 'the one-click handoff snoozes the reminder');
  assert.equal(snooze.conversationId, 'conv-a');
  assert.equal(snooze.fingerprint, '0:900000:1700000000000');
  assert.equal(snooze.minutes, 20);
  assert.equal(byTestId(empty.body, 'agy-idle-compact-banner').length, 0);
  empty.api().dispose();

  const busy = createUiHarness({ candidate: idleCandidate(), draft: 'half typed message' });
  await flush();
  const busyFill = byTestId(busy.body, 'agy-idle-compact-fill')[0];
  assert.ok(busyFill, 'fill action must render');
  busyFill.click();
  await flush();
  assert.deepEqual(busy.composerReads, [true]);
  assert.deepEqual(busy.prefills, [], 'replaceComposerText must never overwrite an existing draft');
  assert.ok(busy.idleRequests().some(request => request.method === 'idleCompact.snooze'));
  busy.api().dispose();

  const busyObj = createUiHarness({ candidate: idleCandidate(), draft: { text: 'unsent object draft', snapshot: null } });
  await flush();
  byTestId(busyObj.body, 'agy-idle-compact-fill')[0].click();
  await flush();
  assert.deepEqual(busyObj.composerReads, [true]);
  assert.deepEqual(busyObj.prefills, [], 'object-shaped composer draft must stay untouched');
  busyObj.api().dispose();

  const mismatch = createUiHarness({
    candidate: idleCandidate(),
    draft: '',
    locationPath: '/c/conv-other',
    composerCascadeId: 'conv-other'
  });
  await flush();
  byTestId(mismatch.body, 'agy-idle-compact-fill')[0].click();
  await flush();
  assert.deepEqual(
    JSON.parse(JSON.stringify(mismatch.navigations)),
    [{ to: '/c/$cascadeId', params: { cascadeId: 'conv-a' } }]
  );
  assert.deepEqual(mismatch.prefills, [], 'target mismatch must fail closed without prefilling');
  assert.equal(mismatch.idleRequests().some(request => request.method === 'idleCompact.snooze'), false, 'failed prefill must not prematurely snooze the reminder');
  mismatch.api().dispose();

  const unknownComposer = createUiHarness({
    candidate: idleCandidate(),
    draft: '',
    locationPath: '/',
    composerCascadeId: ''
  });
  await flush();
  byTestId(unknownComposer.body, 'agy-idle-compact-fill')[0].click();
  await flush();
  assert.deepEqual(unknownComposer.prefills, [], 'unidentified composer must fail closed without prefilling');
  assert.equal(unknownComposer.idleRequests().some(request => request.method === 'idleCompact.snooze'), false, 'unidentified composer failure must not prematurely snooze');
  unknownComposer.api().dispose();
});

test('agy-idle-compact-dismiss and agy-idle-compact-snooze call host RPCs and clear the banner', async () => {
  const dismissHarness = createUiHarness({ candidate: idleCandidate() });
  await flush();
  const dismissButton = byTestId(dismissHarness.body, 'agy-idle-compact-dismiss')[0];
  assert.ok(dismissButton);
  dismissButton.click();
  await flush();
  const dismissRequest = dismissHarness.idleRequests().find(request => request.method === 'idleCompact.dismiss');
  assert.ok(dismissRequest, 'dismiss must reach the host');
  assert.equal(dismissRequest.conversationId, 'conv-a');
  assert.equal(dismissRequest.fingerprint, '0:900000:1700000000000');
  assert.equal(byTestId(dismissHarness.body, 'agy-idle-compact-banner').length, 0);
  dismissHarness.api().dispose();

  const snoozeHarness = createUiHarness({ candidate: idleCandidate() });
  await flush();
  const snoozeButton = byTestId(snoozeHarness.body, 'agy-idle-compact-snooze')[0];
  assert.ok(snoozeButton);
  snoozeButton.click();
  await flush();
  const snoozeRequest = snoozeHarness.idleRequests().find(request => request.method === 'idleCompact.snooze');
  assert.ok(snoozeRequest, 'snooze must reach the host');
  assert.equal(snoozeRequest.conversationId, 'conv-a');
  assert.equal(snoozeRequest.fingerprint, '0:900000:1700000000000');
  assert.equal(snoozeRequest.minutes, 20);
  assert.equal(byTestId(snoozeHarness.body, 'agy-idle-compact-banner').length, 0);
  snoozeHarness.api().dispose();
});

test('idle compact banner yields to the auto-switch banner', async () => {
  const harness = createUiHarness({ candidate: idleCandidate(), autoswitchMounted: true });
  await flush();
  assert.equal(byTestId(harness.body, 'agy-idle-compact-banner').length, 0);
  assert.ok(harness.idleRequests().some(request => request.method === 'idleCompact.status'), 'polling still happens');
  harness.api().dispose();
});

test('disposing the native-ui bundle tears down the idle compact banner', async () => {
  const harness = createUiHarness({ candidate: idleCandidate() });
  await flush();
  assert.equal(byTestId(harness.body, 'agy-idle-compact-banner').length, 1);
  harness.api().dispose();
  assert.equal(byTestId(harness.body, 'agy-idle-compact-banner').length, 0);
});

test('settings panel surface exposes the idle compact keys and the bundle wires the guard', async () => {
  const storage = new Map();
  const makeStub = (tag, attrs = {}) => ({
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, display: 'flex' },
    className: '',
    textContent: '',
    childNodes: [],
    isConnected: true,
    parentElement: null,
    nextSibling: null,
    getAttribute(key) { return this.attrs[key] ?? null; },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    removeAttribute(key) { delete this.attrs[key]; },
    toggleAttribute(key, force) {
      const on = force === undefined ? !(key in this.attrs) : Boolean(force);
      if (on) this.setAttribute(key, ''); else this.removeAttribute(key);
      return on;
    },
    append(...nodes) { for (const node of nodes) { if (node && typeof node === 'object') node.parentElement = this; this.childNodes.push(node); } },
    insertBefore(node) { if (node && typeof node === 'object') node.parentElement = this; this.childNodes.push(node); return node; },
    remove() { this.isConnected = false; },
    closest: selector => (selector === '.surface-composer-card' ? cardEl : null),
    querySelector: () => null,
    querySelectorAll: () => []
  });
  const cardEl = makeStub('div');
  const flexParent = makeStub('div');
  const modelBtn = makeStub('button', { 'data-testid': 'model-selector-trigger' });
  flexParent.append(modelBtn);
  cardEl.append(flexParent);

  const liveSettings = {
    enabled: true,
    language: 'en',
    contextRing: true,
    contextLimit: 256000,
    sessionContextLimit: false,
    idleCompactGuard: false,
    idleCompactMinutes: 20,
    idleCompactThreshold: 85
  };

  const ctx = vm.createContext({
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
    location: { pathname: '/c/conv-main' },
    getComputedStyle: () => ({ display: 'flex' }),
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: key => { storage.delete(key); }
    },
    React: {
      Fragment: Symbol.for('react.fragment'),
      Component: class { constructor(props) { this.props = props; } },
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: value => ({ current: value }),
      useMemo: fn => fn(),
      useSyncExternalStore: (_, get) => get()
    },
    ReactDOM: {
      createRoot: () => ({
        render() {},
        unmount() {}
      })
    },
    HC: ({ children }) => ({ type: 'HC', props: {}, children }),
    IC: ({ children }) => ({ type: 'IC', props: {}, children }),
    JC: ({ children, ...props }) => ({ type: 'JC', props, children }),
    Uy: ({ children, ...props }) => ({ type: 'button', props, children }),
    k0: ({ children, ...props }) => ({ type: 'disclosure', props, children }),
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: makeStub('head'),
      body: makeStub('body'),
      documentElement: makeStub('html'),
      title: '',
      readyState: 'complete',
      querySelector: () => null,
      querySelectorAll: selector => (selector === '[data-testid="model-selector-trigger"]' ? [modelBtn] : []),
      createElement: tag => makeStub(tag),
      addEventListener() {}
    },
    __agyInitialSettings: { ...liveSettings },
    __agyNativeAdapter: {
      composerCascadeId: () => 'conv-main',
      wrap: element => element,
      executionState: () => null,
      capabilities: () => ({}),
      subagents: () => [],
      setEnabled() {},
      setStageUpdates() {},
      setEfficientIO() {},
      setContextLimit() {},
      setSessionContextLimit() {},
      hydrateSessionContextLimits() {},
      setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const message = JSON.parse(raw);
      if (message.method === 'settings.get') {
        ctx.__agyPowertoolsReceive(message.id, { ...liveSettings });
      } else if (message.method === 'state') {
        ctx.__agyPowertoolsReceive(message.id, {
          conversationId: 'conv-main',
          contextWindow: { usedTokens: 180000, maxTokens: 256000, reportedMaxTokens: 256000, usedPercent: 70.3, categories: [] },
          telemetry: { tps: 50 }
        });
      } else {
        ctx.__agyPowertoolsReceive(message.id, {});
      }
    }
  });
  ctx.globalThis = ctx;
  vm.runInContext(uiSource, ctx);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const api = ctx.__agyPowertools;
  assert.ok(api, 'native-ui bundle must install __agyPowertools');
  assert.equal(typeof api.dispose, 'function');
  const live = api.settings;
  assert.ok(live && typeof live === 'object', 'live settings must be exposed to the renderer');
  assert.equal(live.idleCompactGuard, false);
  assert.equal(live.idleCompactMinutes, 20);
  assert.equal(live.idleCompactThreshold, 85);

  const panelSurface = `${uiSource}\n${panelsSource}`;
  assert.ok(panelSurface.includes('idleCompactGuard'), 'settings panel must wire idleCompactGuard');
  assert.ok(panelSurface.includes('idleCompactMinutes'), 'settings panel must wire idleCompactMinutes');
  assert.ok(panelSurface.includes('idleCompactThreshold'), 'settings panel must wire idleCompactThreshold');
  // The system-context section (and its resetKeys list) is declared inside the bundle; assert the
  // reset wiring only when that section id is present so the check never drifts silently.
  if (panelSurface.includes('system-context')) {
    assert.ok(panelSurface.includes('resetKeys'), 'system-context section must declare resetKeys');
  }

  ctx.__agyPowertools.dispose();
});

test('native-panels system-context section exposes and resets the idle compact keys', () => {
  assert.ok(uiSource.includes('idleCompactGuard'), 'native-ui bundle must carry the idle compact setting');
  const sectionIndex = panelsSource.indexOf('system-context');
  assert.ok(sectionIndex >= 0, 'lib/native-panels.js must declare the system-context section');
  const sectionWindow = panelsSource.slice(Math.max(0, sectionIndex - 1000), sectionIndex + 20000);
  for (const key of ['idleCompactGuard', 'idleCompactMinutes', 'idleCompactThreshold']) {
    assert.ok(sectionWindow.includes(key), `system-context section must expose ${key}`);
    assert.ok(panelsSource.includes(key), `lib/native-panels.js must wire ${key}`);
  }
  assert.ok(panelsSource.includes('resetKeys'), 'lib/native-panels.js must declare resetKeys');
  const resetWiring = /resetKeys[\s\S]{0,6000}idleCompactThreshold/.test(panelsSource)
    || /idleCompactThreshold[\s\S]{0,6000}resetKeys/.test(panelsSource);
  assert.ok(resetWiring, 'system-context resetKeys must include the idle compact keys');
});

// ------------------------------------------------------------------------ i18n

// English keys shipped by lib/locales/wave4.mjs for the idle compact feature.
const IDLE_COMPACT_EN_KEYS = [
  'Idle high-context reminder',
  'Notify when an idle conversation stays above your context threshold, with one-click /compact handoff that preserves any unsent draft.',
  'Idle wait time',
  'How long a conversation must stay idle before showing a compact reminder.',
  'Context threshold',
  'Minimum context window usage percentage required to trigger the reminder.',
  'Idle conversation ready to compact',
  'Open & fill /compact',
  'Snooze',
  'Dismiss',
  'Filled /compact in composer. Press Enter to run.',
  'Kept your existing draft in composer. Run /compact manually when ready.',
  'Could not prefill /compact automatically. Type /compact in the composer.',
  'Idle'
];

// zh-CN originals rendered by lib/native-ui.js and lib/native-panels.js.
const IDLE_COMPACT_ZH_PAIRS = [
  ['闲置高上下文压缩提醒', 'Idle high-context reminder'],
  ['当闲置会话上下文超过阈值时弹出提醒，支持一键跳转并预填 /compact，且保留未发送草稿。', 'Notify when an idle conversation stays above your context threshold, with one-click /compact handoff that preserves any unsent draft.'],
  ['闲置高上下文会话可压缩', 'Idle conversation ready to compact'],
  ['已在输入框预填 /compact，按回车即可执行。', 'Filled /compact in composer. Press Enter to run.'],
  ['已保留输入框中的原有草稿，请准备好后手动执行 /compact。', 'Kept your existing draft in composer. Run /compact manually when ready.'],
  ['无法自动预填 /compact，请在输入框中手动输入 /compact。', 'Could not prefill /compact automatically. Type /compact in the composer.'],
  ['忽略', 'Dismiss'],
  ['稍后提醒', 'Snooze'],
  ['打开并预填 /compact', 'Open & fill /compact'],
  ['已闲置', 'Idle']
];

test('idle compact localization keeps 13-language parity with zero forbidden middle dots', () => {
  assert.equal(IDLE_COMPACT_EN_KEYS.length, 14);

  for (const en of IDLE_COMPACT_EN_KEYS) {
    assert.ok(en.trim().length > 0, en);
    assert.equal(FORBIDDEN_DOTS.test(en), false, `forbidden dot in en key: ${en}`);
    for (const lang of packLanguages) {
      const pack = getLocalePack(lang);
      const translated = pack?.uiEntries?.[en];
      assert.ok(
        typeof translated === 'string' && translated.trim().length > 0,
        `Missing ${lang} translation for "${en}"`
      );
      assert.equal(FORBIDDEN_DOTS.test(translated), false, `Forbidden dot in ${lang} "${en}": ${translated}`);
    }
  }

  for (const [zh, en] of IDLE_COMPACT_ZH_PAIRS) {
    assert.ok(IDLE_COMPACT_EN_KEYS.includes(en), `unexpected en key: ${en}`);
    assert.ok(zh.trim().length > 0);
    assert.equal(FORBIDDEN_DOTS.test(zh), false, `forbidden dot in zh-CN: ${zh}`);
    const zhTw = toZhTw(zh);
    assert.ok(typeof zhTw === 'string' && zhTw.trim().length > 0, `empty zh-TW for ${zh}`);
    assert.equal(FORBIDDEN_DOTS.test(zhTw), false, `forbidden dot in zh-TW: ${zhTw}`);
  }
});

test('notifyActivity during an in-flight poll blocks stale candidate publication', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-race-activity-'));
  let nowMs = T0;
  let releaseList = null;
  const settings = { enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85, contextLimit: 0 };
  try {
    const guard = createIdleCompactGuard({
      dataDir: dir,
      pollIntervalMs: 0,
      now: () => nowMs,
      getSettings: () => settings,
      listConversations: () => new Promise(resolve => { releaseList = resolve; }),
      parseSessionData: () => ({ contextWindow: { usedTokens: 900_000, maxTokens: 1_000_000 } })
    });
    guard.sync();
    // Advance clock 30m after watermark so conv-race is idle and above threshold.
    nowMs = T0 + 30 * MIN;
    const pollPromise = guard.pollOnce();
    assert.equal(typeof releaseList, 'function');
    // Activity arrives while ListConversations is still in flight.
    guard.notifyActivity('conv-race');
    releaseList([{
      id: 'conv-race',
      metadata: { title: 'Race thread', updateTime: new Date(T0 + 5 * MIN).toISOString(), createTime: new Date(T0 + MIN).toISOString() },
      status: 1
    }]);
    const res = await pollPromise;
    assert.equal(res.ok, true);
    assert.deepEqual(res.candidates, [], 'candidate with mid-poll activity must not be published');
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pollOnce with updated sessionLimits aborts stale in-flight poll and recomputes with new limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-race-limits-'));
  let nowMs = T0;
  let calls = 0;
  let releaseFirst = null;
  const settings = { enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85, contextLimit: 0 };
  try {
    const guard = createIdleCompactGuard({
      dataDir: dir,
      pollIntervalMs: 0,
      now: () => nowMs,
      getSettings: () => settings,
      listConversations: ({ signal }) => {
        calls += 1;
        const conv = [{
          id: 'conv-lim',
          metadata: { title: 'Scoped thread', updateTime: new Date(T0 + 5 * MIN).toISOString(), createTime: new Date(T0 + MIN).toISOString() },
          status: 1
        }];
        if (calls === 1) {
          return new Promise((resolve, reject) => {
            releaseFirst = () => resolve(conv);
            signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          });
        }
        return Promise.resolve(conv);
      },
      parseSessionData: () => ({ contextWindow: { usedTokens: 230_000, maxTokens: 1_000_000 } })
    });
    guard.sync();
    // Wait for initial sync poll to reach listConversations (calls === 1), then move time forward.
    nowMs = T0 + 30 * MIN;
    // Call pollOnce with a tight per-session 256k ceiling (230k/256k = 89.8% >= 85%).
    const updated = await guard.pollOnce({ sessionLimits: { 'conv-lim': 256_000 } });
    assert.equal(updated.ok, true);
    assert.equal(updated.candidates.length, 1, 'new sessionLimits must force a fresh evaluation');
    assert.equal(updated.candidates[0].effectiveMaxTokens, 256_000);
    assert.ok(calls >= 2);
    releaseFirst?.();
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatchCompactions skips candidate if fingerprint drifted before re-fetch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-drift-'));
  let nowMs = T0;
  let dispatched = 0;
  let snapshotCalls = 0;
  const settings = { enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85, contextLimit: 0 };
  try {
    const guard = createIdleCompactGuard({
      dataDir: dir,
      pollIntervalMs: 0,
      now: () => nowMs,
      getSettings: () => settings,
      listConversations: async () => [{
        id: 'conv-drift',
        metadata: { title: 'Drift thread', updateTime: new Date(T0 + 5 * MIN).toISOString(), createTime: new Date(T0 + MIN).toISOString() },
        status: 1,
        stepCount: 10
      }],
      getConversation: async () => ({
        id: 'conv-drift',
        metadata: { title: 'Drift thread', updateTime: new Date(T0 + 5 * MIN).toISOString(), createTime: new Date(T0 + MIN).toISOString() },
        status: 1,
        stepCount: 11
      }),
      parseSessionData: async () => {
        snapshotCalls += 1;
        return { contextWindow: { usedTokens: snapshotCalls === 1 ? 900_000 : 910_000, maxTokens: 1_000_000 } };
      },
      dispatcher: {
        canAutoCompact: () => true,
        compactConversation: async () => { dispatched += 1; return { ok: true }; }
      }
    });
    guard.sync();
    nowMs = T0 + 30 * MIN;
    await guard.pollOnce();
    assert.equal(dispatched, 0, 'dispatcher must abort when fingerprint drifted between selection and re-verification');
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expired snoozes are pruned before persisting so they never consume LRU capacity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idle-prune-snooze-'));
  let nowMs = T0;
  const settings = { enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85, contextLimit: 0 };
  try {
    const guard = createIdleCompactGuard({
      dataDir: dir,
      pollIntervalMs: 0,
      maxTracked: 2,
      now: () => nowMs,
      getSettings: () => settings,
      listConversations: async () => []
    });
    guard.snooze('conv-expired', 'fp-1', 5);
    nowMs = T0 + 10 * MIN;
    guard.snooze('conv-live-1', 'fp-2', 30);
    guard.snooze('conv-live-2', 'fp-3', 30);
    const saved = JSON.parse(readFileSync(join(dir, 'idle-compact-guard-state.json'), 'utf8'));
    assert.deepEqual(saved.snoozed.map(x => x.id), ['conv-live-1', 'conv-live-2']);
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ concurrency & review regressions

const mkTempDir = () => mkdtempSync(join(tmpdir(), 'agy-idle-compact-reg-'));
const makeConversation = (id, { updateTime = T0 + 5 * MIN, stepCount = 10 } = {}) => ({
  id,
  status: 1,
  stepCount,
  metadata: {
    title: `Thread ${id}`,
    updateTime: new Date(updateTime).toISOString(),
    createTime: new Date(T0).toISOString()
  }
});
const makeSessionData = (usedTokens, maxTokens) => ({
  contextWindow: { usedTokens, maxTokens, compactedPending: false },
  telemetry: { stepCount: 10 }
});

test('notifyActivity during an in-flight poll prevents stale candidate resurrection', async () => {
  const dir = mkTempDir();
  try {
    let releaseParse;
    const parseStarted = new Promise(resolve => { releaseParse = resolve; });
    let finishParse;
    const parseGate = new Promise(resolve => { finishParse = resolve; });
    const guard = createIdleCompactGuard({
      getSettings: () => ({ enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85 }),
      dataDir: dir,
      pollIntervalMs: 30_000,
      now: () => T0 + 30 * MIN,
      listConversations: async () => [makeConversation('conv-race', { updateTime: T0 + 5 * MIN })],
      parseSessionData: async () => {
        releaseParse();
        await parseGate;
        return makeSessionData(900_000, 1_000_000);
      }
    });
    writeFileSync(join(dir, 'idle-compact-guard-state.json'), JSON.stringify({
      version: 1, enabledSince: T0, dismissed: [], snoozed: []
    }), 'utf8');
    guard.sync();
    await parseStarted;
    guard.notifyActivity('conv-race');
    finishParse();
    await flush(15);
    assert.deepEqual(guard.getCandidates(), [], 'active conversation must not be republished after mid-poll activity');
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pollOnce with changed sessionLimits aborts stale sweep and recomputes against fresh limits', async () => {
  const dir = mkTempDir();
  try {
    writeFileSync(join(dir, 'idle-compact-guard-state.json'), JSON.stringify({
      version: 1, enabledSince: T0, dismissed: [], snoozed: []
    }), 'utf8');
    let firstListStarted;
    const firstListGate = new Promise(resolve => { firstListStarted = resolve; });
    let callCount = 0;
    const guard = createIdleCompactGuard({
      getSettings: () => ({ enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85 }),
      dataDir: dir,
      pollIntervalMs: 0,
      now: () => T0 + 30 * MIN,
      listConversations: async ({ signal }) => {
        callCount += 1;
        if (callCount === 1) {
          firstListStarted();
          await new Promise(resolve => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return [makeConversation('conv-override', { updateTime: T0 + 5 * MIN })];
      },
      parseSessionData: async () => makeSessionData(230_000, 1_000_000)
    });
    const p1 = guard.pollOnce({ sessionLimits: {} });
    await firstListGate;
    const p2 = guard.pollOnce({ sessionLimits: { 'conv-override': 256_000 } });
    const [, res2] = await Promise.all([p1, p2]);
    assert.equal(res2.ok, true);
    assert.equal(res2.candidates.length, 1, 'updated per-session 256K ceiling must trigger candidate');
    assert.equal(res2.candidates[0].effectiveMaxTokens, 256_000);
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expired snoozes are pruned cleanly and never evict active entries', async () => {
  const dir = mkTempDir();
  try {
    let clock = T0 + 30 * MIN;
    writeFileSync(join(dir, 'idle-compact-guard-state.json'), JSON.stringify({
      version: 1,
      enabledSince: T0,
      dismissed: [],
      snoozed: [
        { id: 'conv-expired-1', fingerprint: '1:900:1', untilMs: T0 + 10 * MIN },
        { id: 'conv-expired-2', fingerprint: '1:900:1', untilMs: T0 + 20 * MIN },
        { id: 'conv-live', fingerprint: '1:900:1', untilMs: T0 + 90 * MIN }
      ]
    }), 'utf8');
    const guard = createIdleCompactGuard({
      getSettings: () => ({ enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85 }),
      dataDir: dir,
      pollIntervalMs: 0,
      maxTracked: 2,
      now: () => clock,
      listConversations: async () => [],
      parseSessionData: async () => null
    });
    await guard.pollOnce();
    assert.equal(guard.trackedCount(), 1, 'expired snoozes dropped during load so active snooze survives maxTracked=2');
    guard.snooze('conv-new', '2:900:2', 20);
    const persisted = JSON.parse(readFileSync(join(dir, 'idle-compact-guard-state.json'), 'utf8'));
    assert.deepEqual(persisted.snoozed.map(s => s.id).sort(), ['conv-live', 'conv-new']);
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 dispatcher rejects fingerprint drift between selection and re-fetch', async () => {
  const dir = mkTempDir();
  try {
    writeFileSync(join(dir, 'idle-compact-guard-state.json'), JSON.stringify({
      version: 1, enabledSince: T0, dismissed: [], snoozed: []
    }), 'utf8');
    let snapshotStep = 10;
    const dispatched = [];
    const guard = createIdleCompactGuard({
      getSettings: () => ({ enabled: true, idleCompactGuard: true, idleCompactMinutes: 20, idleCompactThreshold: 85 }),
      dataDir: dir,
      pollIntervalMs: 0,
      now: () => T0 + 40 * MIN,
      listConversations: async () => [makeConversation('conv-drift', { updateTime: T0 + 5 * MIN, stepCount: 10 })],
      getConversation: async () => {
        snapshotStep = 11;
        return makeConversation('conv-drift', { updateTime: T0 + 5 * MIN, stepCount: 11 });
      },
      parseSessionData: async () => ({ ...makeSessionData(900_000, 1_000_000), telemetry: { stepCount: snapshotStep } }),
      dispatcher: {
        canAutoCompact: () => true,
        compactConversation: async cand => { dispatched.push(cand); return { ok: true }; }
      }
    });
    await guard.pollOnce();
    assert.deepEqual(dispatched, [], 'fingerprint drift during re-fetch must abort auto-dispatch');
    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Open & fill /compact never snoozes on failed prefill and out-of-order status never resurrects dismissed banner', async () => {
  const mismatch = createUiHarness({
    candidate: idleCandidate(),
    draft: '',
    locationPath: '/c/conv-other',
    composerCascadeId: 'conv-other'
  });
  await flush();
  byTestId(mismatch.body, 'agy-idle-compact-fill')[0].click();
  await flush();
  assert.equal(
    mismatch.idleRequests().some(r => r.method === 'idleCompact.snooze'),
    false,
    'failed/pending target mismatch must NOT prematurely snooze the reminder'
  );
  assert.equal(byTestId(mismatch.body, 'agy-idle-compact-banner').length, 1, 'banner remains visible when prefill has not succeeded');
  mismatch.api().dispose();
});

test('Open & fill /compact succeeds when findComposer() allocates fresh { box, editor } wrappers around the same editor', async () => {
  const sharedEditor = { getEditorState: () => ({}), setEditorState: () => true };
  const otherEditor = { getEditorState: () => ({}), setEditorState: () => true };
  const cardEl = makeEl('div');
  const seenCascadeArgs = [];
  const seenDraftArgs = [];
  const seenReplaceArgs = [];
  let editorForCall = sharedEditor;
  let findCalls = 0;

  const harness = createUiHarness({ candidate: idleCandidate(), draft: '' });
  harness.ctx.__agyNativeAdapter.findComposer = () => {
    findCalls += 1;
    // Always return a brand-new wrapper object just like real lib/native-client.js:findComposer().
    return { box: { getInputCardElement: () => cardEl }, editor: editorForCall };
  };
  harness.ctx.__agyNativeAdapter.composerCascadeId = arg => {
    seenCascadeArgs.push(arg);
    return arg === cardEl ? 'conv-a' : '';
  };
  harness.ctx.__agyNativeAdapter.readComposerDraft = source => {
    seenDraftArgs.push(source);
    return { text: '', snapshot: null };
  };
  harness.ctx.__agyNativeAdapter.replaceComposerText = (text, source) => {
    seenReplaceArgs.push({ text, source });
    return source === sharedEditor;
  };

  await flush();
  byTestId(harness.body, 'agy-idle-compact-fill')[0].click();
  await flush();

  assert.ok(findCalls >= 2, 'findComposer is checked before and after reading the draft');
  assert.deepEqual(seenCascadeArgs, [cardEl, cardEl], 'composerCascadeId receives the underlying DOM anchor, not the wrapper');
  assert.deepEqual(seenDraftArgs, [sharedEditor], 'readComposerDraft receives the underlying lexical editor');
  assert.equal(seenReplaceArgs.length, 1, 'prefill succeeds despite fresh { box, editor } wrapper objects');
  assert.equal(seenReplaceArgs[0].text, '/compact');
  assert.equal(seenReplaceArgs[0].source, sharedEditor);
  assert.ok(harness.idleRequests().some(r => r.method === 'idleCompact.snooze'));
  harness.api().dispose();

  // Conversely, if the underlying editor swaps between checks, fail closed without replacing text.
  const swappedReplace = [];
  let swapCalls = 0;
  const swapHarness = createUiHarness({ candidate: idleCandidate(), draft: '' });
  swapHarness.ctx.__agyNativeAdapter.findComposer = () => {
    swapCalls += 1;
    return { box: { getInputCardElement: () => cardEl }, editor: swapCalls === 1 ? sharedEditor : otherEditor };
  };
  swapHarness.ctx.__agyNativeAdapter.composerCascadeId = () => 'conv-a';
  swapHarness.ctx.__agyNativeAdapter.readComposerDraft = () => ({ text: '', snapshot: null });
  swapHarness.ctx.__agyNativeAdapter.replaceComposerText = (text, source) => {
    swappedReplace.push({ text, source });
    return true;
  };
  await flush();
  byTestId(swapHarness.body, 'agy-idle-compact-fill')[0].click();
  await flush();
  assert.deepEqual(swappedReplace, [], 'underlying editor swap between read and replace must fail closed');
  swapHarness.api().dispose();
});

test('multi-window stale or empty sessionLimits snapshots never erase newer session targets (LWW + tombstones)', async () => {
  const dir = mkTempDir();
  try {
    writeFileSync(join(dir, 'idle-compact-guard-state.json'), JSON.stringify({
      version: 1, enabledSince: T0, dismissed: [], snoozed: []
    }), 'utf8');
    let sessionContextLimitEnabled = true;
    const guard = createIdleCompactGuard({
      getSettings: () => ({
        enabled: true,
        idleCompactGuard: true,
        idleCompactMinutes: 20,
        idleCompactThreshold: 85,
        sessionContextLimit: sessionContextLimitEnabled,
        contextLimit: 0
      }),
      dataDir: dir,
      pollIntervalMs: 0,
      now: () => T0 + 40 * MIN,
      listConversations: async () => [makeConversation('conv-mw', { updateTime: T0 + 5 * MIN })],
      parseSessionData: async () => makeSessionData(230_000, 1_000_000)
    });

    // Window A sets a 256K per-session target at t = T0 + 10_000.
    const setRes = guard.setSessionLimit('conv-mw', 256_000, T0 + 10_000);
    assert.equal(setRes.ok, true);

    // Window B sends an empty snapshot, a stale timestamped snapshot, and an untimestamped snapshot.
    guard.setSessionLimits({});
    guard.setSessionLimits({ 'conv-mw': { limit: 500_000, updatedAt: T0 + 1_000 } });
    guard.setSessionLimits({ 'conv-mw': 500_000 });

    const active = await guard.pollOnce();
    assert.equal(active.candidates.length, 1, 'stale/empty renderer snapshots must not erase the 256K target');
    assert.equal(active.candidates[0].effectiveMaxTokens, 256_000);
    assert.equal(active.candidates[0].effectivePercent, 89.8);

    // Disabling sessionContextLimit in global settings suppresses per-session overrides without wiping them.
    sessionContextLimitEnabled = false;
    const disabled = await guard.pollOnce();
    assert.equal(disabled.candidates.length, 0, '230K / 1M is below 85% when sessionContextLimit is off');
    sessionContextLimitEnabled = true;

    // Window A clears conv-mw back to Global (limit=0 tombstone) at t = T0 + 20_000.
    guard.setSessionLimit('conv-mw', 0, T0 + 20_000);
    // Window B's stale 256K snapshot (t = T0 + 10_000) must not resurrect the cleared target.
    guard.setSessionLimits({ 'conv-mw': { limit: 256_000, updatedAt: T0 + 10_000 } });
    const cleared = await guard.pollOnce();
    assert.equal(cleared.candidates.length, 0, 'tombstone blocks stale snapshot resurrection');

    guard.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
