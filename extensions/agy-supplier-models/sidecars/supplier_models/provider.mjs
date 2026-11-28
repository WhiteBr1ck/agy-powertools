import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SHARED_STORE = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json')
const LOCAL_STORE = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'config.json')
const PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini'])
const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])
const REASONING_BUDGETS = { low: 2048, medium: 8192, high: 16384, xhigh: 24576 }

function cleanReasoning(value) {
  const reasoning = String(value || '').trim().toLowerCase()
  return REASONING_EFFORTS.has(reasoning) ? reasoning : ''
}

export function reasoningBudget(value) {
  return REASONING_BUDGETS[cleanReasoning(value)] || 0
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function cleanProvider(raw) {
  if (!raw || typeof raw !== 'object') return null
  const protocol = String(raw.protocol || raw.provider || '').trim().toLowerCase()
  if (!PROTOCOLS.has(protocol)) return null
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) return null
  const id = String(raw.id || '').trim()
  const name = String(raw.name || id).trim()
  const models = Array.isArray(raw.models) ? raw.models.map(String).map(s => s.trim()).filter(Boolean) : []
  if (!id || !name || !models.length) return null
  return { id, name, protocol, baseUrl, apiKey: String(raw.apiKey || '').trim(), models: [...new Set(models)] }
}

export function loadCatalog() {
  const local = readJson(LOCAL_STORE)
  const shared = readJson(SHARED_STORE)
  const merged = new Map()
  for (const raw of [...(local?.providers || []), ...(shared?.providers || [])]) {
    const provider = cleanProvider(raw)
    if (!provider) continue
    const previous = merged.get(provider.id)
    merged.set(provider.id, previous ? { ...previous, ...provider, models: [...new Set([...previous.models, ...provider.models])] } : provider)
  }
  return [...merged.values()]
}

export function publicCatalog(providers = loadCatalog()) {
  return providers.map(p => ({
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    models: p.models.map(model => ({
      ref: `${p.id}::${model}`,
      label: `${p.name} / ${model}`,
      provider: p.name,
      model,
    })),
  }))
}

export function findModel(ref, providers = loadCatalog()) {
  const value = String(ref || '')
  const sep = value.indexOf('::')
  if (sep < 1) throw new Error('invalid model reference')
  const providerId = value.slice(0, sep)
  const model = value.slice(sep + 2)
  const provider = providers.find(p => p.id === providerId)
  if (!provider) throw new Error(`provider not found: ${providerId}`)
  if (!provider.models.includes(model)) throw new Error(`model not found: ${model}`)
  return { ...provider, model }
}

function endpointFor(provider) {
  return {
    url: provider.protocol === 'openai' ? `${provider.baseUrl}/chat/completions`
      : provider.protocol === 'openai-responses' ? `${provider.baseUrl}/responses`
      : provider.protocol === 'anthropic' ? `${provider.baseUrl.replace(/\/v1$/i, '')}/v1/messages`
      : `${provider.baseUrl.replace(/\/v1(?:beta)?$/i, '')}/v1beta/models/${encodeURIComponent(provider.model)}:streamGenerateContent?alt=sse`,
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(provider.apiKey ? (
        provider.protocol === 'anthropic' ? { 'x-api-key': provider.apiKey }
        : provider.protocol === 'gemini' ? { 'x-goog-api-key': provider.apiKey }
        : { authorization: `Bearer ${provider.apiKey}` }
      ) : {}),
      ...(provider.protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
    },
  }
}

function bodyFor(provider, messages, system, reasoning = '') {
  const effort = cleanReasoning(reasoning)
  const budget = reasoningBudget(effort)
  if (provider.protocol === 'openai') {
    return {
      model: provider.model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
      stream: true,
      max_tokens: 8192,
      ...(effort ? { reasoning_effort: effort } : {}),
    }
  }
  if (provider.protocol === 'openai-responses') {
    return {
      model: provider.model,
      instructions: system || undefined,
      input: messages.map(m => ({ role: m.role, content: m.content })),
      stream: true,
      max_output_tokens: 8192,
      ...(effort ? { reasoning: { effort } } : {}),
    }
  }
  if (provider.protocol === 'anthropic') {
    return {
      model: provider.model,
      system: system || undefined,
      messages,
      stream: true,
      max_tokens: budget ? Math.max(8192, budget + 4096) : 8192,
      ...(budget ? { temperature: 1, thinking: { type: 'enabled', budget_tokens: budget } } : {}),
    }
  }
  return {
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: {
      maxOutputTokens: 8192,
      ...(budget ? { thinkingConfig: { thinkingBudget: budget, includeThoughts: true } } : {}),
    },
  }
}

