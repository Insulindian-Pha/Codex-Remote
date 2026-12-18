const assert = require('node:assert/strict')
const locate = require('./local/paste')
const uri = {scheme:'vscode-remote',authority:'ssh-remote+test'}
const folder = {uri}
const v = {env:{remoteName:'ssh-remote'},window:{},workspace:{workspaceFolders:[folder],isTrusted:true,
  getWorkspaceFolder:()=>folder,asRelativePath:u=>u.path,textDocuments:[]}}
const text = Array.from({length:25},(_,i)=>'line '+i).join('\n')+'\n'
const data = '\r\n'.repeat(79)+text.replaceAll('\n','\r\n')
const doc = {uri:{...uri,path:'src/__init__.py'},getText:s=>s?text:data,
  offsetAt:()=>data.length,lineAt:()=>({range:{}})}
const docs = v.workspace.textDocuments
docs.push(doc)
const expected = {path:'src/__init__.py',start:80,end:104}
assert.deepEqual(locate(v,text),expected)
assert.equal(locate(v,'line 1\n'),undefined)
docs.push({...doc})
assert.equal(locate(v,text),undefined)
v.window.activeTextEditor={document:doc,selection:{start:{line:79}},selections:[{}]}
assert.deepEqual(locate(v,text),expected)
v.workspace.isTrusted=false
assert.equal(locate(v,text),undefined)
console.log('Paste selection, unique match, CRLF, trailing newline and ambiguity passed')
