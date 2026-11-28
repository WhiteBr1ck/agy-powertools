import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadCatalog, publicCatalog, streamCompletion } from './provider.mjs'

const PORT_FILE = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort')
const RUNTIME = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8')
const MAX_PROMPT = 200_000
const MAX_MESSAGES = 50

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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
    let sequence = 0
    const timer = setTimeout(() => { socket.close(); reject(new Error('CDP connect timeout')) }, 5000)
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP unavailable')) }, { once: true })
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
    })
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve({
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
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

export function createSupplierInjector({ getCatalog = loadCatalog, log = console.error } = {}) {
  const sockets = new Map()
  const catalogSignature = new Map()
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
      if (provider.apiKey && provider.apiKey.length >= 4) text = text.split(provider.apiKey).join('[REDACTED]')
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

  async function install(entry) {
    await entry.cdp.send('Runtime.enable', {}).catch(() => {})
    await entry.cdp.send('Runtime.addBinding', { name: '__agySupplierBridge' }).catch(() => {})
    const marker = await evaluate(entry, 'globalThis.__agySupplier?.version ?? null').catch(() => null)
    if (marker !== '1.1.1') {
      await evaluate(entry, RUNTIME)
    }
    await pushCatalog(entry, true)
    entry.injected = true
    installedPages = [...sockets.values()].filter(x => x.injected).length
  }

  async function handleRequest(entry, payload) {
    if (!payload) return
    const id = String(payload.requestId || '').slice(0, 80)
    if (!id) return
    if (payload.type === 'abort') {
      const controller = entry.aborts.get(id)
      if (controller) controller.abort(new Error('用户停止生成'))
      return
    }
    if (payload.type !== 'complete') return
    const ref = String(payload.ref || '')
    const messages = Array.isArray(payload.messages) ? payload.messages.slice(-MAX_MESSAGES).map(m => ({
      role: m?.role === 'assistant' ? 'assistant' : 'user',
      content: String(m?.content || '').slice(0, MAX_PROMPT),
    })).filter(m => m.content) : []
    if (!messages.length) {
      await evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, "空消息")`).catch(() => {})
      return
    }
    if (entry.aborts.has(id)) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('供应商调用超时（180 秒）')), 180_000)
    entry.aborts.set(id, controller)
    lastRequest = { id, ref, reasoning: String(payload.reasoning || ''), startedAt: Date.now(), status: 'running' }
    let answer = ''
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
          void evaluate(entry, `globalThis.__agySupplierHost?.delta(${JSON.stringify(id)}, ${JSON.stringify(delta)}) ? 1 : 0`).catch(() => {})
        },
        onReasoning: (delta, full) => {
          void evaluate(entry, `globalThis.__agySupplierHost?.reasoning(${JSON.stringify(id)}, ${JSON.stringify(delta)}) ? 1 : 0`).catch(() => {})
          if (lastRequest?.id === id) lastRequest.reasoningChars = String(full || '').length
        },
      })
      await evaluate(entry, `globalThis.__agySupplierHost?.complete(${JSON.stringify(id)}, ${JSON.stringify(answer)}) ? 1 : 0`)
      lastRequest = { id, ref, reasoning: lastRequest.reasoning, reasoningChars: lastRequest.reasoningChars || 0, startedAt: lastRequest.startedAt, ms: Date.now() - lastRequest.startedAt, status: 'ok', chars: answer.length }
    } catch (error) {
      const userStopped = controller.signal.aborted && controller.signal.reason?.message === '用户停止生成'
      if (userStopped) {
        await evaluate(entry, `globalThis.__agySupplierHost?.stopped(${JSON.stringify(id)}) ? 1 : 0`).catch(() => {})
        lastRequest = { id, ref, reasoning: lastRequest.reasoning, reasoningChars: lastRequest.reasoningChars || 0, startedAt: lastRequest.startedAt, ms: Date.now() - lastRequest.startedAt, status: 'stopped', chars: answer.length }
      } else {
        const message = redact(error?.name === 'AbortError' ? (error.message || '请求已取消或超时') : (error?.message || error))
        await evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, ${JSON.stringify(message)}) ? 1 : 0`).catch(() => {})
        lastRequest = { id, ref, reasoning: lastRequest.reasoning, reasoningChars: lastRequest.reasoningChars || 0, startedAt: lastRequest.startedAt, ms: Date.now() - lastRequest.startedAt, status: 'error', error: message }
      }
    } finally {
      clearTimeout(timeout)
      entry.aborts.delete(id)
    }
  }

  async function connect(target) {
    const cdp = await connectCdp(target.webSocketDebuggerUrl)
    const entry = { id: target.id, title: target.title || '', url: target.url || '', cdp, injected: false, aborts: new Map(), lastCatalogRevision: -1 }
    entry.cdp.onEvent(message => {
      if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== '__agySupplierBridge') return
      let payload
      try { payload = JSON.parse(message.params.payload || '') } catch { return }
      void handleRequest(entry, payload)
    })
    sockets.set(target.id, entry)
    await install(entry)
    return entry
  }

  async function pages() {
    let port
    try {
      port = readFileSync(PORT_FILE, 'utf8').split(/\r?\n/)[0].trim()
    } catch {
      cdpState = 'missing'
      note(`DevToolsActivePort 不存在：${PORT_FILE}`)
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
      for (const [id, entry] of sockets) {
        if (!ids.has(id)) {
          for (const controller of entry.aborts.values()) controller.abort(new Error('页面已关闭'))
          try { entry.cdp.close() } catch {}
          sockets.delete(id)
        }
      }
      for (const target of list) {
        if (stopped) break
        try {
          let entry = sockets.get(target.id)
          if (!entry) entry = await connect(target)
          entry.title = target.title || entry.title
          entry.url = target.url || entry.url
          const marker = await evaluate(entry, 'globalThis.__agySupplier?.version ?? null').catch(() => null)
          if (marker !== '1.1.1') {
            entry.injected = false
            catalogSignature.delete(entry.id)
            entry.lastCatalogRevision = -1
            await install(entry)
          } else {
            await pushCatalog(entry)
          }
          lastError = ''
        } catch (error) {
          const entry = sockets.get(target.id)
          if (entry) { entry.injected = false; try { entry.cdp.close() } catch {}; sockets.delete(target.id); catalogSignature.delete(target.id) }
          note(redact(error))
        }
      }
      installedPages = [...sockets.values()].filter(x => x.injected).length
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => void tick(), 1500)
  void tick()

  return {
    setCatalog() { catalogPushRevision++; void tick() },
    stop() {
      stopped = true
      clearInterval(timer)
      for (const entry of sockets.values()) {
        for (const controller of entry.aborts.values()) controller.abort(new Error('sidecar stopping'))
        try { entry.cdp.close() } catch {}
      }
      sockets.clear()
    },
    status() {
      return {
        cdpState,
        installedPages,
        pages: [...sockets.values()].map(entry => ({ id: entry.id, title: entry.title, injected: entry.injected })),
        models: publicCatalog(getCatalog()).reduce((count, p) => count + p.models.length, 0),
        providers: publicCatalog(getCatalog()).map(p => ({ id: p.id, name: p.name, protocol: p.protocol, models: p.models.length })),
        lastRequest,
        lastError,
        portFile: PORT_FILE,
      }
    },
  }
}