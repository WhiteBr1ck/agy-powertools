import { readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

for (const name of ['plugin.json', 'package.json', 'hooks.json', 'mcp_config.json', 'sidecars/supplier_models/sidecar.json', 'sidecars/supplier_models/package.json']) {
  try { JSON.parse(readFileSync(join(root, name), 'utf8')) }
  catch (error) { failures.push(`${name}: ${error.message}`) }
}

for (const portableFile of ['plugin.json', 'hooks.json', 'mcp_config.json', 'sidecars/supplier_models/sidecar.json', 'README.md']) {
  const txt = readFileSync(join(root, portableFile), 'utf8')
  if (/C:\\Users\\|\/Users\//i.test(txt)) {
    failures.push(`${portableFile}: contains hardcoded user home path`)
  }
}

const plugin = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const sidecar = JSON.parse(readFileSync(join(root, 'sidecars/supplier_models/sidecar.json'), 'utf8'))
const sidecarPkg = JSON.parse(readFileSync(join(root, 'sidecars/supplier_models/package.json'), 'utf8'))
if (plugin.version !== pkg.version || pkg.version !== sidecarPkg.version) failures.push('version mismatch between plugin.json, package.json and sidecar package.json')
if (sidecar.command !== 'node' || !Array.isArray(sidecar.args) || !sidecar.args.includes('main.mjs')) failures.push('sidecar.json must launch node main.mjs')

const runtime = readFileSync(join(root, 'sidecars/supplier_models/runtime.js'), 'utf8')
if (!runtime.includes(`VERSION = '${plugin.version}'`)) failures.push('runtime.js version does not match plugin version')
if (!runtime.includes('createLandingConversation') || !runtime.includes('gap-y-3')) failures.push('runtime.js is missing conversation creation or native thread anchoring')

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'dist' || entry === 'node_modules' || entry === '.git') continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) walk(path)
    else if (/\.(mjs|js)$/.test(entry)) {
      try { execFileSync(process.execPath, ['--check', path], { stdio: 'pipe' }) }
      catch (error) { failures.push(`${relative(root, path)}: syntax error: ${String(error.stderr || error.message).trim()}`) }
    }
  }
}
walk(root)

if (failures.length) {
  console.error(failures.join('\n'))
  process.exit(1)
}
console.log(`agy-supplier-models v${plugin.version}: manifests, sidecar and JavaScript checks passed`)
