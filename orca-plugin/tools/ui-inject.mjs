#!/usr/bin/env node
/**
 * Powertools UI injector.
 *
 * Orca's plugin API cannot touch the main chat/sidebar DOM, so this standalone
 * script talks to Orca's Chromium DevTools Protocol endpoint and injects
 * `powertools-ui.css` plus any custom CSS from the plugin's UI config.
 *
 * Requirements:
 *   - Orca must be started with `--remote-debugging-port=0`, which writes
 *     `<userDataDir>/DevToolsActivePort`.
 *   - The port is localhost-only. This script never sends data anywhere.
 *
 * Usage:
 *   node ui-inject.mjs --watch        # attach, apply, watch config changes
 *   node ui-inject.mjs --once         # apply once and exit
 *   node ui-inject.mjs --remove       # remove the injected styles
 *   node ui-inject.mjs --status       # print the last injector status
 *   node ui-inject.mjs --launch       # start Orca with a debug port, then watch
 *   node ui-inject.mjs --restart      # close Orca, start it with a debug port, watch
 *
 * `--restart` closes Orca and every agent running in it. Use it only when you
 * are ready for the current chat to end.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, watchFile, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'

const HERE = dirname(fileURLToPath(import.meta.url))
const CSS_PATH = join(HERE, 'powertools-ui.css')
const DEFAULT_CONFIG = {
  version: 1,
  compact: true,
  userBubble: true,
  composerBeam: true,
  sidebarBeam: true,
  customCss: '',
  beamPalette: 'aurora',
  beamSpeed: 1,
  beamWidth: 2,
  beamIdleFade: true,
  sidebarStyle: 'sweep',
  sidebarPalette: 'sync',
  compactFontSize: 13,
  compactLineHeight: 1.3,
  compactFontWeight: 400,
  compactCodeFontSize: 12,
  compactGap: 4,
  compactParagraphGap: 0.25,
  bubblePreset: 'ocean',
  bubbleColor: '#2563eb',
  bubbleOpacity: 35,
  bubbleBorder: true,
  updatedAt: 0
}

function defaultUserDataDir() {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
  switch (process.platform) {
    case 'win32':
      return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'orca')
    default:
      return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
  }
}

const USER_DATA_DIR = defaultUserDataDir()
const DATA_DIR = join(USER_DATA_DIR, 'agy-powertools')
const CONFIG_PATH = join(DATA_DIR, 'ui-config.json')
const STATUS_PATH = join(DATA_DIR, 'ui-status.json')
const PORT_PATH = join(USER_DATA_DIR, 'DevToolsActivePort')

const log = (...args) => console.log('[powertools-ui]', ...args)

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function readConfig() {
  const raw = readJson(CONFIG_PATH, {})
  return {
    ...DEFAULT_CONFIG,
    ...(typeof raw === 'object' && raw ? raw : {}),
    version: 1
  }
}

function writeStatus(status) {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })
    writeFileSync(STATUS_PATH, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
  } catch (error) {
    log('写入状态失败：', error instanceof Error ? error.message : String(error))
  }
}

function readPort() {
  try {
    const [port] = readFileSync(PORT_PATH, 'utf8').split(/\r?\n/)
    const value = Number(port)
    return Number.isInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

async function listPages(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2500)
  })
  if (!response.ok) throw new Error(`DevTools HTTP ${response.status}`)
  const targets = await response.json()
  return targets.filter(
    (target) =>
      target.type === 'page' &&
      (String(target.url).includes('/renderer/index.html') || String(target.title) === 'Orca')
  )
}

class CdpClient {
  constructor(url) {
    this.url = url
    this.seq = 0
    this.pending = new Map()
    this.closed = false
    this.bootstrapAdded = false
    this.ws = new WebSocket(url)
    this.ws.onmessage = (event) => this.onMessage(event)
    this.ws.onclose = () => this.onClose()
    this.ws.onerror = () => this.onClose()
  }

  onMessage(event) {
    let message
    try {
      message = JSON.parse(event.data)
    } catch {
      return
    }
    if (!message.id || !this.pending.has(message.id)) return
    const { resolve, reject } = this.pending.get(message.id)
    this.pending.delete(message.id)
    if (message.error) reject(new Error(JSON.stringify(message.error)))
    else resolve(message.result)
  }

  onClose() {
    if (this.closed) return
    this.closed = true
    for (const { reject } of this.pending.values()) reject(new Error('CDP connection closed'))
    this.pending.clear()
  }

  async open() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 5000)
      this.ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      this.ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('CDP connect failed'))
      }
    })
    await this.send('Runtime.enable')
    await this.send('Page.enable')
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    try {
      this.ws.close()
    } catch {
      // Already closed.
    }
    this.onClose()
  }
}

function enabled(config) {
  return Boolean(
    config.compact ||
      config.userBubble ||
      config.composerBeam ||
      config.sidebarBeam ||
      String(config.customCss || '').trim()
  )
}

const BEAM_PALETTES = {
  gemini: ['#4285f4', '#9b72cb', '#d96570'],
  aurora: ['#22d3ee', '#a78bfa', '#34d399'],
  colorful: ['#f43f5e', '#f59e0b', '#22c55e'],
  neon: ['#00f5ff', '#ff00e5', '#a3ff00'],
  accent: ['#7c9cff', '#c084fc', '#22d3ee'],
  quota: ['#f59e0b', '#ef4444', '#22c55e']
}

const SIDEBAR_PALETTES = {
  sync: ['#7c9cff', '#c084fc', '#22d3ee'],
  gemini: ['#4285f4', '#9b72cb', '#d96570'],
  aurora: ['#22d3ee', '#a78bfa', '#34d399'],
  colorful: ['#f43f5e', '#f59e0b', '#22c55e'],
  neon: ['#00f5ff', '#ff00e5', '#a3ff00'],
  accent: ['#7c9cff', '#c084fc', '#22d3ee']
}

const BUBBLE_PRESETS = {
  accent: '#6366f1',
  slate: '#64748b',
  ocean: '#2563eb',
  sage: '#16a34a',
  sand: '#d97706',
  plum: '#9333ea',
  custom: '#2563eb'
}

const CSS_VARS = [
  '--pt-compact-font-size',
  '--pt-compact-line-height',
  '--pt-compact-font-weight',
  '--pt-compact-code-font-size',
  '--pt-compact-gap',
  '--pt-compact-paragraph-gap',
  '--pt-bubble-color',
  '--pt-bubble-opacity',
  '--pt-bubble-border',
  '--pt-bubble-text',
  '--pt-beam-a',
  '--pt-beam-b',
  '--pt-beam-c',
  '--pt-beam-speed',
  '--pt-beam-width',
  '--pt-sidebar-a',
  '--pt-sidebar-b',
  '--pt-sidebar-c'
]

function isLightColor(hex) {
  const value = String(hex || '').replace('#', '')
  if (value.length !== 6) return false
  const r = parseInt(value.slice(0, 2), 16)
  const g = parseInt(value.slice(2, 4), 16)
  const b = parseInt(value.slice(4, 6), 16)
  return (r * 299 + g * 587 + b * 114) / 1000 > 150
}

const COMPOSER_OBSERVER_SOURCE = `(() => {
  if (window.__powertoolsComposerObserver) {
    window.__powertoolsComposerObserver.sync();
    return;
  }
  const root = document.documentElement;
  let scheduled = false;
  const editor = () => document.querySelector('[data-native-chat-prompt-editor="true"]');
  const valueOf = (el) =>
    el ? String(el.textContent || '').replace(/[\\u200b\\u200c\\u200d\\ufeff]/g, '').trim() : '';
  let idleTimer = 0;
  const sync = () => {
    const hasContent = Boolean(valueOf(editor()));
    root.dataset.powertoolsComposerTyping = hasContent ? 'on' : 'off';
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = 0;
    }
    if (hasContent) {
      delete root.dataset.powertoolsComposerIdle;
      idleTimer = setTimeout(() => {
        idleTimer = 0;
        if (root.dataset.powertoolsComposerTyping === 'on') {
          root.dataset.powertoolsComposerIdle = 'on';
        }
      }, 1200);
    } else {
      delete root.dataset.powertoolsComposerIdle;
    }
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    // A microtask runs even while the window is hidden, where requestAnimationFrame is paused.
    queueMicrotask(() => {
      scheduled = false;
      sync();
    });
  };
  const events = ['input', 'keyup', 'keydown', 'paste', 'cut', 'compositionend', 'focusin', 'focusout'];
  for (const name of events) document.addEventListener(name, schedule, true);
  const observer = new MutationObserver(schedule);
  // documentElement exists before body; observing body from an early apply can throw.
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  window.__powertoolsComposerObserver = {
    sync,
    dispose() {
      for (const name of events) document.removeEventListener(name, schedule, true);
      observer.disconnect();
      scheduled = false;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = 0;
      }
      delete root.dataset.powertoolsComposerTyping;
      delete root.dataset.powertoolsComposerIdle;
      delete window.__powertoolsComposerObserver;
    }
  };
  sync();
})()`

/**
 * Runs on every new document. The current page is updated directly; this
 * bootstrap replays the latest config after a reload. Removal clears the
 * localStorage keys, so the bootstrap becomes a no-op.
 */
