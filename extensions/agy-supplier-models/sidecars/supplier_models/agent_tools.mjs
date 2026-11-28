import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build'])
const MAX_READ_BYTES = 32 * 1024
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_CMD_BYTES = 24 * 1024
const MAX_DIFF_PREVIEW_CHARS = 1200

const DANGEROUS_COMMAND_PATTERNS = [
  { re: /\brm\s+-[a-z]*r[a-z]*f\s+(?:\/|~|\.\.|[a-z]:\\)/i, reason: '禁止递归强制删除根目录、上级目录或盘符路径' },
  { re: /\bRemove-Item\b[^\n]*-Recurse[^\n]*(?:\.\.|[a-z]:\\)/i, reason: '禁止递归删除工作区外路径' },
  { re: /\b(?:del|erase)\s+\/[sqf]/i, reason: '禁止批量强制删除命令' },
  { re: /\b(?:rd|rmdir)\s+\/s/i, reason: '禁止递归目录删除命令' },
  { re: /\b(?:format\s+[a-z]:|mkfs\.)/i, reason: '禁止磁盘格式化命令' },
  { re: /\bgit\s+push\s+(?:--force|-f)\b/i, reason: '禁止 git 强推 (push --force)' },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: '禁止 git reset --hard 破坏工作区' },
  { re: /\bgit\s+clean\s+-[a-z]*f[a-z]*d/i, reason: '禁止 git clean 强制清扫未跟踪文件' },
  { re: /ai-providers\.json|\.gemini[\\/]antigravity|\.ssh[\\/]id_|\.aws[\\/]credentials|ANTIGRAVITY_CSRF_TOKEN/i, reason: '禁止访问敏感凭据或 Antigravity 内部配置路径' },
]

export function checkCommandPolicy(command) {
  const cmd = String(command || '').trim()
  if (!cmd) return { allowed: false, reason: '空命令' }
  for (const rule of DANGEROUS_COMMAND_PATTERNS) {
    if (rule.re.test(cmd)) return { allowed: false, reason: rule.reason }
  }
  return { allowed: true }
}

export function buildSafeEnv(baseEnv = process.env) {
  const clean = {}
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (/(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE_KEY|COOKIE|BEARER)/i.test(k)) continue
    if (v !== undefined) clean[k] = v
  }
  return clean
}

export function defaultAuditLog() {
  return process.env.AGY_SUPPLIER_AUDIT_LOG
    || path.join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'command-audit.jsonl')
}

