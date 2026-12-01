import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { startNativeIntegration } from '../lib/native-host.mjs';

const origin = 'https://127.0.0.1:54999';
const fileMethods = ['open', 'openWithList', 'openWith', 'reveal', 'copy', 'path', 'attach'];

async function startHost(t, { evaluateProbe, platform = process.platform, env = {}, settings = {} }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-security-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const localFile = join(dataDir, 'Downloads sample.png');
  writeFileSync(portFile, '54999');
  writeFileSync(localFile, 'sample');
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  const calls = [];
  const replies = new Map();
  let receive;
  let closed = false;
  let requestId = 0;
  let contextId = 1;
  const createContext = () => receive({ method: 'Runtime.executionContextCreated', params: { context: {
    id: contextId, origin, auxData: { isDefault: true, frameId: 'frame' }
  } } });
  const sendBinding = async (name, method, payload) => {
    const id = ++requestId;
    await receive({ method: 'Runtime.bindingCalled', params: {
      name, executionContextId: contextId, payload: JSON.stringify({ ...payload, id, method })
    } });
    return replies.get(id);
  };
  const rpc = (method, uri = pathToFileURL(localFile).href) => sendBinding('__agyPowertoolsHost', method, { uri });
  const host = startNativeIntegration({
    dataDir, portFile, platform, env, wsl: false,
    settings: { get: () => ({ enabled: true, fileContextMenu: true, ...settings }) },
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() { closed = true; } },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        calls.push({ method, params });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') await createContext();
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return evaluateProbe(params, rpc);
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => {
    await host();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await host.ready;
  return {
    host, calls, dataDir, localFile, rpc, sendBinding, isClosed: () => closed,
    async navigate() {
      await receive({ method: 'Runtime.executionContextsCleared' });
      contextId += 1;
      await createContext();
    }
  };
}

test('CDP retries the hub probe before installing its binding and preserves local attachment after navigation', async t => {
  let probes = 0;
  let initialized = true;
  let earlyReply;
  let initialContext;
  const state = await startHost(t, {
    async evaluateProbe(params, rpc) {
      probes += 1;
      if (probes === 1) {
        initialContext = params.contextId;
        earlyReply = await rpc('file.attach');
        throw new Error('Execution context initializing');
      }
      const value = await runInNewContext(params.expression, {
        location: { origin },
        navigator: { userAgent: initialized && probes !== 2 ? 'Antigravity/2.36.0' : '' },
        document: { title: 'Antigravity' }
      });
      return { result: { value } };
    }
  });
  assert.equal(initialContext, 1);
  assert.equal(earlyReply, undefined);
  assert.equal(probes, 3);
  assert.deepEqual(state.calls.slice(0, 6).map(call => call.method), [
    'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.addBinding'
  ]);
  assert.equal(state.calls[5].params.name, '__agyPowertoolsHost');
  assert.equal(state.isClosed(), false);
  assert.equal((await state.rpc('file.attach')).base64, Buffer.from('sample').toString('base64'));

  initialized = false;
  await state.navigate();
  for (const method of fileMethods) {
    assert.match((await state.rpc(`file.${method}`)).error, /正在识别文件所在的窗口/);
  }
  initialized = true;
  assert.equal((await state.rpc('file.path')).path, state.localFile);
  assert.equal((await state.rpc('file.attach')).mode, 'media');
});

test('CDP closes rejected or unavailable hub probes without binding or injection', async t => {
  for (const verdict of [false, undefined, 'true', new Error('Probe failed')]) {
    await t.test(String(verdict), async sub => {
      const state = await startHost(sub, {
        evaluateProbe() {
          if (verdict instanceof Error) throw verdict;
          return { result: { value: { isHub: verdict } } };
        }
      });
      assert.equal(state.isClosed(), true);
      assert.equal((await state.host.health()).connected, false);
      assert.deepEqual(state.calls.map(call => call.method), [
        'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate'
      ]);
      assert.equal(await state.rpc('file.attach'), undefined);
    });
  }
});

test('SSH renderer or SSH host configuration blocks every local file RPC', async t => {
  for (const windowSsh of [true, false]) {
    await t.test(windowSsh ? 'renderer SSH' : 'host SSH', async sub => {
      const { rpc, sendBinding } = await startHost(sub, {
        platform: 'linux',
        env: windowSsh ? {} : { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' },
        settings: { pasteCollapse: true },
        evaluateProbe: () => ({ result: { value: { isHub: true, sshKind: windowSsh ? 'ssh' : '' } } })
      });
      for (const method of ['open', 'openWith', 'reveal', 'copy']) {
        assert.match((await rpc(`file.${method}`)).error, /SSH/);
      }
      assert.deepEqual(await rpc('file.openWithList'), { ok: true, sshUnsupported: true, apps: [] });
      assert.equal((await rpc('file.path', 'file:///remote/sample.png')).path, '/remote/sample.png');
      const attachment = await rpc('file.attach', 'file:///remote/sample.png');
      assert.equal(attachment.mode, 'mention');
      assert.equal(attachment.path, '/remote/sample.png');
      assert.equal(attachment.base64, undefined);
      const save = await sendBinding('__agyPowertoolsPasteHost', 'file.savePastedText', { base64: 'dGVzdA==' });
      assert.match(save.error, /SSH/);
    });
  }
});

test('The long-paste binding saves lossless files inside PowerTools data with the file menu disabled', async t => {
  const settings = { fileContextMenu: false, pasteCollapse: true };
  const { dataDir, localFile, sendBinding } = await startHost(t, {
    settings,
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const binding = '__agyPowertoolsPasteHost';
  const method = 'file.savePastedText';
  const bytes = Buffer.from('INFO 日志\r\n'.repeat(200_000));
  const base64 = bytes.toString('base64');
  assert.equal(await sendBinding('__agyPowertoolsHost', method, { base64: 'dGVzdA==' }), undefined);
  assert.equal(await sendBinding(binding, 'file.path', { uri: pathToFileURL(localFile).href }), undefined);
  assert.match((await sendBinding(binding, method, { base64: 'invalid!' })).error, /无效/);
  const dir = join(dataDir, 'pasted-text');
  const file = await sendBinding(binding, method, { base64, path: localFile });
  assert.equal(file.path, join(dir, file.name));
  assert.equal(file.uri, pathToFileURL(file.path).href);
  assert.equal(file.mode, 'mention');
  assert.deepEqual(readdirSync(dir), [file.name]);
  assert.deepEqual(readFileSync(file.path), bytes);
  assert.equal(readFileSync(localFile, 'utf8'), 'sample');

  settings.pasteCollapse = false;
  assert.match((await sendBinding(binding, method, { base64: 'dGVzdA==' })).error, /长文本粘贴已关闭/);
});
