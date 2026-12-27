import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import {
  PERSISTENT_BUDGET_MS,
  PERSISTENT_REFRESH_MS,
  buildPersistentModePromptSection,
  evaluatePersistentStop,
  hasActivePersistentSessions,
  isPersistentSessionActive,
  readPersistentSessions,
  resolvePersistentDeadline,
  setPersistentSession
} from '../lib/persistent-mode.mjs';
import { collectPackage } from '../lib/package.mjs';
import { atomicJson, installationPaths, installPlugin, repairInstalledWakeupHook, updateInstalledComponentSettings } from '../lib/lifecycle.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { isTurboModeActive } from '../lib/native-auto-allow.mjs';

const repoRoot = resolve('.');

test('persistent session store: 24h deadline, 12h rolling renewal, bounded capacity, and ID validation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-persistent-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t0 = Date.UTC(2026, 11, 27, 12, 0, 0);
  assert.throws(() => setPersistentSession(dir, '../escape', true), /无效的会话 ID/);
  assert.equal(hasActivePersistentSessions(dir), false);

  const created = setPersistentSession(dir, 'conv-alpha', true, { now: t0 });
  assert.equal(created.ok, true);
  assert.equal(created.enabled, true);
  assert.equal(created.deadlineIso, new Date(t0 + PERSISTENT_BUDGET_MS).toISOString().replace(/\.\d{3}Z$/, 'Z'));
  assert.equal(hasActivePersistentSessions(dir), true);
  assert.equal(isPersistentSessionActive(dir, 'conv-alpha', { now: t0 }), true);

  // Within 12h: deadline remains anchored to t0
  const within12h = resolvePersistentDeadline(created.session, t0 + PERSISTENT_REFRESH_MS - 1000);
  assert.equal(within12h.renewed, false);
  assert.equal(within12h.renewedAt, t0);

  // At 12h+: deadline renews forward by 24h from current clock
  const tRenew = t0 + PERSISTENT_REFRESH_MS + 5000;
  const renewed = resolvePersistentDeadline(created.session, tRenew);
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.renewedAt, tRenew);
  assert.equal(renewed.deadlineMs, tRenew + PERSISTENT_BUDGET_MS);

  // Disable cleans up session
  const cleared = setPersistentSession(dir, 'conv-alpha', false, { now: tRenew });
  assert.equal(cleared.enabled, false);
  assert.equal(hasActivePersistentSessions(dir), false);
  assert.deepEqual(readPersistentSessions(dir), {});
});

