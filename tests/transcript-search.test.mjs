import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchTranscripts, searchTranscriptsAsync } from '../lib/transcript-search.mjs';

function writeTranscript(appDataDir, id, steps, mtimeSecOffset = 0) {
  const dir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript.jsonl');
  writeFileSync(file, steps.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  const ts = new Date(Date.now() + mtimeSecOffset * 1000);
  utimesSync(file, ts, ts);
  return file;
}

async function searchBoth(query, options) {
  const sync = searchTranscripts(query, options);
  assert.deepEqual(await searchTranscriptsAsync(query, { budgetMs: 30_000, ...options }), sync);
  return sync;
}

test('searchTranscripts matches prompts, replies, fenced code, and run_command calls with turn jump indices and scope filtering', () => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-'));
  try {
    writeTranscript(appDataDir, 'conv-alpha', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-20T10:00:00Z',
        content: '<USER_REQUEST>\n排查数据库连接超时问题\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-20T10:00:05Z',
        content: '先抓一下端口监听状态。',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"lsof -iTCP:5432 -sTCP:LISTEN"' } }]
      },
      {
        step_index: 4,
        type: 'USER_INPUT',
        created_at: '2026-11-20T10:02:00Z',
        content: '<USER_REQUEST>\n怎么设置连接池参数？\n</USER_REQUEST>'
      },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-20T10:02:10Z',
        content: '建议配置如下：\n```ts\nconst pool = createPool({ maxConnections: 32, idleTimeoutMs: 15000 });\n```\n这样可以避免空闲断连。'
      }
    ], 10);

    writeTranscript(appDataDir, 'sub-noise', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-20T10:03:00Z',
        content: '<USER_REQUEST>\ncreatePool internal subagent\n</USER_REQUEST>'
      }
    ], 20);

    assert.equal(searchTranscripts('a', { appDataDir }).results.length, 0);

    const cjkHit = searchTranscripts('排查', { appDataDir });
    assert.equal(cjkHit.results.length, 1);
    assert.deepEqual(cjkHit.olderConversationIds, []);
    assert.equal(cjkHit.truncated, false);
    assert.equal(cjkHit.limited, false);
    assert.equal(cjkHit.results[0].conversationId, 'conv-alpha');
    assert.equal(cjkHit.results[0].turnNumber, 1);
    assert.equal(cjkHit.results[0].stepIndexStart, 0);
    assert.equal(cjkHit.results[0].kind, 'prompt');

    const cmdHit = searchTranscripts('5432', { appDataDir, scope: 'code' });
    assert.equal(cmdHit.results.length, 1);
    assert.equal(cmdHit.results[0].kind, 'command');
    assert.equal(cmdHit.results[0].turnNumber, 1);
    assert.equal(cmdHit.results[0].stepIndexStart, 0);
    assert.equal(cmdHit.results[0].copyText, 'lsof -iTCP:5432 -sTCP:LISTEN');

    assert.equal(searchTranscripts('5432', { appDataDir, scope: 'text' }).results.length, 0);

    const codeFiltered = searchTranscripts('createPool', {
      appDataDir,
      scope: 'code',
      excludeIds: ['sub-noise']
    });
    assert.equal(codeFiltered.results.length, 1);
    assert.equal(codeFiltered.results[0].conversationId, 'conv-alpha');
    assert.equal(codeFiltered.results[0].turnNumber, 2);
    assert.equal(codeFiltered.results[0].stepIndexStart, 4);
    assert.equal(codeFiltered.results[0].kind, 'code');
    assert.match(codeFiltered.results[0].copyText, /maxConnections: 32/);

    const byAllowlist = searchTranscripts('createPool', {
      appDataDir,
      conversationIds: ['conv-alpha', '../evil-traversal']
    });
    assert.equal(byAllowlist.results.length, 1);
    assert.equal(byAllowlist.results[0].conversationId, 'conv-alpha');
  } finally {
    rmSync(appDataDir, { recursive: true, force: true });
  }
});

