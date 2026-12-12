import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { forkSession } from '../scripts/fork-session.mjs';

function renderer(t, url, { title = 'Antigravity', fork } = {}) {
  const window = {};
  window.top = window;
  const context = { window, location: new URL(url), __agyNativeAdapter: fork && { fork } };
  const target = {
    type: 'page', title, url,
    webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${context.location.port}`
  };
  const close = t.mock.fn();
  const client = {
    socket: { close },
    async send(method, { expression }) {
      assert.equal(method, 'Runtime.evaluate');
      try {
        return { result: { value: await runInNewContext(expression, context) } };
      } catch (error) {
        return { exceptionDetails: { exception: { description: error.message } } };
      }
    }
  };
  return { target, context, client, close };
}

for (const conversationId of [undefined, 'specified-session']) {
  const unrelatedPath = conversationId ? '/login' : '/c/local-item';
  test(`forkSession skips an unrelated HTTP ${unrelatedPath} page with ${conversationId ? 'an explicit' : 'an implicit'} session ID`, async t => {
    const unrelated = renderer(t, `http://127.0.0.1:8080${unrelatedPath}`, { title: 'Local App' });
    const fork = t.mock.fn(async () => 'forked-session');
    const hub = renderer(t, 'http://127.0.0.1:8081/c/active-session', { fork });
    const renderers = [unrelated, hub];
    const connect = async url => renderers.find(({ target }) => target.webSocketDebuggerUrl === url).client;
    const parse = t.mock.fn(() => ({ turns: [{ turnNumber: 3, stepIndexEnd: 16 }] }));

    const result = await forkSession(renderers.map(({ target }) => target), {
      conversationId, turnNumber: 3, connect, parse
    });

    assert.equal(result, 'forked-session');
    assert.deepEqual(fork.mock.calls.map(({ arguments: args }) => [...args]), [[conversationId || 'active-session', 16]]);
    assert.deepEqual(parse.mock.calls.map(({ arguments: args }) => args), [[conversationId || 'active-session', { includeSessions: false }]]);
    assert.equal(unrelated.close.mock.callCount(), 1);
    assert.equal(hub.close.mock.callCount(), 1);
  });
}

test('forkSession checks the implicit conversation again after parsing its transcript', async t => {
  const fork = t.mock.fn();
  const hub = renderer(t, 'http://127.0.0.1:8081/c/active-session', { fork });

  await assert.rejects(forkSession([hub.target], {
    turnNumber: 3,
    connect: async () => hub.client,
    parse: () => {
      hub.context.location.pathname = '/c/other-session';
      return { turns: [{ turnNumber: 3, stepIndexEnd: 16 }] };
    }
  }), /会话窗口已切换/);

  assert.equal(fork.mock.callCount(), 0);
  assert.equal(hub.close.mock.callCount(), 1);
});

test('forkSession reports a fork failure without retrying it on another Hub', async t => {
  const first = renderer(t, 'http://127.0.0.1:8081/c/active-session', {
    fork: async () => { throw new Error('native fork failed'); }
  });
  const retry = t.mock.fn();
  const second = renderer(t, 'http://127.0.0.1:8082/c/backup-session', { fork: retry });
  const connect = t.mock.fn(async url => url === first.target.webSocketDebuggerUrl ? first.client : second.client);

  await assert.rejects(forkSession([first.target, second.target], {
    conversationId: 'active-session', connect, parse: () => ({ turns: [] })
  }), /native fork failed/);

  assert.equal(connect.mock.callCount(), 1);
  assert.equal(first.close.mock.callCount(), 1);
  assert.equal(retry.mock.callCount(), 0);
});
