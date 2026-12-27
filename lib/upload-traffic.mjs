import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve } from 'node:path';

const SAFE_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|heic|heif)$/i;
const KB = 1024;
const MB = 1024 * 1024;
const BASE64_FACTOR = 1.33;

export const BYTES_PER_TOKEN = 5.6;

const PDF_PAGE_IMAGE_BYTES = {
  low: 65 * KB,
  medium: 145 * KB,
  high: 300 * KB
};

const FALLBACK_IMAGE_BYTES = {
  low: 90 * KB,
  medium: 220 * KB,
  high: 450 * KB
};

export const UPLOAD_THRESHOLDS = Object.freeze({
  perStepMB: Object.freeze({ warn: 3.0, danger: 8.0 }),
  turnLoopMB: Object.freeze({ warn: 20.0, danger: 60.0 }),
  mediaMB: Object.freeze({ warn: 2.0, danger: 5.5 })
});

const round1 = n => Math.round((Number(n) || 0) * 10) / 10;
const clampPct = (val, max) => (!Number.isFinite(val) || val <= 0 || max <= 0)
  ? 0
  : Math.min(100, Math.round((val / max) * 100));

function judgeMetric(val, warn, danger) {
  return {
    level: val >= danger ? 'danger' : (val >= warn ? 'warn' : 'ok'),
    pct: clampPct(val, danger)
  };
}

function normalizePathKey(p) {
  const full = normalize(resolve(p));
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function fileUriToPath(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri) return '';
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'file:') return '';
    let p = decodeURIComponent(u.pathname || '');
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return process.platform === 'win32' ? p.replace(/\//g, '\\') : p;
  } catch {
    return '';
  }
}

function resolveSafeConvMedia(rawUri, convPrefixNorm) {
  if (!convPrefixNorm) return null;
  const candidate = fileUriToPath(rawUri);
  if (!candidate || !isAbsolute(candidate)) return null;
  const norm = normalize(resolve(candidate));
  const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
  if (!key.startsWith(convPrefixNorm)) return null;
  try {
    const st = lstatSync(norm);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return { key, size: st.size };
  } catch {
    return null;
  }
}

function parsePdfStepContent(content) {
  const txt = typeof content === 'string' ? content : '';
  const hasPageImage = /ContentLayers=\[[^\]]*page_image/i.test(txt);
  const hasPageTextOnly = !hasPageImage && /ContentLayers=\[\s*page_text\s*\]/i.test(txt);
  const rm = txt.match(/MediaResolution=(low|medium|high)/i);
  const resolution = rm ? rm[1].toLowerCase() : 'medium';
  let pages = 5;
  const range = txt.match(/StartPage=(\d+)\s*,\s*EndPage=(\d+)/i);
  if (range) {
    const s = Number.parseInt(range[1], 10) || 1;
    const e = Number.parseInt(range[2], 10) || s;
    pages = Math.max(1, Math.min(100, e - s + 1));
  } else if (/Showing page (\d+)\b/i.test(txt)) {
    pages = 1;
  }
  return { hasPageTextOnly, resolution, pages };
}

function scanUnreferencedImages(dirPath, activeSinceMs, referencedKeys, deadlineMs) {
  let diskCount = 0, activeCount = 0, activeBytes = 0;
  if (!dirPath || !existsSync(dirPath)) return { diskCount, activeCount, activeBytes };
  const stack = [dirPath];
  while (stack.length > 0 && Date.now() <= deadlineMs) {
    const cur = stack.pop();
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && IMAGE_EXT_RE.test(ent.name)) {
        try {
          const st = lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile()) {
            diskCount += 1;
            const key = normalizePathKey(full);
            if (!referencedKeys.has(key) && (!activeSinceMs || st.mtimeMs >= activeSinceMs)) {
              activeCount += 1;
              activeBytes += st.size;
            }
          }
        } catch {}
      }
    }
  }
  return { diskCount, activeCount, activeBytes };
}