test('evaluatePersistentStop: respects pure Q&A, background waits, incomplete checklists, unverified edits, scratch goals, and 3-strike circuit breakers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-persistent-stop-'));
  const brainDir = join(dir, 'brain', 'conv-1');
  mkdirSync(join(brainDir, 'scratch'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const settingsStore = createSettingsStore(dir);
  setPersistentSession(dir, 'conv-1', true);

  // 1. Pure Q&A turn (0 tools, no incomplete checklist) -> allows immediate stop without duplicate bubble
  const qaRecords = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>1+1等于几</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: '等于 2。', tool_calls: [] }
  ];
  assert.deepEqual(
    evaluatePersistentStop({
      conversationId: 'conv-1',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 0,
      fullyIdle: true,
      artifactDirectoryPath: brainDir
    }, { dataDir: dir, settingsStore, transcriptRecords: qaRecords }),
    {}
  );

  // 1b. Pure read-only lookup Q&A turn (read_file only, 0 action tools) -> stops immediately on first turn
  const readOnlyQaRecords = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>帮我看下 README 第一行写的什么</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'read_file', args: { Path: '"README.md"' } }] },
    { step_index: 2, type: 'GENERIC', content: 'Command exited with code 1. (quoted inside README fixture)' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '第一行是项目标题。', tool_calls: [] }
  ];
  assert.deepEqual(
    evaluatePersistentStop({
      conversationId: 'conv-1',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 0,
      fullyIdle: true,
      artifactDirectoryPath: brainDir
    }, { dataDir: dir, settingsStore, transcriptRecords: readOnlyQaRecords }),
    {}
  );

  // 2. Reactive background wait (fullyIdle === false, e.g. schedule timer or background command) -> yields cleanly
  const maxInvPayload = {
    conversationId: 'conv-1',
    terminationReason: 'MAX_INVOCATIONS',
    executionNum: 0,
    fullyIdle: false,
    artifactDirectoryPath: brainDir
  };
  assert.deepEqual(
    evaluatePersistentStop(maxInvPayload, { dataDir: dir, settingsStore, transcriptRecords: qaRecords }),
    {}
  );

  // 3. MAX_INVOCATIONS while fullyIdle === true -> auto-continues immediately
  const maxCont = evaluatePersistentStop(
    { ...maxInvPayload, fullyIdle: true },
    { dataDir: dir, settingsStore, transcriptRecords: qaRecords }
  );
  assert.equal(maxCont.decision, 'continue');
  assert.match(maxCont.reason, /invocation ceiling/i);

  // 4. Incomplete update_steps checklist (using real AGY transcript.jsonl stringified args.steps) -> auto-continues naming remaining steps, audits action turn once, then converges cleanly
  const checklistIncomplete = [
    { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>重构并测试</USER_REQUEST>' },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      content: '先改第一部分',
      tool_calls: [{
        name: 'update_steps',
        args: {
          steps: JSON.stringify([
            { title: '修改登录模块', status: 'done' },
            { title: '运行全量单元测试', status: 'pending' }
          ])
        }
      }]
    },
    { step_index: 4, type: 'GENERIC', content: 'OK' }
  ];
  const stepCont = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 0,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: checklistIncomplete });
  assert.equal(stepCont.decision, 'continue');
  assert.match(stepCont.reason, /运行全量单元测试/);

  const checklistDone = [
    ...checklistIncomplete,
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      content: '测试已通过',
      tool_calls: [
        { name: 'run_command', arguments: '{"CommandLine":"npm test"}' },
        {
          name: 'update_steps',
          args: {
            steps: JSON.stringify([
              { title: '修改登录模块', status: 'done' },
              { title: '运行全量单元测试', status: 'done' }
            ])
          }
        }
      ]
    },
    { step_index: 6, type: 'GENERIC', exit_code: 0, content: 'Command exited with code 1. (inside passing test output)' },
    { step_index: 7, type: 'GENERIC', content: 'OK' }
  ];
  assert.deepEqual(
    evaluatePersistentStop({
      conversationId: 'conv-1',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 1,
      continuationActive: true,
      fullyIdle: true,
      artifactDirectoryPath: brainDir
    }, { dataDir: dir, settingsStore, transcriptRecords: checklistDone }),
    {},
    'Once all checklist steps are done and tests exited 0, turn stops cleanly without burning a redundant extra LLM round-trip'
  );

  // 5. Unverified code edit (even if followed by read_file!) -> forces verification once, converges if inspected without new edits, re-arms on new edit, and ignores doc/scratch writes
  const unverifiedEditRecords = [
    { step_index: 10, type: 'USER_INPUT', content: '<USER_REQUEST>修复配置</USER_REQUEST>' },
    {
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      content: '已修改文件',
      tool_calls: [
        { name: 'edit_file', args: { Path: '"a.js"' } },
        { name: 'read_file', args: { Path: '"b.js"' } }
      ]
    },
    { step_index: 12, type: 'GENERIC', content: 'Applied 1 edit.' },
    { step_index: 13, type: 'GENERIC', content: 'export const b = 1;' }
  ];
  const verifyCont = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 0,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: unverifiedEditRecords });
  assert.equal(verifyCont.decision, 'continue');
  assert.match(verifyCont.reason, /without a subsequent verification check/i);

  // Audit segment inspects file via read_file (no test runner in static project) and makes no new edits -> converges cleanly
  const inspectedAfterAudit = [
    ...unverifiedEditRecords,
    {
      step_index: 14,
      type: 'PLANNER_RESPONSE',
      content: '已逐行复核静态脚本无误。',
      tool_calls: [{ name: 'read_file', args: { Path: '"a.js"' } }]
    },
    { step_index: 15, type: 'GENERIC', content: 'export const a = 2;' }
  ];
  assert.deepEqual(
    evaluatePersistentStop({
      conversationId: 'conv-1',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 1,
      continuationActive: true,
      fullyIdle: true,
      artifactDirectoryPath: brainDir
    }, { dataDir: dir, settingsStore, transcriptRecords: inspectedAfterAudit }),
    {}
  );

  // If audit uncovered a bug and mutated a.js again at step 16 without running verification -> re-arms unverified_edit!
  const reEditedWithoutVerify = [
    ...inspectedAfterAudit,
    {
      step_index: 16,
      type: 'PLANNER_RESPONSE',
      content: '再补一处改动',
      tool_calls: [{ name: 'edit_file', args: { Path: '"a.js"' } }]
    },
    { step_index: 17, type: 'GENERIC', content: 'Applied 1 edit.' }
  ];
  const reVerifyCont = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 2,
    continuationActive: true,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: reEditedWithoutVerify });
  assert.equal(reVerifyCont.decision, 'continue');
  assert.match(reVerifyCont.reason, /without a subsequent verification check/i);

  // Markdown / scratch writes after passing command do NOT trigger false unverified_edit
  const docWriteAfterTest = [
    { step_index: 18, type: 'USER_INPUT', content: '<USER_REQUEST>更新说明文档</USER_REQUEST>' },
    {
      step_index: 19,
      type: 'PLANNER_RESPONSE',
      content: '测试已过并更新 README',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"npm test"' } },
        { name: 'edit_file', args: { Path: '"docs/README.md"' } }
      ]
    },
    { step_index: 20, type: 'GENERIC', exit_code: 0, content: 'PASS' },
    { step_index: 21, type: 'GENERIC', content: 'Applied 1 edit.' }
  ];
  assert.deepEqual(
    evaluatePersistentStop({
      conversationId: 'conv-1',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 0,
      fullyIdle: true,
      artifactDirectoryPath: brainDir
    }, { dataDir: dir, settingsStore, transcriptRecords: docWriteAfterTest }),
    {}
  );

  // 5b. Code-mutating turn that DID run a quick check (e.g. v1 game/app build + syntax check) STILL triggers one full Codex Completion & Ambition Audit before finishing, re-arms if polish edits occur, and converges once playtest/audit needs no more edits
  const v1GameBuildWithQuickCheck = [
    { step_index: 100, type: 'USER_INPUT', content: '<USER_REQUEST>做一个肉鸽塔防小游戏</USER_REQUEST>' },
    {
      step_index: 101,
      type: 'PLANNER_RESPONSE',
      content: '已完成第一版代码与语法检查',
      tool_calls: [
        { name: 'write_file', args: { Path: '"game.js"' } },
        { name: 'run_command', args: { CommandLine: '"node --check game.js"' } }
      ]
    },
    { step_index: 102, type: 'GENERIC', content: 'Wrote game.js' },
    { step_index: 103, type: 'GENERIC', exit_code: 0, content: '' }
  ];
  const v1Audit = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 0,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: v1GameBuildWithQuickCheck });
  assert.equal(v1Audit.decision, 'continue');
  assert.match(v1Audit.reason, /Fidelity & Ambition:/);
  assert.match(v1Audit.reason, /browser/);

  // During audit (executionNum: 1), agent plays via browser subagent, finds rough edges, and polishes game.js at step 106!
  const polishPass1 = [
    ...v1GameBuildWithQuickCheck,
    {
      step_index: 104,
      type: 'PLANNER_RESPONSE',
      content: '启动浏览器试玩发现碰撞手感生硬，进行第一轮打磨',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: '"browser"', Role: '"Game Playtester"', Prompt: '"Playtest localhost:5173"' } },
        { name: 'edit_file', args: { Path: '"game.js"' } },
        { name: 'run_command', args: { CommandLine: '"npm test"' } }
      ]
    },
    { step_index: 105, type: 'GENERIC', content: 'Playtest screenshot & report' },
    { step_index: 106, type: 'GENERIC', content: 'Applied 1 edit.' },
    { step_index: 107, type: 'GENERIC', exit_code: 0, content: 'PASS' }
  ];
  const polish1Audit = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 1,
    continuationActive: true,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: polishPass1 });
  assert.equal(polish1Audit.decision, 'continue', 'New polish code edits must re-arm Completion Audit for next playtest verification');

  // Second playtest audit (executionNum: 2) confirms game plays smoothly with zero further code edits needed -> converges cleanly!
  const playtestVerified = [
    ...polishPass1,
    {
      step_index: 108,
      type: 'PLANNER_RESPONSE',
      content: '二次试玩帧率稳定、打击感与波次平衡均已达标。',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: '"browser"', Role: '"Final QA Playtester"', Prompt: '"Verify wave 1-5 gameplay"' } }
      ]
    },
    { step_index: 109, type: 'GENERIC', content: 'All waves verified smoothly.' }
  ];
  assert.deepEqual(
    evaluatePersistentStop({
      conversationId: 'conv-1',
      terminationReason: 'NO_TOOL_CALL',
      executionNum: 2,
      continuationActive: true,
      fullyIdle: true,
      artifactDirectoryPath: brainDir
    }, { dataDir: dir, settingsStore, transcriptRecords: playtestVerified }),
    {}
  );

  // 5c. Asynchronous background task failure delivered via SYSTEM_MESSAGE triggers tool_failure_recovery
  const bgFailRecords = [
    { step_index: 20, type: 'USER_INPUT', content: '<USER_REQUEST>跑全量测试</USER_REQUEST>' },
    { step_index: 21, type: 'PLANNER_RESPONSE', content: '启动后台测试', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }] },
    { step_index: 22, type: 'GENERIC', content: 'Tool is running as a background task with task id: conv-1/task-22' },
    { step_index: 23, type: 'PLANNER_RESPONSE', content: '等待测试完成', tool_calls: [] },
    { step_index: 24, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'Task id "conv-1/task-22" finished with result:\nDuration: 45s\nCommand exited with code 1.\nFAIL tests/auth.test.js' },
    { step_index: 25, type: 'PLANNER_RESPONSE', content: '测试失败了。', tool_calls: [] }
  ];
  const bgFailCont = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 0,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: bgFailRecords });
  assert.equal(bgFailCont.decision, 'continue');
  assert.match(bgFailCont.reason, /stopped immediately after a tool (?:or|\/) command failure/i);

  // 6. Codex 3-strike consecutive tool-failure circuit breaker
  const failTurnBase = [
    { step_index: 20, type: 'USER_INPUT', content: '<USER_REQUEST>运行构建</USER_REQUEST>' }
  ];
  const failAttempt1 = [
    ...failTurnBase,
    { step_index: 21, type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run_command', arguments: '{}' }] },
    { step_index: 22, type: 'GENERIC', content: 'Command exited with code 1.' }
  ];
  const r1 = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 0,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: failAttempt1 });
  assert.equal(r1.decision, 'continue');

  const failAttempt2 = [
    ...failAttempt1,
    { step_index: 23, type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run_command', arguments: '{}' }] },
    { step_index: 24, type: 'GENERIC', exit_code: 2, content: '<truncated output without exit code line>', truncated_fields: ['content'] }
  ];
  const r2 = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 1,
    continuationActive: true,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: failAttempt2 });
  assert.equal(r2.decision, 'continue');

  const failAttempt3 = [
    ...failAttempt2,
    { step_index: 25, type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run_command', arguments: '{}' }] },
    { step_index: 26, type: 'GENERIC', content: 'Command exited with code 1.' }
  ];
  const r3 = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 2,
    continuationActive: true,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: failAttempt3 });
  assert.deepEqual(r3, {}, '3rd consecutive failing tool turn must trip circuit breaker');

  // 7. Scratch persistent-goal.json active -> continues until status becomes complete, and trips 3-strike empty stop circuit breaker
  writeFileSync(join(brainDir, 'scratch', 'persistent-goal.json'), JSON.stringify({
    objective: 'Finish full migration',
    status: 'active'
  }));
  const goalTurn = [
    { step_index: 30, type: 'USER_INPUT', content: '<USER_REQUEST>迁移全部接口</USER_REQUEST>' },
    { step_index: 31, type: 'PLANNER_RESPONSE', content: '阶段 1 完成', tool_calls: [] }
  ];
  const g0 = evaluatePersistentStop({
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    executionNum: 0,
    fullyIdle: true,
    artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: goalTurn });
  assert.equal(g0.decision, 'continue');
  assert.match(g0.reason, /Finish full migration/);

  // 3 consecutive empty continuations with no new transcript records -> circuit break
  assert.equal(evaluatePersistentStop({
    conversationId: 'conv-1', terminationReason: 'NO_TOOL_CALL', executionNum: 1, continuationActive: true, fullyIdle: true, artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: goalTurn }).decision, 'continue');
  assert.equal(evaluatePersistentStop({
    conversationId: 'conv-1', terminationReason: 'NO_TOOL_CALL', executionNum: 2, continuationActive: true, fullyIdle: true, artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: goalTurn }).decision, 'continue');
  assert.deepEqual(evaluatePersistentStop({
    conversationId: 'conv-1', terminationReason: 'NO_TOOL_CALL', executionNum: 3, continuationActive: true, fullyIdle: true, artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: goalTurn }), {});

  // 8. Disabling composerPersistentSwitch in settings immediately suppresses Stop hook continuation
  settingsStore.set({ composerPersistentSwitch: false });
  assert.deepEqual(evaluatePersistentStop({
    conversationId: 'conv-1', terminationReason: 'MAX_INVOCATIONS', executionNum: 0, fullyIdle: true, artifactDirectoryPath: brainDir
  }, { dataDir: dir, settingsStore, transcriptRecords: goalTurn }), {});
});

