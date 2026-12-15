'use strict'
const assert = require('node:assert/strict')
const Module = require('node:module')
const load = Module._load
let chat, change, send, decision, dialog
const uri = {
  authority: 'ssh-remote+demo',
  scheme: 'vscode-remote',
  path: '/demo',
  toString: () => 'demo',
}
const v = {
  FileType: { File: 1, Directory: 2 },
  Uri: {
    joinPath: (base, part) => ({ ...base, path: base.path + '/' + part }),
  },
  TreeItem: class {},
  ThemeIcon: class {},
  workspace: {
    isTrusted: true,
    fs: { stat: async () => ({ type: 2 }) },
    workspaceFolders: [{ uri }],
    onDidChangeWorkspaceFolders(fn) {
      change = fn
    },
    registerTextDocumentContentProvider() {},
  },
  env: { remoteName: 'ssh-remote' },
  commands: { registerCommand() {} },
  window: {
    createTreeView() {},
    showOpenDialog: async (opts) => {
      dialog = opts
      return [{ ...uri, path: '/demo/src' }]
    },
    registerWebviewViewProvider(_, instance) {
      chat = instance
    },
    showWarningMessage: async (_, opts) => {
      assert.ok(opts.modal)
      assert.match(opts.detail, /demo · \/demo/)
      return decision
    },
  },
}
Module._load = function (name, ...args) {
  return name === 'vscode' ? v : load.call(this, name, ...args)
}
require('./local/extension').activate({
  subscriptions: [],
  workspaceState: {
    get: () =>
      [1, 4, 3, 2]
        .map((time) => ({
          workspace: 'demo',
          time,
          title: 'chat',
          id: String(time),
        }))
        .concat({ workspace: 'other', time: 5 }),
  },
})
Module._load = load
const messages = []
chat.resolveWebviewView({
  visible: true,
  webview: {
    onDidReceiveMessage(fn) {
      send = fn
    },
    postMessage(m) {
      messages.push(m)
    },
  },
  onDidDispose() {},
})
send({ type: 'ready' })
const recent = messages.find((m) => m.type === 'recents').text
assert.equal(recent.total, 4)
assert.deepEqual(
  recent.rows.map((r) => r.id),
  ['4', '3', '2'],
)
send({ type: 'recent' })
assert.equal(messages.at(-1).type, 'historyList')
assert.deepEqual(messages.at(-1).text.rows.map(r => r.id), ['4', '3', '2', '1'])
;(async () => {
  await chat.attach('folder')
  assert.equal(dialog.canSelectFolders, true)
  assert.equal(dialog.canSelectFiles, false)
  assert.deepEqual(messages.at(-1), { type: 'file', text: 'src/' })
  await chat.attach('path', 'src/')
  assert.equal(messages.at(-1).text, 'src/')
  await assert.rejects(chat.attach('path', '../outside'))
  await chat.selectMode('full')
  assert.equal(chat.mode, 'ask')
  decision = '允许本次对话'
  await chat.selectMode('full')
  assert.equal(chat.mode, 'full')
  send({ type: 'new' })
  assert.equal(chat.mode, 'ask')
  await chat.selectMode('auto')
  assert.equal(chat.mode, 'auto')
  change()
  assert.equal(chat.mode, 'ask')
  const pending = chat.selectMode('full')
  send({ type: 'new' })
  await pending
  assert.equal(chat.mode, 'ask')
  chat.busy = true
  await chat.selectMode('full')
  assert.equal(chat.mode, 'ask')
  console.log(
    'Approval confirmation, session resets and project history passed',
  )
})()
