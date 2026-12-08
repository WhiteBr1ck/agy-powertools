import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildLiveSnapshot,
  normalizeChildWorker,
  normalizePendingInput,
  normalizeWorkerAlert,
  projectLegacyNativeSessionFields
} from '../lib/worker-state.mjs';
import {
  createOrUpdateBatch,
  listArmedBatchesForSession
} from '../lib/external-wakeup.mjs';

test('worker-state normalizes children, alerts, pendingInput, and bounds liveSnapshot cleanly', () => {
  const nowMs = 1_765_150_000_000;
  const child = normalizeChildWorker({
    threadId: 'thr_child_1',
    parentThreadId: 'thr_root_1',
    agentNickname: 'explorer',
    agentRole: 'codebase_explorer',
    status: 'running',
    durationMs: 12_500,
    speedTps: 41.26,
    contextWindow: {
      usedTokens: 40_000,
      cachedTokens: 32_000,
      newInputTokens: 8_000,
      maxTokens: 200_000,
      usedPercent: 20,
      cacheHitPercent: 80
    },
    currentTool: { name: 'run_command', command: 'npm test', startedAt: nowMs - 4200 },
    lastMessage: 'A'.repeat(300)
  }, nowMs);

  assert.equal(child.threadId, 'thr_child_1');
  assert.equal(child.nickname, 'explorer');
  assert.equal(child.role, 'codebase_explorer');
  assert.equal(child.durationMs, 12_500);
  assert.equal(child.speedTps, 41.3);
  assert.equal(child.contextWindow.usedPercent, 20);
  assert.equal(child.contextWindow.cacheHitPercent, 80);
  assert.equal(child.currentTool.name, 'run_command');
  assert.equal(child.currentTool.elapsedMs, 4200);
  assert.ok(child.lastMessage.length <= 240);

  const alert = normalizeWorkerAlert({ level: 'WARN', code: 'rate_limit', message: 'retrying in 2s' }, nowMs);
  assert.equal(alert.level, 'warn');
  assert.equal(alert.code, 'rate_limit');

  const pending = normalizePendingInput({
    requestId: 'req_1',
    kind: 'select',
    prompt: 'Keep local migration?',
    options: ['Yes', 'No']
  }, nowMs);
  assert.deepEqual(pending.options, ['Yes', 'No']);

  const snap = buildLiveSnapshot({
    phase: 'tool',
    lastMessage: 'B'.repeat(220),
    steps: [{ toolCalls: [{ name: 'wait', summary: 'explorer', status: 'running', startedAt: nowMs - 1500 }] }],
    children: [child],
    alerts: [alert],
    pendingInput: pending
  }, { nowMs });

  assert.equal(snap.phase, 'tool');
  assert.ok(snap.lastMessage.length <= 160);
  assert.equal(snap.currentTool.name, 'wait');
  assert.equal(snap.activeChildren.length, 1);
  assert.equal(snap.activeChildren[0].nickname, 'explorer');
  assert.equal(snap.activeChildren[0].currentTool, 'run_command: npm test');
  assert.equal(snap.lastAlert.code, 'rate_limit');
  assert.equal(snap.pendingInput.requestId, 'req_1');

  // Empty worker produces null so legacy payloads stay clean
  assert.equal(buildLiveSnapshot({ phase: 'running' }), null);
});

test('projectLegacyNativeSessionFields projects unified nativeSessionId cleanly per backend', () => {
  assert.deepEqual(projectLegacyNativeSessionFields('codex', 'thr_123'), { codexThreadId: 'thr_123' });
  assert.deepEqual(projectLegacyNativeSessionFields('claude', 'cl_456'), { claudeSessionId: 'cl_456' });
  assert.deepEqual(projectLegacyNativeSessionFields('companion', 'pi_789'), { adapterSessionId: 'pi_789' });
  assert.deepEqual(projectLegacyNativeSessionFields('codex', 'thr_123', { ephemeral: true }), {});
  assert.deepEqual(projectLegacyNativeSessionFields('api', 'x'), {});
});

test('listArmedBatchesForSession matches batches pinned to altRunId (serviceRunId) preventing missed timeout wakes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wake-altrun-'));
  try {
    createOrUpdateBatch({
      dataDir: dir,
      batchId: 'batch_wave4a',
      members: [{ sessionId: 'codex_wave4a', runId: 'run_service_real_999' }],
      until: 'all',
      ownerConversationId: 'conv_main_1',
      ownerVerified: true,
      notifyOnComplete: true
    });

    // Old bug: matching only MCP-allocated runId missed batches pinned to serviceRunId
    const matched = listArmedBatchesForSession({
      dataDir: dir,
      sessionId: 'codex_wave4a',
      runId: 'run_mcp_initial_111',
      altRunId: 'run_service_real_999'
    });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].batchId, 'batch_wave4a');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
