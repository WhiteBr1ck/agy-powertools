import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportConversationMarkdown,
  exportConversationMarkdownAsync,
  extractUserMessage,
  formatConversationMarkdown,
  isValidConversationId,
  parseTranscriptTurns,
  sanitizeMarkdownFilename
} from '../lib/transcript-export.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { buildRemoteWorkerCode } from '../lib/ssh-remote.mjs';
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  exportSettingsPayload,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;
const nativeUiSource = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
const nativeI18nSource = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');

function jsonl(steps) {
  return steps.map(s => JSON.stringify(s)).join('\n') + '\n';
}

function createMockCdpClient({ origin = 'https://127.0.0.1:42000', sshKind = '', sshHost = '' } = {}) {
  const listeners = new Set();
  const replies = [];
  const client = {
    onEvent(fn) { listeners.add(fn); },
    emit(event) { return Promise.all([...listeners].map(fn => fn(event))); },
    socket: { addEventListener() {}, close() {} },
    async send(method, params = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('navigator.userAgent')) {
          return {
            result: {
              value: {
                ua: 'Mozilla/5.0 Antigravity/2.34.0',
                isHub: true,
                sshKind,
                sshHost,
                title: sshHost ? `Proj - Antigravity (SSH: ${sshHost})` : 'Antigravity'
              }
            }
          };
        }
        if (expr.includes('ssh.getState')) {
          return { result: { value: { sshHost, title: '' } } };
        }
        if (expr.includes('globalThis.__agyPowertoolsReceive')) {
          const m = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
          if (m) replies.push({ id: Number(m[1]), payload: JSON.parse(m[2]) });
          return { result: { value: true } };
        }
        if (expr.includes('globalThis.__agyPowertoolsReject')) {
          const m = expr.match(/globalThis\.__agyPowertoolsReject\?\.\((\d+),([\s\S]+)\)$/);
          if (m) replies.push({ id: Number(m[1]), error: JSON.parse(m[2]) });
          return { result: { value: true } };
        }
        return { result: { value: false } };
      }
      return {};
    }
  };
  return {
    client,
    async attachContext(contextId = 10) {
      await client.emit({
        method: 'Runtime.executionContextCreated',
        params: { context: { id: contextId, origin, auxData: { isDefault: true, frameId: 'main-frame' } } }
      });
    },
    async rpc(id, body, contextId = 10) {
      await client.emit({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: contextId, payload: JSON.stringify({ id, ...body }) }
      });
      return replies.find(r => r.id === id);
    }
  };
}

test('extractUserMessage strips metadata boilerplate, preserves quotes, and redacts absolute upload paths', () => {
  const raw = [
    '<USER_REQUEST>',
    '@[Quote] Explain this behavior',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-04T15:00:00+08:00.',
    '',
    'The user has uploaded 2 image(s):',
    '- /home/alice/.gemini/antigravity/brain/conv-1/.user_uploaded/shot_1.png',
    '- C:\\Users\\alice\\.gemini\\brain\\conv-1\\.user_uploaded\\shot_2.webp',
    'You can embed this image in an artifact if you need the USER to review it.',
    '',
    'The user has mentioned some items in the form @[ITEM]:',
    '',
    '@[Quote] is a [Text Block]:',
    'const x = 1;',
    'const y = 2;',
    '</ADDITIONAL_METADATA>',
    '<USER_SETTINGS_CHANGE>',
    'The user changed setting `Model Selection`.',
    '</USER_SETTINGS_CHANGE>'
  ].join('\n');

  const extracted = extractUserMessage(raw);
  assert.equal(extracted.text, '@[Quote] Explain this behavior');
  assert.deepEqual(extracted.attachments, ['shot_1.png', 'shot_2.webp']);
  assert.deepEqual(extracted.quotes, [{ label: 'Quote', text: 'const x = 1;\nconst y = 2;' }]);
});

