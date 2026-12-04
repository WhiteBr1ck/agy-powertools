import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { getAppDataDir } from './session-parser.mjs';

export const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const MAX_EXPORT_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
export const EXPORT_MODES = Object.freeze(['clean', 'full']);

const INTERRUPTED_RE = /^Error: The stream was interrupted/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isValidConversationId(id) {
  return typeof id === 'string' && VALID_CONVERSATION_ID_RE.test(id);
}

export function normalizeExportMode(mode) {
  return mode === 'full' ? 'full' : 'clean';
}

function exportError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeNewlines(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : '';
}

function parseToolArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return String(JSON.parse(trimmed)); } catch { return val; }
  }
  return val;
}

function inlineCodeFence(text) {
  const clean = String(text || '').replace(/\r\n?/g, ' ').replace(/\n/g, ' ').trim();
  const matches = clean.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map(m => m.length)) : 0;
  const ticks = '`'.repeat(maxRun + 1);
  const pad = clean.startsWith('`') || clean.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${clean}${pad}${ticks}`;
}

function escapeDetailsBody(text) {
  return normalizeNewlines(text)
    .replace(/<(\/?(?:details|summary))\b/gi, '&lt;$1')
    .trim();
}

function formatLocalTimestamp(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function markdownLabels(language) {
  const lang = String(language || '').trim();
  if (lang === 'zh-TW') {
    return {
      conversationId: '會話 ID',
      exportedAt: '匯出時間',
      turns: '輪次',
      user: '使用者',
      assistant: '助手',
      thinking: '思考過程',
      tools: '工具呼叫',
      error: '錯誤',
      attachment: '附件',
      quote: '引用'
    };
  }
  if (lang.startsWith('zh')) {
    return {
      conversationId: '会话 ID',
      exportedAt: '导出时间',
      turns: '轮次',
      user: '用户',
      assistant: '助手',
      thinking: '思考过程',
      tools: '工具调用',
      error: '错误',
      attachment: '附件',
      quote: '引用'
    };
  }
  return {
    conversationId: 'Conversation ID',
    exportedAt: 'Exported',
    turns: 'Turns',
    user: 'User',
    assistant: 'Assistant',
    thinking: 'Thinking',
    tools: 'Tool calls',
    error: 'Error',
    attachment: 'Attachment',
    quote: 'Quote'
  };
}

export function extractUserMessage(raw) {
  const text = normalizeNewlines(raw);
  const opening = '<USER_REQUEST>';
  const start = text.indexOf(opening);
  const bodyStart = start + opening.length;
  const end = start < 0 ? -1 : text.indexOf('</USER_REQUEST>', bodyStart);
  const prompt = (start >= 0 && end >= 0 ? text.slice(bodyStart, end) : text).trim();

  const quotes = [];
  const attachments = [];
  const metaOpen = '<ADDITIONAL_METADATA>';
  const metaStart = text.indexOf(metaOpen);
  if (metaStart >= 0) {
    const metaBodyStart = metaStart + metaOpen.length;
    const metaEnd = text.indexOf('</ADDITIONAL_METADATA>', metaBodyStart);
    const meta = (metaEnd >= 0 ? text.slice(metaBodyStart, metaEnd) : text.slice(metaBodyStart)).trim();

    const uploadMatch = meta.match(/The user has uploaded \d+ image\(s\):\n([\s\S]*?)(?:\nYou can embed|\n\n|$)/);
    if (uploadMatch) {
      for (const line of uploadMatch[1].split('\n')) {
        const m = line.match(/^\s*-\s+(.+?)\s*$/);
        if (!m) continue;
        const name = basename(m[1].replace(/\\/g, '/'));
        if (name) attachments.push(name);
      }
    }

    const quoteRe = /@\[([^\]]+)\]\s+is a \[Text Block\]:\n([\s\S]*?)(?=\n@\[[^\]]+\]\s+is a \[|\nThe user has uploaded |$)/g;
    let qm;
    while ((qm = quoteRe.exec(meta)) !== null) {
      const qText = qm[2].trim();
      if (qText) quotes.push({ label: qm[1].trim(), text: qText });
    }
  }

  return { text: prompt, quotes, attachments };
}

function parseToolCallArgs(call) {
  if (!call || typeof call !== 'object') return {};
  if (call.args && typeof call.args === 'object') return call.args;
  if (typeof call.args === 'string' && call.args.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(call.args);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return {};
}

function normalizedToolName(call) {
  return String(call?.name || 'tool').trim().replace(/^default_api:/, '');
}

function extractNotifyUserMessage(call) {
  if (!call || typeof call !== 'object') return '';
  if (normalizedToolName(call).toLowerCase() !== 'notify_user') return '';
  const args = parseToolCallArgs(call);
  const raw = typeof args.Message === 'string' ? args.Message : (typeof args.message === 'string' ? args.message : '');
  return normalizeNewlines(parseToolArgString(raw)).trim();
}

function summarizeToolCall(call) {
  if (!call || typeof call !== 'object') return null;
  const name = normalizedToolName(call);
  const args = parseToolCallArgs(call);
  const candidateKeys = ['toolSummary', 'CommandLine', 'Path', 'Url', 'query', 'Pattern', 'Description', 'Role', 'Prompt'];
  let detail = '';
  for (const key of candidateKeys) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      detail = parseToolArgString(args[key]).replace(/\s+/g, ' ').trim();
      break;
    }
  }
  if (detail.length > 160) detail = `${detail.slice(0, 157)}...`;
  return { name, detail };
}

export function parseTranscriptTurns(rawJsonl) {
  const lines = normalizeNewlines(rawJsonl).split('\n');
  const turns = [];
  let current = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let step;
    try { step = JSON.parse(trimmed); } catch { continue; }
    if (!step || typeof step !== 'object') continue;

    if (step.type === 'USER_INPUT') {
      if (step.source === 'SYSTEM') continue;
      const extracted = extractUserMessage(step.content);
      if (!extracted.text && !extracted.attachments.length && !extracted.quotes.length) continue;
      if (INTERRUPTED_RE.test(extracted.text)) continue;
      current = {
        turnNumber: turns.length + 1,
        createdAt: typeof step.created_at === 'string' ? step.created_at : '',
        userText: extracted.text,
        quotes: extracted.quotes,
        attachments: extracted.attachments,
        responses: [],
        errors: []
      };
      turns.push(current);
      continue;
    }

    if (!current) continue;

    if (step.type === 'PLANNER_RESPONSE') {
      const content = normalizeNewlines(step.content).trim();
      const thinking = normalizeNewlines(step.thinking).trim();
      const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const notifyMessages = [];
      const toolCalls = [];
      for (const call of rawCalls) {
        if (!call || typeof call !== 'object') continue;
        if (normalizedToolName(call).toLowerCase() === 'notify_user') {
          const msg = extractNotifyUserMessage(call);
          if (msg) notifyMessages.push(msg);
          continue;
        }
        const summary = summarizeToolCall(call);
        if (summary) toolCalls.push(summary);
      }
      const model = typeof step.model === 'string' ? step.model : '';
      if (notifyMessages.length > 0) {
        if (thinking || toolCalls.length > 0 || (content && !notifyMessages.includes(content))) {
          current.responses.push({
            content: notifyMessages.includes(content) ? '' : content,
            thinking,
            toolCalls,
            model,
            isFinal: false
          });
        }
        for (const msg of notifyMessages) {
          current.responses.push({
            content: msg,
            thinking: '',
            toolCalls: [],
            model,
            isFinal: true
          });
        }
        continue;
      }
      if (!content && !thinking && !toolCalls.length) continue;
      current.responses.push({
        content,
        thinking,
        toolCalls,
        model,
        isFinal: toolCalls.length === 0
      });
      continue;
    }

    if (step.type === 'NOTIFY_USER') {
      const msg = normalizeNewlines(typeof step.message === 'string' ? step.message : step.content).trim();
      if (msg) {
        current.responses.push({
          content: msg,
          thinking: '',
          toolCalls: [],
          model: '',
          isFinal: true
        });
      }
      continue;
    }

    if (step.type === 'ERROR_MESSAGE') {
      const rawErr = typeof step.content === 'string' ? step.content : (typeof step.error === 'string' ? step.error : '');
      const errText = normalizeNewlines(rawErr).trim();
      if (errText) current.errors.push(errText);
    }
  }

  return turns;
}

function resolveCleanAssistantText(turn) {
  let trailing = [];
  for (const r of turn.responses) {
    if (r.toolCalls.length > 0) {
      trailing = [];
    } else if (r.isFinal && r.content) {
      trailing.push(r.content);
    }
  }
  if (trailing.length > 0) return trailing.join('\n\n');
  const finalTexts = turn.responses.filter(r => r.isFinal && r.content).map(r => r.content);
  if (finalTexts.length > 0) return finalTexts.join('\n\n');
  const fallbackTexts = turn.responses.filter(r => r.content).map(r => r.content);
  if (fallbackTexts.length > 0) return fallbackTexts.join('\n\n');
  return '';
}

function formatBlockquote(text) {
  return normalizeNewlines(text)
    .split('\n')
    .map(line => (line.length ? `> ${line}` : '>'))
    .join('\n');
}

function resolveFallbackTitle(turns, conversationId) {
  const firstPrompt = turns.find(t => t.userText)?.userText || '';
  const firstLine = firstPrompt.split('\n').map(s => s.trim()).find(Boolean) || '';
  if (!firstLine) return conversationId || 'Conversation';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

export function sanitizeMarkdownFilename(title, conversationId = '') {
  const shortId = String(conversationId || 'chat').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'chat';
  let base = String(title || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (base.length > 80) base = base.slice(0, 80).replace(/[.\s]+$/g, '');
  if (!base || WINDOWS_RESERVED_NAME_RE.test(base)) base = `conversation-${shortId}`;
  return `${base}.md`;
}

export function formatConversationMarkdown(turns, options = {}) {
  const mode = normalizeExportMode(options.mode);
  const conversationId = typeof options.conversationId === 'string' ? options.conversationId : '';
  const labels = markdownLabels(options.language);
  const rawTitle = typeof options.title === 'string' ? options.title.trim() : '';
  const title = rawTitle || resolveFallbackTitle(turns, conversationId);
  const exportedAt = typeof options.exportedAt === 'string' && options.exportedAt.trim()
    ? options.exportedAt.trim()
    : formatLocalTimestamp(options.now);

  const sections = [];
  const metaLines = [];
  if (conversationId) metaLines.push(`- ${labels.conversationId}: ${inlineCodeFence(conversationId)}`);
  metaLines.push(`- ${labels.exportedAt}: ${exportedAt}`);
  metaLines.push(`- ${labels.turns}: ${turns.length}`);
  sections.push(`# ${title}\n\n${metaLines.join('\n')}`);

  for (const turn of turns) {
    const turnBlocks = [];

    const userParts = [];
    if (turn.quotes.length > 0) {
      for (const q of turn.quotes) {
        userParts.push(formatBlockquote(q.text));
      }
    }
    if (turn.userText) userParts.push(turn.userText);
    if (turn.attachments.length > 0) {
      userParts.push(turn.attachments.map(name => `> [${labels.attachment}: ${name}]`).join('\n'));
    }
    if (userParts.length > 0) {
      turnBlocks.push(`## ${labels.user}\n\n${userParts.join('\n\n')}`);
    }

    const assistantParts = [];
    if (mode === 'full') {
      let pendingTools = [];
      const flushTools = () => {
        if (!pendingTools.length) return;
        const toolLines = pendingTools.map(tc =>
          tc.detail ? `- ${inlineCodeFence(tc.name)}: ${inlineCodeFence(tc.detail)}` : `- ${inlineCodeFence(tc.name)}`
        );
        assistantParts.push(`<details>\n<summary>${labels.tools} (${pendingTools.length})</summary>\n\n${escapeDetailsBody(toolLines.join('\n'))}\n\n</details>`);
        pendingTools = [];
      };
      for (const resp of turn.responses) {
        if (resp.thinking) {
          flushTools();
          assistantParts.push(`<details>\n<summary>${labels.thinking}</summary>\n\n${escapeDetailsBody(resp.thinking)}\n\n</details>`);
        }
        if (resp.toolCalls.length > 0) {
          if (resp.content) {
            flushTools();
            assistantParts.push(resp.content);
          }
          pendingTools.push(...resp.toolCalls);
        } else if (resp.content) {
          flushTools();
          assistantParts.push(resp.content);
        }
      }
      flushTools();
      if (turn.errors.length > 0) {
        assistantParts.push(turn.errors.map(err => `> **${labels.error}**: ${err.replace(/\n+/g, ' ')}`).join('\n\n'));
      }
    } else {
      const cleanText = resolveCleanAssistantText(turn);
      if (cleanText) {
        assistantParts.push(cleanText);
      } else if (turn.errors.length > 0) {
        assistantParts.push(turn.errors.map(err => `> **${labels.error}**: ${err.replace(/\n+/g, ' ')}`).join('\n\n'));
      }
    }

    if (assistantParts.length > 0) {
      turnBlocks.push(`## ${labels.assistant}\n\n${assistantParts.join('\n\n')}`);
    }

    if (turnBlocks.length > 0) {
      sections.push(turnBlocks.join('\n\n'));
    }
  }

  return {
    title,
    filename: sanitizeMarkdownFilename(title, conversationId),
    mode,
    turnCount: turns.length,
    markdown: `${sections.join('\n\n---\n\n')}\n`
  };
}

