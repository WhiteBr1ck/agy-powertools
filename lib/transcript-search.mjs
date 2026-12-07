import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { getAppDataDir } from './session-parser.mjs';

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const UNICODE_ESCAPE_RE = /\\u[0-9a-f]{4}/i;
const INTERRUPTED_RE = /^Error: The stream was interrupted/i;
const HEAD_BYTES = 64 * 1024;
const PREFIX_CHUNK_BYTES = 256 * 1024;
const MAX_OLDER_RECORD_BYTES = 16 * 1024 * 1024;

export function isValidConversationId(id) {
  return typeof id === 'string' && VALID_ID_RE.test(id);
}

function extractUserPrompt(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const opening = '<USER_REQUEST>';
  const start = text.indexOf(opening);
  const body = start + opening.length;
  const end = start < 0 ? -1 : text.indexOf('</USER_REQUEST>', body);
  return (end < 0 ? text : text.slice(body, end)).trim();
}

function jsonEscape(value) {
  return JSON.stringify(value).slice(1, -1);
}

function makePrefilter(needleLower) {
  const escaped = jsonEscape(needleLower);
  // CommandLine can itself contain a JSON string inside the transcript JSON.
  const forms = [...new Set([needleLower, escaped, jsonEscape(escaped)])];
  return raw => {
    const lower = raw.toLowerCase();
    return forms.some(form => lower.includes(form)) || UNICODE_ESCAPE_RE.test(raw);
  };
}

function parseToolArgString(val) {
  if (typeof val !== 'string') return '';
  if (val.startsWith('"')) {
    try { return String(JSON.parse(val)); } catch { return val; }
  }
  return val;
}

function buildSnippet(source, needleLower, maxChars = 200) {
  const clean = source.trim();
  const lower = clean.toLowerCase();
  let idx = lower.indexOf(needleLower);
  if (idx < 0) return null;
  let matchLength = needleLower.length;
  if (lower.length !== clean.length) {
    // Translate lowercased offsets back to source offsets when case mapping expands.
    const lowerEnd = idx + matchLength;
    let lowerOffset = 0, sourceOffset = 0, sourceStart = 0;
    for (const char of clean) {
      if (lowerOffset <= idx) sourceStart = sourceOffset;
      lowerOffset += char.toLowerCase().length;
      sourceOffset += char.length;
      if (lowerOffset >= lowerEnd) {
        idx = sourceStart;
        matchLength = sourceOffset - idx;
        break;
      }
    }
  }
  const half = Math.max(24, Math.floor((maxChars - matchLength) / 2));
  let start = Math.max(0, idx - half);
  let end = Math.min(clean.length, start + maxChars);
  if (end - start < maxChars && start > 0) start = Math.max(0, end - maxChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  const snippet = prefix + clean.slice(start, end) + suffix;
  const matchIndex = prefix.length + (idx - start);
  return { snippet, matchIndex, matchLength };
}

function findCodeBlock(source, needleLower) {
  for (let start = source.indexOf('```'); start !== -1;) {
    const body = source.indexOf('\n', start + 3);
    if (body === -1) break;
    const end = source.indexOf('```', body + 1);
    if (end === -1) break;
    const text = source.slice(body + 1, end).trim();
    if (text.toLowerCase().includes(needleLower)) return { kind: 'code', text, copyText: text.slice(0, 600) };
    start = source.indexOf('```', end + 3);
  }
  return null;
}

function extractCandidate(step, needleLower, scope) {
  if (!step || typeof step !== 'object') return null;
  const wantText = scope !== 'code';
  const wantCode = scope !== 'text';

  if (step.type === 'USER_INPUT') {
    const prompt = extractUserPrompt(step.content);
    if (!prompt || INTERRUPTED_RE.test(prompt)) return null;
    const code = wantCode && findCodeBlock(prompt, needleLower);
    if (code) return code;
    if (wantText && prompt.toLowerCase().includes(needleLower)) return { kind: 'prompt', text: prompt };
  }

  if (step.type === 'PLANNER_RESPONSE') {
    if (wantCode && Array.isArray(step.tool_calls)) {
      for (const call of step.tool_calls) {
        if (!call || typeof call !== 'object') continue;
        if (String(call.name || '').includes('run_command')) {
          const text = parseToolArgString(call.args?.CommandLine).trim();
          if (text.toLowerCase().includes(needleLower)) return { kind: 'command', text, copyText: text.slice(0, 600) };
        }
      }
    }
    const content = typeof step.content === 'string' ? step.content : '';
    const code = wantCode && findCodeBlock(content, needleLower);
    if (code) return code;
    if (wantText && content.toLowerCase().includes(needleLower)) return { kind: 'response', text: content };
  }

  if (step.type === 'GENERIC' && wantCode && typeof step.content === 'string') {
    const markerIdx = step.content.indexOf('Command output:');
    const text = step.content.slice(markerIdx >= 0 ? markerIdx + 15 : 0).trim();
    if (text.toLowerCase().includes(needleLower)) return { kind: 'output', text, copyText: text.slice(0, 600) };
  }
  return null;
}

function readSearchOptions(query, options) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  const scope = options.scope === 'text' || options.scope === 'code' ? options.scope : 'all';
  const olderOnly = options.olderOnly === true;
  const validQuery = rawQuery.length >= 2 || /[^\x00-\x7f]/.test(rawQuery);
  const positiveInt = (value, fallback) => Number.isInteger(value) && value > 0 ? value : fallback;
  const needleLower = rawQuery.toLowerCase();
  return {
    validQuery: validQuery && (!olderOnly || (Array.isArray(options.conversationIds)
      && options.conversationIds.length > 0 && options.conversationIds.every(isValidConversationId))),
    olderOnly,
    brainDir: join(options.appDataDir || getAppDataDir(), 'brain'),
    needleLower,
    prefilter: makePrefilter(needleLower),
    maxConversations: positiveInt(options.maxConversations, 250),
    maxResults: Math.min(100, positiveInt(options.maxResults, 40)),
    maxPerConversation: positiveInt(options.maxPerConversation, 3),
    maxFileBytes: positiveInt(options.maxFileBytes, 8 * 1024 * 1024),
    tailBytes: positiveInt(options.tailBytes, 4 * 1024 * 1024),
    reply: { query: rawQuery, scope, results: [], scannedConversations: 0, truncated: false, limited: false, olderConversationIds: [] }
  };
}

