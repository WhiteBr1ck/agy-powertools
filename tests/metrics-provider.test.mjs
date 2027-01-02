import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetricsRegistry } from '../lib/metrics-provider.mjs';
import { nativeBundleHash } from '../lib/native-host.mjs';

const provider = (getSnapshot, id = 'sample') => ({ id, apiVersion: 1, getSnapshot });
const snapshot = () => ({ conversationId: 'a', contextWindow: { usedTokens: 100, maxTokens: 400,
  categories: [{ key:'tools', label:'Tools', tokens:90, children:[{ label:'read_file', tokens:60 }] }] },
  telemetry: { latestTps: 35, outputTokens: 10, text: 'discard' }, requests: ['discard'] });

test('v1: scoped snapshots, derived values, no arbitrary fields, conflict and disposal', () => {
  const warnings = [];
  const r = createMetricsRegistry(() => {}, msg => warnings.push(msg));
  const first = r.api.registerProvider(provider(snapshot));
  const data = r.resolve('a');
  assert.equal(r.resolve('b'), null);
  assert.equal(data.contextWindow.usedPercent, 25);
  assert.deepEqual(data.contextWindow.categories.map(c => c.tokens), [90, 10, 300]);
  assert.equal(data.contextWindow.categories[0].children[0].percent, 15);
  assert.equal(data.contextWindow.cacheReadTokens, undefined);
  assert.equal(JSON.stringify(data).includes('discard'), false);
  assert.throws(() => r.api.registerProvider(provider(snapshot)));
  const second = r.api.registerProvider(provider(snapshot, 'another'));
  assert.equal(r.resolve('a'), null);
  assert.match(warnings.at(-1), /Conflicting/);
  second.dispose();
  assert.equal(r.resolve('a').telemetry.latestTps, 35);
  first.dispose();
  assert.equal(r.resolve('a'), null);
  r.dispose();
  assert.throws(() => r.api.registerProvider(provider(snapshot)));
});

test('v1: invalid and throwing providers cannot break other providers', () => {
  const r = createMetricsRegistry(() => {}, () => {});
  assert.throws(() => r.api.registerProvider({ ...provider(snapshot), apiVersion:2 }));
  for (const [i, get] of [() => { throw Error(); }, async () => snapshot(),
    () => ({conversationId:'a',telemetry:{latestTps:Infinity}}),
    () => ({conversationId:'a',contextWindow:{usedTokens:2,categories:new Array(65)}}),
    () => ({...snapshot(),modelName:'<html>'})].entries()) r.api.registerProvider(provider(get, `bad-${i}`));
  assert.equal(r.resolve('a'), null);
  r.api.registerProvider(provider(snapshot));
  assert.equal(r.resolve('a').metricsProvider, 'sample');
  r.dispose();
});

test('v1: coalesce notifications, final invalidation, no stale handle after reload', async () => {
  let n = 0, value = 0;
  const r = createMetricsRegistry(() => n++);
  const h = r.api.registerProvider(provider(() => ({conversationId:'a',contextWindow:{usedTokens:10,cacheReadTokens:value,inputTokens:5}})));
  assert.equal(r.resolve('a').contextWindow.cacheReadTokens, 0);
  await new Promise(resolve => setTimeout(resolve, 15));
  value = 5;
  for (let i=0; i<20; i++) h.invalidate('a');
  h.invalidate('a', {immediate:true});
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(n,2);
  assert.equal(r.resolve('a').contextWindow.cacheReadTokens,5);
  h.dispose();
  r.api.registerProvider(provider(snapshot));
  h.dispose();
  assert.equal(r.resolve('a').telemetry.latestTps,35);
  r.dispose();
  assert.ok(nativeBundleHash());
});

test('partial cache coverage uses paired samples, not total session input', () => {
  const r = createMetricsRegistry(() => {});
  r.api.registerProvider(provider(() => ({conversationId:'a',telemetry:{partialCoverage:true,
    totalTokens:100000,cacheReadTokens:23424,cacheSampleInputTokens:38709}})));
  const data = r.resolve('a');
  assert.equal(data.hasContext,false);
  assert.equal(data.telemetry.cacheHitPercent,60.5);
  assert.equal(data.telemetry.inputTokens,undefined);
  r.dispose();
});
