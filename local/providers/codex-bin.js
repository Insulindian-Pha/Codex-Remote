'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

let msixCache = null

function clearResolverCache() {
  msixCache = null
}

function getEnvInsensitive(env, name) {
  if (!env) return undefined
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

function expandPath(raw, env = process.env, platform = process.platform) {
  if (typeof raw !== 'string') return ''
  let value = raw.trim()
  if (!value) return ''
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1)
  }
  if (platform === 'win32') {
    value = value.replace(/%([^%]+)%/g, (match, name) => {
      const found = getEnvInsensitive(env, name)
      return found !== undefined ? found : match
    })
  } else {
    value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, a, b) => {
      const name = a || b
      return env && env[name] !== undefined ? env[name] : match
    })
  }
  if (value === '~' || value.startsWith('~/') || (platform === 'win32' && value.startsWith('~\\'))) {
    const home = platform === 'win32'
      ? (getEnvInsensitive(env, 'USERPROFILE') || getEnvInsensitive(env, 'HOME') || os.homedir())
      : (env?.HOME || os.homedir())
    if (home) {
      value = value.length === 1 ? home : path.join(home, value.slice(2))
    }
  }
  return value
}

function buildSpawnEnv(extra = {}, baseEnv = process.env, platform = process.platform) {
  const delimiter = platform === 'win32' ? ';' : ':'
  const out = {}
  const keyMap = new Map()
  const setKey = (k, v) => {
    if (platform === 'win32') {
      const lower = k.toLowerCase()
      const existing = keyMap.get(lower)
      if (existing && existing !== k) delete out[existing]
      const canonical = existing || k
      keyMap.set(lower, canonical)
      if (v === undefined) delete out[canonical]
      else out[canonical] = v
    } else {
      if (v === undefined) delete out[k]
      else out[k] = v
    }
  }

  let basePathKey = platform === 'win32' ? 'Path' : 'PATH'
  const basePathParts = []
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (platform === 'win32' && k.toLowerCase() === 'path') {
      basePathKey = k
      if (v) basePathParts.push(...String(v).split(delimiter))
      continue
    }
    if (platform !== 'win32' && k === 'PATH') {
      if (v) basePathParts.push(...String(v).split(delimiter))
      continue
    }
    setKey(k, v)
  }

  let explicitPathParts = null
  const prependParts = []
  if (extra && typeof extra === 'object') {
    if (Array.isArray(extra.prependPath)) {
      for (const dir of extra.prependPath) {
        if (typeof dir === 'string' && dir.trim() && dir.trim() !== '.') {
          prependParts.push(dir.trim())
        }
      }
    }
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'prependPath') continue
      if ((platform === 'win32' && k.toLowerCase() === 'path') || (platform !== 'win32' && k === 'PATH')) {
        explicitPathParts = typeof v === 'string' ? v.split(delimiter) : []
        continue
      }
      setKey(k, v)
    }
  }

  const combined = [...prependParts, ...(explicitPathParts ?? basePathParts)]
  const seen = new Set()
  const deduped = []
  for (const part of combined) {
    const clean = typeof part === 'string' ? part.trim() : ''
    if (!clean || clean === '.') continue
    const norm = platform === 'win32' ? clean.toLowerCase() : clean
    if (seen.has(norm)) continue
    seen.add(norm)
    deduped.push(clean)
  }
  if (deduped.length) {
    out[basePathKey] = deduped.join(delimiter)
    if (platform === 'win32') keyMap.set('path', basePathKey)
  }
  return out
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function findOnPath(names, env = process.env, platform = process.platform) {
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathVal = platform === 'win32' ? getEnvInsensitive(env, 'PATH') : env?.PATH
  if (!pathVal) return null
  const dirs = String(pathVal).split(delimiter)
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  for (let dir of dirs) {
    dir = dir.trim()
    if (!dir) continue
    if (dir.startsWith('"') && dir.endsWith('"') && dir.length >= 2) dir = dir.slice(1, -1)
    if (!dir) continue
    for (const name of names) {
      const candidate = pathImpl.join(dir, name)
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

function resolveNodeForShim(nodePath, env = process.env, platform = process.platform) {
  const expanded = expandPath(nodePath || '', env, platform)
  if (expanded && expanded.toLowerCase() !== 'node' && expanded.toLowerCase() !== 'node.exe') {
    if (isFile(expanded)) return expanded
  }
  const onPath = findOnPath(platform === 'win32' ? ['node.exe'] : ['node'], env, platform)
  if (onPath) return onPath
  if (!process.versions?.electron && process.execPath && isFile(process.execPath)) {
    return process.execPath
  }
  return null
}

function resolveCmdShim(cmdPath, options = {}) {
  const env = options.env || process.env
  const platform = options.platform || process.platform
  const source = options.source || 'configured'
  try {
    const content = fs.readFileSync(cmdPath, 'utf8').slice(0, 65536)
    // Match npm/pnpm/yarn/scoop style wrappers pointing to a JS entrypoint relative to %dp0% / %~dp0
    const patterns = [
      /"%(?:~?dp0)%\\?([^"\r\n]+?\.(?:c?m?js))"/i,
      /%(?:~?dp0)%\\?([^\s"\r\n]+?\.(?:c?m?js))/i,
    ]
    for (const re of patterns) {
      const m = content.match(re)
      if (!m) continue
      const rel = m[1].replace(/^[\\/]+/, '')
      const jsPath = path.resolve(path.dirname(cmdPath), rel)
      if (isFile(jsPath)) {
        const nodeBin = resolveNodeForShim(options.nodePath, env, platform)
        if (nodeBin) {
          return {
            command: nodeBin,
            argsPrefix: [jsPath],
            displayPath: cmdPath,
            resolvedScript: jsPath,
            source,
            via: 'node-shim',
          }
        }
      }
    }
  } catch {}
  return {
    command: getEnvInsensitive(env, 'ComSpec') || 'cmd.exe',
    argsPrefix: ['/d', '/s', '/c', cmdPath],
    displayPath: cmdPath,
    source,
    via: 'cmd',
  }
}

function wrapWindowsExecutable(exePath, source, options = {}) {
  if (/\.(?:cmd|bat)$/i.test(exePath)) {
    return resolveCmdShim(exePath, { ...options, source })
  }
  return {
    command: exePath,
    argsPrefix: [],
    displayPath: exePath,
    source,
    via: 'direct',
  }
}

function discoverWhereCodex(env = process.env) {
  try {
    const r = spawnSync('where.exe', ['codex'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 4000,
      env: buildSpawnEnv({}, env, 'win32'),
    })
    if (r.status !== 0 || !r.stdout) return null
    const lines = r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && isFile(s))
    if (!lines.length) return null
    return (
      lines.find((s) => /\.exe$/i.test(s)) ||
      lines.find((s) => /\.(?:cmd|bat)$/i.test(s)) ||
      lines[0]
    )
  } catch {
    return null
  }
}

function discoverMsixCodex(options = {}) {
  if (msixCache && fs.existsSync(msixCache)) return msixCache
  msixCache = null
  if (options.msixResolver) {
    const custom = options.msixResolver()
    if (custom && fs.existsSync(custom)) {
      msixCache = custom
      return custom
    }
    return null
  }
  try {
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1).InstallLocation",
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 8000 },
    )
    if (r.status !== 0 || !r.stdout) return null
    const loc = r.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (!loc) return null
    const candidate = path.win32.join(loc, 'app', 'resources', 'codex.exe')
    if (fs.existsSync(candidate)) {
      msixCache = candidate
      return candidate
    }
  } catch {}
  return null
}

