// Shared MCP Apps (SEP-1865) UI Kit for Antigravity Powertools.
// Reusable across all MCP App cards:
// - Server-side: `resolveMcpCardEnv`, `normalizeCardLocale`, `normalizeUiTypography`, `buildInlineReceiptSpec`
// - HTML/Client-side: `createMcpAppHtml` (injects adaptive host-matched typography CSS, SEP-1865 AppBridge,
//   whitelisted SVG icons, and `window.__ptMcpKit.renderInlineReceipt` for native-styled single-line step rows).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeRecords } from './runtime-control.mjs';
import { DEFAULT_LANGUAGE } from './settings.mjs';

export const MCP_APP_KIT_SCHEMA_VERSION = 1;

const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|color)\([0-9a-zA-Z.,%\s/-]{1,80}\))$/;
const UNSAFE_CSS_RE = /[;{}<>\\]/g;
const CJK_FALLBACK_FONTS = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC"';
const HAS_CJK_FONT_RE = /pingfang|hiragino|yahei|noto\s+sans\s+cjk|source\s+han|heiti|songti/i;
const VALID_TONES = new Set(['muted', 'accent', 'ok', 'warn', 'err']);

function ensureCjkFallback(stack) {
  if (!stack) return '';
  if (HAS_CJK_FONT_RE.test(stack)) return stack;
  if (/\bsans-serif\b/i.test(stack)) {
    return stack.replace(/,?\s*sans-serif\b/i, `, ${CJK_FALLBACK_FONTS}, sans-serif`);
  }
  return `${stack}, ${CJK_FALLBACK_FONTS}, sans-serif`;
}

export function normalizeCardLocale(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (s === 'zh-tw' || s === 'zh-hk' || s === 'zh-mo' || s.startsWith('zh-hant')) return 'zh-TW';
  if (s.startsWith('zh')) return 'zh-CN';
  return 'en';
}

function clampNum(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(max, Math.max(min, n)) * 10) / 10;
}

