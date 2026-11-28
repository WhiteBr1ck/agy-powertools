import { realpathSync, watch } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSupplierInjector } from './injector.mjs'
import { loadCatalog, publicCatalog } from './provider.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const isMain = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
})()

if (isMain) {
  const injector = createSupplierInjector()
  console.log('[agy-supplier] sidecar started')

  const status = () => ({
    version: '1.1.0',
    plugin: 'agy-supplier-models',
    ...injector.status(),
    catalog: publicCatalog(loadCatalog()).map(p => ({ name: p.name, protocol: p.protocol, models: p.models.map(m => m.model) })),
  })

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    try {
      const { SidecarApp } = await import('sidecar_sdk')
      const app = new SidecarApp()
      const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>供应商模型直连</title><style>
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--background,#141414);color:var(--foreground,#eaeaea);font:13px/1.5 "Google Sans Flex",system-ui,"Microsoft YaHei UI",sans-serif}
.card{border:1px solid var(--border,rgba(128,128,128,.25));border-radius:12px;padding:14px;margin-bottom:12px;background:var(--card,rgba(255,255,255,.03))}
h1{font-size:15px;margin:0 0 8px}.muted{color:var(--muted-foreground,#8d8d8d);font-size:11px}
.row{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid var(--border,rgba(128,128,128,.12))}.row:last-child{border:0}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block;background:#8d8d8d;margin-right:6px}.dot.ok{background:#22c55e}.dot.bad{background:#ef4444}
code{font:11px ui-monospace,Consolas,monospace;color:var(--foreground,#eee)}
</style></head><body><div class="card"><h1>供应商模型直连</h1><div class="muted">模型选择器已注入供应商条目；选中后发送消息会直接请求供应商，不再走原生模型。</div><div id="main" style="margin-top:10px">读取状态中…</div></div><pre id="catalog" class="muted" style="white-space:pre-wrap"></pre>
<script>async function tick(){try{const d=await (await fetch('/api/status',{cache:'no-store'})).json();const ok=d.cdpState==='ok';document.getElementById('main').innerHTML='<div class="row"><span><span class="dot '+(ok?'ok':'bad')+'"></span>调试端口</span><code>'+d.cdpState+'</code></div><div class="row"><span>已注入页面</span><code>'+d.installedPages+'</code></div><div class="row"><span>供应商 / 模型</span><code>'+d.providers.length+' / '+d.models+'</code></div><div class="row"><span>最近调用</span><code>'+(d.lastRequest?d.lastRequest.status+' · '+(d.lastRequest.ms||0)+'ms':'尚未调用')+'</code></div>'+(d.lastError?'<div class="muted" style="color:#ef4444;margin-top:8px">'+d.lastError+'</div>':'');document.getElementById('catalog').textContent=d.catalog.map(p=>p.name+' ['+p.protocol+']\\n  '+p.models.join('\\n  ')).join('\\n\\n')}catch(e){document.getElementById('main').textContent='状态读取失败：'+e.message}}tick();setInterval(tick,2000)</script></body></html>`
      app.page('/', () => PAGE)
      app.api('/api/status', status, 'GET')
      app.run()
    } catch (error) {
      console.error('[agy-supplier] sidecar web UI failed:', error?.message || error)
    }
  }

  let reloading = false
  try {
    const watcher = watch(here, { recursive: true }, () => {
      if (reloading) return
      reloading = true
      console.log('[agy-supplier] files changed; restarting sidecar')
      injector.stop()
      setTimeout(() => process.exit(0), 150)
    })
    watcher.unref?.()
  } catch {}

  const shutdown = () => {
    injector.stop()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  setInterval(() => {}, 1 << 30)
}