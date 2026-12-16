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
          env: { ...process.env, HOME: base, ...env },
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
  const script = [
    "python3 - <<'PY'",
    '#' + 'x'.repeat(5000),
    'if True:',
    '    print("$HOME")',
    'PY',
    'printf done',
  ]
  for (const newline of ['\n', '\r\n']) {
    const result = await call('run', { command: script.join(newline) })
    assert.equal(result.output, '$HOME\ndone')
    assert.equal(result.code, 0)
  }
  await assert.rejects(call('run', { command: '中'.repeat(16385) }), /48 KiB/)
  await assert.rejects(call('run', { command: 'echo a\rb' }), /控制字符/)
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
  vscode.workspace.isTrusted = true
  const { snapshot } = require('./local/remote')
  const { plan } = require('./local/checkpoints')
  const snap = (...args) => snapshot(base, ...args)
  const file = base + '/test.py'
  fs.writeFileSync(file, 'original')
  fs.mkdirSync(base + '/logs')
  fs.writeFileSync(base + '/logs/log.py', 'ignored')
  const before = await snap()
  fs.writeFileSync(file, 'edited')
  fs.writeFileSync(base + '/new.py', 'created')
  const after = await snap()
  fs.unlinkSync(file)
  const end = await snap()
  const points = [{id:'a',before,after},{id:'b',before:after,after:end}]
  const {steps} = plan(points,'a')
  assert.equal((await snap('preview',steps)).count,2)
  fs.writeFileSync(base + '/new.py', 'manual')
  await assert.rejects(snap('apply',steps), /额外修改/)
  assert.ok(!fs.existsSync(file))
  fs.writeFileSync(base + '/new.py', 'created')
  await snap('apply',steps)
  assert.equal(fs.readFileSync(file,'utf8'),'original')
  assert.ok(!fs.existsSync(base + '/new.py'))
  fs.writeFileSync(file,'branch')
  const branch = await snap()
  const redo = plan([{id:'branch',before,after:branch}],null,{index:0,ids:['a','b'],steps:[[before,after],[after,end]]})
  await snap('apply',redo.steps)
  assert.ok(!fs.existsSync(file))
  assert.equal(fs.readFileSync(base + '/new.py','utf8'),'created')
  console.log('Snapshot restore, conflict checks and branch redo passed')
  if (process.argv.includes('--branches')) {
    const home = fs.mkdtempSync('/tmp/cbr-checkpoints-')
    process.env.CODEX_HOME = home
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1/v1'
    process.env.OPENAI_API_KEY = 'offline-test'
    const data = new Map(), events = []
    let chat
    vscode.TreeItem = vscode.ThemeIcon = class {}
    vscode.window.createTreeView = () => {}
    vscode.window.registerWebviewViewProvider = (_, c) => { chat = c }
    vscode.workspace.getConfiguration = () => ({inspect:()=>null,get:()=>true})
    vscode.workspace.textDocuments = []
    vscode.workspace.onDidChangeWorkspaceFolders = () => {}
    vscode.window.showWarningMessage = async () => assert.fail('unexpected modal')
    Module._load = function(name,...args) {
      return name === 'vscode' ? vscode : load.call(this,name,...args)
    }
    require('./local/extension').activate({subscriptions:[],workspaceState:{
      get:(k,d)=>data.get(k) || d, update:async(k,v)=>data.set(k,v)
    }})
    Module._load = load
    let send, decision = {allow:false, direct:true}, cards = 0
    chat.resolveWebviewView({webview:{onDidReceiveMessage(fn) { send = fn }}, onDidDispose(){}})
    chat.post = (type,text) => {
      events.push({type,text})
      if (type === 'approvalRequest') {
        assert.equal(text.name,'checkpoint')
        cards++
        send({type:'approvalDecision', id:text.id, ...decision})
      }
    }
    const wait = async fn => {
      for(let i=0;i<200;i++){
        if(fn()) return
        await new Promise(r=>setTimeout(r,30))
      }
      throw Error(JSON.stringify(events.slice(-5)))
    }
    const ask = async text => {
      await chat.ask(text)
      await wait(()=>chat.session?.turn)
      fs.writeFileSync(file,text)
      const s = chat.session
      await s.client.request('turn/interrupt',{threadId:s.threadId,turnId:s.turn})
      await wait(()=>!chat.busy)
      assert.ok(s.points.at(-1).after)
    }
    try {
      await ask('first')
      await ask('second')
      const source = chat.session.threadId
      const restore = async (id, redo=false) => {
        const prev = chat.session
        await chat.restore(id,redo)
        assert.ok(prev !== chat.session, JSON.stringify(events.slice(-4)))
      }
      const id = chat.session.points[1].id
      await send({type:'restore',id})
      assert.equal(cards,1)
      assert.equal(chat.directRestore(base),false)
      assert.equal(fs.readFileSync(file,'utf8'),'second')
      decision = {allow:true,direct:true}
      await restore(id)
      assert.equal(cards,2)
      assert.equal(chat.directRestore(base),true)
      assert.equal(chat.directRestore('other'),false)
      assert.equal(chat.session.client.turns.length,1)
      assert.equal(fs.readFileSync(file,'utf8'),'first')
      await ask('branch')
      for (const f of fs.readdirSync(home + '/sessions',{recursive:true}).filter(f=>f.endsWith('.jsonl'))) {
        const meta = JSON.parse(fs.readFileSync(home + '/sessions/' + f,'utf8').split('\n')[0]).payload
        if (meta.id === chat.session.threadId) assert.equal(meta.dynamic_tools?.length,5)
      }
      const branchId = chat.session.threadId
      const checkRows = expected => {
        for (const all of [true,false]) {
          chat.showHome(all)
          const {rows,total} = events.at(-1).text
          assert.equal(total,1)
          assert.equal(rows[0].title,'first')
          assert.equal(rows[0].id,expected)
        }
      }
      checkRows(branchId)
      chat.close()
      await chat.selectHistory(branchId)
      assert.equal(chat.session.redo.source,source)
      fs.writeFileSync(file,'manual')
      await send({type:'redo'})
      assert.equal(fs.readFileSync(file,'utf8'),'manual')
      assert.equal(cards,2)
      fs.writeFileSync(file,'branch')
      await restore(null,true)
      assert.equal(chat.session.threadId,source)
      assert.equal(cards,2)
      await send({type:'setDirectRestore', enabled:false})
      decision = {allow:true, direct:false}
      assert.equal(fs.readFileSync(file,'utf8'),'second')
      await restore(chat.session.points[0].id)
      assert.equal(chat.session.client.turns.length,0)
      assert.ok(!fs.existsSync(file))
      chat.close()
      checkRows('empty:' + source)
      await chat.selectHistory('empty:' + source)
      assert.equal(chat.session.redo.source, source)
      const [first,second] = chat.session.redo.ids
      await restore(first,true)
      assert.equal(chat.session.client.turns.length,1)
      assert.equal(fs.readFileSync(file,'utf8'),'first')
      assert.equal(chat.session.redo.index,1)
      const timeline = events.filter(e=>e.type==='timeline').at(-1).text
      assert.deepEqual(timeline.filter(m=>m.type==='user').map(m=>m.faded),[false,true])
      assert.ok(!chat.checkpoints.empty(base))
      const partialId = chat.session.threadId
      chat.close()
      await chat.selectHistory(partialId)
      const reopened = events.filter(e=>e.type==='replay').at(-1).text
      assert.deepEqual(reopened.filter(m=>m.type==='user').map(m=>m.faded),[false,true])
      await restore(first)
      assert.equal(chat.session.redo.steps.length,2)
      await restore(second,true)
      assert.ok(!chat.checkpoints.empty(base))
      checkRows(source)
      const nested = {workspace:base,threadId:'nested',points:[],redo:{source:branchId}}
      await chat.checkpoints.save(nested)
      await chat.history.remember(base,'nested','分支 · first')
      checkRows('nested')
      await chat.history.remember(base,'independent','first')
      assert.equal(chat.rows(base).length,2)
      assert.equal(cards,6)
      assert.equal(fs.readFileSync(file,'utf8'),'second')
      console.log('Offline SSH simulation: fork, new turn, reopen, redo, first turn passed')
    } finally {
      chat.close()
      fs.rmSync(home,{recursive:true,force:true})
    }
  }
})().finally(() => fs.rmSync(base, { recursive: true }))
