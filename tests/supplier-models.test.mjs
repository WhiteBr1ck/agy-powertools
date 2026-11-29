import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ext = join(root, 'extensions', 'agy-supplier-models')
const read = path => JSON.parse(readFileSync(join(ext, path), 'utf8'))
const plugin = read('plugin.json')
const pkg = read('package.json')
const sidecar = read('sidecars/supplier_models/sidecar.json')
const sidecarPkg = read('sidecars/supplier_models/package.json')
const hooksCfg = read('hooks.json')
const mcpCfg = read('mcp_config.json')

test('supplier extension manifests are complete, portable, and version aligned', () => {
  assert.equal(plugin.name, 'agy-supplier-models')
  assert.equal(plugin.version, pkg.version)
  assert.equal(plugin.version, sidecarPkg.version)
  assert.equal(plugin.logo, 'assets/logo.svg')
  assert.ok(existsSync(join(ext, plugin.logo)))
  assert.ok(existsSync(join(ext, 'LICENSE')))
  assert.ok(existsSync(join(ext, 'skills/supplier-agent/SKILL.md')))
  assert.ok(existsSync(join(ext, 'hooks/mix_policy_hook.mjs')))
  assert.ok(existsSync(join(ext, 'sidecars/supplier_models/web_tools.mjs')))
  assert.ok(pkg.engines.node.includes('22.13'))
  assert.equal(sidecar.command, 'node')
  assert.deepEqual(sidecar.args, ['main.mjs'])
  assert.equal(sidecar.restart_policy, 'always')
  assert.equal(sidecar.env?.NODE_USE_ENV_PROXY, '1')
  assert.ok(Array.isArray(hooksCfg['agy-supplier-mix-policy']?.PreInvocation))
  assert.equal(mcpCfg.mcpServers?.supplier_models?.command, 'node')
  assert.equal(mcpCfg.mcpServers?.supplier_models?.env?.NODE_USE_ENV_PROXY, '1')
  for (const f of ['plugin.json', 'hooks.json', 'mcp_config.json', 'sidecars/supplier_models/sidecar.json', 'README.md']) {
    assert.equal(/C:\\Users\\|\/Users\//i.test(readFileSync(join(ext, f), 'utf8')), false, `${f} must be portable`)
  }
})

test('supplier extension sidecar is independent from the main package', () => {
  assert.equal(read('sidecars/supplier_models/package.json').name, 'agy-supplier-models-sidecar')
  assert.ok(!existsSync(join(root, 'sidecars', 'supplier_models')))
  const runtime = readFileSync(join(ext, 'sidecars/supplier_models/runtime.js'), 'utf8')
  const injector = readFileSync(join(ext, 'sidecars/supplier_models/injector.mjs'), 'utf8')
  assert.ok(runtime.includes(`VERSION = '${plugin.version}'`))
  assert.ok(injector.includes('package.json') && injector.includes('marker !== VERSION'))
  assert.ok(runtime.includes('createLandingConversation'))
  assert.ok(runtime.includes('updateConversationAnnotations'))
  assert.ok(runtime.includes('collectNativeDialogFull'))
  assert.ok(runtime.includes('renderMarkdown'))
  assert.ok(runtime.includes('data-agy-supplier-stop'))
  assert.ok(runtime.includes('data-agy-supplier-copy'))
  assert.ok(runtime.includes('data-agy-supplier-mix-toggle'))
  assert.ok(runtime.includes('data-agy-supplier-chat-tools'))
  assert.ok(runtime.includes('data-agy-supplier-thread'))
  assert.ok(runtime.includes('syncNativeModelMarks'))
  assert.ok(runtime.includes('model-selector-effort-option'))
  assert.ok(runtime.includes('agy-supplier-thinking'))
  assert.ok(runtime.includes('relative.flex.flex-col.gap-y-3'))
})

test('reasoning effort maps to each supported provider protocol', async () => {
  const module = await import(pathToFileURL(join(ext, 'sidecars/supplier_models/provider.mjs')).href)
  const messages = [{ role: 'user', content: 'hello' }]
  const openai = { protocol: 'openai', model: 'm' }
  const responses = { protocol: 'openai-responses', model: 'm' }
  const anthropic = { protocol: 'anthropic', model: 'm' }
  const gemini = { protocol: 'gemini', model: 'm' }

  assert.equal(module.reasoningBudget('high'), 16384)
  assert.equal(module.reasoningBudget('bogus'), 0)
  assert.equal(module.buildRequestBody(openai, messages, '', 'high').reasoning_effort, 'high')
  assert.equal(module.buildRequestBody(openai, messages, '', 'default').reasoning_effort, undefined)
  assert.deepEqual(module.buildRequestBody(responses, messages, '', 'medium').reasoning, { effort: 'medium', summary: 'auto' })
  const anthropicBody = module.buildRequestBody(anthropic, messages, '', 'high')
  assert.deepEqual(anthropicBody.thinking, { type: 'enabled', budget_tokens: 16384 })
  assert.equal(anthropicBody.max_tokens, 20480)
  assert.equal(anthropicBody.temperature, 1)
  const geminiBody = module.buildRequestBody(gemini, messages, '', 'low')
  assert.equal(geminiBody.generationConfig.thinkingConfig.thinkingBudget, 2048)
  assert.equal(geminiBody.generationConfig.thinkingConfig.includeThoughts, true)
})

test('reasoning streams are extracted for each supported provider protocol', async () => {
  const module = await import(pathToFileURL(join(ext, 'sidecars/supplier_models/provider.mjs')).href)
  assert.equal(module.extractReasoning(
    { protocol: 'openai' },
    { choices: [{ delta: { reasoning_content: 'openai thought' } }] },
  ), 'openai thought')
  assert.equal(module.extractReasoning(
    { protocol: 'openai-responses' },
    { type: 'response.reasoning_summary_text.delta', delta: 'responses thought' },
  ), 'responses thought')
  assert.equal(module.extractReasoning(
    { protocol: 'anthropic' },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'anthropic thought' } },
  ), 'anthropic thought')
  assert.equal(module.extractReasoning(
    { protocol: 'gemini' },
    { candidates: [{ content: { parts: [{ thought: true, text: 'gemini thought' }, { text: 'answer' }] } }] },
  ), 'gemini thought')
})

