# Composer metrics provider API v1

This renderer API is for trusted, already loaded plugins. It changes the composer indicators and their popovers only. It does not record requests, change billing, modify history or supply dashboard data. It is not a sandbox or an authentication boundary.

```js
let api, handle;
function connect() {
  const next = globalThis.__agyPowertools?.metrics;
  if (!next || next.apiVersion !== 1 || api === next) return;
  handle = next.registerProvider({
    id: 'example.local', apiVersion: 1,
    getSnapshot({ conversationId }) {
      // Return null unless the provider owns the current selection.
      if (!isSelected(conversationId)) return null;
      return { conversationId, modelName: 'Example',
        contextWindow: { usedTokens: 250, maxTokens: 1000, inputTokens: 100,
          cacheReadTokens: 150, outputTokens: 50,
          categories: [{key:'messages', label:'Chat Messages', tokens:250, estimated:true,
            children:[{label:'User',tokens:200},{label:'Assistant',tokens:50}]}] },
        telemetry: { latestTps: 25, requestCount: 1 } };
    }
  });
  api = next;
}
globalThis.addEventListener('agy-powertools:metrics-ready', connect);
connect();
// On stream updates: handle?.invalidate(conversationId);
// On final sample or selection change: handle?.invalidate(conversationId, {immediate:true});
// When navigating, invalidate both old and new IDs, or omit ID to invalidate all.
// On unload: remove the listener and call handle?.dispose().
```

Use a unique ID (1–128 letters, digits, `_.:-`). Duplicate IDs and incompatible versions are rejected. Snapshots are synchronous, read-only values cached until invalidation or eviction. Do not fetch or do expensive work in getSnapshot. Invalid providers are skipped; multiple valid matches cause a warning and native fallback. No provider selection is persisted. Normal notifications are coalesced for 250 ms; immediate delivery uses the next scheduling cycle.

Return contextWindow and/or telemetry. An empty telemetry object with no context suppresses stale native metrics while awaiting the first sample. Never include prompts, arguments, results, personal information or credentials, including in labels. Labels are plain text up to 128 characters. Unknown properties are dropped. Counts are non-negative safe integers, speeds and times finite and non-negative. Missing means unknown, including cache reads; zero means measured zero.

- contextWindow: required usedTokens (prefer measured request input, including cache reads, excluding newly generated output), optional positive maxTokens, estimated, inputTokens (new input, excludes cached reads), cacheReadTokens, outputTokens. Categories must not exceed usedTokens, up to 64 distinct keys (ID syntax; `free` and `other-unassigned` reserved), 512 children across all groups. Each group has key, label, tokens, optional estimated and children. Children have label, tokens and optional estimated; their sum cannot exceed the group. The host calculates percentages, unassigned and remaining space.
- telemetry: optional inputTokens, cacheReadTokens, outputTokens, totalTokens, latestTps, tps, peakTps, avgTtftMs, p50TtftMs, p90TtftMs, modelTimeMs, toolTimeMs, requestCount, turnCount, stepCount, toolCount, errorCount, estimated and speedEstimated. Use consistent aggregate scope. For incomplete cache reporting set partialCoverage to true, omit inputTokens when its uncached total is unknown, and supply cacheSampleInputTokens (total input of only the requests with cache counts) together with cacheReadTokens. This keeps the hit rate scoped to measured requests. When cache is reported, inputTokens excludes cache reads; otherwise report total input and omit cacheReadTokens. Do not mix native and extension counters.