test('parseTranscriptTurns and formatConversationMarkdown separate clean Q&A from full thinking and merged tool calls', () => {
  const raw = jsonl([
    { step_index: 0, source: 'SYSTEM', type: 'USER_INPUT', content: '<USER_REQUEST>internal bootstrap</USER_REQUEST>' },
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nHow do I run tests?\n</USER_REQUEST>' },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      thinking: 'Check package.json </details> safely.',
      content: 'Let me check package.json first.',
      tool_calls: [{ name: 'default_api:read_file', args: { Path: '/repo/package.json' } }]
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      content: { unexpected: true },
      thinking: null,
      tool_calls: [{ name: 'run_command', args: JSON.stringify({ CommandLine: 'npm test -- --grep `unit`' }) }]
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      content: 'Run `npm test` in the project root.'
    },
    { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Error: The stream was interrupted.' },
    { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Second question</USER_REQUEST>' },
    { step_index: 7, type: 'PLANNER_RESPONSE', content: 'Intermediate note only.', tool_calls: [{ name: 'search_web', args: { query: 'node test' } }] },
    { step_index: 8, type: 'ERROR_MESSAGE', content: 'Rate limited' }
  ]) + '{malformed json line\n';

  const turns = parseTranscriptTurns(raw);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].userText, 'How do I run tests?');
  assert.equal(turns[1].userText, 'Second question');

  const clean = formatConversationMarkdown(turns, {
    conversationId: 'conv-123',
    title: 'Test Chat',
    mode: 'clean',
    language: 'en',
    exportedAt: '2026-12-04 15:30:00'
  });
  assert.equal(clean.turnCount, 2);
  assert.equal(clean.filename, 'Test Chat.md');
  assert.ok(clean.markdown.includes('# Test Chat'));
  assert.ok(clean.markdown.includes('- Conversation ID: `conv-123`'));
  assert.ok(clean.markdown.includes('Run `npm test` in the project root.'));
  assert.equal(clean.markdown.includes('Let me check package.json first.'), false);
  assert.equal(clean.markdown.includes('<details>'), false);
  assert.ok(clean.markdown.includes('Intermediate note only.'));
  assert.equal(clean.markdown.includes('[object Object]'), false);
  assert.doesNotMatch(clean.markdown, FORBIDDEN_DOT_RE);

  const full = formatConversationMarkdown(turns, {
    conversationId: 'conv-123',
    title: 'Test Chat',
    mode: 'full',
    language: 'zh-CN',
    exportedAt: '2026-12-04 15:30:00'
  });
  assert.ok(full.markdown.includes('## 用户'));
  assert.ok(full.markdown.includes('## 助手'));
  assert.ok(full.markdown.includes('<summary>思考过程</summary>'));
  assert.ok(full.markdown.includes('&lt;/details> safely.'));
  assert.ok(full.markdown.includes('<summary>工具调用 (2)</summary>'));
  assert.ok(full.markdown.includes('`` npm test -- --grep `unit` ``'));
  assert.ok(full.markdown.includes('> **错误**: Rate limited'));
  assert.doesNotMatch(full.markdown, FORBIDDEN_DOT_RE);

  const tw = formatConversationMarkdown(turns, {
    conversationId: 'conv-123',
    mode: 'full',
    language: 'zh-TW',
    exportedAt: '2026-12-04 15:30:00'
  });
  assert.ok(tw.markdown.includes('## 使用者'));
  assert.ok(tw.markdown.includes('<summary>思考過程</summary>'));
  assert.ok(tw.markdown.includes('<summary>工具呼叫 (2)</summary>'));
});

