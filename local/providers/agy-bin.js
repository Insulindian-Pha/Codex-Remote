'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const {
  buildSpawnEnv,
  killProcessTree,
  expandPath,
} = require('./codex-bin')

function getEnvInsensitive(env, name) {
  if (!env) return undefined
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

function isFile(p) {
  if (!p) return false
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function findOnPath(names, env = process.env, platform = process.platform, checkFile = isFile) {
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathVal = platform === 'win32' ? getEnvInsensitive(env, 'PATH') : env?.PATH
  if (!pathVal) return null
  const dirs = String(pathVal).split(delimiter)
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  for (let dir of dirs) {
    dir = dir.trim()
    if (!dir) continue
    if (dir.startsWith('"') && dir.endsWith('"') && dir.length >= 2) {
      dir = dir.slice(1, -1)
    }
    if (!dir) continue
    for (const name of names) {
      const candidate = pathImpl.join(dir, name)
      if (checkFile(candidate)) return candidate
    }
  }
  return null
}

function parseShimArgs(raw) {
  if (!raw || typeof raw !== 'string') return []
  const args = []
  let current = ''
  let quote = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        args.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) args.push(current)
  return args
}

function stripOuterQuotes(value) {
  let s = String(value || '').trim()
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim()
  }
  return s
}

function resolveScoopShim(exePath, options = {}) {
  if (typeof exePath !== 'string' || !/\.exe$/i.test(exePath)) return null
  const env = options.env || process.env
  const platform = options.platform || 'win32'
  const shimFile = exePath.replace(/\.exe$/i, '.shim')
  if (!isFile(shimFile)) return null

  try {
    const raw = fs.readFileSync(shimFile, 'utf8').slice(0, 65536).replace(/^\uFEFF/, '')
    let targetRaw = ''
    let argsRaw = ''
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
      const pathMatch = trimmed.match(/^path\s*=\s*(.+)$/i)
      if (pathMatch) {
        targetRaw = stripOuterQuotes(pathMatch[1])
        continue
      }
      const argsMatch = trimmed.match(/^args\s*=\s*(.+)$/i)
      if (argsMatch) {
        argsRaw = argsMatch[1].trim()
      }
    }
    if (!targetRaw) return null
    let targetPath = expandPath(targetRaw, env, platform)
    const pathImpl = platform === 'win32' ? path.win32 : path.posix
    if (!pathImpl.isAbsolute(targetPath)) {
      targetPath = pathImpl.resolve(pathImpl.dirname(shimFile), targetPath)
    }
    if (!isFile(targetPath)) return null
    return {
      targetPath,
      shimFile,
      argsPrefix: parseShimArgs(argsRaw),
    }
  } catch {
    return null
  }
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
    const patterns = [
      /"(?:%dp0%|%~dp0)\\?([^"\r\n]+?\.(?:c?m?js))"/i,
      /(?:%dp0%|%~dp0)\\?([^\s"\r\n]+?\.(?:c?m?js))/i,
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
            found: true,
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
    found: isFile(cmdPath),
  }
}

function wrapWindowsExecutable(exePath, source, options = {}) {
  if (/\.(?:cmd|bat)$/i.test(exePath)) {
    return resolveCmdShim(exePath, { ...options, source })
  }
  if (/\.exe$/i.test(exePath)) {
    const shim = resolveScoopShim(exePath, options)
    if (shim) {
      return {
        command: shim.targetPath,
        argsPrefix: shim.argsPrefix,
        displayPath: shim.targetPath,
        shimPath: exePath,
        source,
        via: 'scoop-shim',
        found: true,
      }
    }
  }
  return {
    command: exePath,
    argsPrefix: [],
    displayPath: exePath,
    source,
    via: 'direct',
    found: isFile(exePath),
  }
}

function discoverWhereAgy(env = process.env) {
  const candidates = ['agy.exe', 'agy.cmd', 'antigravity-cli.exe']
  for (const name of candidates) {
    try {
      const r = spawnSync('where.exe', [name], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 4000,
        env: buildSpawnEnv({}, env, 'win32'),
      })
      if (r.status !== 0 || !r.stdout) continue
      const lines = r.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && isFile(s))
      if (lines.length) {
        return (
          lines.find((s) => /\.exe$/i.test(s)) ||
          lines.find((s) => /\.(?:cmd|bat)$/i.test(s)) ||
          lines[0]
        )
      }
    } catch {}
  }
  return null
}

