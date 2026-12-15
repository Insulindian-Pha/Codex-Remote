'use strict'
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const base = fs.mkdtempSync('/tmp/worker-test-')
const uri = (p) => ({
  with: ({ path }) => uri(path),
  scheme: 'vscode-remote',
  authority: 'ssh-remote+test',
  fsPath: p,
  path: p,
  toString: () => p,
})
const commands = {},
  files = new Map()
let approve = false,
  modified = false
let wrongDir = false,
  onClose
const listener = () => ({ dispose() {} })
const vscode = {
  FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
  env: { remoteName: 'ssh-remote' },
  Uri: {
    joinPath: (u, ...ps) => uri(path.join(u.fsPath, ...ps)),
    from: (obj) => uri(obj.path),
  },
  Position: class {},
  Range: class {},
  WorkspaceEdit: class {
    replace(u, range, text) {
      this.u = u
      this.text = text
    }
    createFile(u) {
      this.u = u
    }
    insert(u, pos, text) {
      this.text = text
    }
  },
  workspace: {
    fs: {
      stat: async (u) => {
        try {
          const st = fs.lstatSync(u.path)
          return {
            size: st.size,
            mtime: st.mtimeMs,
            type: st.isSymbolicLink() ? 64 : st.isDirectory() ? 2 : 1,
          }
        } catch (e) {
          if (e.code === 'ENOENT') e.code = 'FileNotFound'
          throw e
        }
      },
      readDirectory: async (u) => fs.readdirSync(u.path).map((n) => [n, 1]),
      readFile: async (u) => {
        try {
          return fs.readFileSync(u.path)
        } catch (e) {
          if (e.code === 'ENOENT') e.code = 'FileNotFound'
          throw e
        }
      },
      writeFile: async (u, b) => fs.writeFileSync(u.path, b),
      delete: async (u) => fs.unlinkSync(u.path),
    },
    workspaceFolders: [{ uri: uri(base) }],
    isTrusted: true,
    registerTextDocumentContentProvider() {},
    findFiles: async () => [uri(base + '/file')],
    openTextDocument: async (u) => ({
      getText: () => fs.readFileSync(u.fsPath, 'utf8'),
      save: async () => true,
      positionAt: (x) => x,
    }),
    applyEdit: async (e) => {
      fs.writeFileSync(e.u.fsPath, e.text)
      return true
    },
  },
  window: {
    createTerminal: ({ cwd, shellPath, shellArgs, env }) => {
      const child = require('node:child_process').spawn(
        shellPath,
        ['--norc', ...shellArgs],
        {
          cwd: wrongDir ? '/tmp' : cwd.path,
          env: { ...process.env, ...env },
          stdio: 'ignore',
        },
      )
      const terminal = { dispose: () => child.kill() }
      child.on('exit', () => onClose?.(terminal))
      return terminal
    },
    onDidCloseTerminal: (fn) => {
      onClose = fn
      return listener()
    },
    showWarningMessage: async () => {
      if (modified) fs.writeFileSync(base + '/file', 'edited')
      return approve ? '允许一次' : undefined
    },
  },
  commands: {
    registerCommand: (name, f) => (commands[name] = f),
    executeCommand: async (name) => assert.equal(name, 'vscode.diff'),
  },
}
const Module = require('node:module'),
  load = Module._load
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : load.call(this, name, ...args)
}
const { remote, host } = require('./local/remote')
assert.equal(host(uri(base)), 'test')
assert.equal(
  host({
    authority:
      'ssh-remote+' +
      Buffer.from(JSON.stringify({ hostName: 'gpu' })).toString('hex'),
  }),
  'gpu',
)
Module._load = load
const call = (name, args, mode) =>
  remote('call', {
    id: 'x',
    mode,
    name: 'remote_' + name,
    args,
    workspace: base,
  })
;(async () => {
  fs.writeFileSync(base + '/file', 'hello')
  fs.symlinkSync('/etc', base + '/outside')
  assert.equal(await call('read', { path: 'file' }), 'hello')
  assert.equal((await call('search', { query: 'hello' })).hits.length, 1)
  assert.ok((await call('list', { path: '.' })).includes('file'))
  for (const p of ['../file', '/etc/passwd', 'outside/passwd'])
    await assert.rejects(call('read', { path: p }))
  await assert.rejects(call('write', { path: 'file', content: 'new' }))
  await assert.rejects(call('run', { command: 'echo denied' }))
  assert.equal(fs.readFileSync(base + '/file', 'utf8'), 'hello')
  assert.equal(
    (await call('run', { command: 'pwd' }, 'auto')).output.trim(),
    base,
  )
  for (const command of ['pwd && whoami', 'ls > other', 'ls $(pwd)', 'ls /tmp'])
    await assert.rejects(call('run', { command }, 'auto'), /用户拒绝/)
  await assert.rejects(
    call('run', { command: 'pwd', mode: 'full' }),
    /用户拒绝/,
  )
  await assert.rejects(
    call('write', { path: 'file', content: 'auto' }, 'auto'),
    /用户拒绝/,
  )
  assert.equal(
    (await call('run', { command: 'printf ok' }, 'full')).output,
    'ok',
  )
  await call('write', { path: 'approved', content: 'ok' }, 'full')
  assert.equal(await call('read', { path: 'approved' }), 'ok')
  await assert.rejects(
    call('write', { path: '../outside', content: 'no' }, 'full'),
  )
  approve = true
  assert.equal((await call('run', { command: 'printf ok' })).output, 'ok')
  const failed = await call('run', {
    command: "printf '%s' 'a $b' >&2; exit 7 # test",
  })
  assert.equal(failed.output, 'a $b')
  assert.equal(failed.code, 7)
  const large = await call('run', { command: "printf '%0250000d' 1" })
  assert.equal(large.output.length, 48000)
  assert.equal(large.code, 0)
  wrongDir = true
  await assert.rejects(call('run', { command: 'printf blocked' }), /不匹配/)
  wrongDir = false
  let first
  const start = Date.now()
  const result = await remote('call', {
    id: 'loop',
    name: 'remote_run',
    workspace: base,
    args: {
      command: `for p in /usr/bin/python3; do echo "$p"; "$p" -V; sleep 1; printf 'torch 1.0\\nother 2.0\\n' | grep -Ei '^(torch |torchvision |numpy |isaacgym |legged[-_]gym |rsl[-_]rl |warp-lang )'; done`,
    },
    progress: (_, output) => {
      if (output && !first) first = Date.now()
    },
  })
  assert.match(result.output, /^\/usr\/bin\/python3\nPython .*\ntorch 1.0\n$/)
  console.log(
    'First output',
    first - start,
    'ms, finished',
    Date.now() - start,
    'ms',
  )
  assert.ok(first && first < Date.now() - 400)
  await call('write', { path: 'file', content: 'new' })
  assert.equal(await call('read', { path: 'file' }), 'new')
  await call('write', { path: 'created', content: 'new' })
  assert.equal(await call('read', { path: 'created' }), 'new')
  modified = true
  await assert.rejects(call('write', { path: 'file', content: 'overwritten' }))
  assert.equal(await call('read', { path: 'file' }), 'edited')
  if (process.argv.includes('--codex')) await require('./probe')(call)
  vscode.workspace.isTrusted = false
  await assert.rejects(call('read', { path: 'file' }))
  console.log('Single extension checks passed')
})().finally(() => fs.rmSync(base, { recursive: true }))
