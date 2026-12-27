import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { summarizeUploadTraffic } from '../lib/upload-traffic.mjs';
import { parseSessionData } from '../lib/session-parser.mjs';
import { createSettingsStore, DEFAULT_SETTINGS, exportSettingsPayload, sanitizeImportedSettings } from '../lib/settings.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';
import { buildRemoteWorkerCode } from '../lib/ssh-remote.mjs';

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'agy-upload-traffic-'));
}

test('summarizeUploadTraffic distinguishes real images, PDF page_text, and PDF page_image without counting full cached PDFs', t => {
  const appDataDir = makeTmpDir();
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const cid = 'conv-pdf-vs-img-1';
  const mediaDir = join(appDataDir, 'brain', cid, '.tempmediaStorage');
  mkdirSync(mediaDir, { recursive: true });

  const cachedPdf = join(mediaDir, 'cached_15mb.pdf');
  writeFileSync(cachedPdf, Buffer.alloc(15 * 1024 * 1024));
  const realImg = join(mediaDir, 'figure.jpg');
  writeFileSync(realImg, Buffer.alloc(2 * 1024 * 1024));

  // 1. PDF read via ContentLayers=[page_text] => 0 binary media re-upload, ignores 15 MB cached PDF
  const pdfTextSteps = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-27T10:00:00Z' },
    {
      step_index: 1,
      type: 'GENERIC',
      created_at: '2026-12-27T10:00:02Z',
      content: 'Showing pages 1–10.\nShowing binary file of type application/pdf (StartPage=1, EndPage=10, MediaResolution=medium, ContentLayers=[page_text])',
      media: [{ mime_type: 'application/pdf', uri: cachedPdf }]
    },
    { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 85000, created_at: '2026-12-27T10:00:05Z' }
  ];
  // Remove unreferenced figure temporarily to test pure PDF page_text first
  rmSync(realImg);
  const textOnly = summarizeUploadTraffic(cid, { dir: appDataDir, steps: pdfTextSteps });
  assert.equal(textOnly.level, 'ok');
  assert.equal(textOnly.activePdfTextReads, 1);
  assert.equal(textOnly.pdfImagePerStepMB, 0);
  assert.equal(textOnly.mediaPerStepMB, 0);
  assert.equal(textOnly.reasonKind, 'pdf_text');
  assert.ok(textOnly.perStepMB < 1.0);

  // 2. PDF read via ContentLayers=[page_image] (10 pages, high) => ~3.9 MB rendered pages, not 15 MB
  const pdfImgSteps = [
    ...pdfTextSteps,
    {
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-12-27T10:01:00Z',
      content: 'Showing pages 1–10.\nShowing binary file of type application/pdf (StartPage=1, EndPage=10, MediaResolution=high, ContentLayers=[page_image])',
      media: [{ mime_type: 'application/pdf', uri: cachedPdf }]
    },
    { step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 100000, created_at: '2026-12-27T10:01:05Z' }
  ];
  const pageImg = summarizeUploadTraffic(cid, { dir: appDataDir, steps: pdfImgSteps });
  assert.equal(pageImg.level, 'warn');
  assert.equal(pageImg.activePdfImagePages, 10);
  assert.equal(pageImg.reasonKind, 'pdf_image');
  assert.ok(pageImg.pdfImagePerStepMB >= 3.5 && pageImg.pdfImagePerStepMB <= 4.5);

  // 3. Real image Base64 re-upload + immediate post-compact green recovery via compactedPending
  writeFileSync(realImg, Buffer.alloc(6 * 1024 * 1024));
  const tImg = new Date('2026-12-27T10:01:30Z');
  utimesSync(realImg, tImg, tImg);
  const imgSteps = [
    ...pdfTextSteps,
    {
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-12-27T10:01:30Z',
      content: 'Showing binary file of type image/png (MediaResolution=high)',
      media: [{ mime_type: 'image/jpeg', uri: realImg }]
    },
    { step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 110000, created_at: '2026-12-27T10:01:35Z' }
  ];
  const heavyImg = summarizeUploadTraffic(cid, { dir: appDataDir, steps: imgSteps });
  assert.equal(heavyImg.level, 'danger');
  assert.equal(heavyImg.reasonKind, 'image');
  assert.equal(heavyImg.activeImageCount, 1);

  const postCompact = summarizeUploadTraffic(cid, {
    dir: appDataDir,
    steps: imgSteps,
    contextTokens: 32000,
    compactedPending: true,
    compactions: 1
  });
  assert.equal(postCompact.level, 'ok');
  assert.equal(postCompact.activeImageCount, 0);
  assert.equal(postCompact.compactedMediaCount, 1);
  assert.ok(postCompact.perStepMB <= 0.3);
});

