(() => {
  const VERSION = '1.1.1'
  const ROOT = 'data-agy-supplier'
  if (globalThis.__agySupplier?.version === VERSION) { globalThis.__agySupplier.ping?.(); return 'already-installed' }
  globalThis.__agySupplier?.dispose?.()
  const EFFORTS = [
    { value: '', label: '默认', hint: '供应商默认' },
    { value: 'low', label: '低' },
    { value: 'medium', label: '中' },
    { value: 'high', label: '高' },
    { value: 'xhigh', label: '最高' },
  ]

  const state = {
    version: VERSION,
    catalog: [],
    selected: null,
    reasoning: '',
    pending: new Set(),
    observers: [],
    timer: null,
    bridgeReady: false,
    creating: false,
  }

  const conversationId = () => {
    const match = location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/)
    return match ? match[1] : location.pathname
  }
  const selectionKey = () => `agySupplierSelection:${conversationId()}`
  const historyKey = () => `agySupplierHistory:${conversationId()}`
  const reasoningKey = ref => `agySupplierReasoning:${ref}`
  const findTrigger = () => document.querySelector('[data-testid="model-selector-trigger"]')
  const findComposer = () => document.querySelector('[data-testid="agent-input-box"]')
  const findEditor = () => findComposer()?.querySelector('[contenteditable="true"][data-lexical-editor="true"]')
  const hasConversationView = () => Boolean(document.querySelector('[data-testid="conversation-view"]'))
  const allModels = () => state.catalog.flatMap(p => (p.models || []).map(m => ({ ...m, providerId: p.id, providerName: p.name })))
  const modelByRef = ref => allModels().find(m => m.ref === ref) || null
  const effortLabel = value => EFFORTS.find(option => option.value === (value || ''))?.label || '默认'

  function fiberValue(anchor, predicate) {
    const fiber = anchor?.[Object.keys(anchor).find(key => key.startsWith('__reactFiber$'))]
    for (let node = fiber; node; node = node.return) {
      const value = node.tag === 10 ? node.memoizedProps?.value : undefined
      if (value && predicate(value)) return value
    }
    return null
  }
  function nativeService() {
    return fiberValue(findComposer(), value => typeof value.startCascade === 'function' && typeof value.sendUserCascadeMessage === 'function')
  }
  function nativeRouter() {
    return fiberValue(findComposer(), value => typeof value.navigate === 'function' && typeof value.buildRouteTree === 'function')
  }
  function canCreateConversation() {
    return Boolean(nativeService()?.startCascade && nativeRouter()?.navigate)
  }
  function showLandingStatus(text, error = false) {
    let node = document.querySelector('[data-agy-supplier-status]')
    if (!node) {
      node = document.createElement('div')
      node.setAttribute('data-agy-supplier-status', '')
      document.body.appendChild(node)
    }
    node.textContent = text
    if (error) node.setAttribute('data-error', '')
    else node.removeAttribute('data-error')
    return node
  }
  function clearLandingStatus() { document.querySelectorAll('[data-agy-supplier-status]').forEach(el => el.remove()) }
  function restoreEditorText(editor, text) {
    try {
      editor.focus()
      document.execCommand('insertText', false, text)
    } catch {}
  }
  function nativeAgentState() {
    const context = fiberValue(findComposer(), value => value?.cascadeContext?.state?.agentStateProvider)
    return context?.cascadeContext?.state?.agentStateProvider?.getState?.()
  }
  function userStepText(value) {
    const direct = String(value?.userResponse || '').trim()
    if (direct) return direct
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map(item => item?.chunk?.case === 'text' ? item.chunk.value : '')
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  function dialogFromSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) return []
    const messages = []
    let pendingUser = ''
    let lastAnswer = ''
    const flush = () => {
      if (!pendingUser) return
      messages.push({ role: 'user', content: pendingUser })
      if (lastAnswer.trim()) messages.push({ role: 'assistant', content: lastAnswer.trim() })
      pendingUser = ''
      lastAnswer = ''
    }
    for (const step of steps) {
      const kind = step?.step?.case
      const value = step?.step?.value
      if (kind === 'userInput') {
        flush()
        pendingUser = userStepText(value)
      } else if (kind === 'plannerResponse' && pendingUser) {
        const text = String(value?.modifiedResponse || value?.response || '').trim()
        if (text) lastAnswer = text
      }
    }
    flush()
    return messages
  }
  function collectNativeDialog() {
    return dialogFromSteps(nativeAgentState()?.trajectorySlice?.stepsInSlice)
  }
  async function collectNativeDialogFull() {
    const local = collectNativeDialog()
    if (conversationId() === '/') return local
    const service = nativeService()
    if (typeof service?.getCascadeTrajectory !== 'function') return local
    try {
      const response = await service.getCascadeTrajectory({ cascadeId: conversationId() })
      const steps = response?.trajectory?.steps
      const full = dialogFromSteps(steps)
      return full.length >= local.length ? full : local
    } catch {
      return local
    }
  }
  function collectDomDialog() {
    const nodes = [...document.querySelectorAll('[data-testid="user-input-step"],[data-testid="agent-response"]')]
      .filter(node => !node.parentElement?.closest('[data-testid="agent-response"]'))
    const messages = []
    for (const node of nodes) {
      const raw = String(node.innerText || '').trim()
      if (!raw) continue
      if (node.getAttribute('data-testid') === 'user-input-step') {
        const text = raw.replace(/\n(?:\d+\s*[smh]|刚刚)\s*ago\s*$/i, '').replace(/\n(?:刚刚|几秒前)\s*$/u, '').trim()
        if (text) messages.push({ role: 'user', content: text })
      } else {
        const text = raw.replace(/^助手回复\s*/u, '').replace(/^用时\s+[^\n]*\n?/u, '').replace(/^思考了\s+[^\n]*\n?/u, '').trim()
        if (text) messages.push({ role: 'assistant', content: text })
      }
    }
    return messages
  }
  async function nativeDialogMessages() {
    const native = await collectNativeDialogFull()
    return native.length ? native : collectDomDialog()
  }

  async function createLandingConversation(prompt = '') {
    const service = nativeService()
    const router = nativeRouter()
    if (!service?.startCascade || !router?.navigate) throw new Error('当前页面无法自动创建会话')
    const id = crypto.randomUUID()
    await service.startCascade({ cascadeId: id, trajectoryType: 2, source: 1 })
    await router.navigate({ to: `/c/${id}` })
    for (let i = 0; i < 60; i++) {
      if (hasConversationView()) {
        await new Promise(resolve => setTimeout(resolve, 250))
        const title = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 60)
        if (title && typeof service.updateConversationAnnotations === 'function') {
          try { await service.updateConversationAnnotations([id], { title }, true) } catch {}
        }
        return id
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('会话已创建，但聊天界面未加载')
  }

  function loadSelection() {
    try {
      const ref = localStorage.getItem(selectionKey())
      if (!ref) return null
      return modelByRef(ref) || { ref, label: ref.replace('::', ' / '), providerId: ref.split('::')[0], model: ref.split('::')[1] }
    } catch { return null }
  }
  function loadReasoning(ref) {
    if (!ref) return ''
    try {
      const value = localStorage.getItem(reasoningKey(ref)) || ''
      return EFFORTS.some(option => option.value === value) ? value : ''
    } catch { return '' }
  }
  function saveSelection(selection) {
    state.selected = selection
    state.reasoning = loadReasoning(selection?.ref)
    try {
      if (selection) localStorage.setItem(selectionKey(), selection.ref)
      else localStorage.removeItem(selectionKey())
    } catch {}
    applyTrigger()
    refreshMenu(true)
  }
  function setReasoning(value) {
    if (!state.selected) return
    state.reasoning = EFFORTS.some(option => option.value === value) ? value : ''
    try {
      if (state.reasoning) localStorage.setItem(reasoningKey(state.selected.ref), state.reasoning)
      else localStorage.removeItem(reasoningKey(state.selected.ref))
    } catch {}
    applyTrigger()
    refreshMenu(true)
  }
  function clearSupplierSelection() {
    if (!state.selected) return
    state.selected = null
    state.reasoning = ''
    try { localStorage.removeItem(selectionKey()) } catch {}
    setTimeout(() => {
      applyTrigger()
      refreshMenu(true)
    }, 0)
  }
  function readHistory(key = historyKey()) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || '[]')
      return Array.isArray(value) ? value.filter(x => x && typeof x === 'object') : []
    } catch { return [] }
  }
  function writeHistory(history, key = historyKey()) {
    try { localStorage.setItem(key, JSON.stringify(history.slice(-80))) } catch {}
  }
  const uid = () => `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

  function css() {
    if (document.getElementById('agy-supplier-style')) return
    const style = document.createElement('style')
    style.id = 'agy-supplier-style'
    style.textContent = `
      [data-agy-supplier-active="true"]{font-size:0!important;gap:0!important}
      [data-agy-supplier-active="true"] > *:not(.agy-supplier-selected-label){display:none!important}
      .agy-supplier-selected-label{display:flex;align-items:center;gap:5px;min-width:0;max-width:240px;font-size:13px!important;line-height:18px!important}
      .agy-supplier-selected-label b{width:7px;height:7px;border-radius:50%;background:#22c55e;flex:none;box-shadow:0 0 0 2px rgba(34,197,94,.18)}
      .agy-supplier-selected-label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-agy-supplier-menu]{border-top:1px solid var(--border,rgba(128,128,128,.2));margin-top:4px;padding-top:4px;display:flex;flex-direction:column;gap:1px;min-height:0}
      [data-agy-supplier-heading]{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 8px 2px;font-size:11px;line-height:16px;color:var(--muted-foreground,#888);font-weight:600}
      [data-agy-supplier-heading] small{font-weight:400;opacity:.8}
      [data-agy-supplier-group]{padding:1px 8px 1px;font-size:10px;line-height:16px;color:var(--muted-foreground,#888);opacity:.85;text-transform:uppercase;letter-spacing:.02em}
      [data-agy-supplier-effort-row]{display:flex;flex-direction:column;gap:5px;padding:4px 8px 5px;border-bottom:1px solid var(--border,rgba(128,128,128,.16));margin-bottom:3px}
      [data-agy-supplier-effort-head]{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;line-height:16px;color:var(--muted-foreground,#888)}
      [data-agy-supplier-effort-head] span{font-weight:600;color:var(--foreground,inherit)}
      [data-agy-supplier-effort-segment]{display:flex;gap:2px;padding:2px;border-radius:6px;background:var(--secondary,rgba(128,128,128,.12))}
      [data-agy-supplier-effort]{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#888);border-radius:4px;padding:2px 7px;font-size:11px;line-height:16px;cursor:pointer}
      [data-agy-supplier-effort]:hover{color:var(--foreground,inherit)}
      [data-agy-supplier-effort][data-active]{background:var(--card,#222);color:var(--foreground,inherit);box-shadow:0 1px 2px rgba(0,0,0,.18)}
      [data-agy-supplier-effort-note]{font-size:10px;line-height:15px;color:var(--muted-foreground,#888);opacity:.8}
      [data-agy-supplier-effort-badge]{font-size:10px;line-height:16px;padding:0 4px;border-radius:4px;background:var(--secondary,rgba(128,128,128,.15));color:var(--muted-foreground,#888);flex:none}
      [data-agy-supplier-suppress-native-check]{display:none!important}
      [data-agy-supplier-item]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;cursor:pointer;font-size:13px;line-height:18px;outline:none}
      [data-agy-supplier-item]:hover,[data-agy-supplier-item][data-active="true"]{background:var(--secondary,rgba(128,128,128,.12));color:var(--foreground,inherit)}
      [data-agy-supplier-item] .model{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-agy-supplier-item] .tick{width:14px;text-align:center;color:#22c55e;font-weight:700}
      [data-agy-supplier-item] .kind{font-size:10px;padding:0 5px;border:1px solid var(--border,rgba(128,128,128,.3));border-radius:4px;opacity:.65;flex:none}
      [data-agy-supplier-empty]{padding:8px;font-size:12px;color:var(--muted-foreground,#888);line-height:18px}
      .agy-supplier-turn{width:100%;display:flex;flex-direction:column;gap:10px;padding-top:20px}
      .agy-supplier-user{display:flex;justify-content:flex-end}
      .agy-supplier-user>div{max-width:min(82%,760px);border-radius:14px;padding:9px 13px;background:var(--secondary,rgba(128,128,128,.14));white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:21px;user-select:text}
      .agy-supplier-assistant{max-width:min(100%,900px);display:flex;flex-direction:column;gap:7px}
      .agy-supplier-meta{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--muted-foreground,#888);line-height:18px;flex-wrap:wrap}
      .agy-supplier-meta b{color:#22c55e;font-size:12px}
      .agy-supplier-body{padding:2px 2px 0;font-size:14px;line-height:1.68;overflow-wrap:anywhere;user-select:text}
      .agy-supplier-body[data-error]{color:var(--error,#dc2626);white-space:pre-wrap}
      .agy-supplier-body p{margin:0 0 .55em}
      .agy-supplier-body p:last-child{margin-bottom:0}
      .agy-supplier-body h1,.agy-supplier-body h2,.agy-supplier-body h3,.agy-supplier-body h4{margin:.8em 0 .35em;font-weight:600;line-height:1.35}
      .agy-supplier-body h1{font-size:1.25em}.agy-supplier-body h2{font-size:1.15em}.agy-supplier-body h3,.agy-supplier-body h4{font-size:1.05em}
      .agy-supplier-body ul,.agy-supplier-body ol{margin:.35em 0 .65em;padding-left:1.35em}
      .agy-supplier-body li{margin:.18em 0}
      .agy-supplier-body blockquote{margin:.45em 0;padding:.2em .7em;border-left:2px solid var(--border,rgba(128,128,128,.35));color:var(--muted-foreground,#999)}
      .agy-supplier-body code{font-family:ui-monospace,Consolas,"SFMono-Regular",monospace;font-size:.9em;padding:.1em .3em;border-radius:3px;background:var(--secondary,rgba(128,128,128,.16))}
      .agy-supplier-body pre{margin:.5em 0;padding:9px 11px;border-radius:7px;background:var(--secondary,rgba(128,128,128,.12));overflow:auto;white-space:pre}
      .agy-supplier-body pre code{padding:0;background:none;font-size:12px;line-height:18px}
      .agy-supplier-body a{color:var(--primary,#6ea8fe);text-decoration:underline}
      .agy-supplier-actions{display:flex;gap:6px;align-items:center;min-height:18px}
      .agy-supplier-action{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#888);cursor:pointer;font-size:11px;line-height:18px;border-radius:4px;padding:0 4px}
      .agy-supplier-action:hover{color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,.12))}
      .agy-supplier-action[disabled]{opacity:.55;cursor:default}
      .agy-supplier-thinking{margin:0 0 4px;border:1px solid var(--border,rgba(128,128,128,.22));border-radius:8px;background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.1)) 55%,transparent);overflow:hidden}
      .agy-supplier-thinking summary{cursor:pointer;list-style:none;padding:6px 9px;font-size:11px;line-height:16px;color:var(--muted-foreground,#888);display:flex;align-items:center;gap:6px;user-select:none}
      .agy-supplier-thinking summary::-webkit-details-marker{display:none}
      .agy-supplier-thinking summary::before{content:'▸';font-size:10px;transition:transform .12s}
      .agy-supplier-thinking[open] summary::before{transform:rotate(90deg)}
      .agy-supplier-thinking .trace{max-height:260px;overflow:auto;padding:0 9px 8px;font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted-foreground,#999);border-top:1px solid var(--border,rgba(128,128,128,.14));padding-top:6px}
      .agy-supplier-thinking[data-missing]{border-style:dashed}
      .agy-supplier-effort-note{font-size:10px;color:var(--muted-foreground,#888);opacity:.8}
      .agy-supplier-caret{display:inline-block;width:6px;height:14px;margin-left:2px;vertical-align:-2px;background:currentColor;animation:agySupplierBlink 1s steps(2,end) infinite;opacity:.5}
      [data-agy-supplier-status]{position:fixed;left:50%;bottom:152px;transform:translateX(-50%);z-index:80;max-width:min(520px,90vw);padding:9px 14px;border-radius:10px;border:1px solid var(--border,rgba(128,128,128,.28));background:var(--card,#1d1d1f);color:var(--foreground,#eee);font-size:12px;line-height:18px;box-shadow:0 8px 28px rgba(0,0,0,.25);display:flex;align-items:center;gap:8px}
      [data-agy-supplier-status]::before{content:'';width:8px;height:8px;border-radius:50%;background:#22c55e;flex:none}
      [data-agy-supplier-status][data-error]::before{background:#ef4444}
      @keyframes agySupplierBlink{50%{opacity:0}}
    `
    document.head.appendChild(style)
  }

  function applyTrigger() {
    const trigger = findTrigger()
    if (!trigger) return
    const selected = state.selected
    let label = trigger.querySelector(':scope > .agy-supplier-selected-label')
    if (!selected) {
      trigger.removeAttribute('data-agy-supplier-active')
      label?.remove()
      return
    }
    trigger.setAttribute('data-agy-supplier-active', 'true')
    if (!label) {
      label = document.createElement('span')
      label.className = 'agy-supplier-selected-label'
      label.append(document.createElement('b'), document.createElement('span'))
      trigger.appendChild(label)
    }
    label.querySelector('span').textContent = selected.label + (state.reasoning ? ` · ${effortLabel(state.reasoning)}` : '')
    trigger.setAttribute('aria-label', `Select model, current: ${selected.label}${state.reasoning ? `, reasoning ${effortLabel(state.reasoning)}` : ''}`)
    trigger.setAttribute('title', `供应商模型：${selected.label} · 推理强度：${effortLabel(state.reasoning)}`)
  }

  function menuClass() {
    const item = document.querySelector('[data-testid="model-selector-panel"] [role="menuitem"]')
    return item?.className || 'agy-overlay-item'
  }

  function syncNativeModelMarks() {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) return
    for (const row of panel.querySelectorAll('[role="menuitem"]:not([data-agy-supplier-item])')) {
      const check = row.querySelector('svg path[d^="M382-339.38"]')?.closest('span')
      if (!check) continue
      if (state.selected) check.setAttribute('data-agy-supplier-suppress-native-check', '')
      else check.removeAttribute('data-agy-supplier-suppress-native-check')
    }
  }

  function refreshMenu(force = false) {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) return
    const scroll = panel.querySelector('.flex.flex-col.flex-grow.min-h-0') || panel
    let section = panel.querySelector('[data-agy-supplier-menu]')
    const signature = JSON.stringify([state.catalog, state.selected?.ref || ''])
    if (section && !force && section.getAttribute('data-signature') === signature) return
    if (!section) {
      section = document.createElement('div')
      section.setAttribute('data-agy-supplier-menu', '')
      scroll.appendChild(section)
    }
    section.setAttribute('data-signature', signature)
    section.replaceChildren()
    const heading = document.createElement('div')
    heading.setAttribute('data-agy-supplier-heading', '')
    const title = document.createElement('span')
    title.textContent = '供应商模型'
    const count = document.createElement('small')
    count.textContent = `${allModels().length} 个`
    heading.append(title, count)
    section.appendChild(heading)

    const effortRow = document.createElement('div')
    effortRow.setAttribute('data-agy-supplier-effort-row', '')
    const effortHead = document.createElement('div')
    effortHead.setAttribute('data-agy-supplier-effort-head', '')
    const effortTitle = document.createElement('span')
    effortTitle.textContent = '推理强度'
    const effortCurrent = document.createElement('em')
    effortCurrent.textContent = state.selected ? `当前：${effortLabel(state.reasoning)}` : '先选择模型'
    effortCurrent.style.fontStyle = 'normal'
    effortHead.append(effortTitle, effortCurrent)
    effortRow.appendChild(effortHead)
    if (state.selected) {
      const segment = document.createElement('div')
      segment.setAttribute('data-agy-supplier-effort-segment', '')
      for (const option of EFFORTS) {
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute('data-agy-supplier-effort', option.value)
        if ((state.reasoning || '') === option.value) button.setAttribute('data-active', 'true')
        button.textContent = option.label
        if (option.hint) button.title = option.hint
        segment.appendChild(button)
      }
      const note = document.createElement('div')
      note.setAttribute('data-agy-supplier-effort-note', '')
      note.textContent = '按供应商协议映射；供应商不支持时可能忽略或报错。'
      effortRow.append(segment, note)
    }
    section.appendChild(effortRow)

    if (!state.catalog.length) {
      const empty = document.createElement('div')
      empty.setAttribute('data-agy-supplier-empty', '')
      empty.textContent = '未读取到供应商。请先在 Powertools → 高级功能中添加供应商和模型，或编辑 ~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json。'
      section.appendChild(empty)
      return
    }

    for (const provider of state.catalog) {
      if (!provider.models?.length) continue
      const group = document.createElement('div')
      group.setAttribute('data-agy-supplier-group', '')
      group.textContent = provider.name
      section.appendChild(group)
      for (const model of provider.models) {
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        button.setAttribute('data-agy-supplier-item', '')
        button.setAttribute('data-ref', model.ref)
        if (state.selected?.ref === model.ref) button.setAttribute('data-active', 'true')
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.textContent = state.selected?.ref === model.ref ? '✓' : ''
        const text = document.createElement('span')
        text.className = 'model'
        text.textContent = model.model
        text.title = model.label
        const kind = document.createElement('span')
        kind.className = 'kind'
        kind.textContent = provider.protocol === 'openai' ? 'OpenAI' : provider.protocol
        button.append(tick, text, kind)
        if (state.selected?.ref === model.ref) {
          const badge = document.createElement('span')
          badge.setAttribute('data-agy-supplier-effort-badge', '')
          badge.textContent = effortLabel(state.reasoning)
          button.appendChild(badge)
        }
        section.appendChild(button)
      }
    }
  }

  function closeMenu() {
    const trigger = findTrigger()
    if (trigger?.getAttribute('aria-expanded') === 'true') trigger.click()
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  }

  function selectFromMenu(ref) {
    const model = modelByRef(ref)
    if (!model) return
    saveSelection(model)
    closeMenu()
  }

  function ensureBindings() {
    const bridge = globalThis.__agySupplierBridge
    if (typeof bridge === 'function') state.bridgeReady = true
    return state.bridgeReady
  }

  function renderTurn(turn, { live = false } = {}) {
    const section = document.createElement('section')
    section.className = 'agy-supplier-turn'
    section.setAttribute('data-agy-supplier-turn', turn.id)
    section.setAttribute('data-agy-supplier-conversation', conversationId())
    if (turn.pending) section.setAttribute('data-agy-supplier-pending', 'true')
    const user = document.createElement('div')
    user.className = 'agy-supplier-user'
    const bubble = document.createElement('div')
    bubble.textContent = turn.prompt
    user.appendChild(bubble)
    const assistant = document.createElement('div')
    assistant.className = 'agy-supplier-assistant'
    const meta = document.createElement('div')
    meta.className = 'agy-supplier-meta'
    const mark = document.createElement('b')
    mark.textContent = '◆'
    const name = document.createElement('span')
    name.textContent = turn.label
    const tag = document.createElement('span')
    tag.textContent = '· 供应商直连'
    const time = document.createElement('span')
    time.textContent = new Date(turn.at || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    meta.append(mark, name, tag, time)
    if (turn.effort) {
      const effort = document.createElement('span')
      effort.textContent = `· 推理：${effortLabel(turn.effort)}`
      meta.appendChild(effort)
      if (!turn.pending && !turn.trace && !turn.error && !turn.stopped) {
        const missing = document.createElement('span')
        missing.className = 'agy-supplier-effort-note'
        missing.textContent = '· 未返回可见思考流'
        meta.appendChild(missing)
      }
    }
    if (turn.stopped) {
      const stopped = document.createElement('span')
      stopped.className = 'agy-supplier-effort-note'
      stopped.textContent = '· 已停止'
      meta.appendChild(stopped)
    }
    let details = null
    if (turn.trace && String(turn.trace).trim()) {
      details = document.createElement('details')
      details.className = 'agy-supplier-thinking'
      const summary = document.createElement('summary')
      summary.textContent = `思考过程 · ${String(turn.trace).length} 字`
      const trace = document.createElement('div')
      trace.className = 'trace'
      trace.textContent = turn.trace
      details.append(summary, trace)
    }
    const body = document.createElement('div')
    body.className = 'agy-supplier-body'
    if (turn.error) {
      body.setAttribute('data-error', '')
      body.textContent = turn.error
    } else if (turn.answer) {
      body.innerHTML = renderMarkdown(turn.answer)
    } else {
      body.textContent = turn.pending ? '正在连接供应商…' : (turn.stopped ? '已停止生成' : '')
    }
    if (turn.pending && !turn.error) {
      const caret = document.createElement('span')
      caret.className = 'agy-supplier-caret'
      body.appendChild(caret)
    }
    const actions = document.createElement('div')
    actions.className = 'agy-supplier-actions'
    if (turn.pending) {
      const stop = document.createElement('button')
      stop.type = 'button'
      stop.className = 'agy-supplier-action'
      stop.setAttribute('data-agy-supplier-stop', turn.id)
      stop.textContent = '停止'
      actions.appendChild(stop)
    } else if (turn.answer) {
      const copy = document.createElement('button')
      copy.type = 'button'
      copy.className = 'agy-supplier-action'
      copy.setAttribute('data-agy-supplier-copy', turn.id)
      copy.textContent = '复制'
      actions.appendChild(copy)
    }
    assistant.append(meta, ...(details ? [details] : []), body, actions)
    section.append(user, assistant)
    if (live) {
      const thread = findThread()
      if (thread) {
        thread.appendChild(section)
        scrollConversationToBottom()
      }
    }
    return section
  }

  function findThread() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (!view) return null
    const lastUser = [...view.querySelectorAll('[data-testid="user-input-step"]')].at(-1)
    for (let node = lastUser?.parentElement; node && node !== view; node = node.parentElement) {
      const cls = String(node.className || '')
      if (cls.includes('gap-y-3') && node.querySelectorAll('[data-turn-content]').length) return node
    }
    const thread = [...view.querySelectorAll('.relative.flex.flex-col.gap-y-3, .flex.flex-col.gap-y-3')]
      .find(node => !node.closest('.agy-supplier-turn'))
    if (thread) return thread
    return view.querySelector('.h-full.overflow-y-auto > div') || view.children[1] || view
  }

  function escapeHtml(text) {
    return String(text || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }
  function inlineMarkdown(text) {
    return escapeHtml(text)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  }
  function renderMarkdown(source) {
    const lines = String(source || '').split('\n')
    const html = []
    let paragraph = []
    let list = ''
    let inCode = false
    let codeLang = ''
    let code = []
    const flushParagraph = () => {
      if (!paragraph.length) return
      html.push(`<p>${paragraph.map(inlineMarkdown).join('<br>')}</p>`)
      paragraph = []
    }
    const closeList = () => {
      if (!list) return
      html.push(`</${list}>`)
      list = ''
    }
    const flushCode = () => {
      if (!inCode && !code.length) return
      html.push(`<pre${codeLang ? ` data-lang="${escapeHtml(codeLang)}"` : ''}><code>${escapeHtml(code.join('\n'))}</code></pre>`)
      code = []
      codeLang = ''
    }
    for (const line of lines) {
      const fence = line.match(/^```(.*)$/)
      if (fence) {
        flushParagraph()
        closeList()
        if (inCode) {
          inCode = false
          flushCode()
        } else {
          inCode = true
          codeLang = fence[1].trim()
        }
        continue
      }
      if (inCode) { code.push(line); continue }
      if (!line.trim()) { flushParagraph(); closeList(); continue }
      const heading = line.match(/^(#{1,4})\s+(.+)$/)
      if (heading) {
        flushParagraph()
        closeList()
        html.push(`<h${heading[1].length}>${inlineMarkdown(heading[2])}</h${heading[1].length}>`)
        continue
      }
      const quote = line.match(/^>\s?(.*)$/)
      if (quote) {
        flushParagraph()
        closeList()
        html.push(`<blockquote>${inlineMarkdown(quote[1])}</blockquote>`)
        continue
      }
      const bullet = line.match(/^\s*[-*+]\s+(.+)$/)
      if (bullet) {
        flushParagraph()
        if (list !== 'ul') { closeList(); html.push('<ul>'); list = 'ul' }
        html.push(`<li>${inlineMarkdown(bullet[1])}</li>`)
        continue
      }
      const ordered = line.match(/^\s*\d+\.\s+(.+)$/)
      if (ordered) {
        flushParagraph()
        if (list !== 'ol') { closeList(); html.push('<ol>'); list = 'ol' }
        html.push(`<li>${inlineMarkdown(ordered[1])}</li>`)
        continue
      }
      closeList()
      paragraph.push(line)
    }
    if (inCode) flushCode()
    flushParagraph()
    closeList()
    return html.join('')
  }
  function scrollConversationToBottom() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    const thread = findThread()
    if (view) view.scrollTop = view.scrollHeight
    for (let node = thread?.parentElement; node && node !== view?.parentElement; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY
      if (overflow === 'auto' || overflow === 'scroll') node.scrollTop = node.scrollHeight
    }
  }

  function syncTurns() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (!view) return
    for (const el of document.querySelectorAll('[data-agy-supplier-turn]')) {
      if (el.getAttribute('data-agy-supplier-conversation') !== conversationId()) el.remove()
    }
    const existing = new Set([...document.querySelectorAll(`[data-agy-supplier-turn][data-agy-supplier-conversation="${CSS.escape(conversationId())}"]`)].map(el => el.getAttribute('data-agy-supplier-turn')))
    let appended = false
    for (const turn of readHistory()) {
      if (!existing.has(turn.id)) {
        const node = renderTurn(turn)
        findThread()?.appendChild(node)
        appended = true
      }
    }
    if (appended) scrollConversationToBottom()
    applyTrigger()
  }

  function clearEditor(editor) {
    try {
      const lexical = editor.__lexicalEditor
      if (lexical?.update) {
        lexical.update(() => {
          const root = lexical._editorState?._nodeMap?.get('root')
          if (root && typeof root.clear === 'function') {
            root.clear()
            root.selectEnd?.()
          }
        })
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        return
      }
      editor.focus()
      document.execCommand('selectAll', false)
      document.execCommand('delete', false)
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
    } catch {
      editor.textContent = ''
    }
  }

  async function collectContext(prompt) {
    const supplierHistory = readHistory()
      .filter(t => !t.pending && !t.error)
      .slice(-20)
      .flatMap(t => [
        { role: 'user', content: t.prompt },
        { role: 'assistant', content: t.answer || '' },
      ])
      .filter(message => message.content)
    const messages = [...await nativeDialogMessages(), ...supplierHistory, { role: 'user', content: prompt }]
    const budget = 120000
    let total = 0
    const trimmed = []
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      const content = String(message.content || '').trim()
      if (!content) continue
      const remaining = budget - total
      if (remaining <= 0) break
      trimmed.unshift({ role: message.role === 'assistant' ? 'assistant' : 'user', content: content.length > remaining ? content.slice(-remaining) : content })
      total += Math.min(content.length, remaining)
    }
    return trimmed
  }

  function updateTurn(id, patch) {
    const history = readHistory()
    const turn = history.find(t => t.id === id)
    if (!turn) return
    Object.assign(turn, patch)
    writeHistory(history)
    const el = document.querySelector(`[data-agy-supplier-turn="${CSS.escape(id)}"]`)
    if (el) {
      const replacement = renderTurn(turn)
      el.replaceWith(replacement)
    } else {
      findThread()?.appendChild(renderTurn(turn))
    }
    scrollConversationToBottom()
  }

  async function submitCustom() {
    const editor = findEditor()
    const selected = state.selected
    if (!editor || !selected) return
    const prompt = (editor.innerText || '').trim()
    if (!prompt) return
    if (state.pending.size >= 2 || state.creating) return
    const landing = !hasConversationView()
    if (landing && !canCreateConversation()) {
      showLandingStatus('当前页无法自动新建会话，请先点左侧「新建会话」并进入聊天页后再发送。', true)
      return
    }
    state.creating = true
    clearEditor(editor)
    if (landing) {
      showLandingStatus('正在创建新的供应商会话…')
      try {
        await createLandingConversation(prompt)
        showLandingStatus('已进入新会话，正在请求供应商…')
      } catch (error) {
        state.creating = false
        restoreEditorText(editor, prompt)
        showLandingStatus(`创建会话失败：${error?.message || error}`, true)
        return
      }
    }
    state.creating = false
    if (landing) {
      const previous = readHistory('agySupplierHistory:/')
      if (previous.length) writeHistory(previous)
      try {
        localStorage.removeItem('agySupplierHistory:/')
        localStorage.removeItem('agySupplierSelection:/')
        localStorage.setItem(selectionKey(), selected.ref)
      } catch {}
    }
    const id = uid()
    const turn = {
      id,
      prompt,
      label: selected.label,
      ref: selected.ref,
      effort: state.reasoning,
      trace: '',
      answer: '',
      at: Date.now(),
      pending: true,
    }
    const history = readHistory()
    history.push(turn)
    writeHistory(history)
    state.pending.add(id)
    findThread()?.appendChild(renderTurn(turn, { live: true }))
    clearLandingStatus()
    if (!ensureBindings()) {
      state.pending.delete(id)
      updateTurn(id, { pending: false, answer: '', error: '供应商标记桥未连接，请重启 Antigravity 让插件 sidecar 完成注入。' })
      return
    }
    const payload = {
      type: 'complete',
      requestId: id,
      conversationId: conversationId(),
      ref: selected.ref,
      reasoning: state.reasoning,
      messages: await collectContext(prompt),
      system: 'You are a helpful assistant answering inside the Antigravity chat box through a custom supplier model. Be concise, accurate, and format code in Markdown fenced blocks.',
    }
    try {
      globalThis.__agySupplierBridge(JSON.stringify(payload))
    } catch (error) {
      state.pending.delete(id)
      updateTurn(id, { pending: false, error: `无法调用供应商桥：${error?.message || error}` })
    }
  }

  const hostApi = {
    version: VERSION,
    setCatalog(catalog) {
      state.catalog = Array.isArray(catalog) ? catalog : []
      if (!state.selected) {
        state.selected = loadSelection()
        state.reasoning = loadReasoning(state.selected?.ref)
      } else state.selected = modelByRef(state.selected.ref) || state.selected
      refreshMenu(true)
      applyTrigger()
      syncTurns()
      return { ok: true, models: allModels().length }
    },
    delta(requestId, text) {
      const history = readHistory()
      const turn = history.find(t => t.id === requestId)
      if (!turn) return false
      turn.answer = `${turn.answer || ''}${text || ''}`
      writeHistory(history)
      const body = document.querySelector(`[data-agy-supplier-turn="${CSS.escape(requestId)}"] .agy-supplier-body`)
      if (body) {
        body.innerHTML = renderMarkdown(turn.answer)
        const caret = document.createElement('span')
        caret.className = 'agy-supplier-caret'
        body.appendChild(caret)
      }
      return true
    },
    reasoning(requestId, text) {
      const history = readHistory()
      const turn = history.find(t => t.id === requestId)
      if (!turn || !text) return false
      turn.trace = `${turn.trace || ''}${text}`
      writeHistory(history)
      const turnEl = document.querySelector(`[data-agy-supplier-turn="${CSS.escape(requestId)}"]`)
      if (!turnEl) return true
      const assistant = turnEl.querySelector('.agy-supplier-assistant')
      const body = turnEl.querySelector('.agy-supplier-body')
      let details = turnEl.querySelector('.agy-supplier-thinking')
      if (!details) {
        details = document.createElement('details')
        details.className = 'agy-supplier-thinking'
        const summary = document.createElement('summary')
        const trace = document.createElement('div')
        trace.className = 'trace'
        details.append(summary, trace)
        assistant?.insertBefore(details, body)
      }
      details.querySelector('summary').textContent = `思考过程 · ${turn.trace.length} 字`
      details.querySelector('.trace').textContent = turn.trace
      return true
    },
    complete(requestId, text) {
      state.pending.delete(requestId)
      updateTurn(requestId, { answer: text || '', pending: false, error: null, stopped: false })
      return true
    },
    stopped(requestId) {
      state.pending.delete(requestId)
      updateTurn(requestId, { pending: false, error: null, stopped: true })
      return true
    },
    error(requestId, message) {
      state.pending.delete(requestId)
      updateTurn(requestId, { pending: false, error: String(message || '供应商调用失败'), stopped: false })
      return true
    },
    state() {
      return { version: VERSION, conversationId: conversationId(), selected: state.selected, reasoning: state.reasoning, models: allModels().length, pending: [...state.pending], bridgeReady: state.bridgeReady, creating: state.creating }
    },
    ping() { ensureBindings(); return true },
    dispose() {
      clearInterval(state.timer)
      for (const observer of state.observers) observer.disconnect()
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('click', onClick, true)
      document.querySelectorAll('[data-agy-supplier-menu],[data-agy-supplier-turn],[data-agy-supplier-active],[data-agy-supplier-status]').forEach(el => el.remove())
      delete globalThis.__agySupplier
    },
  }

  function onKeyDown(event) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    if (!state.selected || !findComposer()?.contains(event.target)) return
    if (!hasConversationView() && !canCreateConversation()) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void submitCustom()
  }

  function onClick(event) {
    const stop = event.target.closest?.('[data-agy-supplier-stop]')
    if (stop) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = stop.getAttribute('data-agy-supplier-stop')
      stop.disabled = true
      stop.textContent = '正在停止…'
      try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abort', requestId: id })) } catch {}
      return
    }
    const copy = event.target.closest?.('[data-agy-supplier-copy]')
    if (copy) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copy.getAttribute('data-agy-supplier-copy')
      const turn = readHistory().find(item => item.id === id)
      if (turn?.answer) {
        try {
          void navigator.clipboard.writeText(turn.answer).then(() => {
            copy.textContent = '已复制'
            setTimeout(() => { copy.textContent = '复制' }, 1500)
          })
        } catch {}
      }
      return
    }
    const effort = event.target.closest?.('[data-agy-supplier-effort]')
    if (effort) {
      event.preventDefault()
      event.stopImmediatePropagation()
      setReasoning(effort.getAttribute('data-agy-supplier-effort') || '')
      return
    }
    const custom = event.target.closest?.('[data-agy-supplier-item]')
    if (custom) {
      event.preventDefault()
      event.stopImmediatePropagation()
      selectFromMenu(custom.getAttribute('data-ref'))
      return
    }
    const nativeEffortOption = event.target.closest?.('[data-testid="model-selector-effort-option"]')
    const nativeRadio = event.target.closest?.('[role="menuitemradio"]')
    if (nativeEffortOption || (nativeRadio && !nativeRadio.closest('[data-agy-supplier-menu]'))) {
      clearSupplierSelection()
      return
    }
    const nativeModel = event.target.closest?.('[data-testid="model-selector-panel"] [role="menuitem"]')
    if (nativeModel && !nativeModel.hasAttribute('data-agy-supplier-item') && nativeModel.querySelector('[data-testid="model-selector-effort-group"],[data-testid="model-selector-item"]')) {
      clearSupplierSelection()
    }
    if (!state.selected) return
    const button = event.target.closest?.('button')
    if (!button || !findComposer()?.contains(button)) return
    const label = `${button.getAttribute('aria-label') || ''} ${button.title || ''} ${button.getAttribute('data-testid') || ''}`
    if (/send|发送/i.test(label) && !/record|voice/i.test(label)) {
      if (!hasConversationView() && !canCreateConversation()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void submitCustom()
    }
  }

  function tick() {
    css()
    ensureBindings()
    applyTrigger()
    refreshMenu(false)
    syncNativeModelMarks()
    syncTurns()
  }

  document.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('click', onClick, true)
  let menuScheduled = false
  state.observers.push(new MutationObserver(() => {
    const trigger = findTrigger()
    if (trigger && state.selected && !trigger.hasAttribute('data-agy-supplier-active')) applyTrigger()
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (panel && !panel.querySelector('[data-agy-supplier-menu]') && !menuScheduled) {
      menuScheduled = true
      setTimeout(() => { menuScheduled = false; refreshMenu(true); syncNativeModelMarks() }, 30)
    }
  }))
  state.observers[0].observe(document.documentElement, { childList: true, subtree: true })
  state.timer = setInterval(tick, 1200)
  globalThis.__agySupplier = hostApi
  globalThis.__agySupplierHost = {
    delta: (id, text) => hostApi.delta(id, text),
    reasoning: (id, text) => hostApi.reasoning(id, text),
    stopped: id => hostApi.stopped(id),
    complete: (id, text) => hostApi.complete(id, text),
    error: (id, message) => hostApi.error(id, message),
  }
  state.selected = loadSelection()
  state.reasoning = loadReasoning(state.selected?.ref)
  tick()
  return { ok: true, version: VERSION, models: allModels().length }
})()