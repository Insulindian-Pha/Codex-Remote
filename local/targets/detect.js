'use strict'
const posixPath = require('node:path').posix

const sshOsCache = new Map()

function isWindowsDrivePath(p) {
  return /^(?:\/)?[a-zA-Z]:(?:[\\/]|$)/.test(String(p || ''))
}

function setRemoteOs(authority, osType) {
  if (authority && (osType === 'windows' || osType === 'posix'))
    sshOsCache.set(authority, osType)
}

function getRemoteOs(authority) {
  return authority ? sshOsCache.get(authority) : undefined
}

function clearRemoteOsCache() {
  sshOsCache.clear()
}

function normalizeUriKey(uri) {
  if (!uri) return ''
  const raw = typeof uri === 'string' ? uri : uri.toString()
  let key = raw.replace(
    /^(file:\/\/\/|vscode-remote:\/\/[^/]+\/)([A-Za-z])(?::|%3[Aa])(\/|$)/,
    (_, prefix, drive, sep) => prefix + drive.toLowerCase() + ':' + sep,
  )
  if (/^\/[A-Za-z]:(?:\/|$)/.test(key)) {
    key = '/' + key[1].toLowerCase() + key.slice(2)
  } else if (/^[A-Za-z]:[\\/]/.test(key)) {
    key = '/' + key[0].toLowerCase() + ':' + key.slice(2).replace(/\\/g, '/')
  }
  if (
    key.length > 1 &&
    key.endsWith('/') &&
    !/^(?:file:\/\/\/[a-z]:|vscode-remote:\/\/[^/]+\/[a-z]:|\/[a-z]:|file:\/\/|vscode-remote:\/\/[^/]+)\/$/.test(key)
  ) {
    key = key.replace(/\/+$/, '')
  }
  return key
}

