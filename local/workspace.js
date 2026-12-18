'use strict'

// One selection per extension host. Editor changes never redirect an existing chat.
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
