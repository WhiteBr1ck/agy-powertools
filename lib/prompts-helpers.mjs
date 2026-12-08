// Pure prompt management helpers shared by Node sidecar and injected renderer bundle.
// Note: native-host.mjs injects this file by replacing `export function` with `function`,
// so keep all exports as `export function` and avoid top-level imports or `export const`.

export function normalizeTextForHash(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function sha256Hex(text) {
  const input = String(text ?? '');
  const bytes = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }

  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) bytes.push(0);
  const hiLen = Math.floor(bitLen / 0x100000000);
  const loLen = bitLen >>> 0;
  bytes.push(
    (hiLen >>> 24) & 0xff, (hiLen >>> 16) & 0xff, (hiLen >>> 8) & 0xff, hiLen & 0xff,
    (loLen >>> 24) & 0xff, (loLen >>> 16) & 0xff, (loLen >>> 8) & 0xff, loLen & 0xff
  );

  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ];
  const w = new Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  return H.map(v => v.toString(16).padStart(8, '0')).join('');
}

export function hashPromptText(text) {
  return sha256Hex(normalizeTextForHash(text));
}

export function normalizePromptInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid-input', error: 'Prompt 数据格式无效' };
  }
  const CONTROL_RE = /[\x00-\x1f\x7f]/;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    return { ok: false, code: 'invalid-name', error: 'Prompt 名称不能为空' };
  }
  if (name.length > 80) {
    return { ok: false, code: 'invalid-name', error: 'Prompt 名称不能超过 80 个字符' };
  }
  if (CONTROL_RE.test(name) || /\s/.test(name) || name.includes('#') || name.includes('`')) {
    return { ok: false, code: 'invalid-name', error: 'Prompt 名称不能包含空白字符、换行、# 或反引号' };
  }

  const groupRaw = typeof raw.group === 'string' ? raw.group : '';
  if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(groupRaw)) {
    return { ok: false, code: 'invalid-group', error: '分组名称包含无效字符' };
  }
  const group = groupRaw.replace(/\s+/g, ' ').trim();
  if (group.length > 60) {
    return { ok: false, code: 'invalid-group', error: '分组名称不能超过 60 个字符' };
  }

  const contentRaw = typeof raw.content === 'string'
    ? raw.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    : '';
  if (!contentRaw.trim()) {
    return { ok: false, code: 'invalid-content', error: 'Prompt 内容不能为空' };
  }
  if (contentRaw.length > 100000) {
    return { ok: false, code: 'invalid-content', error: 'Prompt 内容不能超过 100,000 个字符' };
  }

  return {
    ok: true,
    value: {
      name,
      group,
      content: contentRaw
    }
  };
}

export function listPromptGroups(prompts) {
  const seen = new Set();
  const groups = [];
  for (const item of Array.isArray(prompts) ? prompts : []) {
    const group = typeof item?.group === 'string' ? item.group.trim() : '';
    if (!group || seen.has(group)) continue;
    seen.add(group);
    groups.push(group);
  }
  groups.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return groups;
}

export function groupPrompts(prompts, query = '', ungroupedLabel = '未分组') {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const list = Array.isArray(prompts) ? prompts : [];
  const filtered = q
    ? list.filter(p => {
        if (!p || typeof p !== 'object') return false;
        const name = String(p.name || '').toLowerCase();
        const group = String(p.group || '').toLowerCase();
        const content = String(p.content || '').toLowerCase();
        return name.includes(q) || group.includes(q) || content.includes(q);
      })
    : list.filter(p => p && typeof p === 'object');

  const buckets = new Map();
  for (const p of filtered) {
    const rawGroup = typeof p.group === 'string' ? p.group.trim() : '';
    const key = rawGroup ? `g:${rawGroup}` : '__ungrouped__';
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        group: rawGroup,
        label: rawGroup || ungroupedLabel,
        isUngrouped: !rawGroup,
        prompts: []
      };
      buckets.set(key, bucket);
    }
    bucket.prompts.push(p);
  }

  const groups = [...buckets.values()].sort((a, b) => {
    if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1;
    return a.label.localeCompare(b.label, 'zh-CN');
  });
  for (const g of groups) {
    g.prompts.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
  }
  return groups;
}