function sanitizeFontStack(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(UNSAFE_CSS_RE, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function sanitizeCssColor(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  return SAFE_COLOR_RE.test(clean) ? clean : '';
}

export function normalizeUiTypography(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  const baseFontSize = clampNum(raw.baseFontSize, 11, 22);
  const stepFontSize = clampNum(raw.stepFontSize, 11, 20);
  const stepLineHeight = clampNum(raw.stepLineHeight, 14, 34);
  const stepFontWeight = clampNum(raw.stepFontWeight, 300, 700);
  const customFontWeight = clampNum(raw.customFontWeight, 300, 700);
  const stepColor = sanitizeCssColor(raw.stepColor);
  const fontFamily = ensureCjkFallback(sanitizeFontStack(raw.fontFamily));
  const monoFontFamily = sanitizeFontStack(raw.monoFontFamily);

  if (baseFontSize) out.baseFontSize = baseFontSize;
  if (stepFontSize) out.stepFontSize = stepFontSize;
  if (stepLineHeight) out.stepLineHeight = stepLineHeight;
  if (stepFontWeight) out.stepFontWeight = Math.round(stepFontWeight);
  if (customFontWeight) out.customFontWeight = Math.round(customFontWeight);
  if (stepColor) out.stepColor = stepColor;
  if (fontFamily) out.fontFamily = fontFamily;
  if (monoFontFamily) out.monoFontFamily = monoFontFamily;
  if (typeof raw.compact === 'boolean') out.compact = raw.compact;
  return out;
}

const envCache = new Map();

export function clearMcpCardEnvCache() {
  envCache.clear();
}

export async function resolveMcpCardEnv({
  dataDir = '',
  runtimeDir = '',
  fetchFn = typeof fetch === 'function' ? fetch : null,
  ttlMs = 3000,
  timeoutMs = 250
} = {}) {
  const cacheKey = `${dataDir || ''}::${runtimeDir || ''}`;
  const nowMs = Date.now();
  const cached = envCache.get(cacheKey);
  if (cached && nowMs - cached.at < ttlMs) {
    return cached.value;
  }

  let locale = normalizeCardLocale(DEFAULT_LANGUAGE);
  let settingsCustomFont = '';
  let settingsCustomWeight = 0;
  let settingsCompact;

  if (dataDir) {
    try {
      const parsed = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
      if (typeof parsed?.language === 'string' && parsed.language.trim()) {
        locale = normalizeCardLocale(parsed.language);
      }
      if (typeof parsed?.customFont === 'string' && parsed.customFont.trim()) {
        settingsCustomFont = sanitizeFontStack(parsed.customFont);
      }
      if (Number(parsed?.customFontWeight) > 0) {
        settingsCustomWeight = Number(parsed.customFontWeight);
      }
      if (typeof parsed?.compact === 'boolean') {
        settingsCompact = parsed.compact;
      }
    } catch {}
  }

  let liveTypography = null;
  const effRuntimeDir = runtimeDir || (dataDir ? join(dataDir, 'runtime') : '');
  if (effRuntimeDir && typeof fetchFn === 'function') {
    try {
      const records = runtimeRecords(effRuntimeDir);
      for (const rec of records) {
        if (!rec?.port || !rec?.token) continue;
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
        try {
          const res = await fetchFn(`http://127.0.0.1:${rec.port}/ui-typography`, {
            method: 'GET',
            headers: { authorization: `Bearer ${rec.token}` },
            ...(ac ? { signal: ac.signal } : {})
          });
          if (res?.ok) {
            const body = await res.json().catch(() => null);
            if (body?.ok && body.typography && typeof body.typography === 'object') {
              liveTypography = body.typography;
              break;
            }
          }
        } catch {} finally {
          if (timer) clearTimeout(timer);
        }
      }
    } catch {}
  }

  const mergedRaw = {
    ...(typeof settingsCompact === 'boolean' ? { compact: settingsCompact } : {}),
    ...(settingsCustomFont ? { fontFamily: `${settingsCustomFont}, system-ui, sans-serif` } : {}),
    ...(settingsCustomWeight ? { customFontWeight: settingsCustomWeight } : {}),
    ...(liveTypography && typeof liveTypography === 'object' ? liveTypography : {})
  };

  const value = {
    locale,
    ui: normalizeUiTypography(mergedRaw)
  };
  envCache.set(cacheKey, { at: nowMs, value });
  return value;
}

const VALID_RECEIPT_ICONS = new Set(['check', 'clock', 'branch', 'spark', 'tool', 'file', 'info', 'warn', 'error']);
const SAFE_SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;
const SAFE_SVG_VIEWBOX_RE = /^\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/;

function sanitizeReceiptSvg(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawPaths = Array.isArray(raw.paths) ? raw.paths : (typeof raw.path === 'string' ? [raw.path] : []);
  const paths = [];
  for (const p of rawPaths) {
    if (paths.length >= 6) break;
    if (typeof p !== 'string') continue;
    const clean = p.trim();
    if (!clean || clean.length > 512 || !SAFE_SVG_PATH_RE.test(clean)) continue;
    paths.push(clean);
  }
  if (!paths.length) return null;
  const rawVb = typeof raw.viewBox === 'string' ? raw.viewBox.trim() : '';
  const viewBox = SAFE_SVG_VIEWBOX_RE.test(rawVb) ? rawVb : '0 0 16 16';
  return { viewBox, paths };
}

function sanitizeReceiptEmoji(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!clean) return '';
  return [...clean].slice(0, 8).join('');
}

export function buildInlineReceiptSpec({
  titles = [],
  title = '',
  label = '',
  status = 'completed',
  sessionId = '',
  durationMs = 0,
  locale = 'zh-CN',
  indent,
  emoji = '',
  icon = '',
  iconTone = '',
  iconColor = '',
  svg = null,
  tone = '',
  color = '',
  ui = null,
  schemaVersion = MCP_APP_KIT_SCHEMA_VERSION
} = {}) {
  const lang = normalizeCardLocale(locale);
  const fallback = lang === 'en' ? 'Subagent' : (lang === 'zh-TW' ? '子智能體' : '子智能体');
  const cleanTitles = (Array.isArray(titles) ? titles : [])
    .map(t => String(t || '').trim())
    .filter(Boolean);
  if (!cleanTitles.length) {
    cleanTitles.push(String(title || sessionId || fallback).trim() || fallback);
  }
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 240) : '';
  const cleanUi = normalizeUiTypography(ui);
  const cleanTone = VALID_TONES.has(tone) ? tone : '';
  const cleanColor = sanitizeCssColor(color);
  const cleanIndent = indent === undefined || indent === null || indent === ''
    ? null
    : ((Number.isFinite(Number(indent)) && Number(indent) >= 0) ? Math.min(48, Math.round(Number(indent))) : null);
  const cleanEmoji = sanitizeReceiptEmoji(emoji);
  const cleanIcon = icon === 'none' ? 'none' : (VALID_RECEIPT_ICONS.has(icon) ? icon : '');
  const cleanIconTone = VALID_TONES.has(iconTone) ? iconTone : '';
  const cleanIconColor = sanitizeCssColor(iconColor);
  const cleanSvg = sanitizeReceiptSvg(svg);
  return {
    schemaVersion,
    locale: lang,
    ...(Object.keys(cleanUi).length ? { ui: cleanUi } : {}),
    ...(cleanTone ? { tone: cleanTone } : {}),
    ...(cleanColor ? { color: cleanColor } : {}),
    ...(cleanIndent !== null ? { indent: cleanIndent } : {}),
    ...(cleanEmoji ? { emoji: cleanEmoji } : {}),
    ...(cleanIcon ? { icon: cleanIcon } : {}),
    ...(cleanIconTone ? { iconTone: cleanIconTone } : {}),
    ...(cleanIconColor ? { iconColor: cleanIconColor } : {}),
    ...(cleanSvg ? { svg: cleanSvg } : {}),
    view: 'receipt',
    sessionId: String(sessionId || ''),
    title: cleanTitles[0],
    titles: cleanTitles,
    ...(cleanLabel ? { label: cleanLabel } : {}),
    status: String(status || 'completed'),
    durationMs: Number(durationMs) || 0
  };
}