test('notify_user tool calls and NOTIFY_USER steps are preserved as assistant answers in both clean and full modes', () => {
  const raw = jsonl([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Finish the task</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'Working on step 1...',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      thinking: 'All checks passed, report summary.',
      content: '',
      tool_calls: [{ name: 'default_api:notify_user', args: { Message: 'All tasks completed cleanly.\n\n- Tests passed' } }]
    },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Status?</USER_REQUEST>' },
    { step_index: 4, type: 'NOTIFY_USER', message: 'Standalone notify answer.' }
  ]);

  const turns = parseTranscriptTurns(raw);
  assert.equal(turns.length, 2);

  const clean = formatConversationMarkdown(turns, { conversationId: 'conv-notify', title: 'Task Mode', mode: 'clean', language: 'en', exportedAt: '2026-12-04 15:50:00' });
  assert.ok(clean.markdown.includes('All tasks completed cleanly.\n\n- Tests passed'));
  assert.equal(clean.markdown.includes('Working on step 1...'), false);
  assert.ok(clean.markdown.includes('Standalone notify answer.'));

  const full = formatConversationMarkdown(turns, { conversationId: 'conv-notify', title: 'Task Mode', mode: 'full', language: 'en', exportedAt: '2026-12-04 15:50:00' });
  assert.ok(full.markdown.includes('All tasks completed cleanly.\n\n- Tests passed'));
  assert.ok(full.markdown.includes('<summary>Thinking</summary>'));
  assert.equal(full.markdown.includes('- `notify_user`'), false);
  assert.ok(full.markdown.includes('Standalone notify answer.'));
});

test('sanitizeMarkdownFilename handles illegal characters, reserved Windows names, and long titles', () => {
  assert.equal(sanitizeMarkdownFilename('Hello: <World> / "Test"?*', 'abc123'), 'Hello World Test.md');
  assert.equal(sanitizeMarkdownFilename('CON', 'abc123'), 'conversation-abc123.md');
  assert.equal(sanitizeMarkdownFilename('   ...   ', 'abc123'), 'conversation-abc123.md');
  const longName = sanitizeMarkdownFilename('a'.repeat(120), 'abc123');
  assert.equal(longName.length, 83);
  assert.ok(longName.endsWith('.md'));
  assert.equal(isValidConversationId('../secret'), false);
  assert.equal(isValidConversationId('conv_01-abc'), true);
});

test('exportConversationMarkdown prefers transcript_full.jsonl, falls back to transcript.jsonl when absent or oversized, and guards invalid IDs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-export-md-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const writeLogs = (id, files) => {
    const logs = join(dir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(logs, name), content, 'utf8');
    }
  };

  writeLogs('conv-full', {
    'transcript.jsonl': jsonl([
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Hi</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Compact reply' }
    ]),
    'transcript_full.jsonl': jsonl([
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Hi</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Full untruncated reply' }
    ])
  });

  const syncFull = exportConversationMarkdown('conv-full', { appDataDir: dir, language: 'en' });
  assert.equal(syncFull.sourceFile, 'transcript_full.jsonl');
  assert.ok(syncFull.markdown.includes('Full untruncated reply'));

  const asyncFull = await exportConversationMarkdownAsync('conv-full', { appDataDir: dir, language: 'en' });
  assert.equal(asyncFull.sourceFile, 'transcript_full.jsonl');
  assert.ok(asyncFull.markdown.includes('Full untruncated reply'));

  // Oversized transcript_full.jsonl falls back cleanly to compact transcript.jsonl
  writeLogs('conv-fallback', {
    'transcript_full.jsonl': 'x'.repeat(2048),
    'transcript.jsonl': jsonl([
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Compact works</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Compact answer' }
    ])
  });
  const fallbackRes = await exportConversationMarkdownAsync('conv-fallback', { appDataDir: dir, maxBytes: 1024, language: 'en' });
  assert.equal(fallbackRes.sourceFile, 'transcript.jsonl');
  assert.ok(fallbackRes.markdown.includes('Compact answer'));

  assert.throws(() => exportConversationMarkdown('../escape', { appDataDir: dir }), err => err.code === 'invalid-conversation-id');
  await assert.rejects(() => exportConversationMarkdownAsync('missing-conv', { appDataDir: dir }), err => err.code === 'transcript-not-found');
  await assert.rejects(() => exportConversationMarkdownAsync('conv-fallback', { appDataDir: dir, maxBytes: 10 }), err => err.code === 'transcript-too-large');

  // Symlinked transcript file pointing outside brain/ is blocked, while symlinked appDataDir still works
  const outsideSecret = join(dir, 'outside-secret.jsonl');
  writeFileSync(outsideSecret, jsonl([
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>secret</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'top-secret' }
  ]));
  const symLogs = join(dir, 'brain', 'conv-symlink', '.system_generated', 'logs');
  mkdirSync(symLogs, { recursive: true });
  symlinkSync(outsideSecret, join(symLogs, 'transcript_full.jsonl'));
  assert.throws(() => exportConversationMarkdown('conv-symlink', { appDataDir: dir }), err => err.code === 'transcript-not-found');
  await assert.rejects(() => exportConversationMarkdownAsync('conv-symlink', { appDataDir: dir }), err => err.code === 'transcript-not-found');

  const symlinkedAppData = join(dir, 'app-data-link');
  symlinkSync(dir, symlinkedAppData);
  const viaSymlinkRoot = await exportConversationMarkdownAsync('conv-full', { appDataDir: symlinkedAppData, language: 'en' });
  assert.ok(viaSymlinkRoot.markdown.includes('Full untruncated reply'));
});