function resolveCodexBinary(configuredPath, options = {}) {
  const platform = options.platform || process.platform
  const env = options.env || process.env
  const raw = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  const expanded = expandPath(raw, env, platform)
  const isDefaultName =
    !expanded ||
    expanded.toLowerCase() === 'codex' ||
    (platform === 'win32' && expanded.toLowerCase() === 'codex.exe')

  if (!isDefaultName) {
    if (platform === 'win32') {
      const hasSep = /[\\/]/.test(expanded)
      if (!hasSep && !/\.(?:exe|cmd|bat)$/i.test(expanded)) {
        const hit = findOnPath(
          [expanded + '.exe', expanded + '.cmd', expanded + '.bat', expanded],
          env,
          platform,
        )
        if (hit) return wrapWindowsExecutable(hit, 'configured', options)
      }
      return wrapWindowsExecutable(expanded, 'configured', options)
    }
    return {
      command: expanded,
      argsPrefix: [],
      displayPath: expanded,
      source: 'configured',
      via: 'direct',
    }
  }

  if (platform === 'win32') {
    const onPath = findOnPath(['codex.exe', 'codex.cmd', 'codex.bat'], env, platform)
    if (onPath) return wrapWindowsExecutable(onPath, 'path', options)

    if (!options.skipWhere && env === process.env) {
      const fromWhere = discoverWhereCodex(env)
      if (fromWhere) return wrapWindowsExecutable(fromWhere, 'where', options)
    }

    if (!options.skipMsix) {
      const msix = discoverMsixCodex(options)
      if (msix) return wrapWindowsExecutable(msix, 'msix', options)
    }

    return {
      command: 'codex',
      argsPrefix: [],
      displayPath: 'codex',
      source: 'default',
      via: 'direct',
      found: false,
    }
  }

  return {
    command: expanded || 'codex',
    argsPrefix: [],
    displayPath: expanded || 'codex',
    source: 'default',
    via: 'direct',
  }
}

function killProcessTree(child, options = {}) {
  if (!child) return
  try {
    child.stdin?.end?.()
  } catch {}
  if (child.exitCode !== null && child.exitCode !== undefined) return
  if (child.signalCode !== null && child.signalCode !== undefined) return

  const platform = options.platform || process.platform
  if (platform === 'win32') {
    const pid = child.pid
    if (pid) {
      if (options.sync) {
        try {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 5000,
          })
          return
        } catch {}
      } else {
        try {
          const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          })
          killer.on('error', () => {
            try { child.kill() } catch {}
          })
          killer.unref?.()
          return
        } catch {}
      }
    }
    try { child.kill() } catch {}
    return
  }

  if (options.detached && child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM')
      return
    } catch {}
  }
  try { child.kill('SIGTERM') } catch {}
}

module.exports = {
  resolveCodexBinary,
  buildSpawnEnv,
  killProcessTree,
  expandPath,
  clearResolverCache,
  discoverMsixCodex,
}