export function summarizeUploadTraffic(conversationId, { dir = '', steps = [], contextTokens = 0, compactedPending = false, compactions = 0 } = {}) {
  if (typeof conversationId !== 'string' || !SAFE_CONV_ID_RE.test(conversationId)) return null;
  const convDir = dir ? join(dir, 'brain', conversationId) : '';
  const sep = process.platform === 'win32' ? '\\' : '/';
  const baseKey = convDir ? normalizePathKey(convDir) : '';
  const convPrefixNorm = baseKey ? ((baseKey.endsWith('\\') || baseKey.endsWith('/')) ? baseKey : (baseKey + sep)) : '';
  const referencedKeys = new Set();

  let userTurns = 0, modelCalls = 0, prevTotalTok = 0, lastTotalTok = 0;
  let sumUploadBytes = 0, compactCount = 0, compactAtMs = 0, compactedMediaCount = 0;
  let activeImageCount = 0, activeImageRawBytes = 0;
  let activePdfImageReads = 0, activePdfImagePages = 0, activePdfImageRawBytes = 0;
  let activePdfTextReads = 0, activePdfTextPages = 0;
  let curTurnCalls = 0, curTurnUploadBytes = 0, prevTurnCalls = 0, prevTurnUploadBytes = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'USER_INPUT') {
      userTurns += 1;
      if (curTurnCalls > 0) {
        prevTurnCalls = curTurnCalls;
        prevTurnUploadBytes = curTurnUploadBytes;
        curTurnCalls = 0;
        curTurnUploadBytes = 0;
      }
    }
    if (Array.isArray(step.media) && step.media.length > 0) {
      const contentStr = typeof step.content === 'string' ? step.content : '';
      for (const item of step.media) {
        const uri = typeof item?.uri === 'string' ? item.uri : '';
        const mime = typeof item?.mime_type === 'string' ? item.mime_type.toLowerCase() : '';
        const safe = resolveSafeConvMedia(uri, convPrefixNorm);
        if (safe) referencedKeys.add(safe.key);
        if (mime === 'application/pdf' || /\.pdf$/i.test(uri)) {
          const pdf = parsePdfStepContent(contentStr);
          if (pdf.hasPageTextOnly) {
            activePdfTextReads += 1;
            activePdfTextPages += pdf.pages;
          } else {
            const perPage = PDF_PAGE_IMAGE_BYTES[pdf.resolution] || PDF_PAGE_IMAGE_BYTES.medium;
            activePdfImageReads += 1;
            activePdfImagePages += pdf.pages;
            activePdfImageRawBytes += pdf.pages * perPage;
          }
        } else if (mime.startsWith('image/') || IMAGE_EXT_RE.test(uri)) {
          const rm = contentStr.match(/MediaResolution=(low|medium|high)/i);
          const resKey = rm ? rm[1].toLowerCase() : 'medium';
          const bytes = safe ? safe.size : (FALLBACK_IMAGE_BYTES[resKey] || FALLBACK_IMAGE_BYTES.medium);
          activeImageCount += 1;
          activeImageRawBytes += bytes;
        }
      }
    }
    if (step.type === 'PLANNER_RESPONSE') {
      modelCalls += 1;
      const it = Number.isFinite(Number(step.input_tokens)) && Number(step.input_tokens) > 0 ? Number(step.input_tokens) : 0;
      const cr = Number.isFinite(Number(step.cache_read_tokens)) && Number(step.cache_read_tokens) > 0 ? Number(step.cache_read_tokens) : 0;
      const tot = it + cr;
      if (tot > 0) {
        const compacted = (prevTotalTok >= 50000 && tot < prevTotalTok * 0.6 && (prevTotalTok - tot) >= 30000)
          || (prevTotalTok >= 25000 && cr === 0 && tot < prevTotalTok * 0.65 && (prevTotalTok - tot) >= 15000);
        if (compacted) {
          compactCount += 1;
          compactedMediaCount += (activeImageCount + activePdfImageReads);
          activeImageCount = 0;
          activeImageRawBytes = 0;
          activePdfImageReads = 0;
          activePdfImagePages = 0;
          activePdfImageRawBytes = 0;
          activePdfTextReads = 0;
          activePdfTextPages = 0;
          const parsedAt = step.created_at ? Date.parse(step.created_at) : NaN;
          if (Number.isFinite(parsedAt)) compactAtMs = parsedAt;
        }
        prevTotalTok = tot;
        lastTotalTok = tot;
        const stepUp = (tot * BYTES_PER_TOKEN) + ((activeImageRawBytes + activePdfImageRawBytes) * BASE64_FACTOR);
        sumUploadBytes += stepUp;
        curTurnCalls += 1;
        curTurnUploadBytes += stepUp;
      }
    }
  }

  let diskUnrefImages = 0, extraImages = 0, extraImageBytes = 0;
  if (compactedPending) {
    compactedMediaCount += (activeImageCount + activePdfImageReads);
    activeImageCount = 0;
    activeImageRawBytes = 0;
    activePdfImageReads = 0;
    activePdfImagePages = 0;
    activePdfImageRawBytes = 0;
    activePdfTextReads = 0;
    activePdfTextPages = 0;
  } else if (convDir) {
    const deadline = Date.now() + 150;
    for (const sub of ['.tempmediaStorage', '.user_uploaded']) {
      const r = scanUnreferencedImages(join(convDir, sub), compactAtMs, referencedKeys, deadline);
      diskUnrefImages += r.diskCount;
      extraImages += r.activeCount;
      extraImageBytes += r.activeBytes;
    }
  }

  const finalImageCount = activeImageCount + extraImages;
  const finalImageRawBytes = activeImageRawBytes + extraImageBytes;
  const finalCompactedMedia = compactedMediaCount + (compactedPending ? 0 : Math.max(0, diskUnrefImages - extraImages));
  const finalCompactions = Math.max(compactCount, Number.isInteger(compactions) && compactions > 0 ? compactions : 0);

  const effectiveTokens = (compactedPending && contextTokens > 0)
    ? contextTokens
    : (lastTotalTok > 0 ? lastTotalTok : Math.max(0, Number(contextTokens) || 0));
  const textPerStepBytes = effectiveTokens * BYTES_PER_TOKEN;
  const imagePerStepBytes = finalImageRawBytes * BASE64_FACTOR;
  const pdfImagePerStepBytes = activePdfImageRawBytes * BASE64_FACTOR;
  const perStepBytes = textPerStepBytes + imagePerStepBytes + pdfImagePerStepBytes;

  const textPerStepMB = round1(textPerStepBytes / MB);
  const imagePerStepMB = round1(imagePerStepBytes / MB);
  const pdfImagePerStepMB = round1(pdfImagePerStepBytes / MB);
  const mediaPerStepMB = round1((imagePerStepBytes + pdfImagePerStepBytes) / MB);
  const perStepMB = round1(perStepBytes / MB);

  const lastTurnCalls = curTurnCalls > 0 ? curTurnCalls : prevTurnCalls;
  const rawTurnBytes = curTurnCalls > 0 ? curTurnUploadBytes : prevTurnUploadBytes;
  const extraTurnBytes = (activeImageRawBytes === 0 && extraImageBytes > 0)
    ? (extraImageBytes * BASE64_FACTOR * Math.max(1, lastTurnCalls))
    : 0;
  const lastTurnMB = round1(((rawTurnBytes + extraTurnBytes) / MB) || (lastTurnCalls > 0 ? perStepMB * lastTurnCalls : 0));
  const estTotalUpMB = round1(sumUploadBytes > 0 ? ((sumUploadBytes + extraTurnBytes) / MB) : (perStepMB * Math.max(1, modelCalls)));
  const callsPerTurn = userTurns > 0 ? round1(modelCalls / userTurns) : (lastTurnCalls || 0);
  const estNextTurnMB = round1(perStepMB * Math.max(1, callsPerTurn || 1));

  const perStepJudge = judgeMetric(perStepMB, UPLOAD_THRESHOLDS.perStepMB.warn, UPLOAD_THRESHOLDS.perStepMB.danger);
  const turnLoopJudge = judgeMetric(lastTurnMB, UPLOAD_THRESHOLDS.turnLoopMB.warn, UPLOAD_THRESHOLDS.turnLoopMB.danger);

  let level = perStepJudge.level;
  if (level === 'ok' && !compactedPending && perStepMB >= 1.5 && turnLoopJudge.level !== 'ok' && lastTurnCalls >= 5) {
    level = 'warn';
  }

  const imageSharePct = perStepMB > 0 ? Math.round((imagePerStepMB / perStepMB) * 100) : 0;
  const pdfImageSharePct = perStepMB > 0 ? Math.round((pdfImagePerStepMB / perStepMB) * 100) : 0;
  const textSharePct = perStepMB > 0 ? Math.max(0, 100 - imageSharePct - pdfImageSharePct) : 100;

  let reasonKind = 'light';
  if (level === 'ok') {
    reasonKind = (activePdfTextReads > 0 && mediaPerStepMB === 0) ? 'pdf_text' : (lastTurnCalls > 0 ? 'loop_ok' : 'light');
  } else if (imagePerStepMB >= 1.2 && imageSharePct >= 40) {
    reasonKind = 'image';
  } else if (pdfImagePerStepMB >= 1.2 && pdfImageSharePct >= 35) {
    reasonKind = 'pdf_image';
  } else if (perStepJudge.level !== 'ok') {
    reasonKind = 'context';
  } else {
    reasonKind = 'loop_heavy';
  }

  return {
    level,
    percent: perStepJudge.pct,
    reasonKind,
    perStepMB,
    textPerStepMB,
    imagePerStepMB,
    pdfImagePerStepMB,
    mediaPerStepMB,
    textSharePct,
    imageSharePct,
    pdfImageSharePct,
    perStepLevel: perStepJudge.level,
    perStepPct: perStepJudge.pct,
    lastTurnCalls,
    lastTurnMB,
    turnLoopLevel: turnLoopJudge.level,
    turnLoopPct: turnLoopJudge.pct,
    callsPerTurn,
    estNextTurnMB,
    estTotalUpMB,
    activeImageCount: finalImageCount,
    activeImageMB: round1(finalImageRawBytes / MB),
    activePdfImageReads,
    activePdfImagePages,
    activePdfImageMB: round1(activePdfImageRawBytes / MB),
    activePdfTextReads,
    activePdfTextPages,
    compactedMediaCount: finalCompactedMedia,
    compactCount: finalCompactions,
    effectiveTokens
  };
}