test('conversationMarkdown setting defaults to true, validates booleans, and round-trips as portable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-export-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(DEFAULT_SETTINGS.conversationMarkdown, true);
  const store = createSettingsStore(dir);
  assert.equal(store.get().conversationMarkdown, true);
  store.set({ conversationMarkdown: false });
  assert.equal(store.get().conversationMarkdown, false);
  assert.throws(() => store.set({ conversationMarkdown: 'yes' }), /设置选项无效/);
  const exported = exportSettingsPayload(store.get());
  assert.equal(exported.settings.conversationMarkdown, false);
  const imported = sanitizeImportedSettings(exported);
  assert.equal(imported.patch.conversationMarkdown, false);
});

test('native-host session.exportMarkdown handles local export, disabled guard, and SSH remote forwarding', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-export-'));
  const previousAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  let stopLocal;
  let stopSsh;
  t.after(() => {
    stopLocal?.();
    stopSsh?.();
    if (previousAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = previousAppDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const logs = join(dir, 'brain', 'conv-rpc', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript_full.jsonl'), jsonl([
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Hello host</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Hello from host!' }
  ]));

  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '42011\n');
  const origin = 'https://127.0.0.1:42011';
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => ({
    json: async () => [
      { id: 'local-1', type: 'page', title: 'Antigravity', url: origin, webSocketDebuggerUrl: 'ws://127.0.0.1:42011/devtools/page/local' }
    ]
  }));
  const mockLocal = createMockCdpClient({ origin });
  const settings = createSettingsStore(join(dir, 'data'));
  stopLocal = startNativeIntegration({
    parseSessionData: () => ({}),
    dataDir: join(dir, 'data'),
    settings,
    portFile,
    onStatus: () => {},
    discover: async () => ['sampleNativeName'],
    connect: async () => mockLocal.client
  });
  await stopLocal.ready;
  await mockLocal.attachContext();

  const okReply = await mockLocal.rpc(1, {
    method: 'session.exportMarkdown',
    conversationId: 'conv-rpc',
    mode: 'clean',
    title: 'RPC Chat',
    language: 'en'
  });
  assert.equal(okReply.payload.conversationId, 'conv-rpc');
  assert.equal(okReply.payload.filename, 'RPC Chat.md');
  assert.ok(okReply.payload.markdown.includes('Hello from host!'));

  settings.set({ conversationMarkdown: false });
  const disabledReply = await mockLocal.rpc(2, {
    method: 'session.exportMarkdown',
    conversationId: 'conv-rpc'
  });
  assert.equal(disabledReply.payload.errorCode, 'export-disabled');
  assert.match(disabledReply.payload.error, /对话 Markdown 导出功能已关闭/);

  // SSH remote routing
  const remoteCalls = [];
  const sshPortFile = join(dir, 'DevToolsActivePort-ssh');
  writeFileSync(sshPortFile, '42012\n');
  const sshOrigin = 'https://127.0.0.1:42012';
  fetchMock.mock.mockImplementation(async () => ({
    json: async () => [
      { id: 'ssh-1', type: 'page', title: 'Proj - Antigravity (SSH: dev-box)', url: sshOrigin, webSocketDebuggerUrl: 'ws://127.0.0.1:42012/devtools/page/ssh' }
    ]
  }));
  const mockSsh = createMockCdpClient({ origin: sshOrigin, sshKind: 'ssh', sshHost: 'dev-box' });
  const sshSettings = createSettingsStore(join(dir, 'data-ssh'));
  stopSsh = startNativeIntegration({
    parseSessionData: () => ({}),
    dataDir: join(dir, 'data-ssh'),
    settings: sshSettings,
    portFile: sshPortFile,
    onStatus: () => {},
    remoteTelemetry: {
      async exportMarkdown(host, params) {
        remoteCalls.push({ host, params });
        return { conversationId: params.conversationId, filename: 'Remote.md', title: 'Remote', mode: params.mode, turnCount: 1, markdown: '# Remote\n' };
      },
      async close() {}
    },
    discover: async () => ['sampleNativeName'],
    connect: async () => mockSsh.client
  });
  await stopSsh.ready;
  await mockSsh.attachContext();

  const sshReply = await mockSsh.rpc(3, {
    method: 'session.exportMarkdown',
    conversationId: 'remote-1',
    mode: 'full',
    title: 'Remote Chat',
    language: 'en'
  });
  assert.equal(remoteCalls.length, 1);
  assert.equal(remoteCalls[0].host, 'dev-box');
  assert.equal(remoteCalls[0].params.conversationId, 'remote-1');
  assert.equal(remoteCalls[0].params.mode, 'full');
  assert.equal(sshReply.payload.markdown, '# Remote\n');
});