const BOOTSTRAP_SOURCE = `(() => {
  try {
    const css = localStorage.getItem('powertools-ui-css');
    if (!css) return;
    const attrs = JSON.parse(localStorage.getItem('powertools-ui-attrs') || '{}');
    const vars = JSON.parse(localStorage.getItem('powertools-ui-vars') || '{}');
    const root = document.documentElement;
    for (const [key, value] of Object.entries(attrs)) root.dataset[key] = value;
    for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value);
    let style = document.getElementById('powertools-ui-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'powertools-ui-style';
      document.head.append(style);
    }
    style.textContent = css;
  } catch {
    /* localStorage can be unavailable; the direct apply still works. */
  }
})()
;${COMPOSER_OBSERVER_SOURCE}`

function buildSource(config) {
  if (!enabled(config)) {
    return `(() => {
      try {
        localStorage.removeItem('powertools-ui-css');
        localStorage.removeItem('powertools-ui-attrs');
        localStorage.removeItem('powertools-ui-vars');
      } catch {}
      document.getElementById('powertools-ui-style')?.remove();
      window.__powertoolsComposerObserver?.dispose?.();
      const root = document.documentElement;
      for (const key of ['powertoolsUi','powertoolsCompact','powertoolsBubble','powertoolsComposer','powertoolsSidebar','powertoolsSidebarStyle','powertoolsBeamPalette','powertoolsBubblePreset','powertoolsComposerTyping','powertoolsComposerIdle','powertoolsBeamIdleFade']) {
        delete root.dataset[key];
      }
      for (const key of ${JSON.stringify(CSS_VARS)}) root.style.removeProperty(key);
      return true;
    })()`
  }

  const base = readFileSync(CSS_PATH, 'utf8')
  const css = `${base}\n${String(config.customCss || '')}`
  const on = (value) => (value ? 'on' : 'off')
  const beam = BEAM_PALETTES[config.beamPalette] ?? BEAM_PALETTES.aurora
  const sidebar = SIDEBAR_PALETTES[config.sidebarPalette] ?? SIDEBAR_PALETTES.sync
  const bubbleColor =
    config.bubblePreset === 'custom'
      ? config.bubbleColor
      : (BUBBLE_PRESETS[config.bubblePreset] ?? BUBBLE_PRESETS.ocean)
  const bubbleText = isLightColor(bubbleColor) ? '#111827' : '#ffffff'
  const vars = {
    '--pt-compact-font-size': `${config.compactFontSize}px`,
    '--pt-compact-line-height': String(config.compactLineHeight),
    '--pt-compact-font-weight': String(config.compactFontWeight),
    '--pt-compact-code-font-size': `${config.compactCodeFontSize}px`,
    '--pt-compact-gap': `${config.compactGap}px`,
    '--pt-compact-paragraph-gap': `${config.compactParagraphGap}em`,
    '--pt-bubble-color': bubbleColor,
    '--pt-bubble-opacity': `${config.bubbleOpacity}%`,
    '--pt-bubble-border': config.bubbleBorder ? bubbleColor : 'transparent',
    '--pt-bubble-text': bubbleText,
    '--pt-beam-a': beam[0],
    '--pt-beam-b': beam[1],
    '--pt-beam-c': beam[2],
    '--pt-beam-speed': String(config.beamSpeed),
    '--pt-beam-width': `${config.beamWidth}px`,
    '--pt-sidebar-a': sidebar[0],
    '--pt-sidebar-b': sidebar[1],
    '--pt-sidebar-c': sidebar[2]
  }
  const attrs = {
    powertoolsUi: 'on',
    powertoolsCompact: on(config.compact),
    powertoolsBubble: on(config.userBubble),
    powertoolsComposer: on(config.composerBeam),
    powertoolsSidebar: on(config.sidebarBeam),
    powertoolsSidebarStyle: config.sidebarStyle,
    powertoolsBeamPalette: config.beamPalette,
    powertoolsBubblePreset: config.bubblePreset,
    powertoolsBeamIdleFade: on(config.beamIdleFade)
  }
  return `(() => {
    try {
      localStorage.setItem('powertools-ui-css', ${JSON.stringify(css)});
      localStorage.setItem('powertools-ui-attrs', ${JSON.stringify(JSON.stringify(attrs))});
      localStorage.setItem('powertools-ui-vars', ${JSON.stringify(JSON.stringify(vars))});
    } catch {}
    const root = document.documentElement;
    for (const [key, value] of Object.entries(${JSON.stringify(attrs)})) root.dataset[key] = value;
    for (const [key, value] of Object.entries(${JSON.stringify(vars)})) root.style.setProperty(key, value);
    let style = document.getElementById('powertools-ui-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'powertools-ui-style';
      document.head.append(style);
    }
    style.textContent = ${JSON.stringify(css)};
    return true;
  })()
  ;${COMPOSER_OBSERVER_SOURCE}`
}

