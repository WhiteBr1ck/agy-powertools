import type { OrcaWorkerApi } from 'orca/worker'
import type { DashboardSnapshot, UiState } from './protocol'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { formatCompact, readSnapshot } from './data/orca-db'
import { readUiConfig, readUiStatus, writeUiConfig } from './ui/config'

const INJECTOR_PATH = fileURLToPath(new URL('../tools/ui-inject.mjs', import.meta.url))
const LAUNCH_COMMAND = `"${process.execPath}" --remote-debugging-port=0`

let timer: ReturnType<typeof setInterval> | undefined
let disposed = false
let uiWorker: Worker | undefined
let uiDisposed = false

function isChinese(language: unknown): boolean {
  return !String(language ?? '').toLowerCase().startsWith('en')
}

function summaryText(snapshot: DashboardSnapshot, language: unknown): string {
  if (!snapshot.available) {
    return `Powertools: ${snapshot.reason ?? 'unavailable'} (${snapshot.dbPath})`
  }

  if (isChinese(language)) {
    return [
      `Powertools：${snapshot.sessions} 会话`,
      `${snapshot.turns} 轮`,
      `输入 ${formatCompact(snapshot.totals.inputTokens)}`,
      `输出 ${formatCompact(snapshot.totals.outputTokens)}`,
      `缓存 ${formatCompact(snapshot.totals.cacheReadTokens)}`
    ].join(' · ')
  }

  return [
    `Powertools: ${snapshot.sessions} sessions`,
    `${snapshot.turns} turns`,
    `${formatCompact(snapshot.totals.inputTokens)} in`,
    `${formatCompact(snapshot.totals.outputTokens)} out`,
    `cache ${formatCompact(snapshot.totals.cacheReadTokens)}`
  ].join(' · ')
}

async function refreshStatusBar(orca: OrcaWorkerApi): Promise<void> {
  try {
    const snapshot = readSnapshot()
    const text = snapshot.available
      ? `Token ${formatCompact(snapshot.totals.totalTokens)}`
      : 'Token --'
    const cost =
      snapshot.totals.costUsd !== null ? ` · $${snapshot.totals.costUsd.toFixed(2)}` : ''
    await orca.host.call('statusBar.update', {
      id: 'quota',
      text,
      tone: snapshot.available ? 'accent' : 'neutral',
      tooltip: snapshot.available
        ? `${snapshot.totals.requests} 次请求 · ${formatCompact(snapshot.totals.totalTokens)} Token${cost}`
        : 'Powertools：未找到 Orca 会话数据库'
    })
  } catch (error) {
    orca.log(`状态栏更新失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function currentUiState(): UiState {
  return {
    config: readUiConfig(),
    status: readUiStatus(),
    injectorPath: INJECTOR_PATH,
    launchCommand: LAUNCH_COMMAND
  }
}

async function refreshUiStatusBar(orca: OrcaWorkerApi): Promise<void> {
  try {
    const config = readUiConfig()
    const status = readUiStatus()
    await orca.host.call('statusBar.update', {
      id: 'ui',
      text: config.compact ? '紧凑' : '界面',
      icon: 'layers',
      tone: status.connected ? 'success' : 'neutral',
      tooltip: status.connected
        ? `Powertools 界面：已连接 ${status.targets} 个目标`
        : 'Powertools 界面：注入器未连接'
    })
  } catch (error) {
    orca.log(`界面状态栏更新失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function startUiWorker(orca: OrcaWorkerApi): void {
  if (uiDisposed || uiWorker) return

  const worker = new Worker(INJECTOR_PATH, {
    workerData: { mode: 'worker' }
  })
  worker.on('error', (error) => {
    orca.log(`UI 注入线程错误：${error instanceof Error ? error.message : String(error)}`)
  })
  worker.on('exit', (code) => {
    if (uiWorker === worker) uiWorker = undefined
    if (!uiDisposed) {
      orca.log(`UI 注入线程已退出（${code}），3 秒后重启`)
      setTimeout(() => startUiWorker(orca), 3000)
    }
  })
  uiWorker = worker
  orca.log('UI 注入线程已启动（无独立终端）')
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  orca.panels.handle('dashboard.snapshot', (input) => readSnapshot(input ?? {}))
  orca.panels.handle('dashboard.summary', async () => {
    const language = await orca.settings.get('language')
    return summaryText(readSnapshot(), language)
  })

  orca.panels.handle('ui.get', () => currentUiState())
  orca.panels.handle('ui.set', async (input) => {
    const config = writeUiConfig(input ?? {})
    const state: UiState = {
      config,
      status: readUiStatus(),
      injectorPath: INJECTOR_PATH,
      launchCommand: LAUNCH_COMMAND
    }
    orca.panels.post('ui.changed', state)
    await refreshUiStatusBar(orca)
    return state
  })
  orca.panels.handle('ui.toggleCompact', async () => {
    const config = writeUiConfig({ compact: !readUiConfig().compact })
    const state: UiState = {
      config,
      status: readUiStatus(),
      injectorPath: INJECTOR_PATH,
      launchCommand: LAUNCH_COMMAND
    }
    orca.panels.post('ui.changed', state)
    await refreshUiStatusBar(orca)
    return state
  })

  const configured = await orca.settings.get('refreshSeconds')
  const seconds = Math.min(300, Math.max(5, Number(configured) || 15))

  await refreshStatusBar(orca)
  await refreshUiStatusBar(orca)
  startUiWorker(orca)
  timer = setInterval(() => {
    if (!disposed) void refreshStatusBar(orca)
  }, seconds * 1000)

  orca.log(`Agy Powertools 工作线程已就绪；每 ${seconds} 秒刷新一次`)
}

export function deactivate(): void {
  disposed = true
  uiDisposed = true
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  if (uiWorker) {
    const worker = uiWorker
    uiWorker = undefined
    try {
      worker.postMessage({ type: 'dispose' })
    } catch {
      // The thread may already be gone.
    }
    setTimeout(() => {
      void worker.terminate()
    }, 800)
  }
}