test('ssh-remote worker bundle includes transcript-export.mjs and serves exportMarkdown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-worker-md-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = join(dir, 'brain', 'ssh-conv', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript_full.jsonl'), jsonl([
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Ping SSH</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Pong SSH' }
  ]));

  const workerCode = buildRemoteWorkerCode();
  const workerScript = join(dir, 'worker.cjs');
  writeFileSync(workerScript, workerCode, 'utf8');
  const child = spawn(process.execPath, [workerScript], {
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: dir },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill(); } catch {} });

  const response = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('SSH worker timed out')), 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      out += chunk;
      for (const line of out.split('\n')) {
        if (!line.startsWith('__AGY_PT__:')) continue;
        const msg = JSON.parse(line.slice('__AGY_PT__:'.length));
        if (msg.type === 'res' && msg.id === 42) {
          clearTimeout(timer);
          resolve(msg);
          return;
        }
      }
    });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.stdin.write(JSON.stringify({
      id: 42,
      method: 'exportMarkdown',
      params: { conversationId: 'ssh-conv', mode: 'clean', title: 'SSH Session', language: 'en' }
    }) + '\n');
  });

  assert.equal(response.error, undefined);
  assert.equal(response.result.conversationId, 'ssh-conv');
  assert.equal(response.result.filename, 'SSH Session.md');
  assert.ok(response.result.markdown.includes('Pong SSH'));

  const missingResponse = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('SSH worker missing-conv timed out')), 8000);
    const onData = chunk => {
      out += chunk;
      for (const line of out.split('\n')) {
        if (!line.startsWith('__AGY_PT__:')) continue;
        const msg = JSON.parse(line.slice('__AGY_PT__:'.length));
        if (msg.type === 'res' && msg.id === 43) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          resolve(msg);
          return;
        }
      }
    };
    child.stdout.on('data', onData);
    child.stdin.write(JSON.stringify({
      id: 43,
      method: 'exportMarkdown',
      params: { conversationId: 'no-such-conv', mode: 'clean' }
    }) + '\n');
  });
  assert.equal(missingResponse.errorCode, 'transcript-not-found');
});

