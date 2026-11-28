import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultMixStore, loadMixConfig, saveMixConfig } from './mix_settings.mjs'
import { loadCatalog, publicCatalog, streamCompletion } from './provider.mjs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const defaultPortFile = () => join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort')
const RUNTIME = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8')
const MAX_PROMPT = 200_000
const MAX_MESSAGES = 50

function targetPage(target) {
  try {
    const url = new URL(target.url)
    return target.type === 'page' && url.protocol === 'https:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  } catch { return false }
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const pending = new Map()
    const listeners = new Set()
    const closeListeners = new Set()
    let sequence = 0
    let opened = false
    const timer = setTimeout(() => { socket.close(); reject(new Error('CDP connect timeout')) }, 5000)
    socket.addEventListener('error', () => { clearTimeout(timer); if (!opened) reject(new Error('CDP unavailable')) }, { once: true })
    socket.addEventListener('message', event => {
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      const item = pending.get(msg.id)
      if (item) {
        clearTimeout(item.timer)
        pending.delete(msg.id)
        msg.error ? item.reject(new Error(msg.error.message || 'CDP error')) : item.resolve(msg.result)
        return
      }
      for (const listener of listeners) { try { listener(msg) } catch {} }
    })
    socket.addEventListener('close', () => {
      clearTimeout(timer)
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('CDP closed')) }
      pending.clear()
      for (const listener of closeListeners) { try { listener() } catch {} }
    })
    socket.addEventListener('open', () => {
      opened = true
      clearTimeout(timer)
      resolve({
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
        onClose(listener) { closeListeners.add(listener); return () => closeListeners.delete(listener) },
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP closed'))
          return new Promise((resolve, reject) => {
            const id = ++sequence
            const wait = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)) }, 30000)
            pending.set(id, { resolve, reject, timer: wait })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() { try { socket.close() } catch {} },
      })
    })
  })
}

