'use strict'

// Compare in LF coordinates, including when VS Code copied from a CRLF document.
const normalize = text => text.replace(/\r\n?/g, '\n')
function locate(v, raw) {
  if (typeof raw !== 'string' || raw.length > 262144) return
  const text = normalize(raw)
  const lines = text.replace(/\n$/, '').split('\n').length
  const folder = v.workspace.workspaceFolders?.[0]
  if (lines < 2 || !text.trim() || !folder || !v.workspace.isTrusted ||
      folder.uri.scheme !== 'vscode-remote' || v.workspace.workspaceFolders.length !== 1) return
  const eligible = doc => doc && !doc.isClosed && doc.uri.scheme === folder.uri.scheme &&
    doc.uri.authority === folder.uri.authority &&
    v.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() === folder.uri.toString()
  const result = (doc,start) => ({path:v.workspace.asRelativePath(doc.uri,false),start,end:start+lines-1})
  const editor = v.window.activeTextEditor
  if (editor?.selections?.length === 1 && !editor.selection.isEmpty && eligible(editor.document) &&
      normalize(editor.document.getText(editor.selection)) === text)
    return result(editor.document,editor.selection.start.line+1)
  let match, budget = 8000000
  for (const doc of v.workspace.textDocuments) {
    if (!eligible(doc)) continue
    const length = doc.offsetAt(doc.lineAt(doc.lineCount-1).range.end)
    if (length < text.length) continue
    if ((budget -= length) < 0) return
    const source = normalize(doc.getText())
    const index = source.indexOf(text)
    if (index < 0) continue
    if (match || source.indexOf(text,index+1) >= 0) return
    match = result(doc,source.slice(0,index).split('\n').length)
  }
  return match
}
module.exports = locate