test('provider catalog helpers preserve provider and model identity', async () => {
  const module = await import(pathToFileURL(join(ext, 'sidecars/supplier_models/provider.mjs')).href)
  const providers = [
    { id: 'workbuddy', name: 'WorkBuddy', protocol: 'openai', baseUrl: 'http://127.0.0.1:8317/v1', apiKey: '', models: ['glm-5.3', 'kimi-k3.1-pro'] },
    { id: 'anthropic', name: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'test-key', models: ['claude-sonnet'] },
  ]
  const catalog = module.publicCatalog(providers)
  assert.equal(catalog.length, 2)
  assert.equal(catalog[0].models[0].ref, 'workbuddy::glm-5.3')
  assert.equal(catalog[0].models[0].label, 'WorkBuddy / glm-5.3')
  const selected = module.findModel('workbuddy::kimi-k3.1-pro', providers)
  assert.equal(selected.protocol, 'openai')
  assert.equal(selected.baseUrl, 'http://127.0.0.1:8317/v1')
  assert.equal(selected.model, 'kimi-k3.1-pro')
  assert.throws(() => module.findModel('missing::model', providers), /provider not found/)
  assert.throws(() => module.findModel('workbuddy::missing', providers), /model not found/)
})

test('standalone package builds a valid ZIP and checksum', () => {
  const out = mkdtempSync(join(tmpdir(), 'agy-supplier-package-'))
  try {
    const result = spawnSync(process.execPath, [join(ext, 'scripts/package.mjs'), out], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const name = `agy-supplier-models-${plugin.version}.zip`
    const zip = readFileSync(join(out, name))
    assert.deepEqual([...zip.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
    const expected = createHash('sha256').update(zip).digest('hex')
    assert.equal(readFileSync(join(out, `${name}.sha256`), 'utf8').trim(), `${expected}  ${name}`)
    assert.match(readFileSync(join(out, name), 'utf8'), /plugin\.json/)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})