export function createSupplierInjector({ getCatalog = loadCatalog, log = console.error, flushIntervalMs = 45, portFile = defaultPortFile(), mixStore = defaultMixStore() } = {}) {
  const sockets = new Map()
  const catalogSignature = new Map()
  const mixSignature = new Map()
  let stopped = false
  let busy = false
  let cdpState = 'unknown'
  let lastError = ''
  let lastRequest = null
  let installedPages = 0
  let catalogPushRevision = 0

  const note = message => {
    const text = String(message || '')
    if (text && text !== lastError) { lastError = text; log?.(`[agy-supplier] ${text}`) }
  }
  const redact = message => {
    let text = String(message || '')
    for (const provider of getCatalog()) {
      const key = provider.apiKey
      if (!key || key.length < 4) continue
      text = text.split(key).join('[REDACTED]')
      const encoded = encodeURIComponent(key)
      if (encoded !== key) text = text.split(encoded).join('[REDACTED]')
    }
    return text.slice(0, 1000)
  }

  async function evaluate(entry, expression) {
    const result = await entry.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.text || result.exceptionDetails.exception?.description || 'evaluate failed')
    return result?.result?.value
  }

  function publicModels() {
    return publicCatalog(getCatalog())
  }

  async function pushCatalog(entry, force = false) {
    const catalog = publicModels()
    const signature = JSON.stringify(catalog)
    if (!force && catalogSignature.get(entry.id) === signature && entry.lastCatalogRevision === catalogPushRevision) return
    await evaluate(entry, `globalThis.__agySupplier?.setCatalog(${JSON.stringify(catalog)}) ?? null`)
    catalogSignature.set(entry.id, signature)
    entry.lastCatalogRevision = catalogPushRevision
  }

  async function pushMixConfig(entry, force = false) {
    const cfg = loadMixConfig(mixStore)
    const signature = JSON.stringify([cfg.blindReviewMix, cfg.swarmMix])
    if (!force && mixSignature.get(entry.id) === signature) return
    await evaluate(entry, `globalThis.__agySupplier?.setMixConfig?.(${JSON.stringify(cfg)}) ?? null`)
    mixSignature.set(entry.id, signature)
  }

  async function install(entry) {
    await entry.cdp.send('Runtime.enable', {}).catch(() => {})
    await entry.cdp.send('Runtime.addBinding', { name: '__agySupplierBridge' }).catch(() => {})
    const marker = await evaluate(entry, 'globalThis.__agySupplier?.version ?? null').catch(() => null)
    if (marker !== VERSION) {
      await evaluate(entry, RUNTIME)
    }
    await pushCatalog(entry, true)
    await pushMixConfig(entry, true)
    entry.injected = true
    installedPages = [...sockets.values()].filter(x => x.injected).length
  }

  function cleanupEntry(id) {
    const entry = sockets.get(id)
    if (!entry) return
    entry.injected = false
    for (const controller of entry.aborts.values()) controller.abort(new Error('页面已关闭'))
    entry.aborts.clear()
    entry.requestMeta?.clear()
    try { entry.cdp.close() } catch {}
    sockets.delete(id)
    catalogSignature.delete(id)
    mixSignature.delete(id)
    installedPages = [...sockets.values()].filter(x => x.injected).length
  }

  async function handleRequest(entry, payload) {
    if (!payload) return
    if (payload.type === 'setMixConfig') {
      saveMixConfig({
        blindReviewMix: Boolean(payload.blindReviewMix),
        swarmMix: Boolean(payload.swarmMix),
      }, mixStore)
      for (const targetEntry of sockets.values()) {
        await pushMixConfig(targetEntry, true).catch(() => {})
      }
      return
    }
    const id = String(payload.requestId || '').slice(0, 80)
    if (!id) return
    if (payload.type === 'abort') {
      const controller = entry.aborts.get(id)
      if (controller) controller.abort(new Error('用户停止生成'))
      return
    }
    if (payload.type !== 'complete') return
    const convId = String(payload.conversationId || '').slice(0, 120)
    const ref = String(payload.ref || '')
    const messages = Array.isArray(payload.messages) ? payload.messages.slice(-MAX_MESSAGES).map(m => ({
      role: m?.role === 'assistant' ? 'assistant' : 'user',
      content: String(m?.content || '').slice(0, MAX_PROMPT),
    })).filter(m => m.content) : []
    if (!messages.length) {
      await evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, "空消息", ${JSON.stringify(convId)})`).catch(() => {})
      return
    }
    if (entry.aborts.has(id)) return

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('供应商调用超时（180 秒）')), 180_000)
    entry.aborts.set(id, controller)
    entry.requestMeta.set(id, { convId })

    const reqState = {
      id,
      ref,
      reasoning: String(payload.reasoning || ''),
      reasoningChars: 0,
      startedAt: Date.now(),
      status: 'running',
    }
    lastRequest = { ...reqState }

    let answer = ''
    let reasoningFull = ''
    let pendingDelta = ''
    let pendingReasoning = ''
    let flushTimer = null
    let flushChain = Promise.resolve()
    let finished = false

    const flushChunks = () => {
      flushTimer = null
      const d = pendingDelta
      const r = pendingReasoning
      pendingDelta = ''
      pendingReasoning = ''
      if (!d && !r) return
      flushChain = flushChain.then(async () => {
        if (finished || controller.signal.aborted) return
        if (r) {
          await evaluate(entry, `globalThis.__agySupplierHost?.reasoning(${JSON.stringify(id)}, ${JSON.stringify(r)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        }
        if (d && !finished && !controller.signal.aborted) {
          await evaluate(entry, `globalThis.__agySupplierHost?.delta(${JSON.stringify(id)}, ${JSON.stringify(d)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        }
      })
    }

    const scheduleFlush = () => {
      if (flushTimer || finished) return
      flushTimer = setTimeout(flushChunks, flushIntervalMs)
    }

    try {
      await streamCompletion({
        ref,
        messages,
        system: String(payload.system || '').slice(0, 4000),
        reasoning: String(payload.reasoning || '').slice(0, 16),
        signal: controller.signal,
        providers: getCatalog(),
        onDelta: (delta, full) => {
          answer = full
          pendingDelta += delta
          scheduleFlush()
        },
        onReasoning: (delta, full) => {
          reasoningFull = full
          reqState.reasoningChars = String(full || '').length
          pendingReasoning += delta
          scheduleFlush()
        },
      })
      finished = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      pendingDelta = ''
      pendingReasoning = ''
      await flushChain.catch(() => {})
      await evaluate(entry, `globalThis.__agySupplierHost?.complete(${JSON.stringify(id)}, ${JSON.stringify(answer)}, ${JSON.stringify(convId)}, ${JSON.stringify(reasoningFull)}) ? 1 : 0`).catch(() => {})
      lastRequest = { ...reqState, ms: Date.now() - reqState.startedAt, status: 'ok', chars: answer.length }
    } catch (error) {
      finished = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      pendingDelta = ''
      pendingReasoning = ''
      await flushChain.catch(() => {})
      const reasonMsg = controller.signal.reason?.message || ''
      const userStopped = controller.signal.aborted && reasonMsg === '用户停止生成'
      if (userStopped) {
        await evaluate(entry, `globalThis.__agySupplierHost?.stopped(${JSON.stringify(id)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        lastRequest = { ...reqState, ms: Date.now() - reqState.startedAt, status: 'stopped', chars: answer.length }
      } else {
        const rawErr = error?.name === 'AbortError' ? (reasonMsg || error.message || '请求已取消或超时') : (error?.message || error)
        const message = redact(rawErr)
        await evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, ${JSON.stringify(message)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        lastRequest = { ...reqState, ms: Date.now() - reqState.startedAt, status: 'error', error: message }
      }
    } finally {
      clearTimeout(timeout)
      entry.aborts.delete(id)
      entry.requestMeta.delete(id)
    }
  }

  async function connect(target) {
    const cdp = await connectCdp(target.webSocketDebuggerUrl)
    const entry = {
      id: target.id,
      title: target.title || '',
      url: target.url || '',
      cdp,
      injected: false,
      aborts: new Map(),
      requestMeta: new Map(),
      lastCatalogRevision: -1,
    }
    entry.cdp.onEvent(message => {
      if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== '__agySupplierBridge') return
      let payload
      try { payload = JSON.parse(message.params.payload || '') } catch { return }
      void handleRequest(entry, payload)
    })
    entry.cdp.onClose(() => {
      if (sockets.get(target.id) === entry) cleanupEntry(target.id)
    })
    sockets.set(target.id, entry)
    await install(entry)
    return entry
  }

  async function pages() {
    let port
    try {
      port = readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim()
    } catch {
      cdpState = 'missing'
      note(`DevToolsActivePort 不存在：${portFile}`)
      return []
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const list = await response.json()
      cdpState = 'ok'
      return list.filter(targetPage).filter(t => t.webSocketDebuggerUrl)
    } catch (error) {
      cdpState = 'unreachable'
      note(`CDP 页面列表读取失败：${error?.message || error}`)
      return []
    }
  }

  async function tick() {
    if (stopped || busy) return
    busy = true
    try {
      const list = await pages()
      const ids = new Set(list.map(t => t.id))
      for (const id of [...sockets.keys()]) {
        if (!ids.has(id)) cleanupEntry(id)
      }
      let hadError = false
      for (const target of list) {
        if (stopped) break
        try {
          let entry = sockets.get(target.id)
          if (!entry) {
            entry = await connect(target)
            continue
          }
          entry.title = target.title || entry.title
          entry.url = target.url || entry.url
          const marker = await evaluate(entry, 'globalThis.__agySupplier?.version ?? null').catch(() => null)
          if (marker !== VERSION) {
            entry.injected = false
            catalogSignature.delete(entry.id)
            mixSignature.delete(entry.id)
            entry.lastCatalogRevision = -1
            await install(entry)
          } else {
            await pushCatalog(entry)
            await pushMixConfig(entry)
          }
        } catch (error) {
          hadError = true
          cleanupEntry(target.id)
          note(redact(error))
        }
      }
      if (!hadError && list.length > 0) lastError = ''
      installedPages = [...sockets.values()].filter(x => x.injected).length
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => void tick(), 1500)
  timer.unref?.()
  void tick()

  return {
    setCatalog() { catalogPushRevision++; void tick() },
    syncMixConfig() {
      for (const entry of sockets.values()) {
        void pushMixConfig(entry, true).catch(() => {})
      }
    },
    stop() {
      stopped = true
      clearInterval(timer)
      for (const entry of [...sockets.values()]) {
        for (const [id, controller] of entry.aborts.entries()) {
          const convId = entry.requestMeta.get(id)?.convId || ''
          void evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, "插件服务已重启或停止，请重试", ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
          controller.abort(new Error('插件服务已重启或停止，请重试'))
        }
        entry.aborts.clear()
        entry.requestMeta.clear()
        setTimeout(() => { try { entry.cdp.close() } catch {} }, 40).unref?.()
      }
      sockets.clear()
      catalogSignature.clear()
      mixSignature.clear()
      installedPages = 0
    },
    status() {
      const pub = publicCatalog(getCatalog())
      return {
        version: VERSION,
        cdpState,
        installedPages,
        pages: [...sockets.values()].map(entry => ({ id: entry.id, title: entry.title, injected: entry.injected })),
        models: pub.reduce((count, p) => count + p.models.length, 0),
        providers: pub.map(p => ({ id: p.id, name: p.name, protocol: p.protocol, models: p.models.length })),
        mixConfig: loadMixConfig(mixStore),
        lastRequest,
        lastError,
        portFile,
      }
    },
  }
}
