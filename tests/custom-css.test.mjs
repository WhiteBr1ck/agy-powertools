import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CUSTOM_CSS_MAX_BYTES,
  loadCustomCss,
  nativeSource,
  saveCustomCss,
  startNativeIntegration,
  swarmI18nSource
} from '../lib/native-host.mjs';
import { createSettingsStore, DEFAULT_SETTINGS, exportSettingsPayload, sanitizeImportedSettings } from '../lib/settings.mjs';

function makeTempDir(prefix = 'agy-custom-css-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

test('loadCustomCss and saveCustomCss persist UTF-8 CSS safely, enforce 256 KB cap, and clear cleanly', () => {
  const tmp = makeTempDir();
  try {
    assert.equal(loadCustomCss(tmp.dir), '');

    const sample = '/* Hide archive button */\r\n.agy-row-actions [data-testid="conversation-archive-button"] { display: none !important; }\r\n';
    const saved = saveCustomCss(tmp.dir, sample);
    assert.equal(saved.ok, true);
    assert.equal(saved.path, join(tmp.dir, 'custom.css'));
    assert.equal(saved.maxBytes, CUSTOM_CSS_MAX_BYTES);
    assert.equal(saved.css, sample.replaceAll('\r\n', '\n'));
    assert.equal(saved.bytes, Buffer.byteLength(saved.css, 'utf8'));
    assert.equal(loadCustomCss(tmp.dir), saved.css);

    assert.throws(() => saveCustomCss(tmp.dir, 123), TypeError);
    assert.throws(() => saveCustomCss(tmp.dir, 'a'.repeat(CUSTOM_CSS_MAX_BYTES + 1)), /256 KB/);
    assert.equal(loadCustomCss(tmp.dir), saved.css, 'Failed oversized save must not corrupt existing custom.css');

    // Oversized file written externally on disk is silently ignored on load
    writeFileSync(join(tmp.dir, 'custom.css'), 'x'.repeat(CUSTOM_CSS_MAX_BYTES + 10), 'utf8');
    assert.equal(loadCustomCss(tmp.dir), '');

    // Clearing via empty string works cleanly
    const cleared = saveCustomCss(tmp.dir, '');
    assert.equal(cleared.ok, true);
    assert.equal(cleared.bytes, 0);
    assert.equal(loadCustomCss(tmp.dir), '');
  } finally {
    tmp.clean();
  }
});

test('customCssEnabled setting defaults to true, persists, and survives portable export/import', () => {
  const tmp = makeTempDir();
  try {
    assert.equal(DEFAULT_SETTINGS.customCssEnabled, true);
    const store = createSettingsStore(tmp.dir);
    assert.equal(store.get().customCssEnabled, true);
    store.set({ customCssEnabled: false });
    assert.equal(store.get().customCssEnabled, false);

    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.18.0' });
    assert.equal(exported.settings.customCssEnabled, false);
    const sanitized = sanitizeImportedSettings(JSON.stringify(exported));
    assert.equal(sanitized.patch.customCssEnabled, false);
  } finally {
    tmp.clean();
  }
});

test('nativeSource and swarmI18nSource embed custom.css and respect enabled/customCssEnabled kill-switches', () => {
  const tmp = makeTempDir();
  try {
    const css = '.agy-row-actions [data-testid="conversation-archive-button"]{display:none!important;}';
    saveCustomCss(tmp.dir, css);

    const hubCode = nativeSource('https://127.0.0.1:1088', [], { dataDir: tmp.dir });
    assert.ok(hubCode.includes(`globalThis.__agyCustomCss=${JSON.stringify(css)};`));

    const swarmActive = swarmI18nSource({ enabled: true, customCssEnabled: true, language: 'zh-CN' }, { dataDir: tmp.dir });
    assert.ok(swarmActive.includes("const styleId = 'agy-powertools-custom-css';"));
    assert.ok(swarmActive.includes('let active = true;'));
    assert.ok(swarmActive.includes(`applyCss(${JSON.stringify(css)});`));

    const swarmPaused = swarmI18nSource({ enabled: true, customCssEnabled: false, language: 'zh-CN' }, { dataDir: tmp.dir });
    assert.ok(swarmPaused.includes('let active = false;'));
  } finally {
    tmp.clean();
  }
});

test('native-host customCss.get/set RPCs work even when disabled and hot-reload disk edits to Hub and Swarm', async () => {
  const tmp = makeTempDir();
  const portFile = join(tmp.dir, 'DevToolsActivePort');
  writeFileSync(portFile, '9222\n/devtools/browser/test\n', 'utf8');

  const hubEvals = [];
  const swarmEvals = [];
  let bindingHandler = null;
  const origFetch = globalThis.fetch;

  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ([
      {
        id: 'hub-1',
        type: 'page',
        title: 'Antigravity',
        url: 'https://127.0.0.1:1088/c/test',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/hub-1'
      },
      {
        id: 'swarm-1',
        type: 'iframe',
        title: 'Swarm',
        url: 'plugin://swarm--swarm_board-abc/index.html',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/swarm-1'
      }
    ])
  });

  const makeMockClient = (url, evalLog) => {
    const listeners = new Set();
    return {
      socket: {
        addEventListener() {},
        close() {}
      },
      onEvent(fn) {
        listeners.add(fn);
        if (url.endsWith('/hub-1')) bindingHandler = fn;
      },
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
        if (method === 'Runtime.evaluate') {
          evalLog.push(params.expression);
          if (params.expression.includes('ready:Boolean(globalThis.__agyLocalization)')) {
            return { result: { value: { ready: true, lang: 'zh-CN', cssRev: 0 } } };
          }
          if (params.expression.includes('__agyPowertoolsPending')) {
            return { result: { value: false } };
          }
          return { result: { value: true } };
        }
        return {};
      }
    };
  };

  let host = null;
  try {
    const store = createSettingsStore(tmp.dir);
    store.set({ enabled: false, customCssEnabled: true });

    host = startNativeIntegration({
      portFile,
      dataDir: tmp.dir,
      onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => [],
      connect: async url => makeMockClient(url, url.endsWith('/hub-1') ? hubEvals : swarmEvals)
    });

    await host.ready;
    assert.ok(bindingHandler, 'Hub binding event handler should be attached');

    // Register main execution context
    await bindingHandler({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 1, origin: 'https://127.0.0.1:1088', auxData: { isDefault: true, frameId: 'main-frame' } } }
    });

    const invokeRpc = async (id, payload) => {
      const before = hubEvals.length;
      await bindingHandler({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agyPowertoolsHost',
          executionContextId: 1,
          payload: JSON.stringify({ id, ...payload })
        }
      });
      const replyExpr = hubEvals.slice(before).find(e => e.includes(`__agyPowertoolsReceive?.(${id},`) || e.includes(`__agyPowertoolsReceive(${id},`));
      assert.ok(replyExpr, `Expected reply for RPC ${id}`);
      const m = replyExpr.match(/__agyPowertoolsReceive(?:\?\.)?\(\d+,([\s\S]+)\)$/);
      return JSON.parse(m[1]);
    };

    // 1. Even with Powertools disabled, customCss.get and customCss.set work so users can recover from broken CSS
    const initReply = await invokeRpc(1, { method: 'customCss.get' });
    assert.equal(initReply.ok, true);
    assert.equal(initReply.css, '');
    assert.equal(initReply.path, join(tmp.dir, 'custom.css'));

    const rule1 = '.agy-row-actions [data-testid="conversation-archive-button"]{display:none!important;}';
    const setReply = await invokeRpc(2, { method: 'customCss.set', css: rule1 });
    assert.equal(setReply.ok, true);
    assert.equal(setReply.css, rule1);
    assert.equal(readFileSync(join(tmp.dir, 'custom.css'), 'utf8'), rule1);
    assert.ok(hubEvals.some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule1))));
    assert.ok(swarmEvals.some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule1))));

    // 2. External file modification on disk triggers hot-reload broadcast on next poll
    const rule2 = '.surface-composer-card { border-radius: 16px !important; }\n';
    writeFileSync(join(tmp.dir, 'custom.css'), rule2, 'utf8');
    const prevHubCount = hubEvals.length;
    const prevSwarmCount = swarmEvals.length;
    await host.check();
    assert.ok(hubEvals.slice(prevHubCount).some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule2))));
    assert.ok(swarmEvals.slice(prevSwarmCount).some(e => e.includes('__agyApplyCustomCss?.(') && e.includes(JSON.stringify(rule2))));
  } finally {
    globalThis.fetch = origFetch;
    await host?.();
    tmp.clean();
  }
});

test('docs/CUSTOM_CSS_AGENT.md exists, documents stable selectors, and excludes forbidden middle dots', () => {
  const docPath = resolve('docs/CUSTOM_CSS_AGENT.md');
  assert.equal(existsSync(docPath), true);
  const text = readFileSync(docPath, 'utf8');
  assert.ok(text.includes('custom.css'));
  assert.ok(text.includes('conversation-archive-button'));
  assert.ok(text.includes('256 KB'));
  assert.doesNotMatch(text, /[\u00b7\u2022\u2027\u30fb]/);
});