function appendCommandAudit(entry, auditLog = defaultAuditLog()) {
  try {
    mkdirSync(path.dirname(auditLog), { recursive: true })
    appendFileSync(auditLog, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {}
}

export function resolveSafePath(rootDir, targetPath = '.') {
  if (!rootDir) throw new Error('cwd 不能为空')
  const rootReal = realpathSync(String(rootDir))
  if (!statSync(rootReal).isDirectory()) throw new Error(`cwd 不是目录：${rootDir}`)

  const raw = String(targetPath || '.').trim() || '.'
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw)

  const tail = []
  let cur = resolved
  while (!existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    tail.unshift(path.basename(cur))
    cur = parent
  }
  const baseReal = existsSync(cur) ? realpathSync(cur) : cur
  const canonical = tail.length ? path.join(baseReal, ...tail) : baseReal

  const rel = path.relative(rootReal, canonical)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界：禁止访问工作区之外的路径 (${raw})`)
  }
  return {
    absPath: canonical,
    relPath: rel ? rel.replace(/\\/g, '/') : '.',
  }
}

export function getToolDefinitions({ mode = 'read_only', allowCommands = false } = {}) {
  const defs = [
    {
      name: 'list_dir',
      description: 'List files and subdirectories inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path inside workspace (default ".").' },
          maxDepth: { type: 'integer', description: 'Max recursion depth (1-5, default 2).' },
          maxEntries: { type: 'integer', description: 'Max entries to return (1-500, default 200).' },
        },
      },
    },
    {
      name: 'search_files',
      description: 'Search text or regex matches across files inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search string or regex pattern.' },
          path: { type: 'string', description: 'Relative subdirectory or file path (default ".").' },
          isRegex: { type: 'boolean', description: 'Interpret query as RegExp (default false).' },
          maxResults: { type: 'integer', description: 'Max matched lines (1-200, default 50).' },
        },
        required: ['query'],
      },
    },
    {
      name: 'read_file',
      description: 'Read line-numbered UTF-8 file contents from the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace.' },
          startLine: { type: 'integer', description: '1-based start line (default 1).' },
          endLine: { type: 'integer', description: '1-based inclusive end line (default startLine + 199).' },
        },
        required: ['path'],
      },
    },
  ]

  if (mode === 'workspace_write') {
    defs.push(
      {
        name: 'write_file',
        description: 'Create or overwrite a UTF-8 file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path inside workspace.' },
            content: { type: 'string', description: 'Full file content to write.' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description: 'Replace an exact target string in an existing workspace file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path inside workspace.' },
            target: { type: 'string', description: 'Exact existing text to replace.' },
            replacement: { type: 'string', description: 'Replacement text.' },
            replaceAll: { type: 'boolean', description: 'Replace all occurrences (default false).' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    )
    if (allowCommands) {
      defs.push({
        name: 'run_command',
        description: 'Run a shell command with cwd set to the workspace root.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute.' },
            timeoutMs: { type: 'integer', description: 'Timeout in ms (5000-120000, default 30000).' },
          },
          required: ['command'],
        },
      })
    }
  }
  return defs
}

function clamp(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function execShell(command, cwd, timeout, env) {
  return new Promise(resolve => {
    const file = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
    const args = process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : ['-c', command]
    execFile(file, args, { cwd, timeout, maxBuffer: 1024 * 1024, windowsHide: true, env }, (error, stdout, stderr) => {
      const code = error
        ? (typeof error.code === 'number' ? error.code : (error.killed ? 'TIMEOUT' : 1))
        : 0
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), killed: Boolean(error?.killed) })
    })
  })
}

function buildCompactDiff(beforeText, afterText) {
  const before = beforeText === null ? [] : String(beforeText).split(/\r?\n/)
  const after = String(afterText || '').split(/\r?\n/)
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (
    suffix < (before.length - prefix)
    && suffix < (after.length - prefix)
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix++
  const removed = before.slice(prefix, before.length - suffix)
  const added = after.slice(prefix, after.length - suffix)
  const lines = [
    ...removed.slice(0, 12).map(l => `- ${l}`),
    ...(removed.length > 12 ? [`- ... (${removed.length - 12} more lines)`] : []),
    ...added.slice(0, 12).map(l => `+ ${l}`),
    ...(added.length > 12 ? [`+ ... (${added.length - 12} more lines)`] : []),
  ]
  return {
    addedLines: added.length,
    removedLines: removed.length,
    preview: lines.join('\n').slice(0, MAX_DIFF_PREVIEW_CHARS),
  }
}

export function createToolExecutor({ cwd, mode = 'read_only', allowCommands = false, redact = s => s, auditLog = defaultAuditLog() } = {}) {
  const rootReal = resolveSafePath(cwd, '.').absPath
  const normalizedMode = mode === 'workspace_write' ? 'workspace_write' : 'read_only'
  const canCmd = normalizedMode === 'workspace_write' && Boolean(allowCommands)
  const definitions = getToolDefinitions({ mode: normalizedMode, allowCommands: canCmd })
  const filesModified = new Set()
  const originalSnapshots = new Map()

  const captureSnapshot = (absPath, relPath) => {
    if (originalSnapshots.has(relPath)) return
    originalSnapshots.set(relPath, existsSync(absPath) ? readFileSync(absPath, 'utf8') : null)
  }

  async function execute(name, args = {}) {
    try {
      if (name === 'list_dir') {
        const { absPath, relPath } = resolveSafePath(rootReal, args.path || '.')
        const maxDepth = clamp(args.maxDepth, 1, 5, 2)
        const maxEntries = clamp(args.maxEntries, 1, 500, 200)
        const lines = []
        const walk = (dir, prefix, depth) => {
          if (lines.length >= maxEntries) return
          const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
          for (const ent of entries) {
            if (lines.length >= maxEntries) break
            const isExplicitTarget = prefix === '' && ent.name === path.basename(absPath)
            if (ent.isDirectory() && SKIP_DIRS.has(ent.name) && !isExplicitTarget) continue
            const rel = prefix ? `${prefix}/${ent.name}` : ent.name
            lines.push(ent.isDirectory() ? `${rel}/` : rel)
            if (ent.isDirectory() && depth < maxDepth) {
              walk(path.join(dir, ent.name), rel, depth + 1)
            }
          }
        }
        walk(absPath, '', 1)
        const header = `Directory ${relPath} (${lines.length} entries):`
        return { ok: true, output: `${header}\n${lines.join('\n')}`, summary: `${relPath} (${lines.length}项)` }
      }

      if (name === 'search_files') {
        const query = String(args.query || '')
        if (!query) return { ok: false, output: 'Error: query 不能为空', summary: '空查询' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path || '.')
        const maxResults = clamp(args.maxResults, 1, 200, 50)
        const regex = args.isRegex ? new RegExp(query) : null
        const matches = []
        const scanFile = (fileAbs, fileRel) => {
          if (matches.length >= maxResults) return
          const st = statSync(fileAbs)
          if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return
          const buf = readFileSync(fileAbs)
          if (buf.includes(0)) return
          const lines = buf.toString('utf8').split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            const hit = regex ? regex.test(line) : line.includes(query)
            if (hit) {
              matches.push(`${fileRel}:${i + 1}: ${line.slice(0, 300)}`)
              if (matches.length >= maxResults) break
            }
          }
        }
        const walk = (dir, prefix) => {
          if (matches.length >= maxResults) return
          const st = statSync(dir)
          if (st.isFile()) {
            scanFile(dir, relPath)
            return
          }
          for (const ent of readdirSync(dir, { withFileTypes: true })) {
            if (matches.length >= maxResults) break
            if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue
            const childAbs = path.join(dir, ent.name)
            const childRel = prefix === '.' ? ent.name : `${prefix}/${ent.name}`
            if (ent.isDirectory()) walk(childAbs, childRel)
            else if (ent.isFile()) scanFile(childAbs, childRel)
          }
        }
        walk(absPath, relPath)
        return {
          ok: true,
          output: matches.length ? matches.join('\n') : 'No matches found.',
          summary: `${matches.length} 处匹配`,
        }
      }

      if (name === 'read_file') {
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path)
        const st = statSync(absPath)
        if (!st.isFile()) return { ok: false, output: `Error: 不是文件: ${relPath}`, summary: '非文件' }
        const lines = readFileSync(absPath, 'utf8').split(/\r?\n/)
        const start = clamp(args.startLine, 1, Math.max(1, lines.length), 1)
        const end = clamp(args.endLine, start, lines.length, Math.min(lines.length, start + 199))
        let out = ''
        for (let i = start; i <= end; i++) {
          const line = `${i}: ${lines[i - 1]}\n`
          if (out.length + line.length > MAX_READ_BYTES) {
            out += `... [truncated at ${MAX_READ_BYTES} bytes, read up to line ${i - 1}]\n`
            break
          }
          out += line
        }
        return { ok: true, output: `File ${relPath} (lines ${start}-${end} of ${lines.length}):\n${out}`, summary: `${relPath} L${start}-${end}` }
      }

      if (name === 'write_file') {
        if (normalizedMode !== 'workspace_write') {
          return { ok: false, output: 'Permission denied: 当前处于 read_only 模式，禁止写入文件。', summary: '权限拒绝' }
        }
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path)
        captureSnapshot(absPath, relPath)
        const content = String(args.content ?? '')
        mkdirSync(path.dirname(absPath), { recursive: true })
        writeFileSync(absPath, content, 'utf8')
        filesModified.add(relPath)
        return { ok: true, output: `Wrote ${relPath} (${Buffer.byteLength(content, 'utf8')} bytes).`, summary: `写入 ${relPath}` }
      }

      if (name === 'edit_file') {
        if (normalizedMode !== 'workspace_write') {
          return { ok: false, output: 'Permission denied: 当前处于 read_only 模式，禁止编辑文件。', summary: '权限拒绝' }
        }
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path)
        const target = String(args.target ?? '')
        const replacement = String(args.replacement ?? '')
        if (!target) return { ok: false, output: 'Error: target 不能为空', summary: '空目标' }
        captureSnapshot(absPath, relPath)
        const raw = readFileSync(absPath, 'utf8')
        const count = raw.split(target).length - 1
        if (count === 0) return { ok: false, output: `Error: target 未在 ${relPath} 中找到`, summary: '未找到目标' }
        if (count > 1 && !args.replaceAll) {
          return { ok: false, output: `Error: target 在 ${relPath} 中出现 ${count} 次，请提供更精确上下文或传 replaceAll: true`, summary: `匹配过多(${count})` }
        }
        const updated = args.replaceAll ? raw.split(target).join(replacement) : raw.replace(target, replacement)
        writeFileSync(absPath, updated, 'utf8')
        filesModified.add(relPath)
        return { ok: true, output: `Edited ${relPath} (${args.replaceAll ? count : 1} replacement).`, summary: `编辑 ${relPath}` }
      }

      if (name === 'run_command') {
        if (!canCmd) {
          return { ok: false, output: 'Permission denied: 未启用 allowCommands 或处于 read_only 模式，禁止执行命令。', summary: '权限拒绝' }
        }
        const command = String(args.command || '').trim()
        const policy = checkCommandPolicy(command)
        if (!policy.allowed) {
          appendCommandAudit({ at: new Date().toISOString(), cwd: rootReal, command: redact(command), allowed: false, reason: policy.reason }, auditLog)
          return { ok: false, output: `Command blocked by safety policy: ${policy.reason}`, summary: '安全策略拦截' }
        }
        const timeout = clamp(args.timeoutMs, 5000, 120_000, 30_000)
        const startedAt = Date.now()
        const res = await execShell(command, rootReal, timeout, buildSafeEnv())
        appendCommandAudit({ at: new Date().toISOString(), cwd: rootReal, command: redact(command), allowed: true, exitCode: res.code, ms: Date.now() - startedAt }, auditLog)
        const combined = redact([
          `exitCode: ${res.code}${res.killed ? ' (timed out)' : ''}`,
          res.stdout ? `stdout:\n${res.stdout}` : '',
          res.stderr ? `stderr:\n${res.stderr}` : '',
        ].filter(Boolean).join('\n\n')).slice(0, MAX_CMD_BYTES)
        return { ok: res.code === 0, output: combined, summary: `exit=${res.code}` }
      }

      return { ok: false, output: `Unknown tool: ${name}`, summary: '未知工具' }
    } catch (error) {
      return { ok: false, output: redact(`Tool error (${name}): ${error?.message || error}`), summary: '执行失败' }
    }
  }

  function getFileDiffs() {
    const out = []
    for (const relPath of [...filesModified].slice(0, 10)) {
      const before = originalSnapshots.has(relPath) ? originalSnapshots.get(relPath) : null
      let after = ''
      try {
        const { absPath } = resolveSafePath(rootReal, relPath)
        after = existsSync(absPath) ? readFileSync(absPath, 'utf8') : ''
      } catch {
        continue
      }
      const diff = buildCompactDiff(before, after)
      out.push({
        path: relPath,
        action: before === null ? 'created' : 'modified',
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        preview: diff.preview,
      })
    }
    return out
  }

  return {
    cwd: rootReal,
    mode: normalizedMode,
    allowCommands: canCmd,
    definitions,
    execute,
    getModifiedFiles: () => [...filesModified],
    getFileDiffs,
  }
}
