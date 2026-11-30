import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseContextWindowInput } from '../lib/model-context.mjs';
import { createExternalAgentService, MAX_WORKER_STATUS_BATCH } from '../lib/external-agent.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '2.18.0';
}

function resolveDataDir() {
  const fromEnv = (process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

const SERVER_INFO = {
  name: 'agy-powertools_external',
  version: readPluginVersion()
};

const TOOLS = [
  {
    name: 'external_list_workers',
    description: 'Inspect whether Powertools external subagents (子智能体 (Powertools)) are enabled in Settings, view the user configured default target and permission ceiling, inspect local OpenAI Codex binary and dynamic model catalog, list Direct-API providers, and check active/recent subagent sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        forceCodexCatalog: {
          type: 'boolean',
          description: 'Optional flag to bypass the 60s cache and force-refresh local OpenAI Codex binary detection and model discovery.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'external_ask',
    description: 'Send a fast single-turn question, code explanation, or second-opinion request to the user configured Direct-API model or Native OpenAI Codex target (子智能体 (Powertools)). Returns a disabled notice when external subagents are turned off in Settings.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Optional target reference in <providerId>::<model>, codex::default, or codex::<exact_slug> format. Defaults to the user configured externalWorkerTarget.'
        },
        prompt: {
          type: 'string',
          description: 'Question or prompt to send.'
        },
        systemPrompt: {
          type: 'string',
          description: 'Optional system instruction.'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort override for Native Codex targets (must match a supported effort for the selected Codex model, e.g. none, minimal, low, medium, high, xhigh, max, ultra).'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional request timeout in milliseconds (default 300000ms).'
        }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'external_worker_run',
    description: 'Delegate a local-codebase task (reading, searching, editing, refactoring, testing, or code review) to an autonomous Direct-API or Native OpenAI Codex external subagent (子智能体 (Powertools)). Pass sessionId to continue an existing session with full history (auto-routes Direct-API vs Codex exec resume). Set async: true for heavy/long-running tasks (to avoid ~180s MCP host call timeouts) or to launch multiple workers truly in parallel, then check/wait with external_worker_status. Pass explicit cwd when starting a new session; follow-ups inherit the saved workspace unless overridden. Permission is strictly clamped to the user configured ceiling, and returns a disabled notice when external subagents are turned off in Settings.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Optional target reference in <providerId>::<model>, codex::default, or codex::<exact_slug> format. Defaults to the user configured externalWorkerTarget.'
        },
        prompt: {
          type: 'string',
          description: 'Clear task prompt or follow-up instructions for the external subagent.'
        },
        sessionId: {
          type: 'string',
          description: 'Optional sessionId returned by a previous external_worker_run call to continue that existing session with full conversation history.'
        },
        role: {
          type: 'string',
          description: 'Short role title displayed in the Powertools subagent header and overview.'
        },
        cwd: {
          type: 'string',
          description: 'Workspace root directory path. Required for new writable workers if the default resolves to the plugin install directory. On follow-ups, omit to reuse the saved workspace.'
        },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'workspace-exec'],
          description: 'Requested permission tier (cannot exceed user settings ceiling).'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort override for Native Codex targets (e.g. none, minimal, low, medium, high, xhigh, max, ultra).'
        },
        contextWindow: {
          anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^[0-9]+[kKmM]?$' }],
          description: 'Optional context budget (e.g. 512000 or "512k"). Omit to inherit on resume or use the default for a new session. Use 0 or "0" to clear the override.'
        },
        maxSteps: {
          type: 'integer',
          default: 0,
          minimum: 0,
          description: 'Direct-API step limit. Defaults to 0 (unlimited); pass a positive integer to enforce a limit.'
        },
        timeoutMs: {
          type: 'integer',
          default: 0,
          minimum: 0,
          description: 'Total worker budget in milliseconds. Defaults to 0 (no total deadline); pass a positive integer to enforce a deadline. Direct-API streams retain first-byte and idle timeouts, commands keep their own timeouts, and workers can be stopped. Use async: true for tasks that may exceed the MCP host call timeout.'
        },
        async: {
          type: 'boolean',
          description: 'When true, launch the worker in the background and return immediately with sessionId, runId, and status "running". Use external_worker_status to poll or wait for one or more async workers without hitting MCP call timeouts.'
        }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'external_worker_status',
    description: 'Inspect live progress or wait (bounded up to 120000ms per call) for one or more background workers launched via external_worker_run(async: true). Supports batch sessionIds, waitFor ("all" or "any"), and returns full final text, diffs, and telemetry once workers complete.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Single sessionId (or runId) to inspect or wait for.'
        },
        sessionIds: {
          type: 'array',
          maxItems: MAX_WORKER_STATUS_BATCH,
          items: { type: 'string' },
          description: 'Multiple sessionIds (or runIds) to inspect or wait for in a single batch call.'
        },
        waitMs: {
          type: 'integer',
          description: 'Optional maximum milliseconds to wait for completion before returning current status (0 = instant check, capped at 120000ms to stay safely below MCP host call timeouts).'
        },
        waitFor: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'When waiting with waitMs > 0 on multiple workers: "all" waits until all finish; "any" returns as soon as at least one finishes (default "all").'
        },
        includeResult: {
          type: 'boolean',
          description: 'Include full final text and execution results for finished workers (default true).'
        }
      },
      additionalProperties: false
    }
  }
];

