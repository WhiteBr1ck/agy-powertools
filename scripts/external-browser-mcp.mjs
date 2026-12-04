import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  createExternalBrowserService, executeExternalBrowserTool, EXTERNAL_BROWSER_TOOLS,
  externalBrowserExposedToSubagents, readExternalBrowserSettings
} from '../lib/external-browser.mjs';

const dataDir = process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
const subagent = process.argv.includes('--subagent');
const readSettings = () => readExternalBrowserSettings(dataDir);
const service = createExternalBrowserService({ dataDir, readSettings, subagent });
const protocolVersions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const inFlight = new Map();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...result }) + '\n');
}

function disconnected() {
  const settings = readSettings();
  return settings.externalBrowserEnabled !== true || (subagent && !externalBrowserExposedToSubagents(settings));
}

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply(null, { error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    reply(request?.id ?? null, { error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  const { id, method, params = {} } = request;
  if (!Object.hasOwn(request, 'id')) {
    if (method === 'notifications/cancelled') inFlight.get(params?.requestId)?.abort();
    return;
  }
  if (method === 'initialize') {
    reply(id, { result: {
      protocolVersion: protocolVersions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersions.at(-1),
      capabilities: { tools: {} },
      serverInfo: { name: 'agy-powertools_browser', version: '1.0.0' }
    } });
    return;
  }
  if (method === 'ping') {
    reply(id, { result: {} });
    return;
  }
  if (method === 'tools/list') {
    reply(id, { result: { tools: disconnected() ? [] : EXTERNAL_BROWSER_TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const controller = new AbortController();
    inFlight.set(id, controller);
    let result;
    try {
      result = disconnected()
        ? { ok: false, code: 'browser-disabled', error: 'External browser access is disabled' }
        : await executeExternalBrowserTool(service, params?.name, params?.arguments, { signal: controller.signal });
    } catch (error) {
      result = { ok: false, code: 'browser-operation-failed', error: error.message };
    } finally {
      inFlight.delete(id);
    }
    reply(id, { result: { isError: !result.ok, content: [{ type: 'text', text: JSON.stringify(result) }] } });
    return;
  }
  reply(id, { error: { code: -32601, message: 'Method not found' } });
}

lines.on('line', line => {
  if (!line.trim()) return;
  void handle(line).catch(() => {
    const { id = null } = JSON.parse(line);
    reply(id, { error: { code: -32603, message: 'Internal error' } });
  });
});
lines.on('close', () => {
  for (const controller of inFlight.values()) controller.abort();
});