function getScoopFallbackCandidates(env = process.env, customFallbacks = null) {
  if (Array.isArray(customFallbacks)) return customFallbacks
  const userProfile = getEnvInsensitive(env, 'USERPROFILE')
  const scoopDir = getEnvInsensitive(env, 'SCOOP')
  const raw = []
  if (userProfile) {
    raw.push(path.win32.join(userProfile, 'scoop', 'shims', 'agy.exe'))
  }
  if (scoopDir) {
    raw.push(path.win32.join(scoopDir, 'shims', 'agy.exe'))
  }
  raw.push('D:\\scoop\\shims\\agy.exe')
  if (userProfile) {
    raw.push(
      path.win32.join(
        userProfile,
        'scoop',
        'apps',
        'Antigravity-cli',
        'current',
        'antigravity-cli.exe',
      ),
    )
  }
  if (scoopDir) {
    raw.push(
      path.win32.join(
        scoopDir,
        'apps',
        'Antigravity-cli',
        'current',
        'antigravity-cli.exe',
      ),
    )
  }
  raw.push('D:\\scoop\\apps\\Antigravity-cli\\current\\antigravity-cli.exe')

  const seen = new Set()
  const deduped = []
  for (const p of raw) {
    const key = p.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(p)
  }
  return deduped
}

function resolveAgyBinary(configuredPath, options = {}) {
  const platform = options.platform || process.platform
  const env = options.env || process.env
  const checkFile = typeof options.fileExists === 'function' ? options.fileExists : isFile
  const raw = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  const expanded = expandPath(raw, env, platform)
  const lower = expanded.toLowerCase()
  const isDefaultName =
    !expanded ||
    lower === 'agy' ||
    lower === 'antigravity-cli' ||
    (platform === 'win32' && (lower === 'agy.exe' || lower === 'antigravity-cli.exe'))

  if (!isDefaultName) {
    if (platform === 'win32') {
      const hasSep = /[\\/]/.test(expanded)
      if (!hasSep && !/\.(?:exe|cmd|bat)$/i.test(expanded)) {
        const hit = findOnPath(
          [expanded + '.exe', expanded + '.cmd', expanded + '.bat', expanded],
          env,
          platform,
          checkFile,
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
      found: checkFile(expanded),
    }
  }

  if (platform === 'win32') {
    const onPath = findOnPath(
      ['agy.exe', 'agy.cmd', 'agy.bat', 'antigravity-cli.exe'],
      env,
      platform,
      checkFile,
    )
    if (onPath) return wrapWindowsExecutable(onPath, 'path', options)

    if (!options.skipWhere && env === process.env) {
      const fromWhere = discoverWhereAgy(env)
      if (fromWhere) return wrapWindowsExecutable(fromWhere, 'where', options)
    }

    if (!options.skipScoopFallbacks) {
      const fallbacks = getScoopFallbackCandidates(env, options.scoopFallbacks)
      for (const candidate of fallbacks) {
        if (checkFile(candidate)) {
          return wrapWindowsExecutable(candidate, 'scoop', options)
        }
      }
    }

    return {
      command: 'agy',
      argsPrefix: [],
      displayPath: 'agy',
      source: 'default',
      via: 'direct',
      found: false,
    }
  }

  const onPosixPath = findOnPath(['agy', 'antigravity-cli'], env, platform, checkFile)
  if (onPosixPath) {
    return {
      command: onPosixPath,
      argsPrefix: [],
      displayPath: onPosixPath,
      source: 'path',
      via: 'direct',
      found: true,
    }
  }

  return {
    command: expanded || 'agy',
    argsPrefix: [],
    displayPath: expanded || 'agy',
    source: 'default',
    via: 'direct',
    found: false,
  }
}

function collectNoProxyEntries(sourceEnv, entries, seen) {
  if (!sourceEnv || typeof sourceEnv !== 'object') return
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k.toLowerCase() !== 'no_proxy') continue
    if (typeof v !== 'string') continue
    for (const part of v.split(',')) {
      const clean = part.trim()
      if (!clean) continue
      const norm = clean.toLowerCase()
      if (seen.has(norm)) continue
      seen.add(norm)
      entries.push(clean)
    }
  }
}

function buildAgyEnv(extra = {}, baseEnv = process.env, platform = process.platform) {
  const out = buildSpawnEnv(extra, baseEnv, platform)

  const entries = []
  const seen = new Set()
  collectNoProxyEntries(baseEnv, entries, seen)
  collectNoProxyEntries(extra, entries, seen)
  for (const required of ['127.0.0.1', 'localhost']) {
    if (!seen.has(required)) {
      seen.add(required)
      entries.push(required)
    }
  }

  for (const k of Object.keys(out)) {
    if (k.toLowerCase() === 'no_proxy') delete out[k]
  }
  const merged = entries.join(',')
  out.NO_PROXY = merged
  out.no_proxy = merged
  return out
}

module.exports = {
  resolveAgyBinary,
  resolveScoopShim,
  buildAgyEnv,
  buildSpawnEnv,
  killProcessTree,
  expandPath,
}