test('scripts/persistent-mode-hook.mjs executes end-to-end over stdin/stdout and lifecycle materializes hooks.json on demand', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-persistent-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const paths = installationPaths(home);
  mkdirSync(join(paths.root, 'config'), { recursive: true });
  atomicJson(paths.config, { plugins: {}, userSettings: { language: 'zh-CN' } });

  const bundle = collectPackage(repoRoot);
  await installPlugin({ bundle, home, stop: async () => {} });

  // Initially externalSubagents is false and no persistent sessions exist -> hooks.json is absent
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), false);

  // Activating a persistent session + syncing component settings materializes hooks.json
  const settings = createSettingsStore(paths.data);
  setPersistentSession(paths.data, 'conv-live', true);
  await updateInstalledComponentSettings(
    { home, pluginDir: paths.installed, dataDir: paths.data },
    settings,
    () => settings.get()
  );
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), true);
  const installedHooks = JSON.parse(readFileSync(join(paths.installed, 'hooks.json'), 'utf8'));
  assert.ok(installedHooks['agy-powertools/persistent-mode']?.Stop?.[0]?.command);

  // Run the actual CLI hook subprocess with MAX_INVOCATIONS
  const hookScript = join(repoRoot, 'scripts', 'persistent-mode-hook.mjs');
  const proc = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({
      conversationId: 'conv-live',
      terminationReason: 'MAX_INVOCATIONS',
      executionNum: 0,
      fullyIdle: true
    }),
    env: { ...process.env, PLUGIN_DATA: paths.data },
    encoding: 'utf8'
  });
  assert.equal(proc.status, 0);
  const hookOut = JSON.parse(proc.stdout.trim());
  assert.equal(hookOut.decision, 'continue');

  // Verify repairInstalledWakeupHook heals an unprefixed Electron persistent-mode Stop hook independently
  const hooksPath = join(paths.installed, 'hooks.json');
  const receiptPath = join(paths.installed, '.agy-install.json');
  const brokenHooks = JSON.parse(readFileSync(hooksPath, 'utf8'));
  const validWakeCmd = `ELECTRON_RUN_AS_NODE=1 '/opt/Antigravity/antigravity' '${join(paths.installed, './scripts/external-worker-hook.mjs')}'`;
  const unprefixedStopCmd = `'/opt/Antigravity/antigravity' '${join(paths.installed, './scripts/persistent-mode-hook.mjs')}'`;
  brokenHooks['agy-powertools/external-wakeup'].PreToolUse[0].hooks[0].command = validWakeCmd;
  brokenHooks['agy-powertools/persistent-mode'].Stop[0].command = unprefixedStopCmd;
  const brokenBytes = Buffer.from(JSON.stringify(brokenHooks, null, 2) + '\n', 'utf8');
  writeFileSync(hooksPath, brokenBytes);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const { sha256 } = await import('../lib/package.mjs');
  const brokenSha = sha256(brokenBytes);
  receipt.files.find(f => f.path === 'hooks.json').sha256 = brokenSha;
  receipt.optionalFiles.find(f => f.path === 'hooks.json').sha256 = brokenSha;
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');

  const repairRes = repairInstalledWakeupHook({
    home,
    installDir: paths.installed,
    platform: 'darwin'
  });
  assert.equal(repairRes.repaired, true);
  assert.match(repairRes.command, /^ELECTRON_RUN_AS_NODE=1 /);
  assert.match(repairRes.command, /persistent-mode-hook\.mjs'$/);

  // Turning off the persistent session removes hooks.json cleanly when externalSubagents is still off
  setPersistentSession(paths.data, 'conv-live', false);
  await updateInstalledComponentSettings(
    { home, pluginDir: paths.installed, dataDir: paths.data },
    settings,
    () => settings.get()
  );
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), false);
});