test('oversized transcripts recover the first title and absolute jump indices from the prefix', async () => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-tail-'));
  try {
    const filler = 'x'.repeat(70 * 1024);
    const steps = [];
    for (let i = 0; i < 10; i++) {
      steps.push({ step_index: i * 2, type: 'USER_INPUT', content: `<USER_REQUEST>title ${i}\n${filler}</USER_REQUEST>` });
      steps.push({ step_index: i * 2 + 1, type: 'PLANNER_RESPONSE', content: `reply ${i} uniqueTailToken` });
    }
    writeTranscript(appDataDir, 'conv-large', steps);

    const options = {
      appDataDir,
      maxFileBytes: 4096,
      tailBytes: filler.length + 250,
      maxPerConversation: 2
    };
    const res = searchTranscripts('uniqueTailToken', options);
    assert.deepEqual(res.results.map(r => [r.conversationId, r.turnNumber, r.stepIndexStart, r.fallbackTitle]), [
      ['conv-large', 10, 18, 'title 0'],
      ['conv-large', 9, 16, 'title 0']
    ]);
    assert.deepEqual(await searchTranscriptsAsync('uniqueTailToken', options), res);
    assert.equal(searchTranscripts('uniqueTailToken', { ...options, maxResults: 1 }).truncated, true);
    const older = await searchBoth('uniqueTailToken', { ...options, olderOnly: true, conversationIds: res.olderConversationIds });
    assert.deepEqual(older.results.map(r => r.turnNumber), [8, 7]);
    assert.deepEqual(older.olderConversationIds, []);
    assert.equal(older.truncated, true);
    assert.equal(older.limited, true);
  } finally {
    rmSync(appDataDir, { recursive: true, force: true });
  }
});

test('both search paths match escaped text, mixed Unicode escapes, and JSON-encoded command arguments', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-escapes-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const path = String.raw`C:\Users\foo`;
  const commandPath = String.raw`D:\temp\work`;
  const file = writeTranscript(appDataDir, 'escapes', [
    { step_index: 0, type: 'USER_INPUT', content: `Open ${path} and say "hello" before one\ttwo` },
    { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [
      { name: 'run_command', args: { CommandLine: JSON.stringify(`echo "${commandPath}"`) } }
    ] }
  ]);
  appendFileSync(file, String.raw`{"type":"PLANNER_RESPONSE","step_index":2,"content":"snow\u96eaflake"}` + '\n');

  for (const [query, match, kind] of [
    [path.toLowerCase(), path, 'prompt'],
    ['"hello"', '"hello"', 'prompt'],
    ['one\ttwo', 'one\ttwo', 'prompt'],
    ['snow雪flake', 'snow雪flake', 'response'],
    [commandPath, commandPath, 'command']
  ]) {
    const expected = searchTranscripts(query, { appDataDir });
    assert.equal(expected.results.length, 1);
    const [hit] = expected.results;
    assert.equal(hit.kind, kind);
    assert.equal(hit.snippet.slice(hit.matchIndex, hit.matchIndex + hit.matchLength), match);
    assert.deepEqual(await searchTranscriptsAsync(query, { appDataDir }), expected);
  }
});