export function computeBacktickSpans(text, options = {}) {
  const str = String(text ?? '');
  const allowUnclosedInline = Boolean(options?.allowUnclosedInline);
  const spans = [];
  const len = str.length;
  let i = 0;

  while (i < len) {
    const atLineStart = i === 0 || str[i - 1] === '\n';
    if (atLineStart) {
      let j = i;
      while (j < len && (str[j] === ' ' || str[j] === '\t')) j++;
      if (j - i <= 3 && j + 2 < len && str[j] === '`' && str[j + 1] === '`' && str[j + 2] === '`') {
        let fenceLen = 3;
        while (j + fenceLen < len && str[j + fenceLen] === '`') fenceLen++;
        const firstNewline = str.indexOf('\n', j + fenceLen);
        if (firstNewline === -1) {
          spans.push([i, len]);
          break;
        }
        let lineStart = firstNewline + 1;
        let closedEnd = len;
        while (lineStart < len) {
          let k = lineStart;
          while (k < len && (str[k] === ' ' || str[k] === '\t')) k++;
          let closeTicks = 0;
          while (k + closeTicks < len && str[k + closeTicks] === '`') closeTicks++;
          if (k - lineStart <= 3 && closeTicks >= fenceLen) {
            let afterTicks = k + closeTicks;
            while (afterTicks < len && (str[afterTicks] === ' ' || str[afterTicks] === '\t')) afterTicks++;
            if (afterTicks >= len || str[afterTicks] === '\n' || str[afterTicks] === '\r') {
              closedEnd = afterTicks < len ? afterTicks + 1 : len;
              break;
            }
          }
          const nextNl = str.indexOf('\n', lineStart);
          if (nextNl === -1) break;
          lineStart = nextNl + 1;
        }
        spans.push([i, closedEnd]);
        i = closedEnd;
        continue;
      }
    }

    if (str[i] === '`') {
      let openLen = 1;
      while (i + openLen < len && str[i + openLen] === '`') openLen++;
      let search = i + openLen;
      let closeEnd = -1;
      while (search < len) {
        if (str[search] === '`') {
          let runLen = 1;
          while (search + runLen < len && str[search + runLen] === '`') runLen++;
          if (runLen === openLen) {
            closeEnd = search + runLen;
            break;
          }
          search += runLen;
        } else {
          search++;
        }
      }
      if (closeEnd !== -1) {
        spans.push([i, closeEnd]);
        i = closeEnd;
        continue;
      }
      if (allowUnclosedInline) {
        const nl = str.indexOf('\n', i + openLen);
        const spanEnd = nl === -1 ? len : nl;
        spans.push([i, spanEnd]);
        i = spanEnd;
        continue;
      }
      i += openLen;
      continue;
    }

    i++;
  }

  return spans;
}

export function isIndexInsideBackticks(text, index, options = {}) {
  if (!Number.isInteger(index) || index < 0) return false;
  const spans = computeBacktickSpans(text, options);
  for (let i = 0; i < spans.length; i++) {
    const [start, end] = spans[i];
    if (index >= start && index < end) return true;
    if (index < start) break;
  }
  return false;
}

export function extractActiveHashTrigger(textBeforeCursor) {
  const str = String(textBeforeCursor ?? '');
  if (!str) return null;
  let pos = str.length;
  while (pos > 0) {
    const ch = str[pos - 1];
    if (/[\s`#]/.test(ch)) break;
    pos--;
  }
  if (pos === 0 || str[pos - 1] !== '#') return null;
  const hashIndex = pos - 1;
  if (hashIndex > 0 && /[A-Za-z0-9_\\]/.test(str[hashIndex - 1])) return null;
  if (isIndexInsideBackticks(str, hashIndex, { allowUnclosedInline: true })) return null;
  return {
    start: hashIndex,
    end: str.length,
    query: str.slice(hashIndex + 1)
  };
}

export function findPromptTokenMatches(text, prompts) {
  const source = String(text ?? '');
  const list = Array.isArray(prompts)
    ? prompts
        .filter(p => p && typeof p.name === 'string' && p.name.length > 0 && typeof p.content === 'string')
        .slice()
        .sort((a, b) => b.name.length - a.name.length)
    : [];

  if (!source || !list.length) return [];

  const spans = computeBacktickSpans(source, { allowUnclosedInline: false });
  let spanIdx = 0;
  const matches = [];
  const isValidAfterBoundary = ch => !ch || (!/[A-Za-z0-9_-]/.test(ch) && /[\s\p{P}\p{S}]/u.test(ch));

  let i = 0;
  const len = source.length;
  while (i < len) {
    while (spanIdx < spans.length && spans[spanIdx][1] <= i) spanIdx++;
    if (spanIdx < spans.length && i >= spans[spanIdx][0] && i < spans[spanIdx][1]) {
      i = spans[spanIdx][1];
      continue;
    }

    if (source[i] === '#' && (i === 0 || !/[A-Za-z0-9_\\]/.test(source[i - 1]))) {
      let matched = null;
      for (let j = 0; j < list.length; j++) {
        const candidate = list[j];
        const afterIdx = i + 1 + candidate.name.length;
        if (afterIdx <= len && source.startsWith(candidate.name, i + 1) && isValidAfterBoundary(source[afterIdx])) {
          matched = candidate;
          break;
        }
      }
      if (matched) {
        const end = i + 1 + matched.name.length;
        matches.push({
          start: i,
          end,
          id: String(matched.id || ''),
          name: matched.name,
          group: typeof matched.group === 'string' ? matched.group : '',
          content: matched.content
        });
        i = end;
        continue;
      }
    }

    i++;
  }
  return matches;
}

export function expandPromptTokens(text, prompts) {
  const source = String(text ?? '');
  const matches = findPromptTokenMatches(source, prompts);
  if (!source || !matches.length) {
    return {
      expandedText: source,
      changed: false,
      segments: source ? [{ kind: 'text', text: source }] : []
    };
  }

  const segments = [];
  let expandedText = '';
  let cursor = 0;

  for (const m of matches) {
    if (m.start > cursor) {
      const plain = source.slice(cursor, m.start);
      segments.push({ kind: 'text', text: plain });
      expandedText += plain;
    }
    segments.push({
      kind: 'prompt',
      id: m.id,
      name: m.name,
      group: m.group,
      contentLength: m.content.length
    });
    expandedText += m.content;
    cursor = m.end;
  }

  if (cursor < source.length) {
    const tail = source.slice(cursor);
    segments.push({ kind: 'text', text: tail });
    expandedText += tail;
  }

  return {
    expandedText,
    changed: true,
    segments
  };
}
