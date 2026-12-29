const { install, parse, references, choices } = require('./local/drop')
const path = require('node:path').posix,
  assert = require('node:assert/strict')
const uri = (p, a = 'ssh-remote+host') => ({
  path: p,
  authority: a,
  scheme: 'vscode-remote',
  toString: () => a + p,
})
let controller
const v = {
  env: { remoteName: 'ssh-remote' },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: uri('/project') }],
    fs: {
      stat: async (u) => ({
        type: u.path.endsWith('/link') ? 66 : u.path.endsWith('.py') ? 1 : 2,
      }),
      readDirectory: async () => [
        ['utils.py', 1],
        ['utils', 2],
        ['link', 66],
      ],
    },
  },
  FileType: { File: 1, Directory: 2 },
  Uri: {
    parse: (s) => {
      const u = new URL(s)
      return {
        ...uri(decodeURIComponent(u.pathname), decodeURIComponent(u.host)),
        scheme: u.protocol.slice(0, -1),
      }
    },
    joinPath: (root, ...p) => uri(path.join(root.path, ...p)),
  },
  TreeItem: class {},
  ThemeIcon: class {},
  commands: { registerCommand() {} },
  window: {
    createTreeView: (name, options) => {
      controller = options.dragAndDropController
    },
    showWarningMessage: (msg) => assert.fail(msg),
  },
}
;(async () => {
  const text =
    'vscode-remote://ssh-remote%2Bhost/project/a%20b.py\r\nvscode-remote://ssh-remote%2Bhost/project/src/c.py#L20'
  const files = parse(v, text)
  assert.deepEqual(await references(v, [...files, ...files]), [
    'a b.py',
    'src/c.py',
  ])
  assert.deepEqual(
    await references(v, [
      uri('/project/folder'),
      uri('/project/folder/'),
      uri('/project'),
    ]),
    ['folder/', './'],
  )
  assert.deepEqual(await choices(v, 'src/UT'), ['src/utils/', 'src/utils.py'])
  for (const path of ['../secret', '/etc', 'link/a'])
    await assert.rejects(choices(v, path))
  for (const u of [
    uri('/project/link/test.py'),
    uri('/project2/code.py'),
    uri('/project/code.py', 'ssh-remote+other'),
    uri('/project/../secret.py'),
  ])
    await assert.rejects(references(v, [u]))
  let refs = []
  install(
    v,
    { subscriptions: [] },
    { addFiles: async (uris) => (refs = await references(v, uris)) },
  )
  await controller.handleDrop(
    null,
    new Map([['text/uri-list', { asString: async () => text }]]),
    { isCancellationRequested: false },
  )
  assert.deepEqual(refs, ['a b.py', 'src/c.py'])
  const pending = choices(v, 'src/')
  v.workspace.workspaceFolders = [{ uri: uri('/other') }]
  await assert.rejects(pending, /工作区已改变/)
  console.log('Native drop, URI decoding and workspace isolation passed')
})()
