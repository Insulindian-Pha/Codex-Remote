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
  const commands = await vscode.commands.getCommands(true)
  for (const name of ['remoteBridge.manageCheckpoints','remoteBridge.attachFiles'])
    assert.ok(commands.includes(name),name)
  const cfg = vscode.workspace.getConfiguration('remoteBridge')
  assert.equal(cfg.get('checkpoints'),true)
  assert.equal(cfg.get('incrementalSnapshots'),false)
  assert.equal(cfg.get('snapshotLimitMiB'),0)
  fs.writeFileSync(process.env.BRIDGE_TEST_ROOT+'/activation-ok',extension.packageJSON.version)
}