test('a tail starting exactly after a newline and its older pass cover each matching reply once', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-boundary-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const reply = { step_index: 8, type: 'PLANNER_RESPONSE', content: 'boundary match' };
  writeTranscript(appDataDir, 'boundary', [
    { step_index: 2, type: 'USER_INPUT', content: 'initial title' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: 'old boundary match' },
    { step_index: 4, type: 'USER_INPUT', content: 'Error: The stream was interrupted' },
    { step_index: 6, type: 'USER_INPUT', content: 'another prompt' },
    reply
  ]);
  const options = {
    appDataDir, maxFileBytes: 1, tailBytes: Buffer.byteLength(JSON.stringify(reply) + '\n')
  };
  const result = await searchBoth('boundary match', options);
  assert.deepEqual(result.results.map(r => r.stepIndex), [8]);
  assert.deepEqual([result.results[0].turnNumber, result.results[0].stepIndexStart, result.results[0].fallbackTitle], [
    2, 6, 'initial title'
  ]);
  assert.deepEqual(result.olderConversationIds, ['boundary']);
  assert.equal(result.limited, false);
  const older = await searchBoth('boundary match', {
    ...options, olderOnly: true, conversationIds: result.olderConversationIds
  });
  assert.deepEqual(older.results.map(r => [r.stepIndex, r.turnNumber, r.stepIndexStart]), [[3, 1, 2]]);
  assert.deepEqual(older.olderConversationIds, []);
  assert.equal(older.truncated, false);
  assert.equal(older.limited, false);
});

test('a command found only before the default search window can be retrieved with its original turn', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-history-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const command = 'pnpm run rebuild-previous-index';
  const filler = 'x'.repeat(64 * 1024);
  writeTranscript(appDataDir, 'large-history', [
    { step_index: 0, type: 'USER_INPUT', content: 'Review the build' },
    { step_index: 4, type: 'USER_INPUT', content: 'Compare scripts' },
    { step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [
      { name: 'run_command', args: { CommandLine: JSON.stringify(command) } }
    ] },
    ...Array.from({ length: 144 }, (_, i) => ({ step_index: i + 6, type: 'GENERIC', content: filler }))
  ]);
  const options = { appDataDir, scope: 'code' };
  const recent = await searchBoth(command, options);
  assert.deepEqual(recent.results, []);
  assert.equal(recent.scannedConversations, 1);
  assert.equal(recent.truncated, true);
  assert.equal(recent.limited, false);
  assert.deepEqual(recent.olderConversationIds, ['large-history']);

  const older = await searchBoth(command, { ...options, olderOnly: true, conversationIds: recent.olderConversationIds });
  assert.equal(older.results.length, 1);
  const [hit] = older.results;
  assert.deepEqual([hit.conversationId, hit.kind, hit.copyText], ['large-history', 'command', command]);
  assert.deepEqual([hit.fallbackTitle, hit.turnNumber, hit.stepIndexStart, hit.stepIndex], ['Review the build', 2, 4, 5]);
  assert.deepEqual(older.olderConversationIds, []);
  assert.equal(older.truncated, false);
  assert.equal(older.limited, false);

  for (const selection of [{}, { conversationIds: [] }, { conversationIds: ['../large-history'] }]) {
    const unselected = await searchBoth(command, { ...options, olderOnly: true, ...selection });
    assert.deepEqual(unselected.results, []);
    assert.equal(unselected.scannedConversations, 0);
  }
});

test('a single unterminated record crossing the tail in a UTF-8 character is searchable once', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-long-record-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const file = writeTranscript(appDataDir, 'long-line', []);
  const query = '雪花❄';
  const step = { step_index: 42, type: 'USER_INPUT', content: '第一行\n' };
  // Put the first multibyte character of the match across a 256 KiB read boundary.
  const beforeContentEnd = Buffer.byteLength(JSON.stringify(step)) - 2;
  step.content += 'x'.repeat(256 * 1024 - 1 - beforeContentEnd) + query + 'z'.repeat(500);
  const record = Buffer.from(JSON.stringify(step));
  writeFileSync(file, record);
  const options = { appDataDir, maxFileBytes: 1024, tailBytes: record.length - record.indexOf(query) - 1 };
  const recent = await searchBoth(query, options);
  assert.deepEqual(recent.results, []);
  assert.deepEqual(recent.olderConversationIds, ['long-line']);
  const older = await searchBoth(query, { ...options, olderOnly: true, conversationIds: recent.olderConversationIds });
  assert.equal(older.results.length, 1);
  const [hit] = older.results;
  assert.equal(hit.snippet.slice(hit.matchIndex, hit.matchIndex + hit.matchLength), query);
  assert.deepEqual([hit.turnNumber, hit.stepIndexStart, hit.fallbackTitle], [1, 42, '第一行']);
  assert.equal(older.truncated, false);
});

