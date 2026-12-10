import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { createProxyFetcher } from './proxy.mjs';
const SOURCE = 'https://aistudio.google.com/docs/pricing';
const verifiedAt = '2026-11-19';
// Official Standard API prices, USD per million tokens. Output includes thinking.
const baseline = [
  { model: 'gemini-4-carbon', input:4, cache:.2, output:20 },
  { model: 'gemini-4-argon', input:4, cache:.2, output:20 },
  { model: 'gemini-4-neon', input:3, cache:.15, output:15 },
  { model: 'gemini-4-hydrogen', input:1.5, cache:.075, output:7.5 }
].map(r=>({...r,source:SOURCE,verifiedAt}));
const flashBaseline = [
  { model: 'gemini-3.5-flash', input:1.5, cache:.15, output:9 },
  { model: 'gemini-3.5-flash-lite', input:.3, cache:.03, output:2.5 },
  { model: 'gemini-3.7-flash', input:1.5, cache:.15, output:7.5 }
].map(rate => ({ ...rate, source: 'https://ai.google.dev/gemini-api/docs/pricing', verifiedAt: '2026-12-09' }));
const PARTNER_SOURCE='https://cloud.google.com/model-garden/partner-models/pricing';
const partnerBaseline=[{model:'claude-opus-5-5',input:4,output:20,cache:.2,cacheWrite:5,cacheWriteTtl:'5m'},{model:'claude-sonnet-5-5',input:2,output:10,cache:.1,cacheWrite:2.5,cacheWriteTtl:'5m'}].map(r=>({...r,source:PARTNER_SOURCE,verifiedAt}));
export function modelKey(label) { return String(label||'').toLowerCase().replace(/\([^)]*\)/g,'').trim().replace(/\s+/g,'-').replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/,'$1-$2'); }
function pricingKey(request) {
  const raw = String(request?.model || '').trim();
  if (/orchestrator/i.test(raw)) {
    if (request?.role === 'execution' && /^orchestrator\b/i.test(raw)) return 'gemini-4-hydrogen';
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash(?<lite>[\s-]+lite)?/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash${gFlash.groups.lite ? '-lite' : ''}`;
    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-4-neon';
    if (/argon/i.test(raw)) return 'gemini-4-argon';
    if (/carbon/i.test(raw)) return 'gemini-4-carbon';
    if (request?.role === 'execution') return 'gemini-4-hydrogen';
    return 'gemini-4-carbon';
  }
  return modelKey(raw);
}
export function resolveRate(rate, { pricingMode = 'promo', date } = {}) {
  if (!rate) return null;
  const day = date || new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(rate.until && rate.next);
  const standard = hasScheduled ? rate.next : rate;
  const promoActive = Boolean(hasScheduled && day < rate.until);
  const active = pricingMode === 'standard' ? standard : (hasScheduled && day >= rate.until ? rate.next : rate);
  return { active, standard, promo: hasScheduled ? rate : null, hasScheduled, promoActive, until: rate.until || null };
}
function resolveActiveRate(request, rates, options = {}) {
  if (!request || !Array.isArray(rates) || !rates.length) return null;
  const key = pricingKey(request);
  let rate = rates.find(candidate => key === candidate.model);
  if (!rate) {
    for (const candidate of rates) {
      if (key.startsWith(`${candidate.model}-`) && (!rate || candidate.model.length > rate.model.length)) {
        // Flash Lite can have a different price from Flash.
        if (candidate.model.endsWith('-flash') && key.startsWith(`${candidate.model}-lite`)) continue;
        rate = candidate;
      }
    }
  }
  if (!rate) return null;
  const date = request.timestampMs ? new Date(request.timestampMs).toISOString().slice(0, 10) : options?.date;
  const pricingMode = options?.pricingMode === 'standard' ? 'standard' : 'promo';
  return resolveRate(rate, { pricingMode, date })?.active || null;
}
export function estimateCost(request, rates, options = {}) {
  const active = resolveActiveRate(request, rates, options);
  if (!active) return null;
  const finiteTokens = value => Number.isFinite(value) ? value : 0;
  const cost = (
    finiteTokens(request.inputTokens) * active.input +
    finiteTokens(request.cacheReadTokens) * active.cache +
    finiteTokens(request.outputTokens) * active.output
  ) / 1e6;
  return Number.isFinite(cost) ? cost : null;
}
export function estimateCacheSavingsUsd(requests = [], rates = [], options = {}) {
  const list = Array.isArray(requests) ? requests : [];
  let savings = 0;
  for (const request of list) {
    const cacheRead = Number(request?.cacheReadTokens);
    if (!(Number.isFinite(cacheRead) && cacheRead > 0)) continue;
    const active = resolveActiveRate(request, rates, options);
    if (!active || !Number.isFinite(active.input) || !Number.isFinite(active.cache)) continue;
    const delta = Math.max(0, active.input - active.cache);
    if (delta > 0) savings += cacheRead * delta / 1e6;
  }
  return Number.isFinite(savings) && savings > 0 ? savings : 0;
}
export function parseOfficialPricing(markdown, date=new Date().toISOString().slice(0,10)) {
  const rates=[];
  for (const section of markdown.split(/^## /m).slice(1)) {
    const id=section.match(/id="(gemini-[^"]+)"/i)?.[1];
    if (!id || /image|live|tts|embedding|robotics/.test(id)) continue;
    const standard=section.split(/tab title="Standard"/)[1]?.split(/\{% \/tab %\}/)[0];
    if (!standard) continue;
    const price=label=>{const chunk=standard.split(new RegExp(`\\* ${label}[^\\n]*\\n`,'i'))[1]?.split(/\n\s*---/)[0];return chunk?.match(/\$([\d.]+)/g)?.map(s=>Number(s.slice(1)))||[];};
    const input=price('Input price'), output=price('Output price'), cache=price('Context caching price');
    if (!input.length||!output.length||!cache.length) continue;
    const r={model:id,input:input[0],output:output[0],cache:cache[0],source:SOURCE,verifiedAt:date};
    const future=standard.match(/starting ([A-Z][a-z]+ \d{1,2}, \d{4})/i);
    if (future && input[1] != null && output[1] != null && cache[1] != null) {
      const parsedUntil = new Date(`${future[1]} 00:00:00 UTC`);
      if (Number.isFinite(parsedUntil.getTime())) {
        r.until = parsedUntil.toISOString().slice(0, 10);
        r.next = { input: input[1], output: output[1], cache: cache[1] };
      }
    }
    // Multi-tier and modality prices need a richer usage breakdown. Leave them unpriced.
    if(!r.until&&[input,output,cache].some(values=>values.length>1))continue;
    rates.push(r);
  }
  return rates;
}
export function parsePartnerPricing(html, date=new Date().toISOString().slice(0,10)) {
  if (typeof html !== 'string' || !html) return [];
  const matches=[];
  const re=/>\s*(?:Claude\s+)?(Opus|Sonnet|Haiku)\s+(\d+(?:\.\d+)?)\s*</gi;
  let m;
  while((m=re.exec(html))!==null){
    matches.push({family:m[1].toLowerCase(),version:m[2].replace(/\./g,'-'),index:m.index});
  }
  const seen=new Set(),rates=[];
  for(let i=0;i<matches.length;i++){
    const cur=matches[i],id=`claude-${cur.family}-${cur.version}`;
    if(seen.has(id))continue;
    const end=Math.min(i+1<matches.length?matches[i+1].index:html.length,cur.index+6500);
    const text=html.slice(cur.index,end).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
    const input=Number(text.match(/\bInput\s*\$([\d.]+)/i)?.[1]);
    const output=Number(text.match(/\bOutput\s*\$([\d.]+)/i)?.[1]);
    const cache=Number(text.match(/\bCache\s+(?:Hit|Read)\s*\$([\d.]+)/i)?.[1]);
    const cacheWrite=Number(text.match(/\b5m\s+Cache\s+Write\s*\$([\d.]+)/i)?.[1]);
    if([input,output,cache].every(Number.isFinite)){
      seen.add(id);
      rates.push({model:id,input,output,cache,...(Number.isFinite(cacheWrite)?{cacheWrite,cacheWriteTtl:'5m'}:{}),source:PARTNER_SOURCE,verifiedAt:date});
    }
  }
  return rates;
}
function cachedJsonFile(path, normalize) {
  let cached;
  return {
    read(missing = null) {
      let stamp;
      try {
        const stat = statSync(path);
        stamp = `${stat.mtimeMs}:${stat.size}`;
      } catch {
        cached = undefined;
        return missing;
      }
      if (cached?.stamp === stamp) return cached.value;
      let raw;
      try { raw = readFileSync(path, 'utf8'); }
      catch { return null; }
      let value = null;
      try { value = normalize(JSON.parse(raw)); } catch {}
      cached = { stamp, value };
      return value;
    },
    invalidate() { cached = undefined; }
  };
}

export function createPricingStore(directory, { home, env, fetcher } = {}) {
  const path=join(directory,'pricing.json');
  const defaults=[...baseline,...flashBaseline,...partnerBaseline];
  const overridesPath = join(directory, 'pricing-overrides.json');
  const snapshot = { rates: defaults, checkedAt: verifiedAt, source: SOURCE, status: 'snapshot' };
  const roundPrice = v => Number(Number(v).toFixed(6));
  const parsePriceField = (val, { allowZero = true, max = 100000 } = {}) => {
    if (val === undefined || val === null || val === '') return undefined;
    const num = Number(val);
    if (!Number.isFinite(num)) return null;
    if (allowZero ? num < 0 : num <= 0) return null;
    if (num > max) return null;
    return roundPrice(num);
  };
  const sanitizeOverride = (raw, { strict = false } = {}) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (strict) throw Error('自定义价格参数无效');
      return null;
    }
    const multiplier = parsePriceField(raw.multiplier, { allowZero: false, max: 100 });
    const input = parsePriceField(raw.input);
    const output = parsePriceField(raw.output);
    const cache = parsePriceField(raw.cache);
    const cacheWrite = parsePriceField(raw.cacheWrite);
    if (multiplier === null) {
      if (strict) throw Error('计费倍率必须为 (0, 100] 之间的有效数字');
      return null;
    }
    if ([input, output, cache, cacheWrite].some(v => v === null)) {
      if (strict) throw Error('自定义单价必须为不小于 0 的有效数字');
      return null;
    }
    const entry = {};
    if (multiplier !== undefined) entry.multiplier = multiplier;
    if (input !== undefined) entry.input = input;
    if (output !== undefined) entry.output = output;
    if (cache !== undefined) entry.cache = cache;
    if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
    if (!Object.keys(entry).length) {
      if (strict) throw Error('请至少提供计费倍率或一项自定义单价');
      return null;
    }
    entry.updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString();
    return entry;
  };
  // Antigravity 实测扣额度倍率：Carbon 按官方 API 价 3 倍扣额度，其余模型按官方价（本机配额快照回归确认）
  const builtinQuotaWeights = Object.freeze({ 'gemini-4-carbon': Object.freeze({ multiplier: 3, builtin: true }) });
  const sameAsBuiltin = (key, entry) => {
    const b = builtinQuotaWeights[key];
    if (!b || !entry) return false;
    const keys = Object.keys(entry).filter(k => k !== 'updatedAt');
    return keys.length === 1 && keys[0] === 'multiplier' && entry.multiplier === b.multiplier;
  };
  const emptyOverrides = Object.freeze({});
  const overridesFile = cachedJsonFile(overridesPath, data => {
    const rawMap = data && typeof data === 'object' && !Array.isArray(data)
      ? (data.overrides && typeof data.overrides === 'object' && !Array.isArray(data.overrides) ? data.overrides : data)
      : null;
    if (!rawMap) return emptyOverrides;
    const clean = {};
    for (const [rawModel, rawEntry] of Object.entries(rawMap)) {
      const key = modelKey(rawModel);
      if (!key) continue;
      const entry = sanitizeOverride(rawEntry);
      if (entry && !sameAsBuiltin(key, entry)) clean[key] = entry;
    }
    return clean;
  });
  const file = cachedJsonFile(path, data => {
    if (!Array.isArray(data?.rates)) return null;
    return { ...data, rates: [...data.rates, ...defaults.filter(r => !data.rates.some(p => p.model === r.model))] };
  });
  const getBase = () => file.read() ?? snapshot;
  const readOverrides = () => overridesFile.read() ?? emptyOverrides;
  const applyOverrideToRate = (baseRate, ov) => {
    const scale = v => (ov.multiplier != null && Number.isFinite(v) ? roundPrice(v * ov.multiplier) : v);
    const input = ov.input !== undefined ? ov.input : scale(baseRate.input);
    const output = ov.output !== undefined ? ov.output : scale(baseRate.output);
    const cache = ov.cache !== undefined ? ov.cache : scale(baseRate.cache);
    const hasCacheWrite = ov.cacheWrite !== undefined || baseRate.cacheWrite != null;
    const cacheWrite = ov.cacheWrite !== undefined ? ov.cacheWrite : (baseRate.cacheWrite != null ? scale(baseRate.cacheWrite) : undefined);
    const nextRate = baseRate.next && typeof baseRate.next === 'object'
      ? {
          ...baseRate.next,
          input: ov.input !== undefined ? ov.input : scale(baseRate.next.input),
          output: ov.output !== undefined ? ov.output : scale(baseRate.next.output),
          cache: ov.cache !== undefined ? ov.cache : scale(baseRate.next.cache),
          ...(ov.cacheWrite !== undefined || baseRate.next.cacheWrite != null
            ? { cacheWrite: ov.cacheWrite !== undefined ? ov.cacheWrite : scale(baseRate.next.cacheWrite) }
            : {}),
          officialInput: baseRate.next.input,
          officialOutput: baseRate.next.output,
          officialCache: baseRate.next.cache,
          ...(baseRate.next.cacheWrite != null ? { officialCacheWrite: baseRate.next.cacheWrite } : {})
        }
      : undefined;
    return {
      ...baseRate,
      input,
      output,
      cache,
      ...(hasCacheWrite ? { cacheWrite, ...(baseRate.cacheWriteTtl ? {} : { cacheWriteTtl: '5m' }) } : {}),
      ...(nextRate ? { next: nextRate } : {}),
      ...(ov.builtin ? { quotaDefault: true } : { custom: true }),
      ...(ov.multiplier != null ? { multiplier: ov.multiplier } : {}),
      officialInput: baseRate.input,
      officialOutput: baseRate.output,
      officialCache: baseRate.cache,
      ...(baseRate.cacheWrite != null ? { officialCacheWrite: baseRate.cacheWrite } : {})
    };
  };
  const applyOverridesToData = (base, overrides) => {
    const effective = { ...builtinQuotaWeights, ...overrides };
    const seen = new Set();
    const mergedRates = base.rates.map(rate => {
      const key = modelKey(rate.model);
      seen.add(key);
      const ov = effective[key];
      return ov ? applyOverrideToRate(rate, ov) : rate;
    });
    for (const [model, ov] of Object.entries(overrides)) {
      if (seen.has(model)) continue;
      if (ov.input !== undefined && ov.output !== undefined && ov.cache !== undefined) {
        mergedRates.push({
          model,
          input: ov.input,
          output: ov.output,
          cache: ov.cache,
          ...(ov.cacheWrite !== undefined ? { cacheWrite: ov.cacheWrite, cacheWriteTtl: '5m' } : {}),
          verifiedAt: String(ov.updatedAt || verifiedAt).slice(0, 10),
          custom: true,
          ...(ov.multiplier != null ? { multiplier: ov.multiplier } : {}),
          officialInput: null,
          officialOutput: null,
          officialCache: null
        });
      }
    }
    return { ...base, rates: mergedRates };
  };
  let mergedCache = null;
  const get = () => {
    const base = getBase();
    const overrides = readOverrides();
    if (mergedCache && mergedCache.base === base && mergedCache.overrides === overrides) {
      return mergedCache.value;
    }
    const value = applyOverridesToData(base, overrides);
    mergedCache = { base, overrides, value };
    return value;
  };
  const getOverrides = () => Object.fromEntries(
    Object.entries(readOverrides()).map(([k, v]) => [k, { ...v }])
  );
  const writeOverrides = next => {
    atomicWriteJson(overridesPath, { overrides: next });
    overridesFile.invalidate();
    mergedCache = null;
    return get();
  };
  const clearOverride = model => {
    if (!model || model === '*') return writeOverrides({});
    const key = modelKey(model);
    if (!key) return get();
    const next = getOverrides();
    delete next[key];
    return writeOverrides(next);
  };
  const setOverride = (model, patch) => {
    const key = modelKey(model);
    if (!key) throw Error('模型名称无效');
    if (patch == null) return clearOverride(key);
    const entry = sanitizeOverride(patch, { strict: true });
    if (sameAsBuiltin(key, entry)) return clearOverride(key);
    entry.updatedAt = new Date().toISOString();
    const existsInBase = getBase().rates.some(r => modelKey(r.model) === key);
    if (!existsInBase && (entry.input === undefined || entry.output === undefined || entry.cache === undefined)) {
      throw Error('自定义新模型必须提供输入、输出与缓存单价');
    }
    const next = getOverrides();
    next[key] = entry;
    return writeOverrides(next);
  };
  return {get,getOverrides,setOverride,clearOverride,async refresh(){
    const doFetch=fetcher||createProxyFetcher({...(home!==undefined?{home}:{}),...(env!==undefined?{env}:{})});
    const [mainRes,partnerRes]=await Promise.allSettled([
      doFetch(SOURCE,{headers:{Accept:'text/markdown'},signal:AbortSignal.timeout(10000),timeoutMs:10000}),
      doFetch(PARTNER_SOURCE,{signal:AbortSignal.timeout(8000),timeoutMs:8000})
    ]);
    if(mainRes.status!=='fulfilled'||!mainRes.value.ok)throw Error(`价格查询失败 (${mainRes.status==='fulfilled'?mainRes.value.status:'network'})`);
    const rates=parseOfficialPricing(await mainRes.value.text());
    if(!rates.length)throw Error('官方价格页面格式已变化');
    let partnerRates=[];
    try{
      if(partnerRes.status==='fulfilled'&&partnerRes.value.ok){
        partnerRates=parsePartnerPricing(await partnerRes.value.text());
      }
    }catch{}
    const merged=[...rates,...(partnerRates.length?partnerRates:getBase().rates.filter(r=>r.model.startsWith('claude-')))];
    const data={rates:[...merged,...defaults.filter(r=>!merged.some(p=>p.model===r.model))],checkedAt:new Date().toISOString(),source:SOURCE,status:'live'};
    atomicWriteJson(path,data);
    file.invalidate();
    mergedCache = null;
    return applyOverridesToData(data, readOverrides());
  }};
}
export const DEFAULT_CNY_RATE = 6.7;
export const CURRENCY_META = Object.freeze({
  USD: Object.freeze({ code: 'USD', symbol: '$', decimals: 2, fallback: 1, min: 1, max: 1, label: 'USD ($)' }),
  CNY: Object.freeze({ code: 'CNY', symbol: '¥', decimals: 2, fallback: DEFAULT_CNY_RATE, min: 3, max: 15, label: 'CNY (¥)' }),
  HKD: Object.freeze({ code: 'HKD', symbol: 'HK$', decimals: 2, fallback: 7.8, min: 4, max: 16, label: 'HKD (HK$)' }),
  TWD: Object.freeze({ code: 'TWD', symbol: 'NT$', decimals: 2, fallback: 32.5, min: 15, max: 65, label: 'TWD (NT$)' }),
  EUR: Object.freeze({ code: 'EUR', symbol: '€', decimals: 2, fallback: 0.92, min: 0.4, max: 2.5, label: 'EUR (€)' }),
  GBP: Object.freeze({ code: 'GBP', symbol: '£', decimals: 2, fallback: 0.79, min: 0.35, max: 2.0, label: 'GBP (£)' }),
  JPY: Object.freeze({ code: 'JPY', symbol: '¥', decimals: 0, fallback: 150, min: 50, max: 400, label: 'JPY (¥)' }),
  KRW: Object.freeze({ code: 'KRW', symbol: '₩', decimals: 0, fallback: 1380, min: 600, max: 3500, label: 'KRW (₩)' }),
  THB: Object.freeze({ code: 'THB', symbol: '฿', decimals: 2, fallback: 34.5, min: 15, max: 70, label: 'THB (฿)' }),
  SGD: Object.freeze({ code: 'SGD', symbol: 'S$', decimals: 2, fallback: 1.34, min: 0.6, max: 3.0, label: 'SGD (S$)' }),
  CAD: Object.freeze({ code: 'CAD', symbol: 'C$', decimals: 2, fallback: 1.38, min: 0.6, max: 3.0, label: 'CAD (C$)' }),
  AUD: Object.freeze({ code: 'AUD', symbol: 'A$', decimals: 2, fallback: 1.54, min: 0.7, max: 3.5, label: 'AUD (A$)' }),
  BRL: Object.freeze({ code: 'BRL', symbol: 'R$', decimals: 2, fallback: 5.8, min: 2, max: 15, label: 'BRL (R$)' }),
  TRY: Object.freeze({ code: 'TRY', symbol: '₺', decimals: 2, fallback: 34.5, min: 5, max: 200, label: 'TRY (₺)' }),
  VND: Object.freeze({ code: 'VND', symbol: '₫', decimals: 0, fallback: 25400, min: 10000, max: 60000, label: 'VND (₫)' }),
  RUB: Object.freeze({ code: 'RUB', symbol: '₽', decimals: 2, fallback: 96, min: 20, max: 400, label: 'RUB (₽)' })
});
export const CURRENCIES = Object.freeze(Object.keys(CURRENCY_META));
export const FX_CURRENCIES = Object.freeze(CURRENCIES.filter(code => code !== 'USD'));
export const DEFAULT_FX_RATES = Object.freeze(
  Object.fromEntries(FX_CURRENCIES.map(code => [code, CURRENCY_META[code].fallback]))
);
const FX_SOURCES = Object.freeze([
  'https://open.er-api.com/v6/latest/USD',
  'https://api.frankfurter.app/latest?from=USD&to=CNY,HKD,EUR,GBP,JPY,KRW,THB,SGD,CAD,AUD,BRL,TRY'
]);
const FX_TIMEOUT_MS = 5000;
const stripTrailingZero = s => s.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
export function isValidFxRate(val, currency = 'CNY') {
  const meta = Object.hasOwn(CURRENCY_META, currency) ? CURRENCY_META[currency] : null;
  if (!meta) return false;
  return typeof val === 'number' && Number.isFinite(val) && val > 0 && val >= meta.min && val <= meta.max;
}
export function formatCurrency(usdValue, currency = 'USD', fxRates = null) {
  if (usdValue == null || !Number.isFinite(Number(usdValue))) return '-';
  const code = Object.hasOwn(CURRENCY_META, currency) ? currency : 'USD';
  const meta = CURRENCY_META[code];
  let rate = 1;
  if (code !== 'USD') {
    const candidate = typeof fxRates === 'number'
      ? (code === 'CNY' ? fxRates : null)
      : fxRates?.[code];
    rate = isValidFxRate(candidate, code) ? candidate : meta.fallback;
  }
  const amt = Number(usdValue) * rate;
  const abs = Math.abs(amt);
  const sign = amt < 0 ? '-' : '';
  const sym = meta.symbol;
  if (meta.decimals === 0) {
    if (abs === 0) return `${sym}0`;
    if (abs >= 1) return `${sign}${sym}${Math.round(abs).toLocaleString('en-US')}`;
    if (abs >= 0.01) return `${sign}${sym}${stripTrailingZero(abs.toFixed(2))}`;
    return `${sign}< ${sym}0.01`;
  }
  return `${sign}${sym}${abs.toFixed(abs !== 0 && abs < 0.01 ? 4 : 2)}`;
}
export function parseExchangeRate(json, currency = 'CNY') {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (json.result != null && json.result !== 'success') return null;
  const val = json.rates?.[currency];
  return isValidFxRate(val, currency) ? val : null;
}
export function parseExchangeRates(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (json.result != null && json.result !== 'success') return null;
  if (!json.rates || typeof json.rates !== 'object' || Array.isArray(json.rates)) return null;
  const parsed = {};
  let count = 0;
  for (const cur of FX_CURRENCIES) {
    const val = json.rates[cur];
    if (isValidFxRate(val, cur)) {
      parsed[cur] = val;
      count++;
    }
  }
  return count > 0 ? parsed : null;
}
export function createExchangeRateStore(directory, { home, env, fetcher, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const path = join(directory, 'fx-rate.json');
  let inFlight = null;
  let memoryFallback = null;
  const normalizeCode = currency => (Object.hasOwn(CURRENCY_META, currency) && currency !== 'USD' ? currency : 'CNY');
  const extractValidRates = data => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const rates = {};
    let count = 0;
    if (data.rates && typeof data.rates === 'object' && !Array.isArray(data.rates)) {
      for (const cur of FX_CURRENCIES) {
        if (isValidFxRate(data.rates[cur], cur)) {
          rates[cur] = data.rates[cur];
          count++;
        }
      }
    }
    if (rates.CNY == null) {
      if (isValidFxRate(data.rate, 'CNY')) {
        rates.CNY = data.rate;
        count++;
      } else if (isValidFxRate(data.usdToCny, 'CNY')) {
        rates.CNY = data.usdToCny;
        count++;
      }
    }
    if (rates.THB == null && isValidFxRate(data.usdToThb, 'THB')) {
      rates.THB = data.usdToThb;
      count++;
    }
    if (count === 0) return null;
    const updatedAt = typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) && data.updatedAt > 0
      ? data.updatedAt
      : null;
    const source = typeof data.source === 'string' && data.source ? data.source : 'cache';
    return { rates, source, updatedAt };
  };
  const file = cachedJsonFile(path, extractValidRates);
  const readRecord = () => file.read(memoryFallback);
  const formatEntry = (rec, currency = 'CNY') => {
    if (currency === 'USD') return { rate: 1, source: 'base', updatedAt: null };
    const code = normalizeCode(currency);
    const val = rec?.rates?.[code];
    if (rec && isValidFxRate(val, code)) {
      return { rate: val, source: rec.source, updatedAt: rec.updatedAt };
    }
    return { rate: CURRENCY_META[code].fallback, source: 'fallback', updatedAt: null };
  };
  const get = (currency = 'CNY') => formatEntry(readRecord(), currency);
  const getRates = () => {
    const rec = readRecord();
    const out = {};
    for (const cur of FX_CURRENCIES) {
      out[cur] = rec && isValidFxRate(rec.rates[cur], cur) ? rec.rates[cur] : CURRENCY_META[cur].fallback;
    }
    return out;
  };
  const isFresh = entry => typeof entry?.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && (Date.now() - entry.updatedAt) < ttlMs;
  const isStale = (currency = 'CNY') => currency === 'USD' ? false : !isFresh(get(currency));
  const save = record => {
    try {
      atomicWriteJson(path, record);
      file.invalidate();
      memoryFallback = null;
    } catch {
      memoryFallback = extractValidRates(record);
    }
  };
  const refresh = ({ force = false, currency = 'CNY' } = {}) => {
    if (currency === 'USD') return Promise.resolve({ rate: 1, source: 'base', updatedAt: null });
    const code = normalizeCode(currency);
    const cached = get(code);
    if (!force && isFresh(cached)) return Promise.resolve(cached);
    if (inFlight) return inFlight.then(() => get(code));
    const run = (async () => {
      try {
        const doFetch = fetcher || createProxyFetcher({ ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}) });
        for (const url of FX_SOURCES) {
          try {
            const res = await doFetch(url, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(FX_TIMEOUT_MS),
              timeoutMs: FX_TIMEOUT_MS
            });
            if (!res?.ok) continue;
            const json = typeof res.text === 'function'
              ? JSON.parse(await res.text())
              : (typeof res.json === 'function' ? await res.json() : null);
            const parsed = parseExchangeRates(json);
            if (!parsed) continue;
            const prev = readRecord();
            const updatedAt = Date.now();
            const mergedRates = {};
            for (const cur of FX_CURRENCIES) {
              mergedRates[cur] = parsed[cur] ?? prev?.rates?.[cur] ?? CURRENCY_META[cur].fallback;
            }
            const record = {
              rate: mergedRates.CNY,
              usdToCny: mergedRates.CNY,
              rates: mergedRates,
              source: url,
              updatedAt
            };
            save(record);
            return formatEntry(record, code);
          } catch {}
        }
      } catch {}
      return get(code);
    })().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  };
  return { get, getRates, refresh, isStale };
}