function toWindowsFsPath(uri) {
  if (!uri) return ''
  if (typeof uri === 'string') {
    if (/^\/[a-zA-Z]:(?:\/|$)/.test(uri)) {
      const win = uri[1].toUpperCase() + ':' + uri.slice(3).replace(/\//g, '\\')
      return win.length === 2 ? win + '\\' : win
    }
    if (/^[a-zA-Z]:(?:[\\/]|$)/.test(uri)) {
      const win = uri[0].toUpperCase() + ':' + uri.slice(2).replace(/\//g, '\\')
      return win.length === 2 ? win + '\\' : win
    }
    return uri.replace(/\//g, '\\')
  }
  if (uri.scheme === 'file' && typeof uri.fsPath === 'string' && isWindowsDrivePath(uri.fsPath)) {
    return toWindowsFsPath(uri.fsPath)
  }
  if (typeof uri.path === 'string' && /^\/[a-zA-Z]:(?:\/|$)/.test(uri.path)) {
    return toWindowsFsPath(uri.path)
  }
  return uri.fsPath || uri.path || ''
}

function toUriPathFromWindows(p) {
  const s = String(p || '').replace(/\\/g, '/')
  if (/^[a-zA-Z]:(?:\/|$)/.test(s)) return '/' + s
  return s
}

function normalizeComparePath(uriOrPath, osType = 'posix') {
  let p = typeof uriOrPath === 'string'
    ? uriOrPath
    : (uriOrPath?.path || uriOrPath?.fsPath || '')
  p = p.replace(/\\/g, '/')
  if (/^[a-zA-Z]:(?:\/|$)/.test(p)) p = '/' + p
  p = p.replace(/\/+/g, '/')
  if (osType === 'windows') {
    p = p.toLowerCase()
    if (/^\/[a-z]:$/.test(p)) return p + '/'
    if (p.length > 4 && p.endsWith('/')) p = p.replace(/\/+$/, '')
    return p
  }
  if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '')
  return p
}

function relativeInside(rootUri, childUri, opts = {}) {
  if (!rootUri || !childUri) return null
  if (rootUri.scheme !== childUri.scheme || rootUri.authority !== childUri.authority) return null
  const isWin =
    isWindowsDrivePath(rootUri.path) ||
    isWindowsDrivePath(childUri.path) ||
    detectTarget(rootUri, opts).os === 'windows'
  const osType = isWin ? 'windows' : 'posix'
  const nr = normalizeComparePath(rootUri, osType)
  const nc = normalizeComparePath(childUri, osType)
  if (nc === nr) return ''
  const prefix = nr.endsWith('/') ? nr : nr + '/'
  if (!nc.startsWith(prefix)) return null
  const cleanSegs = (u) => {
    let raw = String(u.path || u.fsPath || '').replace(/\\/g, '/').replace(/\/+/g, '/')
    if (/^[a-zA-Z]:(?:\/|$)/.test(raw)) raw = '/' + raw
    return raw.replace(/^\/+/, '').replace(/\/+$/, '').split('/').filter(Boolean)
  }
  const rootSegs = cleanSegs(rootUri)
  const childSegs = cleanSegs(childUri)
  return childSegs.slice(rootSegs.length).join('/')
}

function targetPlatform(uri, opts = {}) {
  const platform = opts.platform || process.platform
  const env = opts.env || {}
  if (!uri) return platform === 'win32' ? 'windows' : 'posix'
  if (uri.scheme === 'file') return platform === 'win32' ? 'windows' : 'posix'
  if (uri.scheme === 'vscode-remote') {
    const auth = uri.authority || ''
    if (auth.startsWith('wsl+') || env.remoteName === 'wsl') return 'posix'
    if (isWindowsDrivePath(uri.path)) return 'windows'
    const cached = getRemoteOs(auth)
    if (cached) return cached
    return 'posix'
  }
  return platform === 'win32' ? 'windows' : 'posix'
}

function detectTarget(rootUri, opts = {}) {
  const platform = opts.platform || process.platform
  const env = opts.env || {}
  const config = opts.config
  let locality = 'local'
  let remoteName = ''
  if (rootUri?.scheme === 'vscode-remote') {
    locality = 'remote'
    const auth = rootUri.authority || ''
    if (auth.startsWith('wsl+')) remoteName = 'wsl'
    else if (auth.startsWith('ssh-remote+')) remoteName = 'ssh-remote'
    else remoteName = env.remoteName || auth.split('+')[0] || 'remote'
  }
  const os = targetPlatform(rootUri, { platform, env })
  let shell = 'bash'
  if (os === 'windows') {
    const pref = typeof config?.get === 'function'
      ? config.get('windowsShell', 'powershell')
      : (opts.windowsShell || 'powershell')
    shell = pref === 'git-bash' ? 'git-bash' : 'powershell'
  }
  return { locality, os, remoteName, shell }
}

function decodeAuthorityPart(raw) {
  if (/^(?:[0-9a-f]{2})+$/i.test(raw)) {
    try {
      const obj = JSON.parse(Buffer.from(raw, 'hex').toString())
      if (typeof obj.hostName === 'string') return obj.hostName
      if (typeof obj.distroName === 'string') return obj.distroName
    } catch {}
  }
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function hostLabel(u) {
  if (!u) return ''
  if (u.scheme === 'file') return '本机'
  const auth = u.authority || ''
  if (auth.startsWith('wsl+')) {
    const distro = decodeAuthorityPart(auth.slice('wsl+'.length))
    return distro ? 'WSL · ' + distro : 'WSL'
  }
  if (auth.startsWith('ssh-remote+')) {
    const raw = auth.slice('ssh-remote+'.length)
    if (/^(?:[0-9a-f]{2})+$/i.test(raw)) {
      try {
        const obj = JSON.parse(Buffer.from(raw, 'hex').toString())
        if (typeof obj.hostName === 'string') return obj.hostName
      } catch {}
    }
    return raw
  }
  return auth || '远程'
}

function doctorCommand(rootUri, opts = {}) {
  const info = detectTarget(rootUri, opts)
  if (info.os === 'windows' && info.shell === 'powershell') {
    return [
      '$env:COMPUTERNAME',
      'whoami',
      '(Get-Location).Path',
      '"PowerShell " + $PSVersionTable.PSVersion.ToString()',
      'if (Get-Command git -ErrorAction SilentlyContinue) { git --version }',
      'if (Get-Command python -ErrorAction SilentlyContinue) { python --version } elseif (Get-Command py -ErrorAction SilentlyContinue) { py -3 --version }',
      'if (Get-Command conda -ErrorAction SilentlyContinue) { conda env list }',
      '$global:LASTEXITCODE = 0',
    ].join('; ')
  }
  return 'hostname && whoami && pwd && { if command -v conda >/dev/null; then conda env list; fi; }'
}

function toolPromptContext(rootUri, opts = {}) {
  const info = detectTarget(rootUri, opts)
  if (info.os === 'windows' && info.shell === 'powershell') {
    const isLocal = info.locality === 'local'
    return {
      workspaceLabel: isLocal
        ? 'LOCAL Windows workspace (PowerShell)'
        : 'Remote SSH Windows workspace (PowerShell)',
      shellDescription: isLocal ? 'Windows PowerShell' : 'Windows PowerShell (Remote SSH)',
      runDescription: isLocal
        ? 'Run a single-line or multiline PowerShell command (up to 48 KiB) from workspace root under the selected approval mode. Limit 120s.'
        : 'Run a single-line or multiline PowerShell command (up to 48 KiB) from workspace root on the connected Windows SSH host under the selected approval mode. Limit 120s.',
      developerHint: isLocal
        ? 'This is a LOCAL Windows workspace on the user’s computer. All remote_* tools operate locally. The prefix is a legacy name. No remote connection is involved. remote_run executes in Windows PowerShell (UTF-8); use PowerShell syntax rather than POSIX Bash syntax.'
        : 'This is a Remote SSH Windows workspace. All remote_* tools operate on the connected Windows SSH host. remote_run executes in Windows PowerShell (UTF-8); use PowerShell syntax rather than POSIX Bash syntax.',
    }
  }
  if (info.os === 'windows' && info.shell === 'git-bash') {
    const isLocal = info.locality === 'local'
    return {
      workspaceLabel: isLocal
        ? 'LOCAL Windows workspace (Git Bash)'
        : 'Remote SSH Windows workspace (Git Bash)',
      shellDescription: isLocal ? 'Git Bash on Windows' : 'Git Bash (Remote SSH Windows)',
      runDescription:
        'Run a single-line or multiline Git Bash command (up to 48 KiB, heredocs supported) from workspace root under the selected approval mode. Limit 120s.',
      developerHint: isLocal
        ? 'This is a LOCAL Windows workspace on the user’s computer. All remote_* tools operate locally. The prefix is a legacy name. No remote connection is involved. remote_run executes in Git Bash on Windows.'
        : 'This is a Remote SSH Windows workspace. All remote_* tools operate on the connected Windows SSH host using Git Bash.',
    }
  }
  if (info.remoteName === 'wsl') {
    return {
      workspaceLabel: 'WSL Linux workspace (Bash)',
      shellDescription: 'WSL Bash',
      runDescription:
        'Run a single-line or multiline Bash command (up to 48 KiB, heredocs supported) from workspace root in WSL under the selected approval mode. Limit 120s.',
      developerHint:
        'This is a WSL Linux workspace on the user’s computer. All remote_* tools operate inside the connected WSL distribution using Bash.',
    }
  }
  if (info.locality === 'local') {
    return {
      workspaceLabel: 'LOCAL POSIX workspace (Bash)',
      shellDescription: 'Bash',
      runDescription:
        'Run a single-line or multiline Bash command (up to 48 KiB, heredocs supported) from workspace root under the selected approval mode. Limit 120s.',
      developerHint:
        'This is a LOCAL Linux/POSIX workspace on the user’s computer. All remote_* tools operate locally. The prefix is a legacy name. No remote connection is involved.',
    }
  }
  return {
    workspaceLabel: 'Remote SSH Linux/POSIX workspace (Bash)',
    shellDescription: 'Remote Bash (SSH)',
    runDescription:
      'Run a single-line or multiline Bash command (up to 48 KiB, heredocs supported) from workspace root under the selected approval mode. Limit 120s.',
    developerHint:
      'This is a Remote SSH workspace. All remote_* tools operate on the connected SSH host.',
  }
}

function uriBasename(u) {
  if (!u) return ''
  const p = String(u.path || u.fsPath || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return posixPath.basename(p) || p
}

module.exports = {
  isWindowsDrivePath,
  setRemoteOs,
  getRemoteOs,
  clearRemoteOsCache,
  normalizeUriKey,
  toWindowsFsPath,
  toUriPathFromWindows,
  normalizeComparePath,
  relativeInside,
  targetPlatform,
  detectTarget,
  hostLabel,
  doctorCommand,
  toolPromptContext,
  uriBasename,
}