test('native-client.js injects powertools_persistent_mode per session, promotes draft persistent mode on first send, and isolates background resolve calls', async () => {
  const sentPayloads = [];
  const fakeService = {
    forkConversation() {},
    async sendUserCascadeMessage(payload) {
      sentPayloads.push(payload);
      return { ok: true };
    }
  };
  const fiberNode = {
    __reactFiber$test: {
      tag: 10,
      type: {},
      memoizedProps: { value: fakeService },
      return: null
    }
  };
  const origResolve = function (...args) {
    return { checkpointConfig: {}, plannerConfig: {}, _args: args };
  };
  const ctx = vm.createContext({
    location: { pathname: '/c/conv-a' },
    document: { querySelector: () => fiberNode, addEventListener() {}, removeEventListener() {} },
    sjc: origResolve,
    __agyNativeBindings: { names: { resolve: 'sjc', segment: 'seg', menu: 'mnu' } },
    I: {
      CascadeConfigSchema: {},
      CheckpointConfigSchema: {},
      CascadePlannerConfigSchema: {},
      PromptSectionCustomizationConfigSchema: {},
      PromptSectionSchema: {}
    },
    tc: (_, val) => structuredClone(val || {}),
    Wb: (_, val) => structuredClone(val || {})
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), ctx);
  const adapter = ctx.__agyNativeAdapter;

  // 1. Draft persistent mode promotes newly created cascadeId on first sendUserCascadeMessage
  const boundEvents = [];
  adapter.onPersistentSessionBind((cid, entry) => boundEvents.push({ cid, entry }));
  adapter.setDraftPersistentMode(true);
  assert.equal(adapter.getDraftPersistentMode(), true);

  await fakeService.sendUserCascadeMessage({ cascadeId: 'conv-new', cascadeConfig: {} });
  assert.equal(adapter.getDraftPersistentMode(), false);
  assert.equal(adapter.getSessionPersistentMode('conv-new'), true);
  assert.equal(boundEvents.length, 1);
  assert.equal(boundEvents[0].cid, 'conv-new');
  const sections0 = sentPayloads[0].cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections || [];
  assert.deepEqual(Array.from(sections0, s => s.title), ['powertools_persistent_mode']);
  assert.match(sections0[0].content, /<persistent_mode>/);
  assert.equal(
    sections0[0].content,
    buildPersistentModePromptSection({ deadlineIso: boundEvents[0].entry.deadlineIso }),
    'Client and host <persistent_mode> prompt templates must stay 100% identical'
  );

  // 2. Sibling conversation conv-other stays untouched, and background resolve without cascadeId stays isolated
  await fakeService.sendUserCascadeMessage({ cascadeId: 'conv-other', cascadeConfig: {} });
  assert.equal(sentPayloads[1].cascadeConfig?.plannerConfig, undefined);

  const bgResolved = ctx.sjc({ worker: 'swarm-1' });
  assert.equal(bgResolved.plannerConfig?.promptSectionCustomizationConfig, undefined);

  const newResolved = ctx.sjc({ cascadeId: 'conv-new' });
  assert.deepEqual(
    Array.from(newResolved.plannerConfig.promptSectionCustomizationConfig.appendPromptSections, s => s.title),
    ['powertools_persistent_mode']
  );

  // 3. Disabling conv-new restores original resolve hook cleanly
  adapter.setSessionPersistentMode('conv-new', false);
  assert.equal(adapter.getSessionPersistentMode('conv-new'), false);
  assert.equal(ctx.sjc, origResolve);

  // 4. Powertools powertools_persistent_mode container does not interfere with Turbo detection in native-auto-allow
  const fakeTurboBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    disabled: false,
    hidden: false,
    style: {},
    textContent: 'Turbo',
    childNodes: [],
    getAttribute: name => (name === 'aria-label' ? 'Turbo mode' : null),
    hasAttribute: name => name === 'aria-label',
    matches: sel => sel.includes('button'),
    closest: () => null
  };
  const fakePersistentRoot = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    hidden: false,
    style: {},
    textContent: '',
    childNodes: [],
    getAttribute: name => (name === 'data-agy-powertools-root' ? 'composer-persistent' : null),
    hasAttribute: name => name === 'data-agy-powertools-root',
    matches: sel => sel.includes('[data-agy-powertools-root]'),
    closest: sel => (sel.includes('[data-agy-powertools-root]') ? fakePersistentRoot : null),
    querySelectorAll: () => []
  };
  const fakeFooter = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    hidden: false,
    style: {},
    childNodes: [fakePersistentRoot, fakeTurboBtn],
    getAttribute: name => (name === 'class' ? 'agy-composer-footer' : null),
    hasAttribute: name => name === 'class',
    matches: sel => sel.includes('.agy-composer-footer'),
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: sel => (sel.includes('button') ? [fakeTurboBtn] : [])
  };
  const fakeDoc = {
    querySelectorAll: sel => (sel.includes('.surface-composer-card') ? [fakeFooter] : [])
  };
  assert.equal(isTurboModeActive(null, fakeDoc), true);
  adapter.dispose();
});