test('native-ui mounts TitlebarCopyMarkdown inside conversations, coexists with QuickPopover, extends menus, and copies/downloads Markdown', async () => {
  const makeNode = () => ({
    dataset: {},
    style: {},
    isConnected: false,
    parentElement: null,
    nextSibling: null,
    children: [],
    append(child) { child.isConnected = true; child.parentElement = this; this.children.push(child); },
    appendChild(child) { this.append(child); return child; },
    setAttribute() {},
    addEventListener() {},
    click() { this.clicked = true; },
    select() {},
    remove() {
      this.isConnected = false;
      if (this.parentElement?.children) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        for (let i = 0; i < this.parentElement.children.length; i++) {
          this.parentElement.children[i].nextSibling = this.parentElement.children[i + 1] || null;
        }
      }
      this.parentElement = null;
      this.nextSibling = null;
    }
  });

  const parent = {
    children: [],
    insertBeforeCalls: [],
    insertBefore(node, before) {
      this.insertBeforeCalls.push({ root: node.dataset?.agyPowertoolsRoot, before });
      const idx = this.children.indexOf(node);
      if (idx >= 0) this.children.splice(idx, 1);
      node.isConnected = true;
      node.parentElement = this;
      if (before && this.children.includes(before)) this.children.splice(this.children.indexOf(before), 0, node);
      else this.children.push(node);
      for (let i = 0; i < this.children.length; i++) this.children[i].nextSibling = this.children[i + 1] || null;
    }
  };
  const anchorMore = { id: 'more', isConnected: true, parentElement: parent, nextSibling: null };
  parent.children.push(anchorMore);

  const renderedElements = new Map();
  const createdLinks = [];
  const attrs = new Set();
  const body = makeNode();
  const head = makeNode();
  const doc = {
    readyState: 'complete',
    head,
    body,
    documentElement: {
      toggleAttribute(name, force) { if (force === undefined ? !attrs.has(name) : force) attrs.add(name); else attrs.delete(name); },
      removeAttribute(name) { attrs.delete(name); },
      hasAttribute(name) { return attrs.has(name); }
    },
    createElement(tag) {
      const el = makeNode();
      el.tagName = String(tag || '').toUpperCase();
      if (el.tagName === 'A') createdLinks.push(el);
      return el;
    },
    addEventListener() {},
    querySelectorAll() { return []; },
    querySelector(sel) { return sel === '[data-testid="titlebar-more-actions"]' ? anchorMore : null; },
    execCommand() { return false; }
  };

  const clipboardWrites = [];
  const hostRequests = [];
  let currentSettings = { enabled: true, titlebarQuickPanel: true, conversationMarkdown: true, responseBranch: true, language: 'en' };
  let capturedEnv = null;
  let capturedMenuOriginalCalls = 0;
  const originalMenuFn = (id, opts) => {
    capturedMenuOriginalCalls++;
    return opts?.isArchived
      ? [{ id: 'restore', label: 'Restore' }, { id: 'delete', label: 'Delete' }]
      : [{ id: 'rename', label: 'Rename' }, { id: 'split', label: 'Split' }];
  };

  const hookStates = [];
  let hookIdx = 0;
  const ReactMock = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
    },
    useState(init) {
      const idx = hookIdx++;
      if (!(idx in hookStates)) hookStates[idx] = typeof init === 'function' ? init() : init;
      return [hookStates[idx], v => { hookStates[idx] = typeof v === 'function' ? v(hookStates[idx]) : v; }];
    },
    useRef(init) {
      const idx = hookIdx++;
      if (!(idx in hookStates)) hookStates[idx] = { current: init };
      return hookStates[idx];
    },
    useEffect() {},
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  const ctx = vm.createContext({
    document: doc,
    location: { pathname: '/c/conv-ui-1' },
    AbortController,
    React: ReactMock,
    ReactDOM: {
      createRoot(mount) {
        return {
          render(el) { renderedElements.set(mount.dataset.agyPowertoolsRoot, el); },
          unmount() { renderedElements.delete(mount.dataset.agyPowertoolsRoot); }
        };
      }
    },
    navigator: {
      clipboard: {
        async writeText(text) { clipboardWrites.push(text); }
      }
    },
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: { createObjectURL: () => 'blob:mock-md', revokeObjectURL() {} },
    dq: props => ({ type: 'icon', props }),
    Uy: props => ({ type: 'button', props }),
    HC: props => ({ type: 'popover', props }),
    IC: props => ({ type: 'trigger', props }),
    JC: props => ({ type: 'content', props }),
    KC: props => ({ type: 'item-wrap', props }),
    GC: props => ({ type: 'item', props }),
    lHc: originalMenuFn,
    __agyNativeBindings: { names: { menu: 'lHc' } },
    __agyNativeAdapter: {
      wrap: el => el,
      installPage: () => true,
      conversationDirectory: () => ({ byId: { 'conv-ui-1': { title: 'UI Conv Title' } } })
    },
    __agyPanels: env => {
      capturedEnv = env;
      return { Page: () => null, Sidebar: () => null, QuickPopover: () => null, dispose() {} };
    },
    __agyAccounts: { resolveCurrentAccount: () => null },
    __agyInitialSettings: currentSettings,
    __agyPowertoolsHost: raw => {
      const req = JSON.parse(raw);
      hostRequests.push(req);
      queueMicrotask(() => {
        if (req.method === 'settings.set') {
          currentSettings = { ...currentSettings, ...req.settings };
          ctx.__agyPowertoolsReceive(req.id, currentSettings);
        } else if (req.method === 'settings.get') {
          ctx.__agyPowertoolsReceive(req.id, currentSettings);
        } else if (req.method === 'session.exportMarkdown') {
          ctx.__agyPowertoolsReceive(req.id, {
            conversationId: req.conversationId,
            title: req.title || 'Fallback',
            filename: `${req.title || 'Fallback'}.md`,
            mode: req.mode,
            turnCount: 1,
            markdown: `# ${req.title || 'Fallback'} (${req.mode})\n`
          });
        } else {
          ctx.__agyPowertoolsReceive(req.id, {});
        }
      });
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {}
  });

  vm.runInContext(nativeUiSource, ctx);

  // Both titlebar-copy-md and titlebar-quick mount cleanly left of anchorMore in deterministic order
  assert.deepEqual(
    parent.children.map(c => c.dataset?.agyPowertoolsRoot || c.id),
    ['titlebar-copy-md', 'titlebar-quick', 'more']
  );

  // Verify extendedMenu injects agy-copy-markdown on both active and archived conversations
  const normalItems = ctx.lHc('conv-ui-1', { isArchived: false });
  assert.ok(normalItems.some(i => i.id === 'agy-native-fork'));
  const copyItem = normalItems.find(i => i.id === 'agy-copy-markdown');
  assert.ok(copyItem);
  assert.equal(copyItem.label, 'Copy as Markdown');
  const archivedItems = ctx.lHc('conv-ui-1', { isArchived: true });
  assert.equal(archivedItems.some(i => i.id === 'agy-native-fork'), false);
  assert.ok(archivedItems.some(i => i.id === 'agy-copy-markdown'));
  assert.equal(capturedMenuOriginalCalls, 2);

  // Click sidebar menu Copy as Markdown -> triggers session.exportMarkdown and copies to clipboard
  copyItem.onClick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(clipboardWrites.length, 1);
  assert.equal(clipboardWrites[0], '# UI Conv Title (clean)\n');

  // Render TitlebarCopyMarkdown and trigger full copy + .md download
  const titlebarEl = renderedElements.get('titlebar-copy-md');
  assert.ok(titlebarEl);
  const findByTestId = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (node.props?.['data-testid'] === id) return node;
    const ch = node.props?.children;
    if (Array.isArray(ch)) {
      for (const item of ch) {
        const hit = findByTestId(item, id);
        if (hit) return hit;
      }
    } else if (ch) {
      return findByTestId(ch, id);
    }
    return null;
  };
  hookIdx = 0;
  const tree = titlebarEl.type(titlebarEl.props);
  const fullCopyNode = findByTestId(tree, 'agy-copy-md-full');
  const exportFileNode = findByTestId(tree, 'agy-export-md-clean');
  assert.ok(fullCopyNode);
  assert.ok(exportFileNode);

  fullCopyNode.props.onClick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(clipboardWrites.at(-1), '# UI Conv Title (full)\n');

  // Wait for busy=false and re-render to invoke download
  hookIdx = 0;
  const tree2 = titlebarEl.type(titlebarEl.props);
  findByTestId(tree2, 'agy-export-md-clean').props.onClick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(createdLinks.length, 1);
  assert.equal(createdLinks[0].download, 'UI Conv Title.md');
  assert.equal(createdLinks[0].clicked, true);

  // Turning off conversationMarkdown unmounts titlebar-copy-md and hides menu entry
  await capturedEnv.change({ conversationMarkdown: false });
  assert.equal(renderedElements.has('titlebar-copy-md'), false);
  assert.equal(ctx.lHc('conv-ui-1', { isArchived: false }).some(i => i.id === 'agy-copy-markdown'), false);

  ctx.__agyPowertools.dispose();
  assert.equal(ctx.lHc, originalMenuFn);
});