test('result and conversation caps are reported separately from omitted transcript prefixes', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-limits-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  writeTranscript(appDataDir, 'newer', Array.from({ length: 3 }, (_, i) => ({
    step_index: i, type: 'USER_INPUT', content: 'a matching prompt'
  })), 20);
  writeTranscript(appDataDir, 'older', [{ step_index: 0, type: 'USER_INPUT', content: 'another matching prompt' }]);
  for (const limit of [{ maxResults: 2 }, { maxPerConversation: 2 }, { maxConversations: 1 }]) {
    const result = await searchBoth('matching', { appDataDir, ...limit });
    assert.deepEqual(result.olderConversationIds, []);
    assert.equal(result.truncated, true, JSON.stringify(limit));
    assert.equal(result.limited, true, JSON.stringify(limit));
  }
});

test('hits without step indices keep distinct identities if a growing log shifts the search window', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-append-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const output = { type: 'GENERIC', content: 'Command output: 搜索 needle' };
  const tail = (JSON.stringify(output) + '\n').repeat(2);
  const file = writeTranscript(appDataDir, 'growing', [
    { type: 'USER_INPUT', content: '运行命令' }, output, output
  ]);
  const options = { appDataDir, maxFileBytes: 1, tailBytes: Buffer.byteLength(tail) };
  const fast = await searchBoth('needle', options);
  const offsets = fast.results.map(hit => hit.byteOffset);
  assert.equal(new Set(offsets).size, 2);
  appendFileSync(file, JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(200) }) + '\n');
  const older = await searchBoth('needle', { ...options, conversationIds: fast.olderConversationIds, olderOnly: true });
  assert.deepEqual(older.results.map(hit => hit.byteOffset), offsets);
});

test('a prefix record too large to decode leaves the historical search incomplete', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-giant-record-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  writeTranscript(appDataDir, 'large-output', [{ type: 'GENERIC', content: 'x'.repeat(17 * 1024 * 1024) }]);
  const older = await searchBoth('absent', { appDataDir, conversationIds: ['large-output'], olderOnly: true });
  assert.deepEqual(older.results, []);
  assert.equal(older.limited, true);
  assert.equal(older.truncated, true);
});

test('an unreadable transcript marks the search as limited', {
  skip: process.platform === 'win32' || process.getuid?.() === 0
}, async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-denied-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const file = writeTranscript(appDataDir, 'denied', [{ step_index: 0, type: 'USER_INPUT', content: 'target' }]);
  chmodSync(file, 0);
  const result = await searchBoth('target', { appDataDir });
  assert.deepEqual(result.results, []);
  assert.deepEqual(result.olderConversationIds, []);
  assert.equal(result.truncated, true);
  assert.equal(result.limited, true);
});

test('async search returns a bounded, ordered partial result when its time budget expires', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-search-budget-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  writeTranscript(appDataDir, 'newest', Array.from({ length: 256 }, (_, i) => ({
    step_index: i, type: 'USER_INPUT', content: `find-me ${i}`
  })), 20);
  writeTranscript(appDataDir, 'older', [{ step_index: 0, type: 'USER_INPUT', content: 'find-me' }]);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed++);

  const expired = await searchTranscriptsAsync('absent', { appDataDir, budgetMs: 0 });
  assert.equal(expired.limited, true);
  assert.equal(expired.scannedConversations, 0);

  const result = await searchTranscriptsAsync('find-me', { appDataDir, budgetMs: 6 });
  assert.equal(result.truncated, true);
  assert.equal(result.limited, true);
  assert.deepEqual(result.olderConversationIds, []);
  assert.equal(result.scannedConversations, 1);
  assert.deepEqual(result.results.map(r => r.stepIndex), [127, 126, 125]);
});
