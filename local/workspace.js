'use strict'

const { normalizeUriKey, targetPlatform } = require('./targets/detect')

// A task keeps its own root across awaits, timers and child process events.
const context = new (require('node:async_hooks').AsyncLocalStorage)()
projectUri.run = (task, fn) => context.run(task, fn)
projectUri.task = () => context.getStore()
let selected

function isLocal(uri) {
  return Boolean(uri && uri.scheme === 'file' && !uri.authority)
}

function folders(v) {
  if (!v.workspace.isTrusted) return []
  const remoteName = v.env?.remoteName
  return (v.workspace.workspaceFolders || []).filter(({ uri: u }) => {
    if (remoteName === 'ssh-remote')
      return u.scheme === 'vscode-remote' && u.authority.startsWith('ssh-remote+')
    if (remoteName === 'wsl')
      return u.scheme === 'vscode-remote' && u.authority.startsWith('wsl+')
    return !remoteName && u.scheme === 'file' && !u.authority
  })
}

function projectUri(v) {
  const available = folders(v)
  const task = context.getStore()
  if (task) {
    const taskBaseKey = normalizeUriKey(task.base)
    return !task.removed && available.some((f) => normalizeUriKey(f.uri) === taskBaseKey)
      ? task.uri
      : undefined
  }
  if (available.length <= 1) return available[0]?.uri
  if (!selected) {
    const editor = v.window.activeTextEditor?.document.uri
    const active = editor && v.workspace.getWorkspaceFolder(editor)
    const activeKey = normalizeUriKey(active?.uri)
    selected = normalizeUriKey(
      (available.find((f) => normalizeUriKey(f.uri) === activeKey) || available[0]).uri,
    )
  }
  return available.find((f) => normalizeUriKey(f.uri) === selected)?.uri
}

projectUri.folders = folders
projectUri.isLocal = isLocal
projectUri.normalizeUriKey = normalizeUriKey
projectUri.targetPlatform = (uri, env) => targetPlatform(uri, { env })
projectUri.select = (v, key) => {
  const norm = key ? normalizeUriKey(key) : key
  if (norm && !folders(v).some((f) => normalizeUriKey(f.uri) === norm)) return false
  selected = norm
  return true
}

module.exports = projectUri
