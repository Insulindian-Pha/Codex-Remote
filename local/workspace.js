'use strict'

// A task keeps its own root across awaits, timers and child process events.
const context = new (require('node:async_hooks').AsyncLocalStorage)()
projectUri.run = (task, fn) => context.run(task, fn)
projectUri.task = () => context.getStore()
let selected
function folders(v) {
  if (!v.workspace.isTrusted) return []
  return (v.workspace.workspaceFolders || []).filter(({uri:u}) =>
    v.env.remoteName === 'ssh-remote'
      ? u.scheme === 'vscode-remote' && u.authority.startsWith('ssh-remote+')
      : !v.env.remoteName && process.platform === 'linux' && u.scheme === 'file' && !u.authority)
}
function projectUri(v) {
  const available = folders(v)
  const task = context.getStore()
  if (task) return !task.removed && available.some(f => f.uri.toString() === task.base?.toString())
    ? task.uri : undefined
  if (available.length <= 1) return available[0]?.uri
  if (!selected) {
    const editor = v.window.activeTextEditor?.document.uri
    const active = editor && v.workspace.getWorkspaceFolder(editor)
    selected = (available.find(f => f.uri.toString() === active?.uri.toString()) || available[0]).uri.toString()
  }
  return available.find(f => f.uri.toString() === selected)?.uri
}
projectUri.folders = folders
projectUri.select = (v, key) => {
  if (key && !folders(v).some(f => f.uri.toString() === key)) return false
  selected = key
  return true
}
module.exports = projectUri