function transcriptCandidates(brainDir, options, dirents = []) {
  const excluded = new Set(Array.isArray(options.excludeIds) ? options.excludeIds.filter(isValidConversationId) : []);
  const ids = Array.isArray(options.conversationIds)
    ? [...new Set(options.conversationIds.filter(isValidConversationId))].slice(0, 500)
    : dirents.filter(entry => entry.isDirectory() && isValidConversationId(entry.name)).map(entry => entry.name);
  return ids.filter(id => !excluded.has(id)).map(id => ({
    id,
    filePath: join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
  }));
}

function transcriptEntry(candidate, stats) {
  if (stats.isFile() && stats.size > 0) return { ...candidate, size: stats.size, mtimeMs: stats.mtimeMs };
  return null;
}

// Skipped prefixes can be searched on demand. Other limits still apply after that search.
function markLimited(reply) {
  reply.limited = true;
  reply.truncated = true;
}

function orderedEntries(entries, search) {
  if (entries.length > search.maxConversations) markLimited(search.reply);
  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, search.maxConversations);
}

function parseLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function updateTurn(step, turn) {
  if (step?.type !== 'USER_INPUT' || INTERRUPTED_RE.test(step.content || '')) return;
  turn.number++;
  turn.stepIndex = Number.isInteger(step.step_index) ? step.step_index : 0;
  if (!turn.title) {
    const prompt = extractUserPrompt(step.content);
    if (prompt && !INTERRUPTED_RE.test(prompt)) turn.title = prompt.split('\n')[0].slice(0, 80);
  }
}

const mightBeUserInput = line => line.includes('"USER_INPUT"') || UNICODE_ESCAPE_RE.test(line);

