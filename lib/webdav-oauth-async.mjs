import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ACTIVE_TARGET, vaultTargetFor } from './credential-vault.mjs';

const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const BASE64_BODY_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const EMAIL_RE = /^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/;
const BATCH_TIMEOUT_MS = 45_000;

const WIN32_BATCH_OAUTH_SCRIPT = `
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -eq 'ConstrainedLanguage') {
  Write-Output '{"ok":false,"error":"ConstrainedLanguage"}'
  exit 1
}
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AgyWebdavOAuthBatch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, int reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW([In] ref CREDENTIAL userCredential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, uint type, uint flags);

  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);

  public static string ReadB64(string target) {
    IntPtr ptr;
    if (!CredReadW(target, 1, 0, out ptr)) return null;
    try {
      var cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      byte[] bytes = new byte[cred.CredentialBlobSize];
      if (cred.CredentialBlobSize > 0 && cred.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      }
      return Convert.ToBase64String(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static bool WriteB64(string target, string b64) {
    byte[] bytes = Convert.FromBase64String(b64);
    IntPtr blob = Marshal.AllocCoTaskMem(Math.Max(1, bytes.Length));
    try {
      if (bytes.Length > 0) Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Flags = 0,
        Type = 1,
        TargetName = target,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2,
        UserName = "antigravity"
      };
      return CredWriteW(ref cred, 0);
    } finally {
      Marshal.FreeCoTaskMem(blob);
    }
  }

  public static bool DeleteTarget(string target) {
    return CredDeleteW(target, 1, 0);
  }
}
"@
try {
  $req = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($req.op -eq 'read') {
    $out = @{}
    foreach ($t in $req.targets) {
      $val = [AgyWebdavOAuthBatch]::ReadB64([string]$t)
      if ($null -ne $val) { $out[[string]$t] = $val }
    }
    Write-Output (ConvertTo-Json @{ ok = $true; items = $out } -Compress -Depth 4)
    exit 0
  }
  if ($req.op -eq 'write') {
    $results = @{}
    foreach ($entry in $req.entries) {
      $t = [string]$entry.target
      if ($t -eq 'gemini:antigravity') { $results[$t] = $false; continue }
      $results[$t] = [AgyWebdavOAuthBatch]::WriteB64($t, [string]$entry.b64)
    }
    Write-Output (ConvertTo-Json @{ ok = $true; results = $results } -Compress -Depth 4)
    exit 0
  }
  if ($req.op -eq 'delete') {
    $results = @{}
    foreach ($t in $req.targets) {
      $ts = [string]$t
      if ($ts -eq 'gemini:antigravity') { $results[$ts] = $false; continue }
      $results[$ts] = [AgyWebdavOAuthBatch]::DeleteTarget($ts)
    }
    Write-Output (ConvertTo-Json @{ ok = $true; results = $results } -Compress -Depth 4)
    exit 0
  }
  throw "unknown op"
} catch {
  $msg = $_.Exception.Message -replace '[\\r\\n]+', ' '
  Write-Output (ConvertTo-Json @{ ok = $false; error = $msg } -Compress)
  exit 1
}
`;

function normalizeEmail(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return EMAIL_RE.test(s) ? s : '';
}

function extractEnvelopeMeta(text, depth = 0) {
  if (typeof text !== 'string' || !text.trim() || depth > 2) return { email: '', refreshHash: '' };
  const trimmed = text.trim();
  if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
    const b64 = trimmed.slice(GO_KEYRING_B64_PREFIX.length).replace(/\s+/g, '');
    if (!b64 || !BASE64_BODY_RE.test(b64)) return { email: '', refreshHash: '' };
    return extractEnvelopeMeta(Buffer.from(b64, 'base64').toString('utf8'), depth + 1);
  }
  if (!trimmed.startsWith('{')) return { email: '', refreshHash: '' };
  try {
    const parsed = JSON.parse(trimmed);
    let email = normalizeEmail(parsed?.id_token_email);
    const rt = (parsed?.token && typeof parsed.token === 'object' ? parsed.token.refresh_token : '') ||
      (typeof parsed?.refresh_token === 'string' ? parsed.refresh_token : '');
    let refreshHash = typeof rt === 'string' && rt.trim()
      ? createHash('sha256').update(rt.trim(), 'utf8').digest('hex').slice(0, 12).toLowerCase()
      : '';
    if ((!email || !refreshHash) && typeof parsed?.token === 'string' && parsed.token && depth < 2) {
      const compact = parsed.token.replace(/\s+/g, '');
      if (BASE64_BODY_RE.test(compact)) {
        const nested = extractEnvelopeMeta(Buffer.from(compact, 'base64').toString('utf8'), depth + 1);
        if (!email) email = nested.email;
        if (!refreshHash) refreshHash = nested.refreshHash;
      }
    }
    return { email, refreshHash };
  } catch {
    return { email: '', refreshHash: '' };
  }
}

function runWinBatchAsync(payloadObj, env = process.env) {
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN32_BATCH_OAUTH_SCRIPT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    });
    const finish = out => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: '读取多账号凭据超时' });
    }, BATCH_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.on('error', () => finish({ ok: false, error: '无法启动凭据批量操作' }));
    child.on('close', status => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
      try {
        const parsed = JSON.parse(line);
        if (status === 0 && parsed?.ok) return finish(parsed);
        return finish({ ok: false, error: parsed?.error || '凭据批量操作失败' });
      } catch {
        return finish({ ok: false, error: '凭据批量操作返回无效' });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payloadObj), 'utf8');
  });
}