export const MCP_APP_BASE_CSS = `
  :root {
    color-scheme: light dark;
    --bg: var(--color-background-primary, #ffffff);
    --bg-sub: var(--color-background-secondary, #f6f7f9);
    --bg-hover: var(--color-background-tertiary, rgba(127, 127, 127, 0.1));
    --fg: var(--color-text-primary, #111827);
    --fg-muted: var(--color-text-secondary, #6b7280);
    --fg-dim: var(--color-text-tertiary, #9ca3af);
    --bdr: var(--color-border-primary, rgba(17, 24, 39, 0.12));
    --accent: var(--color-text-info, #2563eb);
    --accent-bg: var(--color-background-info, rgba(37, 99, 235, 0.1));
    --ok: var(--color-text-success, #16a34a);
    --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.1));
    --warn: var(--color-text-warning, #b45309);
    --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.12));
    --err: var(--color-text-danger, #dc2626);
    --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.1));
    --ring: var(--color-ring-primary, #2563eb);
    --font: var(--pt-font, var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", system-ui, sans-serif));
    --mono: var(--pt-mono, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace));
    --pt-fs-base: var(--font-text-sm-size, 14px);
    --pt-fs-sm: calc(var(--pt-fs-base) - 1px);
    --pt-fs-xs: calc(var(--pt-fs-base) - 2px);
    --pt-fs-step: var(--pt-fs-base);
    --pt-lh-step: 1.45;
    --pt-fg-step: var(--fg-muted);
    --pt-fw-step: 400;
    --pt-pad-y: 9px;
    --pt-pad-x: 12px;
  }
  :root[data-compact="true"] {
    --pt-pad-y: 8px;
    --pt-pad-x: 11px;
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #14161a);
    --bg-sub: var(--color-background-secondary, #1c1f26);
    --bg-hover: var(--color-background-tertiary, rgba(255, 255, 255, 0.07));
    --fg: var(--color-text-primary, #f3f4f6);
    --fg-muted: var(--color-text-secondary, #9ca3af);
    --fg-dim: var(--color-text-tertiary, #6b7280);
    --bdr: var(--color-border-primary, rgba(255, 255, 255, 0.12));
    --accent: var(--color-text-info, #60a5fa);
    --accent-bg: var(--color-background-info, rgba(96, 165, 250, 0.14));
    --ok: var(--color-text-success, #4ade80);
    --ok-bg: var(--color-background-success, rgba(74, 222, 128, 0.12));
    --warn: var(--color-text-warning, #fbbf24);
    --warn-bg: var(--color-background-warning, rgba(251, 191, 36, 0.14));
    --err: var(--color-text-danger, #f87171);
    --err-bg: var(--color-background-danger, rgba(248, 113, 113, 0.14));
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; background: transparent; color: var(--fg);
    font-family: var(--font); font-size: var(--pt-fs-base); line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .shell { background: var(--bg); border: 1px solid var(--bdr); border-radius: 10px; overflow: hidden; }
  .shell.bare { background: transparent; border: 0; border-radius: 0; overflow: visible; }
  .receipt-row {
    display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
    padding: 2px 8px 2px var(--pt-receipt-indent, 8px); border: 0; background: transparent;
    font-family: var(--font); font-size: var(--pt-fs-step);
    font-weight: var(--pt-fw-step); line-height: var(--pt-lh-step);
    color: var(--pt-fg-step); cursor: pointer; text-align: left;
  }
  .receipt-row[data-tone="accent"] { color: var(--accent); }
  .receipt-row[data-tone="ok"] { color: var(--ok); }
  .receipt-row[data-tone="warn"] { color: var(--warn); }
  .receipt-row[data-tone="err"] { color: var(--err); }
  .receipt-row:hover:not(:disabled) { color: var(--fg); }
  .receipt-row:disabled { cursor: default; }
  .receipt-ico { width: 13px; height: 13px; flex: none; display: inline-block; color: currentColor; }
  .receipt-ico[data-tone="accent"] { color: var(--accent); }
  .receipt-ico[data-tone="ok"] { color: var(--ok); }
  .receipt-ico[data-tone="warn"] { color: var(--warn); }
  .receipt-ico[data-tone="err"] { color: var(--err); }
  .receipt-emoji { flex: none; line-height: 1; font-size: var(--pt-fs-step); }
  .receipt-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .receipt-chev { flex: none; font-size: var(--pt-fs-step); opacity: 0.75; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: var(--pt-pad-y) var(--pt-pad-x); }
  .head-left { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; flex: 1; }
  .title-btn {
    padding: 0; border: 0; background: transparent; color: var(--fg);
    font-family: var(--font); font-size: var(--pt-fs-base); font-weight: 500; line-height: 1.3;
    letter-spacing: -0.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    cursor: pointer; text-align: left;
  }
  .title-btn:hover { color: var(--accent); }
  .title-static {
    font-family: var(--font); font-size: var(--pt-fs-base); font-weight: 500; line-height: 1.3;
    letter-spacing: -0.01em; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .model {
    font-family: var(--mono); font-size: var(--pt-fs-xs); line-height: 1.25; color: var(--fg-muted);
    background: var(--bg-sub); border: 1px solid var(--bdr);
    border-radius: 5px; padding: 2px 6px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px;
  }
  .meta-pill {
    display: inline-flex; align-items: center; gap: 4px;
    font-family: var(--font); font-size: var(--pt-fs-xs); line-height: 1.2; color: var(--fg-muted);
    background: var(--bg-sub); border: 1px solid var(--bdr);
    border-radius: 5px; padding: 2px 6px; white-space: nowrap;
  }
  .ico { width: 12px; height: 12px; flex: none; display: inline-block; vertical-align: -1px; color: var(--fg-dim); }
  .head-right { display: flex; align-items: center; gap: 6px; flex: none; }
  .elapsed { font-family: var(--font); font-size: var(--pt-fs-sm); line-height: 1.2; font-variant-numeric: tabular-nums; color: var(--fg-muted); white-space: nowrap; }
  .badge {
    display: inline-flex; align-items: center; gap: 5px;
    font-family: var(--font); font-size: var(--pt-fs-xs); font-weight: 500; line-height: 1.2;
    padding: 2px 8px; border-radius: 999px;
    background: var(--bg-sub); color: var(--fg-muted); white-space: nowrap;
  }
  .badge.running, .badge.starting { background: var(--accent-bg); color: var(--accent); }
  .badge.completed, .badge.ready { background: var(--ok-bg); color: var(--ok); }
  .badge.needs_input, .badge.stale { background: var(--warn-bg); color: var(--warn); }
  .badge.failed, .badge.timeout, .badge.aborted, .badge.error { background: var(--err-bg); color: var(--err); }
  .dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: currentColor; }
  .dot.pulse { animation: ptPulse 1.4s ease-in-out infinite; }
  @keyframes ptPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  @media (prefers-reduced-motion: reduce) { .dot.pulse { animation: none; } }
  button.inline-stop {
    font-family: var(--font); font-size: var(--pt-fs-xs); font-weight: 500; line-height: 1.2;
    padding: 3px 8px; border-radius: 6px;
    border: 1px solid var(--err-bg); background: transparent; color: var(--err);
    cursor: pointer; white-space: nowrap;
  }
  button.inline-stop:hover:not(:disabled) { background: var(--err-bg); }
  button.inline-stop:disabled { opacity: 0.5; cursor: default; }
  button.inline-resume {
    font-family: var(--font); font-size: var(--pt-fs-xs); font-weight: 500; line-height: 1.2;
    padding: 3px 8px; border-radius: 6px;
    border: 1px solid var(--accent-bg); background: transparent; color: var(--accent);
    cursor: pointer; white-space: nowrap;
  }
  button.inline-resume:hover:not(:disabled) { background: var(--accent-bg); }
  button.inline-resume:disabled { opacity: 0.5; cursor: default; }
  .metric-grid, .kv-bar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px;
    padding: 7px var(--pt-pad-x); border-top: 1px solid var(--bdr); background: var(--bg-sub);
    font-size: var(--pt-fs-sm); color: var(--fg-muted);
  }
  .metric-item, .kv-item { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
  .metric-val, .kv-val { font-family: var(--font); font-size: var(--pt-fs-sm); font-weight: 500; line-height: 1.2; font-variant-numeric: tabular-nums; color: var(--fg); }
  .metric-sub { font-family: var(--font); font-size: var(--pt-fs-xs); line-height: 1.2; font-variant-numeric: tabular-nums; color: var(--fg-muted); }
  .kv-delta { font-family: var(--font); font-size: var(--pt-fs-xs); font-weight: 500; line-height: 1.2; font-variant-numeric: tabular-nums; color: var(--ok); }
  .diff-add { color: var(--ok); font-family: var(--font); font-size: var(--pt-fs-xs); font-weight: 500; font-variant-numeric: tabular-nums; }
  .diff-del { color: var(--err); font-family: var(--font); font-size: var(--pt-fs-xs); font-weight: 500; font-variant-numeric: tabular-nums; }
  .section { border-top: 1px solid var(--bdr); padding: 7px var(--pt-pad-x); }
  .tool-row { display: flex; align-items: center; gap: 8px; font-family: var(--mono); font-size: var(--pt-fs-sm); line-height: 1.35; color: var(--fg-muted); overflow: hidden; }
  .tool-tag { flex: none; font-size: var(--pt-fs-xs); padding: 1px 6px; border-radius: 4px; background: var(--bg-sub); border: 1px solid var(--bdr); color: var(--fg); }
  .tool-target { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .children-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    width: 100%; border: 0; background: transparent; color: var(--fg-muted);
    padding: 7px var(--pt-pad-x); border-top: 1px solid var(--bdr); cursor: pointer;
    font-family: var(--font); font-size: var(--pt-fs-sm); line-height: 1.2; text-align: left;
  }
  .children-head:hover { background: var(--bg-hover); }
  .children-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .child-label { font-size: var(--pt-fs-xs); color: var(--fg-muted); margin-right: 2px; }
  button.chip-btn {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 8px; border-radius: 6px;
    border: 1px solid var(--bdr); background: var(--bg-sub);
    font-family: var(--font); font-size: var(--pt-fs-sm); font-weight: 500; line-height: 1.25; color: var(--fg);
    cursor: pointer; max-width: 100%;
  }
  button.chip-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--bg-hover); }
  button.chip-btn:disabled { cursor: default; opacity: 0.85; }
  .chip-sub { font-family: var(--mono); font-size: var(--pt-fs-xs); line-height: 1.2; color: var(--fg-muted); max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip-arrow { font-size: var(--pt-fs-sm); color: var(--fg-dim); }
  .chip-note { font-size: var(--pt-fs-xs); color: var(--warn); }
  .callout { display: flex; flex-direction: column; gap: 6px; padding: 8px var(--pt-pad-x); border-top: 1px solid var(--bdr); font-size: var(--pt-fs-sm); }
  .callout.warn { background: var(--warn-bg); color: var(--warn); }
  .callout.err { background: var(--err-bg); color: var(--err); }
  .callout.note { background: var(--bg-sub); color: var(--fg-muted); }
  .callout-title { font-weight: 500; font-size: var(--pt-fs-sm); }
  .callout-body { color: var(--fg); white-space: pre-wrap; word-break: break-word; }
  .opt-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
  button.btn {
    font-family: var(--font); font-size: var(--pt-fs-sm); font-weight: 500; line-height: 1.2;
    padding: 4px 10px; border-radius: 6px;
    border: 1px solid var(--bdr); background: var(--bg); color: var(--fg); cursor: pointer;
  }
  button.btn:hover:not(:disabled) { background: var(--bg-hover); }
  button.btn:disabled { opacity: 0.5; cursor: default; }
  .rows { border-top: 1px solid var(--bdr); }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px var(--pt-pad-x); font-size: var(--pt-fs-sm); }
  .row + .row { border-top: 1px solid var(--bdr); }
  .row-btn { width: 100%; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; font: inherit; }
  .row-btn:hover { background: var(--bg-hover); }
  .row-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
  .row-name { font-weight: 500; font-size: var(--pt-fs-sm); color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-ver { font-size: var(--pt-fs-xs); font-variant-numeric: tabular-nums; color: var(--fg-dim); white-space: nowrap; }
  .row-sub { font-family: var(--mono); font-size: var(--pt-fs-xs); line-height: 1.3; color: var(--fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-right { display: flex; align-items: center; gap: 6px; flex: none; font-family: var(--font); font-size: var(--pt-fs-sm); line-height: 1.2; font-variant-numeric: tabular-nums; color: var(--fg-muted); }
  .chev { display: inline-flex; align-items: center; color: var(--fg-dim); transition: transform 0.14s ease; }
  .chev.open { transform: rotate(90deg); }
  @media (prefers-reduced-motion: reduce) { .chev { transition: none; } }
  .group-panel {
    background: var(--bg-sub); border-top: 1px solid var(--bdr);
    padding: 8px var(--pt-pad-x) 10px 26px; display: flex; flex-direction: column; gap: 10px;
    max-height: 160px; overflow-y: auto;
  }
  .group-block { display: flex; flex-direction: column; gap: 6px; }
  .group-block + .group-block { padding-top: 8px; border-top: 1px solid var(--bdr); }
  .group-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: var(--pt-fs-xs); color: var(--fg-muted); font-variant-numeric: tabular-nums; }
  .group-pill { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 4px; background: var(--bg); border: 1px solid var(--bdr); color: var(--fg-muted); font-size: var(--pt-fs-xs); }
  .model-grid { display: flex; flex-wrap: wrap; gap: 5px; }
  .model-tag { font-family: var(--mono); font-size: var(--pt-fs-xs); line-height: 1.3; color: var(--fg); background: var(--bg); border: 1px solid var(--bdr); border-radius: 4px; padding: 2px 6px; }
  button:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
  .loading { display: flex; align-items: center; gap: 8px; padding: var(--pt-pad-y) var(--pt-pad-x); color: var(--fg-muted); font-size: var(--pt-fs-sm); }
`;

