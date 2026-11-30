import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { nativeBundleHash } from '../lib/native-host.mjs';
import { verifyRendererReadiness, waitForRuntime } from '../lib/runtime-control.mjs';

test('a timed-out update health check requires a healthy renderer from the installed bundle', async t => {
  const installed = fileURLToPath(new URL('../', import.meta.url));
  const version = JSON.parse(readFileSync(join(installed, 'plugin.json'), 'utf8')).version;
  const hash = nativeBundleHash();
  const directory = mkdtempSync(join(tmpdir(), 'agy-runtime-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const portFile = join(directory, 'DevToolsActivePort');
  writeFileSync(portFile, '45678\n');
  writeFileSync(join(directory, `${process.pid}-aced.json`), JSON.stringify({
    id: 'agy-powertools', version, port: 45679, token: 'a'.repeat(48)
  }));
  const origin = 'https://127.0.0.1:45680';
  const localSocket = 'ws://127.0.0.1:45678/devtools/page/test';
  let websocket = localSocket, sidecarHealthy = false, opened = 0;
  const view = { version, bundleHash: hash, status: { healthy: true } };
  const window = {};
  window.top = window;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'http://127.0.0.1:45679/health') {
      assert.equal(options.headers.authorization, `Bearer ${'a'.repeat(48)}`);
      if (sidecarHealthy) return Response.json({ id: 'agy-powertools', version, healthy: true });
      throw new DOMException('Test health timeout', 'TimeoutError');
    }
    assert.equal(url, 'http://127.0.0.1:45678/json/list');
    return Response.json([{ type: 'page', title: 'Antigravity', url: origin + '/c/test', webSocketDebuggerUrl: websocket }]);
  });
  const previousWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class MockWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor(url) {
      super();
      assert.equal(url, localSocket);
      opened += 1;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      assert.equal(method, 'Runtime.evaluate');
      const value = runInNewContext(params.expression, {
        window, location: { origin }, __agyPowertools: view, __agyNativeAdapter: { version }
      });
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { result: { value } } }) }));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  };
  t.after(() => { globalThis.WebSocket = previousWebSocket; });

  const verifyRenderer = () => verifyRendererReadiness({ installed, portFile }, version);
  sidecarHealthy = true;
  assert.equal((await waitForRuntime(directory, version, { verifyRenderer })).healthy, true);
  assert.equal(opened, 0);
  sidecarHealthy = false;
  assert.equal((await waitForRuntime(directory, version, { verifyRenderer })).verification, 'renderer');

  view.bundleHash = '0'.repeat(16);
  await assert.rejects(waitForRuntime(directory, version, { timeout: 50, verifyRenderer }), /新版本未能正常启动/);
  view.bundleHash = hash;
  view.status.healthy = false;
  assert.equal(await verifyRenderer(), null);
  view.status.healthy = true;
  view.version = 'previous';
  assert.equal(await verifyRenderer(), null);
  view.version = version;
  websocket = 'ws://example.invalid:45678/devtools/page/test';
  const previousOpened = opened;
  assert.equal(await verifyRenderer(), null);
  assert.equal(opened, previousOpened);
});