// Count preceding turns with small positional reads. A line spanning chunks only
// needs to be read in full if it could contain a USER_INPUT record.
function* scanTranscriptPrefix(end, turn) {
  let lineStart = 0;
  let hint = false;
  let overlap = '';
  for (let position = 0; position < end;) {
    const length = Math.min(end - position, position === 0 ? HEAD_BYTES : PREFIX_CHUNK_BYTES);
    const chunk = yield { position, length };
    if (chunk.length !== length) return false;
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      const raw = overlap + part.toString('utf8');
      hint ||= mightBeUserInput(raw);
      if (newline < 0) {
        overlap = raw.slice(-11);
        break;
      }
      if (hint) {
        const line = lineStart < position
          ? (yield { position: lineStart, length: position + newline - lineStart }).toString('utf8')
          : raw;
        updateTurn(parseLine(line), turn);
      }
      start = newline + 1;
      lineStart = position + start;
      hint = false;
      overlap = '';
    }
    position += length;
  }
  return true;
}

function matchTranscriptLine(line, byteOffset, entry, search, matches, turn) {
  const hasMatchHint = search.prefilter(line);
  if (!hasMatchHint && !mightBeUserInput(line)) return;
  const step = parseLine(line);
  updateTurn(step, turn);
  if (!hasMatchHint) return;

  const chosen = extractCandidate(step, search.needleLower, search.reply.scope);
  if (!chosen) return;
  const built = buildSnippet(chosen.text, search.needleLower);
  if (!built) return;
  const createdAtMs = step.created_at ? Date.parse(step.created_at) : null;
  if (matches.length === search.maxPerConversation) {
    matches.shift();
    markLimited(search.reply);
  }
  matches.push({
    conversationId: entry.id,
    byteOffset,
    fallbackTitle: turn.title || '会话',
    turnNumber: turn.number || 1,
    stepIndexStart: turn.stepIndex,
    stepIndex: Number.isInteger(step.step_index) ? step.step_index : turn.stepIndex,
    kind: chosen.kind,
    ...built,
    copyText: chosen.copyText || '',
    timestampMs: Number.isFinite(createdAtMs) ? createdAtMs : Math.round(entry.mtimeMs)
  });
}

// A JSONL record belongs to the prefix if its first byte precedes the tail cutoff.
// Keep split records as bytes until the newline so a split UTF-8 character survives.
function* scanOlderRecords(entry, search, matches, cutoff, turn) {
  let lineStart = 0;
  let parts = [];
  for (let position = 0; lineStart < cutoff && position < entry.size;) {
    const length = Math.min(PREFIX_CHUNK_BYTES, entry.size - position);
    const chunk = yield { position, length };
    if (chunk.length !== length) {
      markLimited(search.reply);
      return;
    }
    for (let start = 0; start < length && lineStart < cutoff;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? length : newline;
      // A single tool result can fill a log. Bound the allocation before decoding it.
      if (position + end - lineStart > MAX_OLDER_RECORD_BYTES) {
        markLimited(search.reply);
        return;
      }
      const part = chunk.subarray(start, end);
      if (newline < 0 && position + length < entry.size) {
        parts.push(part);
        break;
      }
      const line = parts.length ? Buffer.concat([...parts, part]) : part;
      if (line.length) matchTranscriptLine(line.toString('utf8'), lineStart, entry, search, matches, turn);
      parts = [];
      start = end + 1;
      lineStart = position + start;
    }
    position += length;
  }
}

function* scanTranscript(entry, search, matches) {
  const { prefilter, maxFileBytes, tailBytes } = search;
  const offset = entry.size > maxFileBytes ? Math.max(0, entry.size - tailBytes) : 0;
  const turn = { number: 0, stepIndex: 0, title: '' };
  if (search.olderOnly) {
    // A selected transcript may have been rewritten to a smaller file since the fast scan.
    yield* scanOlderRecords(entry, search, matches, offset || entry.size, turn);
    return;
  }
  if (offset) {
    search.reply.olderConversationIds.push(entry.id);
    search.reply.truncated = true;
  }
  const position = Math.max(0, offset - 1);
  const window = yield { position, length: entry.size - position };
  if (window.length !== entry.size - position) markLimited(search.reply);
  // The extra byte tells us whether the tail already starts on a line boundary.
  const newline = offset ? window.indexOf(10) : -1;
  if (offset && newline === -1) return;
  const firstLine = newline + 1;
  if (!prefilter(window.toString('utf8', firstLine))) return;

  if (offset && !(yield* scanTranscriptPrefix(position + newline + 1, turn))) {
    markLimited(search.reply);
    return;
  }

  for (let start = firstLine, i = 0; start < window.length; i++) {
    if (i > 0 && i % 128 === 0) yield;
    const newline = window.indexOf(10, start);
    const end = newline < 0 ? window.length : newline;
    if (end > start) matchTranscriptLine(window.toString('utf8', start, end), position + start, entry, search, matches, turn);
    start = end + 1;
  }
}

