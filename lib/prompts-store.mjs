import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { listPromptGroups, normalizePromptInput } from './prompts-helpers.mjs';

const MAX_PROMPTS = 500;
const MAX_INVOCATIONS = 500;
const PROMPT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

function generatePromptId() {
  return `pm_${randomBytes(6).toString('hex')}`;
}

function toStoredPrompt(entry) {
  return {
    id: entry.id,
    name: entry.name,
    group: entry.group,
    content: entry.content,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt
  };
}

function sanitizeStoredPrompt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !PROMPT_ID_RE.test(id)) return null;
  const normalized = normalizePromptInput(raw);
  if (!normalized.ok) return null;
  const createdAt = Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : 0;
  const updatedAt = Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : createdAt;
  return {
    id,
    name: normalized.value.name,
    group: normalized.value.group,
    content: normalized.value.content,
    createdAt,
    updatedAt
  };
}

function sanitizeSegments(rawSegments) {
  if (!Array.isArray(rawSegments) || !rawSegments.length || rawSegments.length > 200) return null;
  const out = [];
  for (const seg of rawSegments) {
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) continue;
    if (seg.kind === 'prompt') {
      const name = typeof seg.name === 'string' ? seg.name.trim() : '';
      if (!name || name.length > 80) continue;
      out.push({
        kind: 'prompt',
        id: typeof seg.id === 'string' ? seg.id.trim().slice(0, 64) : '',
        name,
        group: typeof seg.group === 'string' ? seg.group.trim().slice(0, 60) : '',
        contentLength: Number.isFinite(seg.contentLength) && seg.contentLength >= 0 ? Math.min(100000, Math.floor(seg.contentLength)) : 0
      });
    } else if (seg.kind === 'text') {
      const text = typeof seg.text === 'string' ? seg.text.slice(0, 100000) : '';
      if (!text) continue;
      const last = out[out.length - 1];
      if (last && last.kind === 'text') last.text += text;
      else out.push({ kind: 'text', text });
    }
  }
  return out.some(seg => seg.kind === 'prompt') ? out : null;
}

function sanitizeStoredInvocation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hash = typeof raw.hash === 'string' ? raw.hash.trim().toLowerCase() : '';
  if (!HASH_RE.test(hash)) return null;
  const segments = sanitizeSegments(raw.segments);
  if (!segments) return null;
  const createdAt = Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : 0;
  return { hash, segments, createdAt };
}

