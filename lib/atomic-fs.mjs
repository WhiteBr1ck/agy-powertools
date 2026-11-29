import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function syncWaitMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Atomics.wait 不可用时退回同步等待。
    }
  }
}

export function atomicWriteFile(filePath, content, { encoding = 'utf8', mode, dirMode, beforeCommit } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, dirMode != null ? { recursive: true, mode: dirMode } : { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const isBinary = Buffer.isBuffer(content) || ArrayBuffer.isView(content);
    const writeOpts = {
      flag: 'wx',
      ...(isBinary ? {} : { encoding }),
      ...(mode != null ? { mode } : {})
    };
    writeFileSync(temp, content, writeOpts);
    if (process.platform !== 'win32' && mode != null) {
      try { chmodSync(temp, mode); } catch {}
    }
    const maxAttempts = process.platform === 'win32' ? 4 : 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      beforeCommit?.();
      try {
        renameSync(temp, filePath);
        renamed = true;
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts && RETRYABLE_RENAME_CODES.has(err?.code)) {
          syncWaitMs(15 * attempt);
          continue;
        }
        throw err;
      }
    }
    if (lastError) throw lastError;
    if (process.platform !== 'win32' && mode != null) {
      try { chmodSync(filePath, mode); } catch {}
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch {}
    }
  }
}

export function atomicWriteJson(filePath, data, opts = {}) {
  const { pretty = true, ...writeOpts } = opts || {};
  const serialized = (pretty === false ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + '\n';
  return atomicWriteFile(filePath, serialized, { encoding: 'utf8', ...writeOpts });
}
