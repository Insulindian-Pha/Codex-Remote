'use strict'
const assert = require('node:assert/strict')
const vscode = require('vscode')
const fs = require('node:fs')

exports.run = async function () {
  const extension = vscode.extensions.getExtension('local-dev.codex-remote-bridge')
  assert.ok(extension)
  assert.equal(extension.packageJSON.version, process.env.BRIDGE_TEST_VERSION)
  assert.ok(extension.extensionPath.startsWith(process.env.BRIDGE_TEST_ROOT + '/ext/'))
  await vscode.commands.executeCommand('remoteBridge.chat.focus')
  await extension.activate()
  assert.ok(extension.isActive)
  const {remote, snapshot, host} = require(extension.extensionPath + '/remote.js')
  const select = require(extension.extensionPath + '/workspace.js')
  const [first, second] = vscode.workspace.workspaceFolders
  const initial = await remote('info')
  assert.equal(initial.rootPath,first.uri.path)
  fs.writeFileSync(first.uri.fsPath + '/sample.txt','other-project-only')
  assert.ok(select.select(vscode,second.uri.toString()))
  await assert.rejects(remote('call',{workspace:initial.workspace,name:'remote_list',args:{path:'.'},id:'old'}),/项目已变更/)
  const {workspace,rootPath} = await remote('info')
  assert.equal(rootPath,process.env.BRIDGE_TEST_ROOT+'/project')
  assert.equal(host(vscode.workspace.workspaceFolders[0].uri),'本机')
  const call = (name,args) => remote('call',{name:'remote_'+name,args,workspace,id:name,mode:'full'})
  await call('write',{path:'sample.txt',content:'bridge-test'})
  assert.equal(await call('read',{path:'sample.txt'}),'bridge-test')
  assert.ok((await call('list',{path:'.'})).includes('sample.txt'))
  assert.match(JSON.stringify(await call('search',{query:'bridge-test'})),/sample.txt/)
  assert.equal(fs.readFileSync(first.uri.fsPath + '/sample.txt','utf8'),'other-project-only')
  assert.doesNotMatch(JSON.stringify(await call('search',{query:'other-project-only'})),/sample.txt/)
  const result = await call('run',{command:'pwd'})
  assert.equal(result.output.trim(),rootPath)
  assert.ok(await snapshot(workspace,'capture',[0,0]))
  const commands = await vscode.commands.getCommands(true)
  for (const name of ['remoteBridge.switchProject','remoteBridge.manageCheckpoints','remoteBridge.attachFiles'])
    assert.ok(commands.includes(name),name)
  const cfg = vscode.workspace.getConfiguration('remoteBridge')
  assert.equal(cfg.get('checkpoints'),true)
  assert.equal(cfg.get('background'),true)
  assert.equal(cfg.get('maxParallel'),3)
  assert.equal(cfg.get('incrementalSnapshots'),false)
  assert.equal(cfg.get('snapshotLimitMiB'),0)
  // Extension test windows may use an in-memory globalState. Observe the
  // actual history read when adding a folder refreshes the view.
  const {History} = require(extension.extensionPath + '/history.js')
  const list = History.prototype.list
  let loaded
  History.prototype.list = function (project) {
    const rows = list.call(this, project)
    if (project === initial.workspace) loaded = {rows:list.call(this,workspace),state:this.state}
    return rows
  }
  try {
    const third = vscode.Uri.file(process.env.BRIDGE_TEST_ROOT+'/third')
    fs.mkdirSync(third.fsPath)
    assert.ok(vscode.workspace.updateWorkspaceFolders(2,0,{uri:third}))
    for (let n=0; n<100 && !loaded; n++) await new Promise(r=>setTimeout(r,30))
    assert.ok(loaded, 'history was not refreshed')
    assert.deepEqual(loaded.rows.map(r=>r.id), ['old'], JSON.stringify(loaded.state.keys()))
    assert.ok(loaded.state.get('checkpoint.v1.'+workspace+':old'))
    assert.equal(loaded.state.get('approvalMode.v1.'+workspace),undefined)
  } finally {
    History.prototype.list = list
  }
  fs.writeFileSync(process.env.BRIDGE_TEST_ROOT+'/activation-ok',extension.packageJSON.version)
}
