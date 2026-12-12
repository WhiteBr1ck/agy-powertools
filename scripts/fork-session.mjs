import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { devToolsPortFile } from '../lib/paths.mjs';
import { connectCdp, isHubTarget } from '../lib/native-host.mjs';
import { isSameModulePath } from '../lib/relaunch-worker.mjs';
import { parseSessionData } from '../sidecars/inspector/main.mjs';

const conversationPath = /^\/c\/([^/]+)/;

export async function forkSession(targets, {
  conversationId, turnNumber = null, connect = connectCdp, parse = parseSessionData
} = {}) {
  let hasHub = false;
  for (const target of targets.filter(isHubTarget)) {
    const { origin } = new URL(target.url);
    const isForkRenderer = `window.top === window && location.origin === ${JSON.stringify(origin)} && typeof globalThis.__agyNativeAdapter?.fork === 'function'`;
    const client = await connect(target.webSocketDebuggerUrl).catch(() => null);
    if (!client) continue;

    try {
      const probe = await client.send('Runtime.evaluate', {
        expression: `(${isForkRenderer}) ? location.pathname : null`,
        returnByValue: true
      }).catch(() => null);
      const pathname = probe?.result?.value;
      if (probe?.exceptionDetails || typeof pathname !== 'string') continue;

      hasHub = true;
      const sourceId = conversationId || pathname.match(conversationPath)?.[1];
      if (!sourceId) continue;

      const data = parse(sourceId, { includeSessions: false });
      const turn = turnNumber == null ? null : data.turns.find(t => t.turnNumber === turnNumber);
      if (turnNumber != null && !turn) throw new Error('轮次不存在');

      // Recheck in the same evaluation as the fork in case the window navigated after the probe.
      const stillSelected = conversationId ? isForkRenderer
        : `${isForkRenderer} && ${conversationPath}.exec(location.pathname)?.[1] === ${JSON.stringify(sourceId)}`;
      const result = await client.send('Runtime.evaluate', {
        expression: `(() => {
          if (!(${stillSelected})) throw new Error('Antigravity 会话窗口已切换或尚未就绪');
          return globalThis.__agyNativeAdapter.fork(${JSON.stringify(sourceId)}, ${turn?.stepIndexEnd ?? -1});
        })()`,
        awaitPromise: true,
        returnByValue: true
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    } finally {
      client.socket.close();
    }
  }
  throw new Error(hasHub ? '没有选中的会话' : '请先打开 Antigravity 会话');
}

if (isSameModulePath(process.argv[1], fileURLToPath(import.meta.url))) {
  const port = Number(readFileSync(devToolsPortFile(), 'utf8').split('\n')[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const result = await forkSession(targets, {
    conversationId: process.argv[2],
    turnNumber: process.argv[3] ? Number(process.argv[3]) : null
  });
  console.log(JSON.stringify(result));
}