export async function readAccountCredentialsAsync({
  accounts = [],
  activeId = '',
  oauthVault = null,
  useCustomVault = false,
  platform = process.platform,
  env = process.env
}) {
  if (!Array.isArray(accounts) || accounts.length === 0) return [];
  if (useCustomVault || platform !== 'win32') {
    if (!oauthVault || typeof oauthVault.readTargetEnvelope !== 'function') return [];
    const out = [];
    for (const acct of accounts) {
      if (!acct?.id || !acct?.email || acct.quarantined) continue;
      let readRes = null;
      try {
        readRes = oauthVault.readTargetEnvelope(oauthVault.targetFor(acct.id), { expectedEmail: acct.email });
      } catch {}
      if ((!readRes?.ok || !readRes?.exists) && activeId === acct.id) {
        try {
          readRes = oauthVault.readTargetEnvelope(ACTIVE_TARGET, { expectedEmail: acct.email });
        } catch {}
      }
      if (readRes?.ok && readRes.exists && typeof readRes.envelope === 'string' && readRes.envelope) {
        out.push({ id: acct.id, email: acct.email, envelope: readRes.envelope });
      }
    }
    return out;
  }

  // Real Windows: 1 single non-blocking async PowerShell batch read for ALL accounts!
  const targetSet = new Set();
  const eligible = [];
  for (const acct of accounts) {
    if (!acct?.id || !acct?.email || acct.quarantined) continue;
    try {
      const t = vaultTargetFor(acct.id);
      targetSet.add(t);
      eligible.push({ id: acct.id, email: normalizeEmail(acct.email), target: t });
    } catch {}
  }
  if (!eligible.length) return [];
  if (activeId && eligible.some(a => a.id === activeId)) targetSet.add(ACTIVE_TARGET);

  const batch = await runWinBatchAsync({ op: 'read', targets: [...targetSet] }, env);
  if (!batch?.ok || !batch.items) return [];

  const out = [];
  for (const acct of eligible) {
    let rawB64 = batch.items[acct.target];
    let envText = typeof rawB64 === 'string' && rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '';
    let meta = envText ? extractEnvelopeMeta(envText) : { email: '' };
    if ((!envText || (meta.email && meta.email !== acct.email)) && activeId === acct.id) {
      rawB64 = batch.items[ACTIVE_TARGET];
      envText = typeof rawB64 === 'string' && rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '';
      meta = envText ? extractEnvelopeMeta(envText) : { email: '' };
    }
    if (envText && (!meta.email || meta.email === acct.email)) {
      out.push({ id: acct.id, email: acct.email, envelope: envText });
    }
  }
  return out;
}

export async function writeAccountCredentialsAsync({
  items = [],
  oauthVault = null,
  useCustomVault = false,
  platform = process.platform,
  env = process.env
}) {
  const results = new Map();
  if (!Array.isArray(items) || items.length === 0) return results;

  if (useCustomVault || platform !== 'win32') {
    if (!oauthVault || typeof oauthVault.writeTargetEnvelope !== 'function') return results;
    for (const item of items) {
      try {
        const written = oauthVault.writeTargetEnvelope(oauthVault.targetFor(item.id), item.envelope, {
          expectedEmail: item.email
        });
        results.set(item.id, written);
      } catch {
        results.set(item.id, { ok: false });
      }
    }
    return results;
  }

  // Real Windows: validate expectedEmail in Node.js first, then 1 single non-blocking async batch write!
  const entries = [];
  const metaByTarget = new Map();
  for (const item of items) {
    const expected = normalizeEmail(item.email);
    const meta = extractEnvelopeMeta(item.envelope);
    if (!expected || (meta.email && meta.email !== expected)) {
      results.set(item.id, { ok: false });
      continue;
    }
    try {
      const target = vaultTargetFor(item.id);
      if (target === ACTIVE_TARGET) {
        results.set(item.id, { ok: false });
        continue;
      }
      const buf = Buffer.from(item.envelope, 'utf8');
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12).toUpperCase();
      entries.push({ target, b64: buf.toString('base64') });
      metaByTarget.set(target, { id: item.id, hash, refreshHash: meta.refreshHash || '' });
    } catch {
      results.set(item.id, { ok: false });
    }
  }
  if (!entries.length) return results;

  const batch = await runWinBatchAsync({ op: 'write', entries }, env);
  for (const [target, info] of metaByTarget.entries()) {
    const ok = Boolean(batch?.ok && batch.results?.[target]);
    results.set(info.id, ok ? { ok: true, hash: info.hash, refreshHash: info.refreshHash } : { ok: false });
  }
  return results;
}

export async function removeAccountCredentialsAsync({
  accountIds = [],
  oauthVault = null,
  useCustomVault = false,
  platform = process.platform,
  env = process.env
}) {
  if (!Array.isArray(accountIds) || accountIds.length === 0) return;
  if (useCustomVault || platform !== 'win32') {
    for (const id of accountIds) {
      try { oauthVault?.removeSaved?.(id); } catch {}
    }
    return;
  }
  const targets = [];
  for (const id of accountIds) {
    try {
      const target = vaultTargetFor(id);
      if (target && target !== ACTIVE_TARGET) targets.push(target);
    } catch {}
  }
  if (!targets.length) return;
  await runWinBatchAsync({ op: 'delete', targets }, env);
}