test('native-ui.js mounts ∞ persistent switch in composer rightGroup immediately before 🛡️ 极速, syncs RPC/adapter, and skips side questions', async () => {
  const storage = new Map();
  const hostCalls = [];
  const adapterPersistentCalls = [];
  const mountedRoots = [];

  const makeEl = (tag, attrs = {}) => {
    const rawDataset = {};
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      dataset: new Proxy(rawDataset, {
        get(target, prop) {
          return target[prop];
        },
        set(target, prop, val) {
          const str = String(val);
          target[prop] = str;
          if (typeof prop === 'string') {
            const kebab = `data-${prop.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`;
            el.attrs[kebab] = str;
          }
          return true;
        }
      }),
      style: { setProperty() {}, removeProperty() {}, display: 'flex', flexDirection: 'row' },
      className: '',
      textContent: '',
      childNodes: [],
      isConnected: true,
      parentElement: null,
      get nextSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.childNodes.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentElement.childNodes.length ? this.parentElement.childNodes[idx + 1] : null;
      },
      get firstChild() {
        return this.childNodes[0] || null;
      },
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = String(v);
        }
      },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      toggleAttribute(k, force) {
        const on = force === undefined ? !(k in this.attrs) : Boolean(force);
        if (on) this.setAttribute(k, '');
        else this.removeAttribute(k);
        return on;
      },
      contains(other) {
        for (let cur = other; cur; cur = cur.parentElement) {
          if (cur === this) return true;
        }
        return false;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n && typeof n === 'object') n.parentElement = this;
          this.childNodes.push(n);
        }
      },
      insertBefore(n, ref) {
        if (n && typeof n === 'object') {
          if (n.parentElement) {
            const oldIdx = n.parentElement.childNodes.indexOf(n);
            if (oldIdx >= 0) n.parentElement.childNodes.splice(oldIdx, 1);
          }
          n.parentElement = this;
        }
        const refIdx = ref ? this.childNodes.indexOf(ref) : -1;
        if (refIdx >= 0) this.childNodes.splice(refIdx, 0, n);
        else this.childNodes.push(n);
        return n;
      },
      remove() {
        if (this.parentElement) {
          const idx = this.parentElement.childNodes.indexOf(this);
          if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
        }
        this.isConnected = false;
      },
      closest(sel) {
        const parts = sel.split(',').map(s => s.trim());
        for (let cur = this; cur; cur = cur.parentElement) {
          for (const p of parts) {
            if (p === '.surface-composer-card' && cur.className.includes('surface-composer-card')) return cur;
            if (p === '[data-agy-powertools-root]' && cur.attrs['data-agy-powertools-root']) return cur;
            if (p === '[data-testid="side-question-tab-conversation"]' && cur.attrs['data-testid'] === 'side-question-tab-conversation') return cur;
          }
        }
        return null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const child of node.childNodes || []) {
            if (!child || typeof child !== 'object') continue;
            if (sel === 'button' && child.tagName === 'BUTTON') out.push(child);
            if (sel === 'button,[role="button"]' && (child.tagName === 'BUTTON' || child.attrs?.role === 'button')) out.push(child);
            if (sel === '[data-testid="model-selector-trigger"]' && child.attrs?.['data-testid'] === 'model-selector-trigger') out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }
    };
    return el;
  };

  // Main composer card: leftGroup [plusBtn, modelBtn] + rightGroup [turboBtn(极速 as role="button"), micBtn, voiceBtn]
  const cardEl = makeEl('div');
  cardEl.className = 'surface-composer-card';
  const toolbarRow = makeEl('div');
  const leftGroup = makeEl('div');
  const plusBtn = makeEl('button');
  const modelBtn = makeEl('button', { 'data-testid': 'model-selector-trigger' });
  modelBtn.textContent = 'Gemini 4 Carbon';
  leftGroup.append(plusBtn, modelBtn);

  const rightGroup = makeEl('div');
  const turboBtn = makeEl('div', { role: 'button' });
  turboBtn.textContent = '极速';
  const micBtn = makeEl('button', { 'aria-label': 'Dictate' });
  const voiceBtn = makeEl('button', { 'data-testid': 'voice-start-button' });
  rightGroup.append(turboBtn, micBtn, voiceBtn);

  toolbarRow.append(leftGroup, rightGroup);
  cardEl.append(toolbarRow);

  // Side-question composer card: must NOT receive a persistent switch
  const sideWrap = makeEl('div', { 'data-testid': 'side-question-tab-conversation' });
  const sideCard = makeEl('div');
  sideCard.className = 'surface-composer-card';
  const sideModelBtn = makeEl('button', { 'data-testid': 'model-selector-trigger' });
  const sideSendBtn = makeEl('button', { 'data-testid': 'send-button' });
  const sideRow = makeEl('div');
  sideRow.append(sideModelBtn, sideSendBtn);
  sideCard.append(sideRow);
  sideWrap.append(sideCard);

  const renderTree = node => {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const inst = new node.type({ ...(node.props || {}), children: node.children });
        const out = inst.render();
        return Array.isArray(out) ? renderTree(out[0]) : renderTree(out);
      }
      return renderTree(node.type({ ...(node.props || {}), children: node.children }));
    }
    const children = (node.children || []).map(renderTree);
    return { ...node, children };
  };

  const ctx = vm.createContext({
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
    location: { pathname: '/c/conv-main' },
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', backgroundColor: 'transparent' }),
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: k => { storage.delete(k); }
    },
    React: {
      Fragment: Symbol.for('react.fragment'),
      Component: class { constructor(p) { this.props = p; } },
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: v => ({ current: v }),
      useMemo: fn => fn(),
      useSyncExternalStore: (_, get) => get()
    },
    ReactDOM: {
      createRoot: container => {
        const rootObj = {
          container,
          tree: null,
          render(el) { this.tree = renderTree(el); },
          unmount() { this.tree = null; }
        };
        mountedRoots.push(rootObj);
        return rootObj;
      }
    },
    HC: ({ children }) => ({ type: 'HC', props: {}, children }),
    IC: ({ children }) => ({ type: 'IC', props: {}, children }),
    JC: ({ children, ...props }) => ({ type: 'JC', props, children }),
    Uy: ({ children, ...props }) => ({ type: 'button', props, children }),
    k0: ({ children, ...props }) => ({ type: 'disclosure', props, children }),
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: makeEl('head'),
      body: makeEl('body'),
      documentElement: makeEl('html'),
      title: '',
      querySelector: () => null,
      querySelectorAll: sel => (sel === '[data-testid="model-selector-trigger"]' ? [modelBtn, sideModelBtn] : []),
      createElement: tag => makeEl(tag),
      addEventListener() {}
    },
    __agyInitialSettings: { enabled: true, language: 'zh-CN', contextRing: false, composerPersistentSwitch: true },
    __agyNativeAdapter: {
      composerCascadeId: el => (el === sideModelBtn || el === sideCard ? 'conv-side' : 'conv-main'),
      wrap: el => el,
      executionState: () => null,
      capabilities: () => ({}),
      subagents: () => [],
      setEnabled() {},
      setStageUpdates() {},
      setEfficientIO() {},
      setContextLimit() {},
      setSessionContextLimit() {},
      hydrateSessionContextLimits() {},
      setSessionPersistentMode(cid, on) { adapterPersistentCalls.push([cid, on]); },
      hydrateSessionPersistentModes() {},
      setDraftPersistentMode() {},
      onPersistentSessionBind: () => () => {},
      setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const msg = JSON.parse(raw);
      hostCalls.push(msg);
      if (msg.method === 'settings.get') {
        ctx.__agyPowertoolsReceive(msg.id, { enabled: true, language: 'zh-CN', contextRing: false, composerPersistentSwitch: true });
      } else if (msg.method === 'persistent.list') {
        ctx.__agyPowertoolsReceive(msg.id, { ok: true, sessions: {} });
      } else if (msg.method === 'persistent.set') {
        ctx.__agyPowertoolsReceive(msg.id, {
          ok: true,
          conversationId: msg.conversationId,
          enabled: msg.enabled,
          session: msg.enabled ? { enabled: true, deadlineIso: '2026-12-28T12:00:00Z' } : null
        });
      }
    }
  });

  vm.runInContext(readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8'), ctx);

  // Verify ∞ mount container sits inside rightGroup immediately before turboBtn (🛡️ 极速), and NOT in sideCard
  assert.equal(rightGroup.childNodes[0].attrs['data-agy-powertools-root'], 'composer-persistent');
  assert.equal(rightGroup.childNodes[1], turboBtn);
  assert.equal(sideRow.childNodes.some(n => n.attrs?.['data-agy-powertools-root'] === 'composer-persistent'), false);

  const persistentRoot = mountedRoots.find(r => r.container?.attrs?.['data-agy-powertools-root'] === 'composer-persistent');
  assert.ok(persistentRoot?.tree);
  assert.equal(persistentRoot.tree.props['data-testid'], 'agy-composer-persistent-btn');
  assert.equal(persistentRoot.tree.props['data-active'], 'false');

  // mousedown on ∞ button prevents editor blur
  let mouseDownPrevented = false;
  persistentRoot.tree.props.onMouseDown({ preventDefault() { mouseDownPrevented = true; } });
  assert.equal(mouseDownPrevented, true);

  // Click ∞ to enable persistent mode for conv-main
  persistentRoot.tree.props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(persistentRoot.tree.props['data-active'], 'true');
  assert.equal(persistentRoot.tree.props['aria-pressed'], true);
  assert.deepEqual(adapterPersistentCalls.at(-1), ['conv-main', true]);
  const setCallOn = hostCalls.find(c => c.method === 'persistent.set' && c.enabled === true);
  assert.ok(setCallOn);
  assert.equal(setCallOn.conversationId, 'conv-main');

  // Click ∞ again to disable persistent mode
  persistentRoot.tree.props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(persistentRoot.tree.props['data-active'], 'false');
  assert.deepEqual(adapterPersistentCalls.at(-1), ['conv-main', false]);
  const setCallOff = hostCalls.find(c => c.method === 'persistent.set' && c.enabled === false);
  assert.ok(setCallOff);

  ctx.__agyPowertools.dispose();
});