export const MCP_APP_KIT_CLIENT_SCRIPT = `
(() => {
  const ICON_PATHS = {
    shield: ['M8 1.8 13 3.8v3.7c0 3.2-2.1 5.6-5 6.7-2.9-1.1-5-3.5-5-6.7V3.8L8 1.8Z'],
    spark: ['M8 2.2v2.1', 'M8 11.7v2.1', 'M2.2 8h2.1', 'M11.7 8h2.1', 'M4.2 4.2l1.4 1.4', 'M10.4 10.4l1.4 1.4', 'M11.8 4.2l-1.4 1.4', 'M5.6 10.4l-1.4 1.4'],
    tokens: ['M3 5.5 8 3l5 2.5L8 8 3 5.5Z', 'M3 8.5 8 11l5-2.5', 'M3 11.2 8 13.7l5-2.5'],
    gauge: ['M3 11.5a5.5 5.5 0 1 1 10 0', 'M8 8.5l2.6-2.4'],
    zap: ['M8.8 2 4 8.6h3.6L7.2 14 12 7.4H8.4L8.8 2Z'],
    steps: ['M3 4.5h10', 'M3 8h7', 'M3 11.5h4.5'],
    file: ['M4.5 2.2h4.7L12.5 5.5v8.3h-8V2.2Z', 'M9 2.2v3.5h3.5'],
    tool: ['M3 4.5 6.2 8 3 11.5', 'M8 11.5h5'],
    branch: ['M4.5 3.2a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8Z', 'M11.5 10a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8Z', 'M4.5 6v6.5', 'M4.5 8.2c0 1.8 2 2.4 5.6 2.4']
  };

  function normalizeLocale(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    if (s === 'zh-tw' || s === 'zh-hk' || s === 'zh-mo' || s.startsWith('zh-hant')) return 'zh-TW';
    if (s.startsWith('zh')) return 'zh-CN';
    return s ? 'en' : '';
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function makeIcon(kind) {
    const paths = ICON_PATHS[kind];
    if (!paths) return null;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.45');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function fmtDur(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1000) return n + 'ms';
    if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + 's';
    const m = Math.floor(n / 60000);
    const s = Math.round((n % 60000) / 1000);
    return m + 'm ' + s + 's';
  }

  function fmtCompactNum(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(Math.round(v));
  }

  function fmtCtx(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1000000) return (v >= 1048576 && v % 1048576 === 0 ? (v / 1048576) + 'M' : (v / 1000000).toFixed(v % 1000000 === 0 ? 0 : 1) + 'M');
    return Math.round(v / 1000) + 'k';
  }

  function applyUiTypography(ui) {
    if (!ui || typeof ui !== 'object') return;
    const rootStyle = document.documentElement.style;
    if (Number(ui.baseFontSize) >= 11 && Number(ui.baseFontSize) <= 22) {
      rootStyle.setProperty('--pt-fs-base', Number(ui.baseFontSize) + 'px');
    }
    if (Number(ui.stepFontSize) >= 11 && Number(ui.stepFontSize) <= 20) {
      rootStyle.setProperty('--pt-fs-step', Number(ui.stepFontSize) + 'px');
    } else if (Number(ui.baseFontSize) >= 11 && Number(ui.baseFontSize) <= 22) {
      rootStyle.setProperty('--pt-fs-step', Number(ui.baseFontSize) + 'px');
    }
    if (Number(ui.stepLineHeight) >= 14 && Number(ui.stepLineHeight) <= 34) {
      rootStyle.setProperty('--pt-lh-step', Number(ui.stepLineHeight) + 'px');
    }
    if (typeof ui.stepColor === 'string' && ui.stepColor.trim()) {
      rootStyle.setProperty('--pt-fg-step', ui.stepColor.trim());
    }
    if (Number(ui.customFontWeight) >= 300 && Number(ui.customFontWeight) <= 700) {
      rootStyle.setProperty('--pt-fw-step', String(Math.round(Number(ui.customFontWeight))));
    } else if (Number(ui.stepFontWeight) >= 300 && Number(ui.stepFontWeight) <= 700) {
      rootStyle.setProperty('--pt-fw-step', String(Math.round(Number(ui.stepFontWeight))));
    }
    if (typeof ui.fontFamily === 'string' && ui.fontFamily.trim()) {
      rootStyle.setProperty('--pt-font', ui.fontFamily.trim());
    }
    if (typeof ui.monoFontFamily === 'string' && ui.monoFontFamily.trim()) {
      rootStyle.setProperty('--pt-mono', ui.monoFontFamily.trim());
    }
    if (typeof ui.compact === 'boolean') {
      document.documentElement.setAttribute('data-compact', ui.compact ? 'true' : 'false');
    }
  }

  const RECEIPT_I18N = {
    'zh-CN': {
      fallback: '子智能体',
      listSep: '、',
      moreCount: (shown, total) => shown + ' 等 ' + total + ' 个',
      ok: names => '已从 ' + names + ' 获取结果',
      other: (names, st) => '已从 ' + names + ' 获取结果（' + st + '）',
      openTip: '在右侧抽屉打开此会话'
    },
    'zh-TW': {
      fallback: '子智能體',
      listSep: '、',
      moreCount: (shown, total) => shown + ' 等 ' + total + ' 個',
      ok: names => '已從 ' + names + ' 取得結果',
      other: (names, st) => '已從 ' + names + ' 取得結果（' + st + '）',
      openTip: '在右側抽屜開啟此會話'
    },
    en: {
      fallback: 'Subagent',
      listSep: ', ',
      moreCount: (shown, total) => shown + ' +' + (total - 3) + ' more',
      ok: (names, multi) => 'Retrieved ' + (multi ? 'results' : 'result') + ' from ' + names,
      other: (names, st, multi) => 'Retrieved ' + (multi ? 'results' : 'result') + ' from ' + names + ' (' + st + ')',
      openTip: 'Open session in drawer'
    }
  };

  const RECEIPT_ICON_PATHS = {
    check: ['M3 8.5l3 3 7-7'],
    clock: ['M8 3.5V8l3 1.8', 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z'],
    branch: ['M4.5 3v7', 'M4.5 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M11.5 13a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M4.5 10c0-2 7-1 7-3'],
    spark: ['M8 1.5l1.6 4.1 4.1 1.6-4.1 1.6L8 12.9 6.4 8.8 2.3 7.2l4.1-1.6z'],
    tool: ['M10.5 2.5a3.5 3.5 0 0 0-4.3 4.3L2.5 10.5 4.5 12.5l3.7-3.7a3.5 3.5 0 0 0 4.3-4.3l-2 2-1.5-1.5 1.5-2.5z'],
    file: ['M4 2h5l3.5 3.5V14H4V2z', 'M9 2v3.5h3.5'],
    info: ['M8 14A6 6 0 1 1 8 2a6 6 0 0 1 0 12z', 'M8 7.5v3.5', 'M8 5.2h.01'],
    warn: ['M8 2.2L14 13H2L8 2.2z', 'M8 6.5v3', 'M8 11.2h.01'],
    error: ['M8 14A6 6 0 1 1 8 2a6 6 0 0 1 0 12z', 'M5.5 5.5l5 5', 'M10.5 5.5l-5 5']
  };

  function makeReceiptSvg(viewBox, paths, iconTone, iconColor) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'receipt-ico');
    svg.setAttribute('viewBox', viewBox || '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (iconTone) svg.setAttribute('data-tone', iconTone);
    if (iconColor) svg.style.color = iconColor;
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function renderInlineReceipt(spec, opts) {
    const o = opts || {};
    const code = normalizeLocale(o.locale || (spec && spec.locale) || '') || 'zh-CN';
    const dict = RECEIPT_I18N[code] || RECEIPT_I18N.en;
    const rawTitles = Array.isArray(spec && spec.titles) && spec.titles.length
      ? spec.titles.filter(Boolean).map(String)
      : [String((spec && spec.title) || (spec && spec.sessionId) || dict.fallback)];
    const shown = rawTitles.slice(0, 3).join(dict.listSep);
    const names = rawTitles.length > 3 ? dict.moreCount(shown, rawTitles.length) : shown;
    const multi = rawTitles.length > 1;
    const st = String((spec && spec.status) || 'completed');
    const stLabel = typeof o.statusLabel === 'function' ? o.statusLabel(st) : st;
    const customLabel = typeof (spec && spec.label) === 'string' ? spec.label.trim() : '';
    const label = customLabel || ((st === 'completed' || !st) ? dict.ok(names, multi) : dict.other(names, stLabel, multi));

    const row = el('button', 'receipt-row');
    row.type = 'button';
    const tone = o.tone || (spec && spec.tone) || '';
    const color = o.color || (spec && spec.color) || '';
    const indentRaw = o.indent !== undefined ? o.indent : (spec && spec.indent);
    if (indentRaw !== undefined && indentRaw !== null && indentRaw !== '') {
      const indentNum = Number(indentRaw);
      if (Number.isFinite(indentNum) && indentNum >= 0) {
        row.style.setProperty('--pt-receipt-indent', Math.min(48, Math.round(indentNum)) + 'px');
      }
    }
    if (tone) row.setAttribute('data-tone', tone);
    if (color) row.style.color = color;
    row.title = o.tip || (typeof o.onOpen === 'function' ? dict.openTip : label);

    const emoji = o.emoji || (spec && spec.emoji) || '';
    const svgSpec = o.svg || (spec && spec.svg) || null;
    const explicitIcon = o.icon !== undefined ? o.icon : (spec && spec.icon);
    const defaultIcon = st === 'completed' ? 'check' : ((st === 'running' || st === 'starting') ? 'clock' : (st === 'stale' ? 'warn' : 'error'));
    const defaultIconTone = st === 'completed' ? 'ok' : ((st === 'running' || st === 'starting') ? 'accent' : (st === 'stale' ? 'warn' : 'err'));
    const iconName = explicitIcon === 'none' ? '' : (explicitIcon || defaultIcon);
    const iconTone = o.iconTone || (spec && spec.iconTone) || (!explicitIcon ? defaultIconTone : '');
    const iconColor = o.iconColor || (spec && spec.iconColor) || '';
    if (emoji) {
      const em = el('span', 'receipt-emoji', String(emoji));
      em.setAttribute('aria-hidden', 'true');
      row.append(em);
    } else if (svgSpec && Array.isArray(svgSpec.paths) && svgSpec.paths.length) {
      row.append(makeReceiptSvg(svgSpec.viewBox, svgSpec.paths, iconTone, iconColor));
    } else if (iconName && RECEIPT_ICON_PATHS[iconName]) {
      row.append(makeReceiptSvg('0 0 16 16', RECEIPT_ICON_PATHS[iconName], iconTone, iconColor));
    }

    row.append(el('span', 'receipt-text', label));
    if (typeof o.onOpen === 'function') {
      const chev = el('span', 'receipt-chev', '›');
      chev.setAttribute('aria-hidden', 'true');
      row.append(chev);
      row.onclick = () => { o.onOpen(spec); };
    } else {
      row.disabled = true;
    }
    return row;
  }

  function createBridge(cfg) {
    const c = cfg || {};
    let reqId = 0;
    let lastReportedH = 0;
    let hostCapabilities = {};
    let hostLocale = '';
    const pending = new Map();

    function rpc(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++reqId;
        pending.set(id, { resolve, reject });
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
      });
    }
    function rpcNotify(method, params) {
      window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
    }
    function rpcResult(id, result) {
      window.parent.postMessage({ jsonrpc: '2.0', id, result }, '*');
    }
    function reportSize() {
      const root = document.getElementById('root');
      const measured = root ? Math.ceil(root.getBoundingClientRect().height) : Math.ceil(document.documentElement.scrollHeight);
      const h = Math.min(800, Math.max(22, measured));
      const w = Math.ceil(document.documentElement.scrollWidth);
      if (Math.abs(h - lastReportedH) < 2) return;
      lastReportedH = h;
      rpcNotify('ui/notifications/size-changed', { width: w, height: h });
    }
    function applyHostContext(ctx) {
      if (!ctx || typeof ctx !== 'object') return;
      if (ctx.locale) {
        const nextLocale = normalizeLocale(ctx.locale);
        if (nextLocale) hostLocale = nextLocale;
      }
      if (ctx.theme === 'dark' || ctx.theme === 'light') {
        document.documentElement.setAttribute('data-theme', ctx.theme);
      }
      const vars = ctx.styles && ctx.styles.variables;
      if (vars && typeof vars === 'object') {
        for (const [k, v] of Object.entries(vars)) {
          if (k.startsWith('--') && typeof v === 'string') {
            document.documentElement.style.setProperty(k, v);
          }
        }
      }
      if (typeof c.onHostContext === 'function') c.onHostContext(ctx, hostLocale);
    }

    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(reportSize).observe(document.documentElement);
    }

    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.method === 'ping' && Object.hasOwn(msg, 'id')) {
        rpcResult(msg.id, {});
        return;
      }
      if (Object.hasOwn(msg, 'id') && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(msg.error); else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed') {
        applyHostContext(msg.params);
        return;
      }
      if (msg.method === 'ui/notifications/tool-input') {
        if (typeof c.onToolInput === 'function') c.onToolInput(msg.params && msg.params.arguments);
        return;
      }
      if (msg.method === 'ui/notifications/tool-result') {
        if (typeof c.onToolResult === 'function') c.onToolResult(msg.params);
        return;
      }
      if (msg.method === 'ui/notifications/tool-cancelled') {
        if (typeof c.onToolCancelled === 'function') c.onToolCancelled(msg.params);
      }
    });

    rpc('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: c.appName || 'agy-powertools-card', version: c.appVersion || '1.0.0' },
      appCapabilities: {}
    })
      .then(res => {
        if (res && res.hostCapabilities) hostCapabilities = res.hostCapabilities;
        if (res && res.hostContext) applyHostContext(res.hostContext);
        rpcNotify('ui/notifications/initialized', {});
        reportSize();
      })
      .catch(() => {});

    return {
      rpc,
      rpcNotify,
      reportSize,
      applyHostContext,
      applyUiTypography,
      getHostCapabilities: () => hostCapabilities,
      getHostLocale: () => hostLocale
    };
  }

  window.__ptMcpKit = {
    ICON_PATHS,
    RECEIPT_I18N,
    normalizeLocale,
    el,
    makeIcon,
    fmtDur,
    fmtCompactNum,
    fmtCtx,
    applyUiTypography,
    renderInlineReceipt,
    createBridge
  };
})();
`;

export function createMcpAppHtml({
  title = 'Powertools Card',
  extraCss = '',
  script = '',
  loadingHtml = '<div class="loading"><span class="dot pulse" style="color:var(--accent)"></span><span>…</span></div>'
} = {}) {
  const safeTitle = String(title || 'Powertools Card').replace(/[<>&]/g, '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>${MCP_APP_BASE_CSS}${extraCss || ''}</style>
</head>
<body>
<div id="root" class="shell">${loadingHtml}</div>
<script>${MCP_APP_KIT_CLIENT_SCRIPT}
${script || ''}</script>
</body>
</html>`;
}