const service = createExternalAgentService({
  dataDir: resolveDataDir()
});

const inFlightRequests = new Map();
let closing = false;

function writeMessage(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch {}
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  writeMessage({ jsonrpc: '2.0', id, error: err });
}

function sendProgressNotification(progressToken, progress, total, message) {
  if (progressToken === undefined || progressToken === null) return;
  const params = {
    progressToken,
    progress,
    ...(Number.isFinite(total) && total > 0 ? { total } : {}),
    ...(message ? { message: String(message).slice(0, 240) } : {})
  };
  writeMessage({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params
  });
}

async function handleToolCall(params, signal) {
  const name = typeof params?.name === 'string' ? params.name : '';
  const args = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
    ? params.arguments
    : {};
  const progressToken = params?._meta?.progressToken;

  let progressStep = 0;
  const onProgress = evt => {
    progressStep += 1;
    const phase = evt?.phase ? `[${evt.phase}] ` : '';
    const detail = evt?.detail || '';
    const total = Number.isFinite(evt?.maxSteps) && evt.maxSteps > 0 ? evt.maxSteps : undefined;
    const current = Number.isFinite(evt?.step) && evt.step > 0 ? evt.step : progressStep;
    sendProgressNotification(progressToken, current, total, `${phase}${detail}`.trim());
  };

  try {
    let payload;
    if (name === 'external_list_workers') {
      payload = await service.listWorkers({
        forceCodexCatalog: Boolean(args.forceCodexCatalog),
        signal
      });
    } else if (name === 'external_ask') {
      payload = await service.ask({
        target: args.target,
        prompt: args.prompt,
        systemPrompt: args.systemPrompt,
        reasoningEffort: args.reasoningEffort,
        timeoutMs: args.timeoutMs,
        signal
      });
    } else if (name === 'external_worker_run') {
      const parsedWindow = parseContextWindowInput(args.contextWindow);
      payload = parsedWindow.ok === false ? parsedWindow : await service.runWorker({
        contextWindow: args.contextWindow,
        target: args.target,
        prompt: args.prompt,
        sessionId: args.sessionId,
        role: args.role,
        cwd: args.cwd,
        permission: args.permission,
        reasoningEffort: args.reasoningEffort,
        maxSteps: args.maxSteps,
        timeoutMs: args.timeoutMs,
        async: args.async === true,
        requireExplicitCwdAt: PLUGIN_ROOT,
        signal,
        onProgress
      });
    } else if (name === 'external_worker_status') {
      payload = await service.waitForWorkers({
        sessionId: args.sessionId,
        sessionIds: args.sessionIds,
        waitMs: args.waitMs,
        waitFor: args.waitFor,
        includeResult: args.includeResult !== false,
        signal,
        onProgress
      });
    } else {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'unknown-tool', error: `Unknown tool: ${name}` }) }]
      };
    }

    return {
      isError: payload?.ok === false,
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
    };
  } catch (err) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code: err?.code || 'tool-exception',
          error: err?.message || String(err)
        }, null, 2)
      }]
    };
  }
}

async function dispatchMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }

  const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  if (!hasId) {
    if (method === 'notifications/cancelled') {
      const reqId = params.requestId;
      const controller = inFlightRequests.get(reqId);
      if (controller) {
        try { controller.abort(new Error(params.reason || 'Cancelled by client')); } catch {}
      }
    }
    return;
  }

  if (closing) {
    sendError(id, -32000, 'MCP server is closing', { code: 'SERVER_CLOSING' });
    return;
  }

  if (method === 'initialize') {
    const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
      ? params.protocolVersion.trim()
      : '2024-11-05';
    sendResult(id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: {}
      },
      serverInfo: SERVER_INFO
    });
    return;
  }

  if (method === 'ping') {
    sendResult(id, {});
    return;
  }

  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    const controller = new AbortController();
    inFlightRequests.set(id, controller);
    try {
      const toolResult = await handleToolCall(params, controller.signal);
      sendResult(id, toolResult);
    } catch (err) {
      sendResult(id, {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }]
      });
    } finally {
      inFlightRequests.delete(id);
    }
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      continue;
    }
    dispatchMessage(parsed).catch(err => {
      if (parsed && Object.hasOwn(parsed, 'id')) {
        sendError(parsed.id, -32603, err?.message || 'Internal error');
      }
    });
  }
});

async function shutdown(reason) {
  if (closing) return;
  closing = true;
  const settled = service.abortAllActive(reason);
  for (const controller of inFlightRequests.values()) controller.abort(new Error(reason));
  let timer;
  try {
    await Promise.race([
      settled.then(() => new Promise(flushed => process.stdout.write('', flushed))),
      // Allow the command tree escalation and bounded pipe cleanup to settle before exiting.
      new Promise(resolveTimeout => { timer = setTimeout(resolveTimeout, 4000); })
    ]);
  } finally {
    clearTimeout(timer);
    process.exit(0);
  }
}

process.stdin.on('end', () => {
  const trailing = buffer.trim();
  if (trailing) {
    try {
      const parsed = JSON.parse(trailing);
      dispatchMessage(parsed).catch(() => {});
    } catch {
      sendError(null, -32700, 'Parse error');
    }
  }
  void shutdown('MCP client disconnected');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    void shutdown(`Received ${sig}`);
  });
}