async function applyToClient(client, config) {
  await client.send('Runtime.evaluate', { expression: buildSource(config), returnByValue: true })
  if (enabled(config) && !client.bootstrapAdded) {
    await client
      .send('Page.addScriptToEvaluateOnNewDocument', { source: BOOTSTRAP_SOURCE })
      .then(() => {
        client.bootstrapAdded = true
      })
      .catch(() => {})
  }
}

async function connectAll(port, config) {
  const pages = await listPages(port)
  const clients = []
  for (const page of pages) {
    const client = new CdpClient(page.webSocketDebuggerUrl)
    try {
      await client.open()
      await applyToClient(client, config)
      clients.push(client)
    } catch (error) {
      client.close()
      log(`目标 ${page.url}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  writeStatus({
    connected: clients.length > 0,
    appliedAt: Date.now(),
    targets: clients.length,
    error: clients.length > 0 ? null : '没有可注入的渲染目标',
    version: process.env.ORCA_APP_VERSION ?? null
  })
  return clients
}

async function removeAll(port) {
  const pages = await listPages(port)
  for (const page of pages) {
    const client = new CdpClient(page.webSocketDebuggerUrl)
    try {
      await client.open()
      await client.send('Runtime.evaluate', {
        expression: buildSource({
          ...DEFAULT_CONFIG,
          compact: false,
          userBubble: false,
          composerBeam: false,
          sidebarBeam: false,
          customCss: ''
        }),
        returnByValue: true
      })
    } catch (error) {
      log(`移除 ${page.url}：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      client.close()
    }
  }
  writeStatus({ connected: false, appliedAt: Date.now(), targets: 0, error: null, version: process.env.ORCA_APP_VERSION ?? null })
}

function orcaExecutable() {
  if (process.env.ORCA_EXE) return process.env.ORCA_EXE
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'Orca.exe')
  }
  if (process.platform === 'darwin') return '/Applications/Orca.app/Contents/MacOS/Orca'
  return '/usr/bin/orca'
}