function isWithinDir(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return Boolean(rel) && !rel.startsWith('..') && !rel.includes(`${sep}..${sep}`) && rel !== '..' && !targetReal.endsWith(sep);
}

function transcriptCandidatePaths(conversationId, appDataDir) {
  const brainDir = join(appDataDir || getAppDataDir(), 'brain');
  const logsDir = join(brainDir, conversationId, '.system_generated', 'logs');
  return {
    brainDir,
    candidates: [
      { name: 'transcript_full.jsonl', path: join(logsDir, 'transcript_full.jsonl') },
      { name: 'transcript.jsonl', path: join(logsDir, 'transcript.jsonl') }
    ]
  };
}

function buildExportResult(conversationId, rawJsonl, sourceFile, options = {}) {
  const turns = parseTranscriptTurns(rawJsonl);
  if (turns.length === 0) {
    throw exportError('transcript-empty', '该会话暂无可导出的对话内容');
  }
  const formatted = formatConversationMarkdown(turns, { ...options, conversationId });
  return {
    conversationId,
    sourceFile,
    ...formatted,
    byteLength: Buffer.byteLength(formatted.markdown, 'utf8')
  };
}

export function exportConversationMarkdown(conversationId, options = {}) {
  if (!isValidConversationId(conversationId)) {
    throw exportError('invalid-conversation-id', '会话 ID 无效');
  }
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : MAX_EXPORT_TRANSCRIPT_BYTES;
  const { brainDir, candidates } = transcriptCandidatePaths(conversationId, options.appDataDir);
  let brainReal = '';
  try { brainReal = realpathSync(brainDir); } catch {
    throw exportError('transcript-not-found', '未找到该会话的本地记录文件');
  }
  let chosen = null;
  let sawOversized = false;
  for (const cand of candidates) {
    if (!existsSync(cand.path)) continue;
    let st;
    try { st = lstatSync(cand.path); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue;
    let fileReal;
    try { fileReal = realpathSync(cand.path); } catch { continue; }
    if (!isWithinDir(brainReal, fileReal)) continue;
    if (st.size > maxBytes) {
      sawOversized = true;
      continue;
    }
    chosen = { ...cand, realPath: fileReal };
    break;
  }
  if (!chosen) {
    throw sawOversized
      ? exportError('transcript-too-large', '会话记录体积过大，超出导出上限')
      : exportError('transcript-not-found', '未找到该会话的本地记录文件');
  }
  const rawJsonl = readFileSync(chosen.realPath, 'utf8');
  return buildExportResult(conversationId, rawJsonl, chosen.name, options);
}

export async function exportConversationMarkdownAsync(conversationId, options = {}) {
  if (!isValidConversationId(conversationId)) {
    throw exportError('invalid-conversation-id', '会话 ID 无效');
  }
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : MAX_EXPORT_TRANSCRIPT_BYTES;
  const { brainDir, candidates } = transcriptCandidatePaths(conversationId, options.appDataDir);
  let brainReal = '';
  try { brainReal = await realpath(brainDir); } catch {
    throw exportError('transcript-not-found', '未找到该会话的本地记录文件');
  }
  let chosen = null;
  let sawOversized = false;
  for (const cand of candidates) {
    let st;
    try { st = await lstat(cand.path); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue;
    let fileReal;
    try { fileReal = await realpath(cand.path); } catch { continue; }
    if (!isWithinDir(brainReal, fileReal)) continue;
    if (st.size > maxBytes) {
      sawOversized = true;
      continue;
    }
    chosen = { ...cand, realPath: fileReal };
    break;
  }
  if (!chosen) {
    throw sawOversized
      ? exportError('transcript-too-large', '会话记录体积过大，超出导出上限')
      : exportError('transcript-not-found', '未找到该会话的本地记录文件');
  }
  const rawJsonl = await readFile(chosen.realPath, 'utf8');
  return buildExportResult(conversationId, rawJsonl, chosen.name, options);
}