export function createPromptsStore(
  dataDir = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'),
  { maxPrompts = MAX_PROMPTS, maxInvocations = MAX_INVOCATIONS } = {}
) {
  const promptsFile = join(dataDir, 'prompts.json');
  const invocationsFile = join(dataDir, 'prompt-invocations.json');

  function readPrompts() {
    if (!existsSync(promptsFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(promptsFile, 'utf8'));
      const rawList = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.prompts) ? parsed.prompts : []);
      const seenIds = new Set();
      const seenNames = new Set();
      const out = [];
      for (const item of rawList) {
        const clean = sanitizeStoredPrompt(item);
        if (!clean || seenIds.has(clean.id) || seenNames.has(clean.name)) continue;
        seenIds.add(clean.id);
        seenNames.add(clean.name);
        out.push(clean);
        if (out.length >= maxPrompts) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  function writePrompts(list) {
    const clean = list.map(toStoredPrompt);
    atomicWriteJson(promptsFile, { version: 1, prompts: clean }, { mode: 0o600, dirMode: 0o700 });
    return clean;
  }

  function list() {
    return readPrompts().map(toStoredPrompt);
  }

  function groups() {
    return listPromptGroups(readPrompts());
  }

  function create(input) {
    const normalized = normalizePromptInput(input);
    if (!normalized.ok) return normalized;
    const all = readPrompts();
    if (all.length >= maxPrompts) {
      return { ok: false, code: 'max-prompts', error: `最多支持保存 ${maxPrompts} 个 Prompt` };
    }
    if (all.some(item => item.name === normalized.value.name)) {
      return { ok: false, code: 'duplicate-name', error: `已存在名为“${normalized.value.name}”的 Prompt` };
    }
    const now = Date.now();
    const record = {
      id: generatePromptId(),
      name: normalized.value.name,
      group: normalized.value.group,
      content: normalized.value.content,
      createdAt: now,
      updatedAt: now
    };
    all.push(record);
    const savedList = writePrompts(all);
    return {
      ok: true,
      prompt: toStoredPrompt(record),
      prompts: savedList,
      groups: listPromptGroups(savedList)
    };
  }

  function update(id, patch) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId || !PROMPT_ID_RE.test(cleanId)) {
      return { ok: false, code: 'invalid-id', error: 'Prompt ID 无效' };
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, code: 'invalid-input', error: 'Prompt 更新内容无效' };
    }
    const all = readPrompts();
    const idx = all.findIndex(item => item.id === cleanId);
    if (idx === -1) {
      return { ok: false, code: 'not-found', error: 'Prompt 不存在或已被删除' };
    }
    const existing = all[idx];
    const merged = {
      name: patch.name !== undefined ? patch.name : existing.name,
      group: patch.group !== undefined ? patch.group : existing.group,
      content: patch.content !== undefined ? patch.content : existing.content
    };
    const normalized = normalizePromptInput(merged);
    if (!normalized.ok) return normalized;
    if (all.some((item, i) => i !== idx && item.name === normalized.value.name)) {
      return { ok: false, code: 'duplicate-name', error: `已存在名为“${normalized.value.name}”的 Prompt` };
    }
    const updated = {
      ...existing,
      name: normalized.value.name,
      group: normalized.value.group,
      content: normalized.value.content,
      updatedAt: Date.now()
    };
    all[idx] = updated;
    const savedList = writePrompts(all);
    return {
      ok: true,
      prompt: toStoredPrompt(updated),
      prompts: savedList,
      groups: listPromptGroups(savedList)
    };
  }

  function remove(id) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId || !PROMPT_ID_RE.test(cleanId)) {
      return { ok: false, code: 'invalid-id', error: 'Prompt ID 无效' };
    }
    const all = readPrompts();
    const next = all.filter(item => item.id !== cleanId);
    const removed = next.length !== all.length;
    const savedList = removed ? writePrompts(next) : all.map(toStoredPrompt);
    return {
      ok: true,
      removed,
      prompts: savedList,
      groups: listPromptGroups(savedList)
    };
  }

  function readInvocations() {
    if (!existsSync(invocationsFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(invocationsFile, 'utf8'));
      const rawList = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.invocations) ? parsed.invocations : []);
      const map = new Map();
      for (const item of rawList) {
        const clean = sanitizeStoredInvocation(item);
        if (!clean) continue;
        map.delete(clean.hash);
        map.set(clean.hash, clean);
      }
      const entries = [...map.values()];
      return entries.length > maxInvocations ? entries.slice(-maxInvocations) : entries;
    } catch {
      return [];
    }
  }

  function writeInvocations(entries) {
    atomicWriteJson(invocationsFile, { version: 1, invocations: entries }, { mode: 0o600, dirMode: 0o700 });
    return entries;
  }

  function listInvocations() {
    return readInvocations();
  }

  function recordInvocation(input) {
    const hash = typeof input?.hash === 'string' ? input.hash.trim().toLowerCase() : '';
    if (!HASH_RE.test(hash)) {
      return { ok: false, code: 'invalid-hash', error: '调用哈希无效' };
    }
    const segments = sanitizeSegments(input?.segments);
    if (!segments) {
      return { ok: false, code: 'invalid-segments', error: '调用分段数据无效' };
    }
    const all = readInvocations().filter(item => item.hash !== hash);
    const record = {
      hash,
      segments,
      createdAt: Number.isFinite(input?.createdAt) ? Number(input.createdAt) : Date.now()
    };
    all.push(record);
    const trimmed = all.length > maxInvocations ? all.slice(-maxInvocations) : all;
    writeInvocations(trimmed);
    return { ok: true, invocation: record };
  }

  return {
    list,
    groups,
    create,
    update,
    remove,
    listInvocations,
    recordInvocation
  };
}