function findMainOrcaPid() {
  if (process.platform !== 'win32') return null
  try {
    const script = `Get-CimInstance Win32_Process -Filter "Name='Orca.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '--user-data-dir=' } | Select-Object -ExpandProperty ProcessId`
    const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8'
    }).trim()
    const pid = Number(output.split(/\s+/)[0])
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function killOrca(pid) {
  log(`正在关闭 Orca（PID ${pid}）…`)
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    process.kill(pid, 'SIGTERM')
  }
}

function spawnOrca() {
  const exe = orcaExecutable()
  if (!existsSync(exe)) throw new Error(`找不到 Orca 可执行文件：${exe}`)
  log(`正在启动 ${exe}（--remote-debugging-port=0）`)
  const child = spawn(exe, ['--remote-debugging-port=0'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  })
  child.unref()
}

async function waitForPort(timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const port = readPort()
    if (port) {
      try {
        const pages = await listPages(port)
        if (pages.length > 0) return port
      } catch {
        // Renderer not ready yet.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`Orca 在 ${timeoutMs}ms 内没有暴露调试端口`)
}

async function ensurePort({ restart }) {
  const existing = readPort()
  if (existing) {
    try {
      const pages = await listPages(existing)
      if (pages.length > 0) return existing
    } catch {
      // Stale port file.
    }
  }

  const pid = findMainOrcaPid()
  if (pid && !restart) {
    throw new Error(
      'Orca 正在运行但没有调试端口。请退出 Orca 后使用 --launch，或用 --restart 关闭并重启它。'
    )
  }
  if (pid && restart) {
    killOrca(pid)
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  try {
    unlinkSync(PORT_PATH)
  } catch {
    // No stale port file.
  }
  spawnOrca()
  return waitForPort()
}

/**
 * Spawn a detached, hidden helper that relaunches Orca with the debug port.
 * It must not be a child of Orca, or taskkill /T would kill it before it can
 * start the new instance; on Windows the helper is created through WMI.
 */
function spawnRelaunchHelper() {
  const node = process.execPath
  const script = fileURLToPath(import.meta.url)
  const inner = `$env:ELECTRON_RUN_AS_NODE='1'\n& '${node.replace(/'/g, "''")}' '${script.replace(/'/g, "''")}' --relaunch-only`

  if (process.platform === 'win32') {
    const encoded = Buffer.from(inner, 'utf16le').toString('base64')
    const ps = [
      `$cmd = "powershell.exe -NoProfile -WindowStyle Hidden -EncodedCommand ${encoded}"`,
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } | Out-Null'
    ].join('; ')
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      stdio: 'ignore',
      windowsHide: true
    })
    return
  }

  spawn(node, [script, '--relaunch-only'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  }).unref()
}

