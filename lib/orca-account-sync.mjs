import { execFile, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ORCA_CLI_TIMEOUT_MS = 3000;

export function resolveOrcaCliCandidates({ env = process.env, platform = process.platform } = {}) {
  const configuredCmd =
    typeof env?.ORCA_CLI_COMMAND === 'string' &&
    env.ORCA_CLI_COMMAND.trim() &&
    !CONTROL_CHARS_RE.test(env.ORCA_CLI_COMMAND)
      ? env.ORCA_CLI_COMMAND.trim()
      : '';
  if (configuredCmd) return [configuredCmd];
  return [
    platform === 'linux' ? 'orca-ide' : 'orca',
    ...(platform === 'win32'
      ? [
          join(
            env?.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
            'Programs',
            'orca',
            'resources',
            'bin',
            'orca.exe'
          )
        ]
      : []),
    ...(platform === 'darwin'
      ? [posix.join('/', 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca')]
      : [])
  ];
}

function validateSyncEmail(targetEmail) {
  const cleanEmail = String(targetEmail || '').trim().toLowerCase();
  if (!cleanEmail || CONTROL_CHARS_RE.test(cleanEmail) || !EMAIL_RE.test(cleanEmail)) {
    return '';
  }
  return cleanEmail;
}

function resolveMatchedOrcaAccount(stdout, cleanEmail) {
  if (typeof stdout !== 'string' || !stdout.trim()) return { valid: false };
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { valid: false };
  }
  if (parsed?.ok === false) return { valid: false };

  const ag = parsed?.result?.antigravity || parsed?.antigravity || null;
  const accounts = Array.isArray(ag?.accounts) ? ag.accounts : [];
  const matches = accounts.filter(acct => {
    const email = typeof acct?.email === 'string' ? acct.email.trim().toLowerCase() : '';
    return Boolean(email && email === cleanEmail);
  });
  if (matches.length === 0) {
    return { valid: true, done: { ok: true, status: 'not-in-orca' } };
  }
  if (matches.length > 1) {
    return { valid: true, done: { ok: false, status: 'ambiguous-email' } };
  }
  const matchedId = String(matches[0]?.id || matches[0]?.accountId || '').trim();
  if (!matchedId) {
    return { valid: true, done: { ok: true, status: 'not-in-orca' } };
  }
  const currentSelectedId = String(ag?.selectedAccountId || ag?.activeAccountId || '').trim();
  if (currentSelectedId && currentSelectedId === matchedId) {
    return { valid: true, done: { ok: true, status: 'already-selected', accountId: matchedId } };
  }
  return { valid: true, matchedId };
}

function parseSelectResult(stdout, status, error, matchedId) {
  if (error || status !== 0) {
    return { ok: false, status: 'select-failed', accountId: matchedId };
  }
  if (typeof stdout === 'string' && stdout.trim()) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed?.ok === false) {
        return { ok: false, status: 'select-failed', accountId: matchedId };
      }
    } catch {
      return { ok: false, status: 'select-failed', accountId: matchedId };
    }
  }
  return { ok: true, status: 'synced', accountId: matchedId };
}

function execFileAsync(execFn, cmd, args, opts) {
  return new Promise(resolvePromise => {
    try {
      execFn(cmd, args, opts, (error, stdout) => {
        resolvePromise({
          error: error || null,
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: typeof stdout === 'string' ? stdout : String(stdout || '')
        });
      });
    } catch (err) {
      resolvePromise({ error: err, status: 1, stdout: '' });
    }
  });
}

/**
 * Synchronous best-effort sync for short-lived worker subprocesses (`relaunch-worker.mjs`).
 * Never throws and never invokes `orca open`.
 */
export function syncOrcaAntigravitySelection(
  targetEmail,
  { env = process.env, platform = process.platform, spawnFn = spawnSync, timeoutMs = ORCA_CLI_TIMEOUT_MS } = {}
) {
  const cleanEmail = validateSyncEmail(targetEmail);
  if (!cleanEmail) return { ok: false, status: 'invalid-email' };

  let candidates;
  try {
    candidates = resolveOrcaCliCandidates({ env, platform });
  } catch {
    return { ok: false, status: 'orca-unavailable' };
  }

  for (const cmd of candidates) {
    let listRes;
    try {
      listRes = spawnFn(cmd, ['account', 'list', '--json'], {
        timeout: timeoutMs,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 512 * 1024,
        env
      });
    } catch {
      continue;
    }
    if (listRes?.error || listRes?.status !== 0) continue;

    const match = resolveMatchedOrcaAccount(listRes.stdout, cleanEmail);
    if (!match.valid) continue;
    if (match.done) return match.done;

    try {
      const selectRes = spawnFn(
        cmd,
        ['account', 'select', '--agent', 'antigravity', '--account', match.matchedId, '--json'],
        { timeout: Math.max(timeoutMs, 5000), windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024, env }
      );
      return parseSelectResult(selectRes?.stdout, selectRes?.status, selectRes?.error, match.matchedId);
    } catch {
      return { ok: false, status: 'select-failed', accountId: match.matchedId };
    }
  }

  return { ok: false, status: 'orca-unavailable' };
}

/**
 * Non-blocking async sync for long-lived sidecar processes (`accounts.mjs` / `native-host.mjs`).
 * Never throws and never blocks the event loop.
 */
export async function syncOrcaAntigravitySelectionAsync(
  targetEmail,
  { env = process.env, platform = process.platform, execFileFn = execFile, timeoutMs = ORCA_CLI_TIMEOUT_MS } = {}
) {
  const cleanEmail = validateSyncEmail(targetEmail);
  if (!cleanEmail) return { ok: false, status: 'invalid-email' };

  let candidates;
  try {
    candidates = resolveOrcaCliCandidates({ env, platform });
  } catch {
    return { ok: false, status: 'orca-unavailable' };
  }

  for (const cmd of candidates) {
    const listRes = await execFileAsync(execFileFn, cmd, ['account', 'list', '--json'], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 512 * 1024,
      env
    });
    if (listRes.error || listRes.status !== 0) continue;

    const match = resolveMatchedOrcaAccount(listRes.stdout, cleanEmail);
    if (!match.valid) continue;
    if (match.done) return match.done;

    const selectRes = await execFileAsync(
      execFileFn,
      cmd,
      ['account', 'select', '--agent', 'antigravity', '--account', match.matchedId, '--json'],
      { timeout: Math.max(timeoutMs, 5000), windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024, env }
    );
    return parseSelectResult(selectRes.stdout, selectRes.status, selectRes.error, match.matchedId);
  }

  return { ok: false, status: 'orca-unavailable' };
}