test('Conversation Markdown export UI strings localize across all 13 languages with zero forbidden dots', () => {
  const strings = [
    ['复制为 Markdown', 'Copy as Markdown'],
    ['复制完整 Markdown', 'Copy full Markdown'],
    ['导出为 .md 文件', 'Export as .md file'],
    ['导出完整 .md 文件', 'Export full .md file'],
    ['无法写入剪贴板', 'Unable to write to clipboard'],
    ['已导出 Markdown 文件', 'Exported Markdown file'],
    ['已复制为 Markdown', 'Copied as Markdown'],
    ['导出 Markdown 失败', 'Failed to export Markdown'],
    ['对话复制与导出 Markdown', 'Copy and export conversation as Markdown'],
    ['在对话标题栏和会话菜单中提供复制为 Markdown 与导出 .md 文件入口。', 'Add Copy as Markdown and .md export actions to the conversation title bar and menus.'],
    ['对话 Markdown 导出功能已关闭', 'Conversation Markdown export is disabled'],
    ['会话 ID 无效', 'Invalid conversation ID'],
    ['未找到该会话的本地记录文件', 'No local transcript found for this conversation'],
    ['会话记录体积过大，超出导出上限', 'Conversation transcript exceeds the export size limit'],
    ['该会话暂无可导出的对话内容', 'No exportable messages found in this conversation'],
    ['正在识别 SSH 远端主机，请稍候重试', 'Detecting SSH remote host, please try again shortly']
  ];
  const doc = { nodeType: 9, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [] };
  for (const lang of SUPPORTED_LANGUAGES) {
    const pack = lang === 'zh-CN' || lang === 'zh-TW' || lang === 'en' ? null : getLocalePack(lang);
    const ctx = vm.createContext({
      document: doc,
      NodeFilter: { SHOW_TEXT: 4 },
      MutationObserver: class { observe() {} disconnect() {} },
      __agyToZhTw: toZhTw,
      __agyLocalePack: pack
    });
    vm.runInContext(nativeI18nSource, ctx);
    for (const [zh, en] of strings) {
      const rendered = ctx.__agyI18n.uiText(zh, en, lang);
      assert.ok(rendered && rendered.trim().length > 0, `${lang}: empty translation for ${en}`);
      assert.doesNotMatch(rendered, FORBIDDEN_DOT_RE, `${lang}: forbidden dot in ${rendered}`);
      if (lang !== 'zh-CN' && lang !== 'zh-TW' && lang !== 'ja') {
        assert.doesNotMatch(rendered, /[\u4e00-\u9fff]/, `${lang}: raw CJK leak in ${rendered}`);
      }
      if (pack) {
        assert.equal(rendered, pack.uiEntries[en], `${lang}: uiText should use pack entry for ${en}`);
      }
    }
  }
  assert.doesNotMatch(readFileSync(new URL('../lib/transcript-export.mjs', import.meta.url), 'utf8'), FORBIDDEN_DOT_RE);
});