async function watchLoop({ restart, launch, autoRestart, autoRelaunch = false }) {
  let clients = []
  let currentPort = null
  let stopping = false
  let lastAutoRestart = 0
  let lastRelaunch = 0
  const canRestart = restart || autoRestart

  const connectCurrent = async () => {
    let port = readPort()
    if (!port) {
      if (autoRelaunch && Date.now() - lastRelaunch > 60_000 && findMainOrcaPid()) {
        lastRelaunch = Date.now()
        spawnRelaunchHelper()
        throw new Error('Orca 未带调试端口，正在后台重启 Orca…')
      }
      if (canRestart) {
        port = await ensurePort({ restart: true })
      } else if (launch) {
        port = await ensurePort({ restart: false })
      } else {
        throw new Error('未检测到调试端口；请用 --restart 或 --launch 启动 Orca。')
      }
    }

    try {
      clients = await connectAll(port, readConfig())
      if (clients.length === 0 && canRestart) {
        throw new Error('没有可注入的渲染目标')
      }
      currentPort = port
      log(`已连接 ${clients.length} 个渲染目标（端口 ${port}）`)
    } catch (error) {
      if (autoRelaunch && Date.now() - lastRelaunch > 60_000 && findMainOrcaPid()) {
        lastRelaunch = Date.now()
        spawnRelaunchHelper()
        throw new Error('Orca 未带调试端口，正在后台重启 Orca…')
      }
      if (!canRestart) throw error
      if (Date.now() - lastAutoRestart < 15000) throw error
      lastAutoRestart = Date.now()
      log(`端口 ${port} 连接失败，准备重启 Orca：${error instanceof Error ? error.message : String(error)}`)
      port = await ensurePort({ restart: true })
      clients = await connectAll(port, readConfig())
      currentPort = port
      log(`已连接 ${clients.length} 个渲染目标（端口 ${port}）`)
    }
  }

  const reconnect = async () => {
    if (stopping) return
    try {
      await connectCurrent()
    } catch (error) {
      writeStatus({
        connected: false,
        appliedAt: null,
        targets: 0,
        error: error instanceof Error ? error.message : String(error),
        version: process.env.ORCA_APP_VERSION ?? null
      })
      log(`连接失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  await reconnect()

  watchFile(CONFIG_PATH, { interval: 800 }, async () => {
    const next = readConfig()
    log('配置已变化，重新注入')
    if (clients.length === 0) {
      await reconnect()
      return
    }
    for (const client of clients) {
      if (client.closed) {
        await reconnect()
        break
      }
      try {
        await applyToClient(client, next)
      } catch (error) {
        log(`注入失败：${error instanceof Error ? error.message : String(error)}`)
        await reconnect()
        break
      }
    }
    writeStatus({
      connected: clients.length > 0,
      appliedAt: Date.now(),
      targets: clients.length,
      error: null,
      version: process.env.ORCA_APP_VERSION ?? null
    })
  })

  const timer = setInterval(async () => {
    if (clients.length === 0 || clients.some((client) => client.closed)) {
      await reconnect()
      return
    }
    // Orca was restarted with a new --remote-debugging-port=0, so its port
    // changed while the old page target is still around.
    const port = readPort()
    if (port && port !== currentPort) {
      log(`检测到新的调试端口 ${port}，重新连接…`)
      for (const client of clients) client.close()
      clients = []
      await reconnect()
    }
  }, 3000)

  const stop = () => {
    stopping = true
    clearInterval(timer)
    for (const client of clients) client.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

function usage() {
  console.log(`Powertools 界面注入器

用法：
  node ui-inject.mjs --watch        连接、注入并监听配置变化
  node ui-inject.mjs --watch --auto-restart
                                    发现 Orca 没有调试端口时自动关闭并重启
  node ui-inject.mjs --once         注入一次后退出
  node ui-inject.mjs --remove       移除已注入的样式
  node ui-inject.mjs --status       打印上次注入状态
  node ui-inject.mjs --launch       带调试端口启动 Orca，然后监听
  node ui-inject.mjs --restart      关闭 Orca，带调试端口重启，然后监听

环境变量：
  ORCA_USER_DATA_PATH   覆盖 Orca 用户数据目录
  ORCA_EXE              覆盖 Orca 可执行文件路径
`)
}

async function main() {
  if (workerData?.mode === 'worker') {
    parentPort?.on('message', async (message) => {
      if (message?.type !== 'dispose') return
      const port = readPort()
      if (port) await removeAll(port).catch(() => {})
      process.exit(0)
    })
    // Never relaunch Orca automatically from inside its own plugin worker: a
    // failed or racing relaunch can make Orca open and exit in a loop. The
    // worker thread only attaches when Orca already has a debug port; use the
    // desktop Orca (Powertools) shortcut (or --restart manually) otherwise.
    await watchLoop({ restart: false, launch: false, autoRestart: false, autoRelaunch: false })
    return
  }

  const args = new Set(process.argv.slice(2))
  if (args.has('--relaunch-only')) {
    // Give the current chat a moment to receive its final message before the
    // parent Orca process is closed.
    await new Promise((resolve) => setTimeout(resolve, 5000))
    const port = await ensurePort({ restart: true })
    console.log(`[powertools-ui] Orca 已带调试端口重启：${port}`)
    return
  }
  if (args.has('--help') || args.has('-h')) {
    usage()
    return
  }
  if (args.has('--status')) {
    console.log(JSON.stringify(readJson(STATUS_PATH, { connected: false }), null, 2))
    return
  }
  if (args.has('--remove')) {
    const port = readPort()
    if (!port) throw new Error('Orca 没有以调试端口运行，无需移除。')
    await removeAll(port)
    log('已移除注入的界面修改')
    return
  }

  const restart = args.has('--restart')
  const launch = args.has('--launch')
  const autoRestart = args.has('--auto-restart')

  if (args.has('--once')) {
    const port = await ensurePort({ restart })
    const clients = await connectAll(port, readConfig())
    log(`已注入 ${clients.length} 个渲染目标`)
    for (const client of clients) client.close()
    return
  }

  await watchLoop({ restart, launch, autoRestart })
}

main().catch((error) => {
  console.error('[powertools-ui]', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