function addMatches(reply, matches, maxResults) {
  const remaining = maxResults - reply.results.length;
  if (matches.length > remaining) markLimited(reply);
  reply.results.push(...matches.reverse().slice(0, remaining));
}

export function searchTranscripts(query, options = {}) {
  const search = readSearchOptions(query, options);
  const { reply, brainDir, maxResults } = search;
  if (!search.validQuery) return reply;

  let dirents;
  try {
    if (!Array.isArray(options.conversationIds)) dirents = readdirSync(brainDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return reply;
  }
  const entries = transcriptCandidates(brainDir, options, dirents).flatMap(candidate => {
    try { return transcriptEntry(candidate, statSync(candidate.filePath)) || []; }
    catch (error) {
      if (error.code !== 'ENOENT' || search.olderOnly) markLimited(reply);
      return [];
    }
  });
  for (const entry of orderedEntries(entries, search)) {
    if (reply.results.length >= maxResults) {
      markLimited(reply);
      break;
    }
    reply.scannedConversations++;
    const matches = [];
    let fd;
    try {
      fd = openSync(entry.filePath, 'r');
      const scan = scanTranscript(entry, search, matches);
      for (let next = scan.next(); !next.done;) {
        if (!next.value) {
          next = scan.next();
          continue;
        }
        const { position, length } = next.value;
        const buffer = Buffer.allocUnsafe(length);
        const bytesRead = readSync(fd, buffer, 0, length, position);
        next = scan.next(buffer.subarray(0, bytesRead));
      }
    } catch { markLimited(reply); }
    finally { if (fd !== undefined) closeSync(fd); }
    addMatches(reply, matches, maxResults);
  }
  return reply;
}

export async function searchTranscriptsAsync(query, options = {}) {
  const search = readSearchOptions(query, options);
  const { reply, brainDir, maxResults } = search;
  if (!search.validQuery) return reply;
  const budgetMs = Number.isFinite(options.budgetMs) && options.budgetMs >= 0 ? options.budgetMs : 2500;
  const deadline = performance.now() + budgetMs;
  const expired = () => {
    if (performance.now() < deadline) return false;
    markLimited(reply);
    return true;
  };
  if (expired()) return reply;

  let dirents;
  try {
    if (!Array.isArray(options.conversationIds)) dirents = await readdir(brainDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return reply;
  }
  const candidates = transcriptCandidates(brainDir, options, dirents);
  const entries = [];
  for (let i = 0; i < candidates.length; i += 16) {
    if (expired()) return reply;
    const batch = await Promise.all(candidates.slice(i, i + 16).map(async candidate => {
      try { return transcriptEntry(candidate, await stat(candidate.filePath)); }
      catch (error) {
        if (error.code !== 'ENOENT' || search.olderOnly) markLimited(reply);
        return null;
      }
    }));
    entries.push(...batch.filter(Boolean));
  }

  for (const entry of orderedEntries(entries, search)) {
    if (expired() || reply.results.length >= maxResults) {
      markLimited(reply);
      break;
    }
    reply.scannedConversations++;
    const matches = [];
    let file;
    try {
      file = await open(entry.filePath, 'r');
      const scan = scanTranscript(entry, search, matches);
      for (let next = scan.next(); !next.done && !expired();) {
        if (!next.value) {
          await yieldToLoop();
          if (expired()) break;
          next = scan.next();
          continue;
        }
        const { position, length } = next.value;
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await file.read(buffer, 0, length, position);
        if (expired()) break;
        next = scan.next(buffer.subarray(0, bytesRead));
      }
    } catch { markLimited(reply); }
    finally { await file?.close(); }
    addMatches(reply, matches, maxResults);
    if (expired()) break;
  }
  return reply;
}
