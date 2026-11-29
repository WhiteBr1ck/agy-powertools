import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createConversationTitleAutoRenamer,
  isConversationTitlePlaceholder,
  resolveConversationServiceConfig,
  sanitizeTranslatedTitle,
  shouldSkipConversationTitle
} from '../lib/conversation-title-translator.mjs';
import { createThinkingTranslator } from '../lib/translator.mjs';

test('resolveConversationServiceConfig accepts loopback LS endpoints only and rejects SSRF or missing credentials', () => {
  assert.deepEqual(
    resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:51234', ANTIGRAVITY_CSRF_TOKEN: 'tok-1' }),
    { baseUrl: 'http://127.0.0.1:51234', csrfToken: 'tok-1' }
  );
  assert.deepEqual(
    resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: 'localhost:40000', ANTIGRAVITY_CSRF_TOKEN: 'tok-2' }),
    { baseUrl: 'http://localhost:40000', csrfToken: 'tok-2' }
  );
  assert.deepEqual(
    resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: '[::1]:40001', ANTIGRAVITY_CSRF_TOKEN: 'tok-3' }),
    { baseUrl: 'http://[::1]:40001', csrfToken: 'tok-3' }
  );
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:51234' }), null);
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: 'evil.example.com:8080', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: '10.0.0.5:8080', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:51234/extra', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: 'user:pass@127.0.0.1:51234', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveConversationServiceConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
});

test('shouldSkipConversationTitle and sanitizeTranslatedTitle protect placeholders, mixed CJK titles, paths, and quotes', () => {
  assert.equal(isConversationTitlePlaceholder(''), true);
  assert.equal(isConversationTitlePlaceholder('New Conversation'), true);
  assert.equal(isConversationTitlePlaceholder('新建会话'), true);
  assert.equal(isConversationTitlePlaceholder('Google Gemini Demolab Repository Review'), false);

  // Skipped in zh-CN
  assert.equal(shouldSkipConversationTitle('New Conversation', 'zh-CN'), true);
  assert.equal(shouldSkipConversationTitle('修复 GitHub Actions CI 失败', 'zh-CN'), true);
  assert.equal(shouldSkipConversationTitle('长征精神与青年科研报国PPT', 'zh-CN'), true);
  assert.equal(shouldSkipConversationTitle('https://github.com/WhiteBr1ck/agy-powertools', 'zh-CN'), true);
  assert.equal(shouldSkipConversationTitle('/Users/dev/project/server.mjs', 'zh-CN'), true);
  assert.equal(shouldSkipConversationTitle('API', 'zh-CN'), true);
  assert.equal(shouldSkipConversationTitle('25m', 'zh-CN'), true);

  // Translatable in zh-CN
  assert.equal(shouldSkipConversationTitle('Google Gemini Demolab Repository Review', 'zh-CN'), false);
  assert.equal(shouldSkipConversationTitle('Antigravity Chinese Localization Review', 'zh-CN'), false);
  assert.equal(shouldSkipConversationTitle('Magpie GitHub Project Routing Principle', 'zh-CN'), false);
  assert.equal(shouldSkipConversationTitle('サイドバーの会話タイトル翻訳', 'zh-CN'), false);

  // Target-language protection for en / ja / ko
  assert.equal(shouldSkipConversationTitle('Google Gemini Demolab Repository Review', 'en'), true);
  assert.equal(shouldSkipConversationTitle('长征精神与青年科研报国PPT', 'en'), false);
  assert.equal(shouldSkipConversationTitle('サイドバーの会話タイトル翻訳', 'ja'), true);
  assert.equal(shouldSkipConversationTitle('사이드바 대화 제목 번역', 'ko'), true);

  // Sanitization
  assert.equal(sanitizeTranslatedTitle('"Google Gemini Demolab 仓库评测"\n', 'Google Gemini Demolab Repository Review'), 'Google Gemini Demolab 仓库评测');
  assert.equal(sanitizeTranslatedTitle('「Magpie 路由原理」', 'Magpie Routing Principle'), 'Magpie 路由原理');
  assert.equal(sanitizeTranslatedTitle('"Keep Quotes"', '"Keep Quotes Original"'), '"Keep Quotes"');
  assert.equal(sanitizeTranslatedTitle('Same Title', 'Same Title'), '');
  assert.equal(sanitizeTranslatedTitle('   ', 'Original'), '');
});