export function buildRequestBody(provider, messages, system = '', reasoning = '') {
  return bodyFor(provider, messages, system, reasoning)
}

function textFrom(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => typeof part === 'string' ? part : (part?.text || '')).join('')
  return ''
}

export function extractReasoning(provider, payload) {
  if (provider.protocol === 'openai') {
    const delta = payload?.choices?.[0]?.delta
    const message = payload?.choices?.[0]?.message
    return textFrom(delta?.reasoning_content ?? delta?.reasoning ?? message?.reasoning_content ?? message?.reasoning)
  }
  if (provider.protocol === 'openai-responses') {
    if (payload?.type === 'response.reasoning_summary_text.delta' || payload?.type === 'response.reasoning_text.delta') {
      return typeof payload.delta === 'string' ? payload.delta : textFrom(payload.delta)
    }
    return ''
  }
  if (provider.protocol === 'anthropic') {
    if (payload?.type === 'content_block_delta' && payload?.delta?.type === 'thinking_delta') return textFrom(payload.delta.thinking)
    return ''
  }
  const parts = payload?.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts.filter(part => part && part.thought === true).map(part => part.text || '').join('')
}

function extractDelta(provider, payload) {
  if (provider.protocol === 'openai') {
    return textFrom(payload?.choices?.[0]?.delta?.content ?? payload?.choices?.[0]?.message?.content)
  }
  if (provider.protocol === 'openai-responses') {
    if (payload?.type === 'response.output_text.delta') return payload.delta || ''
    return textFrom(payload?.output_text)
  }
  if (provider.protocol === 'anthropic') {
    if (payload?.type === 'content_block_delta') return payload?.delta?.text || ''
    return ''
  }
  const parts = payload?.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts.filter(p => p && p.thought !== true).map(p => p.text || '').join('')
}

export async function streamCompletion({ ref, messages, system, reasoning = '', onDelta, onReasoning, signal, providers = loadCatalog() }) {
  const provider = findModel(ref, providers)
  const { url, headers } = endpointFor(provider)
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyFor(provider, messages, system, reasoning)),
    signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 500)}`)
  }
  const contentType = res.headers.get('content-type') || ''
  let full = ''
  let reasoningFull = ''
  const emit = text => { if (text) { full += text; onDelta?.(text, full) } }
  const emitReasoning = text => { if (text) { reasoningFull += text; onReasoning?.(text, reasoningFull) } }
  if (!contentType.includes('text/event-stream')) {
    const data = await res.json()
    emitReasoning(extractReasoning(provider, data))
    if (provider.protocol === 'openai') emit(textFrom(data?.choices?.[0]?.message?.content))
    else if (provider.protocol === 'openai-responses') emit(textFrom(data?.output_text) || (data?.output || []).flatMap(i => (i.content || []).filter(c => c.type === 'output_text').map(c => c.text)).join(''))
    else if (provider.protocol === 'anthropic') emit((data?.content || []).filter(b => b.type === 'text').map(b => b.text).join(''))
    else emit(extractDelta(provider, data))
    return full
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []
  const flush = () => {
    if (!dataLines.length) return
    const raw = dataLines.join('\n').trim()
    dataLines = []
    if (!raw || raw === '[DONE]') return
    try {
      const payload = JSON.parse(raw)
      emitReasoning(extractReasoning(provider, payload))
      emit(extractDelta(provider, payload))
    } catch { /* ignore partial */ }
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line === '') { flush(); continue }
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
  }
  buffer += decoder.decode()
  if (buffer) {
    if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).replace(/^ /, ''))
    else dataLines.push(buffer)
  }
  flush()
  return full
}