test('historical cumulative upload never locks badge in red after compaction, and parseSessionData populates uploadTraffic', t => {
  const appDataDir = makeTmpDir();
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  const cid = 'conv-cum-never-locks';
  const logsDir = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });

  const lines = [JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start', created_at: '2026-12-27T08:00:00Z' })];
  for (let i = 1; i <= 250; i++) {
    lines.push(JSON.stringify({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      input_tokens: 5000,
      cache_read_tokens: 515000,
      output_tokens: 300,
      created_at: '2026-12-27T09:00:00Z'
    }));
  }
  lines.push(JSON.stringify({ step_index: 251, type: 'USER_INPUT', content: 'after compact', created_at: '2026-12-27T10:00:00Z' }));
  lines.push(JSON.stringify({ step_index: 252, type: 'PLANNER_RESPONSE', input_tokens: 39000, cache_read_tokens: 0, output_tokens: 400, created_at: '2026-12-27T10:00:05Z' }));
  lines.push(JSON.stringify({ step_index: 253, type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 39000, output_tokens: 250, created_at: '2026-12-27T10:00:10Z' }));
  writeFileSync(join(logsDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');

  const parsed = parseSessionData(cid, { appDataDir, includeSessions: false, strict: true, includeToolDetails: false });
  assert.ok(parsed.uploadTraffic);
  assert.ok(parsed.uploadTraffic.estTotalUpMB >= 650);
  assert.ok(parsed.uploadTraffic.perStepMB <= 0.5);
  assert.equal(parsed.uploadTraffic.lastTurnCalls, 2);
  assert.equal(parsed.uploadTraffic.level, 'ok');
});

test('composerUploadRing setting is opt-in, portable, bundled in SSH worker, and localized in all 13 languages', t => {
  const dir = makeTmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.composerUploadRing, false);
  assert.equal(store.get().composerUploadRing, false);
  store.set({ composerUploadRing: true });
  assert.equal(createSettingsStore(dir).get().composerUploadRing, true);
  const exported = exportSettingsPayload(store.get());
  assert.equal(exported.settings.composerUploadRing, true);
  assert.equal(sanitizeImportedSettings(exported).patch.composerUploadRing, true);

  const workerJs = buildRemoteWorkerCode();
  assert.ok(workerJs.includes('"./upload-traffic.mjs"'));

  const pairs = [
    ['输入框上传流量环', 'Composer upload traffic ring'],
    ['实时上传流量', 'Real-time upload traffic'],
    ['当前单步上传', 'Per-step upload'],
    ['最近一轮循环', 'Latest turn loop'],
    ['文本载荷', 'Text payload'],
    ['图片重传', 'Image re-upload'],
    ['PDF 页图', 'PDF page images'],
    ['纯文本 PDF（零二进制重传）', 'Text-only PDF (zero binary re-upload)']
  ];
  const document = { nodeType: 9, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [] };
  const ctx = vm.createContext({ document, NodeFilter: { SHOW_TEXT: 4 }, __agyToZhTw: toZhTw, MutationObserver: class { observe() {} disconnect() {} } });
  vm.runInContext(readFileSync('lib/native-i18n.js', 'utf8'), ctx);
  for (const lang of SUPPORTED_LANGUAGES) {
    ctx.__agyLocalePack = getLocalePack(lang);
    for (const [zh, en] of pairs) {
      const out = ctx.__agyI18n.uiText(zh, en, lang);
      assert.ok(out?.trim(), `${lang}: ${en}`);
      assert.doesNotMatch(out, /[\u00b7\u2022\u2027\u30fb]/u, `${lang}: ${en}`);
      if (lang !== 'en' && !(lang === 'fr' && en === 'Normal')) {
        assert.notEqual(out, en, `${lang}: untranslated ${en}`);
      }
    }
  }
});