test('createThinkingTranslator supports useCache: false and kind: title with zero disk cache writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-title-nocache-'));
  try {
    let fetchCalls = 0;
    const translator = createThinkingTranslator({
      dataDir: dir,
      fetcher: async (url, init) => {
        fetchCalls += 1;
        if (String(url).includes('translateHtml')) {
          return {
            ok: true,
            status: 200,
            async text() { return JSON.stringify([['Google Gemini Demolab 仓库评测']]); }
          };
        }
        const body = JSON.parse(init.body);
        assert.match(body.messages[0].content, /short conversation title/i);
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ choices: [{ message: { content: 'AI 标题译文' } }] });
          }
        };
      }
    });

    const freeRes = await translator.translate({
      text: 'Google Gemini Demolab Repository Review',
      targetLang: 'zh-CN',
      engine: 'free',
      stream: false,
      useCache: false,
      kind: 'title'
    });
    assert.equal(freeRes.ok, true);
    assert.equal(freeRes.text, 'Google Gemini Demolab 仓库评测');
    assert.equal(translator.cacheSize(), 0);
    assert.equal(existsSync(join(dir, 'thinking-translate-cache.json')), false);

    const aiRes = await translator.translate({
      text: 'Debug Login Flow',
      targetLang: 'zh-CN',
      engine: 'ai',
      aiConfig: { provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test' },
      stream: false,
      useCache: false,
      kind: 'title'
    });
    assert.equal(aiRes.ok, true);
    assert.equal(aiRes.text, 'AI 标题译文');
    assert.equal(fetchCalls, 2);
    assert.equal(translator.cacheSize(), 0);
    assert.equal(existsSync(join(dir, 'thinking-translate-cache.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createConversationTitleAutoRenamer renames only new conversations, waits for auto-title, protects concurrent manual renames, and never touches history or cache', async () => {
  const baseNow = Date.parse('2026-11-29T10:30:00Z');
  let curNow = baseNow;
  let settings = {
    enabled: true,
    language: 'zh-CN',
    betaSidebarTitleTranslate: false,
    betaSidebarTitleTranslateSince: 0,
    betaThinkingEngine: 'free'
  };

  const store = new Map([
    ['old-conv', {
      id: 'old-conv',
      metadata: { createTime: '2026-11-29T08:00:00Z' },
      annotations: { title: 'Historical English Conversation' }
    }],
    ['new-placeholder', {
      id: 'new-placeholder',
      metadata: { createTime: '2026-11-29T10:30:05Z' },
      annotations: { title: '' }
    }],
    ['new-subagent', {
      id: 'new-subagent',
      metadata: { createTime: '2026-11-29T10:30:06Z', parentConversationId: 'new-placeholder' },
      annotations: { title: 'Child Subagent Task' }
    }],
    ['new-zh', {
      id: 'new-zh',
      metadata: { createTime: '2026-11-29T10:30:07Z' },
      annotations: { title: '修复 GitHub Actions CI 失败' }
    }],
    ['new-race', {
      id: 'new-race',
      metadata: { createTime: '2026-11-29T10:30:08Z' },
      annotations: { title: 'Race Condition Title' }
    }]
  ]);

  const serviceCalls = [];
  const translateCalls = [];

  const mockFetcher = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body || '{}');
    assert.equal(init.headers['Connect-Protocol-Version'], '1');
    assert.equal(init.headers['x-antigravity-csrf-token'], 'csrf-secret');
    serviceCalls.push({ method, body });

    if (method === 'ListConversations') {
      return {
        ok: true,
        status: 200,
        async json() { return { conversations: [...store.values()] }; }
      };
    }
    if (method === 'GetConversation') {
      const conv = store.get(body.conversationId);
      return { ok: true, status: 200, async json() { return conv; } };
    }
    if (method === 'UpdateConversation') {
      const conv = store.get(body.conversationId);
      conv.annotations = { ...conv.annotations, ...body.annotations };
      return { ok: true, status: 200, async json() { return conv; } };
    }
    throw new Error(`Unexpected method ${method}`);
  };

  const mockTranslator = {
    async translate(opts) {
      translateCalls.push(opts);
      assert.equal(opts.useCache, false);
      assert.equal(opts.stream, false);
      assert.equal(opts.kind, 'title');
      // Simulate user manually renaming new-race while translation is in flight
      if (opts.text === 'Race Condition Title') {
        store.get('new-race').annotations.title = 'User Manual Title';
      }
      const map = {
        'Google Gemini Demolab Repository Review': 'Google Gemini Demolab 仓库评测',
        'Race Condition Title': '竞态条件标题'
      };
      return { ok: true, text: map[opts.text] || `译:${opts.text}`, cached: false, skipped: false };
    }
  };

  const renamer = createConversationTitleAutoRenamer({
    getSettings: () => settings,
    translator: mockTranslator,
    resolveModelConfig: () => ({ ok: false }),
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:51234', ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret' },
    fetcher: mockFetcher,
    pollIntervalMs: 0,
    now: () => curNow
  });

  // 1. Disabled by default: zero calls
  const disabledRes = await renamer.pollOnce();
  assert.equal(disabledRes.skipped, 'disabled');
  assert.equal(serviceCalls.length, 0);

  // 2. Enable at baseNow: poll #1 skips old-conv, new-subagent, new-zh, waits on empty new-placeholder,
  // and protects new-race from overwriting the user's concurrent manual rename.
  settings = {
    ...settings,
    betaSidebarTitleTranslate: true,
    betaSidebarTitleTranslateSince: baseNow
  };
  const poll1 = await renamer.pollOnce();
  assert.equal(poll1.ok, true);
  assert.equal(poll1.renamed, 0);
  assert.equal(store.get('old-conv').annotations.title, 'Historical English Conversation');
  assert.equal(store.get('new-subagent').annotations.title, 'Child Subagent Task');
  assert.equal(store.get('new-zh').annotations.title, '修复 GitHub Actions CI 失败');
  assert.equal(store.get('new-race').annotations.title, 'User Manual Title');
  assert.equal(serviceCalls.some(c => c.method === 'UpdateConversation'), false);

  // 3. Antigravity now populates auto-title for new-placeholder -> poll #2 translates and calls UpdateConversation!
  store.get('new-placeholder').annotations.title = 'Google Gemini Demolab Repository Review';
  const poll2 = await renamer.pollOnce();
  assert.equal(poll2.ok, true);
  assert.equal(poll2.renamed, 1);
  assert.equal(store.get('new-placeholder').annotations.title, 'Google Gemini Demolab 仓库评测');

  // 4. Even if user later renames new-placeholder back to English, it is already handled and never overwritten again
  store.get('new-placeholder').annotations.title = 'My Custom English Title';
  const translateCountBefore = translateCalls.length;
  const poll3 = await renamer.pollOnce();
  assert.equal(poll3.renamed, 0);
  assert.equal(translateCalls.length, translateCountBefore);
  assert.equal(store.get('new-placeholder').annotations.title, 'My Custom English Title');

  renamer.stop();
});
