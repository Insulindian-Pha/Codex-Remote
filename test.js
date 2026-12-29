'use strict'
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const base = fs.mkdtempSync('/tmp/worker-test-')
const localMode = process.argv.includes('--local')
const uri = (p) => ({
  with: ({ path }) => uri(path),
  scheme: localMode ? 'file' : 'vscode-remote',
  authority: localMode ? '' : 'ssh-remote+test',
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
  env: { remoteName: localMode ? undefined : 'ssh-remote' },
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
assert.equal(host(uri(base)), localMode ? '本机' : 'test')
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
  const { plan, Checkpoints } = require('./local/checkpoints')
  {
    const paths = ['xa1','xb1','xa2','xc1','x'].map(ids=>({points:[...ids].map(id=>({id}))}))
    const cp = new Checkpoints()
    cp.version = (_,id)=>paths[id]
    const choices = current=>cp.alternatives(paths[current],paths.map((_,i)=>({
      id:String(i),created:i,time:i,current:i===current,
    })).reverse())
    assert.deepEqual(choices(1).get('b'),{index:1,total:3,prev:'2',next:'3'})
    assert.equal(choices(2).get('a').next,'1')
    assert.equal(choices(2).get('2').prev,'0')
    assert.equal(choices(0).get('1').total,2)
    assert.equal(choices(4).size,0)
    console.log('Nested alternatives and recent branch selection passed')
  }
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
    const prefs = new Map(), data = new Map(), events = []
    let chat, provider
    vscode.workspace.registerTextDocumentContentProvider = (_,p)=>{provider=p}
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
    await require('./local/extension').activate({subscriptions:[],workspaceState:{
      keys:()=>[...prefs.keys()], get:(k,d)=>prefs.get(k) ?? d, update:async(k,v)=>prefs.set(k,v)
    },globalState:{
      get:(k,d)=>data.get(k) || d, update:async(k,v)=>data.set(k,v)
    }})
    Module._load = load
    let send, decision = {allow:false, direct:true}, cards = 0
    const manager = chat
    chat = manager.active.chat
    send = m=>manager.receive({...m,sessionId:manager.active.id})
    chat.post = (type,text) => {
      events.push({type,text})
      if (type === 'approvalRequest') {
        assert.equal(text.name,'checkpoint')
        cards++
        if (!decision.defer) send({type:'approvalDecision', id:text.id, ...decision})
      }
    }
    const backgroundChat=manager.create(vscode.workspace.workspaceFolders[0].uri)
    backgroundChat.chat.busy=true
    const tracked=backgroundChat.chat.session={before:await snap(),scanOptions:[0,0],operations:[]}
    vscode.window.showWarningMessage=async ()=>'始终允许此项目'
    await send({type:'mode',mode:'full'})
    const runBackground=(name,args)=>backgroundChat.run(()=>backgroundChat.chat.runTool({
      workspace:base,id:'full-background',name,args,
    }))
    const originalCommand=vscode.commands.executeCommand
    vscode.commands.executeCommand=async()=>assert.fail('unexpected diff under full access')
    assert.equal(await runBackground('remote_write',{path:'test.py',content:'approved background write'}),'已保存')
    assert.equal(fs.readFileSync(file,'utf8'),'approved background write')
    assert.equal((await runBackground('remote_run',{command:'printf background'})).output,'background')
    const peer=manager.create(backgroundChat.uri)
    peer.chat.session={}
    const other=(name,args)=>peer.run(()=>peer.chat.runTool({name,args,workspace:base,id:'peer'}))
    await other('remote_read',{path:'test.py'})
    let release, entered
    const gate=new Promise(resolve=>{release=resolve})
    const ready=new Promise(resolve=>{entered=resolve})
    const apply=vscode.workspace.applyEdit
    vscode.workspace.applyEdit=async edit=>{
      if(edit.text==='first writer') { entered(); await gate }
      return apply(edit)
    }
    const writing=runBackground('remote_write',{path:'test.py',content:'first writer'})
    await ready
    const competing=assert.rejects(other('remote_write',{path:'./test.py',content:'second writer'}),/已变动/)
    await other('remote_write',{path:'other.py',content:'independent'})
    assert.ok(peer.writer)
    assert.equal((await other('remote_run',{command:'pwd'})).output.trim(),base)
    const shell=other('remote_run',{command:'printf done'})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(manager.operations.pending.size,2)
    release()
    await Promise.all([writing,competing,shell])
    vscode.workspace.applyEdit=apply
    await assert.rejects(other('remote_write',{path:'test.py',content:'obsolete'}),/重新读取/)
    const compose=()=>snap('compose',[tracked.before,tracked.operations,0])
    const own=await compose()
    await snap('apply',[[own.after,own.before]])
    assert.ok(!fs.existsSync(file))
    assert.equal(fs.readFileSync(base+'/other.py','utf8'),'independent')
    fs.writeFileSync(file,'intervening')
    await runBackground('remote_read',{path:'test.py'})
    await runBackground('remote_write',{path:'test.py',content:'final'})
    assert.deepEqual((await compose()).omitted,['test.py'])
    fs.unlinkSync(base+'/other.py')
    fs.unlinkSync(file)
    peer.chat.session=null
    manager.remove(peer)
    console.log('Independent file writes, queued conflicts, shell barrier and isolated undo passed')
    vscode.commands.executeCommand=originalCommand
    vscode.window.showWarningMessage=async()=>assert.fail('unexpected modal')
    await send({type:'mode',mode:'ask'})
    backgroundChat.chat.session=null
    manager.remove(backgroundChat)
    console.log('Shared background conversation wrote files and ran commands without approval or diff')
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
      // Use an independent conversation, a real App Server and real temporary files.
      const treeFlow = async () => {
        chat.close()
        const action = (action,args={})=>send({type:'versionAction',action,...args})
        const last = type=>{
          const msg = events.at(-1)
          assert.equal(msg.type,type,JSON.stringify(events.slice(-2)).slice(-1000))
          return msg.text
        }
        const content = 'a=1\nx=2\ny=3\nb=1\n'
        const variant = 'a=2\nx=2\ny=3\nb=2\n'
        const mixed = 'a=2\nx=2\ny=3\nb=1\n'
        await ask(content)
        await action('list')
        const first = last('treeData')
        assert.equal(first.items.length,1)
        const id = first.items[0].id
        await action('history',{id,token:1})
        const overview = last('treeHistory')
        assert.equal(overview.rows[0].turn,first.history[0].turn)
        assert.ok(overview.rows[0].title)
        assert.ok(first.history[0].time)
        const origin = chat.session.threadId
        const pickName = name=>vscode.window.showInputBox=async ()=>name
        pickName('基线')
        await action('rename',{id})
        assert.equal(last('treeData').items[0].name,'#1 基线')
        pickName('记录测试指标')
        await action('note',{id})
        await action('star',{id})
        vscode.window.showQuickPick = async ()=>'已通过'
        await action('result',{id})
        pickName('第一轮')
        await action('save',{id:first.history[0].to})
        const basePin = last('treeData').items.find(x=>x.source)
        assert.equal(basePin.count,1)
        await ask(variant)
        await action('list')
        const updated = last('treeData')
        assert.equal(updated.items[0].name,'#1 基线')
        assert.equal(updated.items[0].note,'记录测试指标')
        assert.equal(updated.items[0].result,'已通过')
        assert.equal(updated.items[0].star,true)
        assert.equal(updated.history.length,2)
        await action('compare',{left:id,right:basePin.id})
        const c = last('treeComparison')
        assert.equal(c.rows.length,1)
        assert.equal(c.rows[0].path,'test.py')
        assert.ok(!c.rows[0].blobs)
        assert.equal(fs.readFileSync(file,'utf8'),variant)
        const request = c.request
        let diffContent
        vscode.commands.executeCommand = async (cmd,a,b) => {
          assert.equal(cmd,'vscode.diff')
          diffContent = [a,b].map(uri=>provider.provideTextDocumentContent(uri))
        }
        await action('diff',{request,index:0})
        assert.deepEqual(diffContent,[variant,content])
        await action('excerpt',{request})
        assert.match(last('treeExcerpt').text,/test.py/)
        await action('blocks',{request,index:0})
        assert.equal(last('treeBlocks').blocks.length,2)
        decision={allow:false}
        await action('apply',{request,selection:[[0,[1]]]})
        assert.equal(fs.readFileSync(file,'utf8'),variant)
        decision={allow:true}
        await action('apply',{request,selection:[[0,[1]]]})
        assert.equal(fs.readFileSync(file,'utf8'),mixed)
        assert.equal(chat.session.threadId,origin)
        await action('list')
        const merged = last('treeData').history.at(-1)
        assert.match(merged.title,/合入/)
        await action('compare',{left:merged.from,right:id})
        assert.match(last('treeError'),/局部操作/)
        await action('compare',{left:merged.from,right:merged.to})
        assert.equal(last('treeComparison').rows.length,1)
        await action('compare',{left:id,right:basePin.id})
        assert.equal(last('treeComparison').rows[0].added,1)
        await send({type:'undoRestore',id:chat.lastRestore.id})
        assert.equal(fs.readFileSync(file,'utf8'),variant)
        fs.writeFileSync(file,mixed)
        await action('compare',{left:'disk',right:id})
        const manual = last('treeComparison')
        assert.equal(manual.rows[0].added,1)
        assert.equal(fs.readFileSync(file,'utf8'),mixed)
        pickName('手动调整')
        await action('save',{id:'disk'})
        const pin = last('treeData').items.find(x=>x.live)
        assert.equal(pin.count,2)
        fs.writeFileSync(file,variant)
        await ask('third version')
        chat.close()
        await chat.selectHistory(origin)
        await action('list')
        assert.equal(last('treeData').items.length,3)
        await action('fork',{id:pin.id})
        assert.notEqual(chat.session.threadId,origin,JSON.stringify(events.slice(-3)))
        assert.equal(chat.session.points.length,2)
        assert.equal(fs.readFileSync(file,'utf8'),mixed)
        const forked = chat.session.threadId
        await action('list')
        const shared = last('treeData').items.find(x=>x.id===id).base
        assert.match(shared.name,/第 2 轮后/)
        await action('compare',{left:shared.id,right:id})
        assert.equal(last('treeComparison').rows[0].removed,4)
        await action('compare',{left:'b:'+forked,right:pin.id})
        assert.equal(last('treeComparison').rows.length,0)
        await action('compare',{left:id,right:'b:'+forked})
        assert.equal(last('treeComparison').rows.length,1)
        await send({type:'undoRestore',id:chat.lastRestore.id})
        assert.equal(chat.session.threadId,origin)
        assert.equal(fs.readFileSync(file,'utf8'),'third version')
        await action('fork',{id:basePin.id})
        assert.equal(chat.session.points.length,1)
        assert.equal(fs.readFileSync(file,'utf8'),content)
        await action('fork',{id:pin.id})
        assert.equal(chat.session.points.length,2)
        assert.equal(fs.readFileSync(file,'utf8'),mixed)
        vscode.window.showWarningMessage = async ()=>'移除节点'
        await action('remove',{id:pin.id})
        assert.ok(!last('treeData').items.some(x=>x.id===pin.id))
        assert.equal(fs.readFileSync(file,'utf8'),mixed)
        console.log('Version tree: saved disk, turn pins, notes, results, comparison, selective merge, undo and cross-branch fork passed')
      }
      if (process.argv.includes('--tree-only')) return await treeFlow()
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
      const choice = events.filter(e=>e.type==='versions').at(-1).text.turns[1].alternatives
      assert.equal(choice.total,2)
      assert.equal(choice.prev,source)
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
      assert.equal(cards,3)
      fs.writeFileSync(file,'branch')
      await restore(null,true)
      assert.equal(chat.session.threadId,source)
      assert.equal(cards,3)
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
      assert.equal(cards,7)
      // Switch between saved siblings and regenerate without losing either.
      await send({type:'branch',id:branchId})
      assert.equal(chat.session.threadId,branchId)
      assert.equal(fs.readFileSync(file,'utf8'),'branch')
      await send({type:'branch',id:source})
      assert.equal(fs.readFileSync(file,'utf8'),'second')
      await send({type:'reviewTurn',id:second})
      const row = chat.review.rows[0]
      assert.equal(row.path,'test.py')
      assert.equal(row.added,1)
      assert.equal(row.removed,1)
      let diff
      vscode.commands.executeCommand = async (cmd,left,right) => {
        assert.equal(cmd,'vscode.diff')
        diff = [left,right].map(uri=>provider.provideTextDocumentContent(uri))
      }
      await send({type:'diff',id:second,index:0})
      assert.deepEqual(diff,['first','second'])
      const extraFile = base + '/config.py'
      const rerun = async (request,expected) => {
        await send(request)
        await wait(()=>chat.session?.turn)
        assert.equal(fs.readFileSync(file,'utf8'),'first')
        const s = chat.session
        fs.writeFileSync(file,expected)
        fs.writeFileSync(extraFile,'new config')
        await s.client.request('turn/interrupt',{threadId:s.threadId,turnId:s.turn})
        await wait(()=>!chat.busy)
        const turns = await chat.checkpoints.read(s)
        assert.equal(turns.length,2)
        assert.equal(turns[1].items.find(i=>i.type==='userMessage').content[0].text,expected)
        return s.points.at(-1).id
      }
      const edited = await rerun({type:'editSend',id:second,text:'updated'},'updated')
      const retried = await rerun({type:'retry',id:edited},'updated')
      assert.equal(chat.review.rows.length,2)
      decision = {allow:true,selected:[0]}
      await send({type:'undoFiles',id:retried})
      assert.ok(!fs.existsSync(extraFile))
      assert.equal(fs.readFileSync(file,'utf8'),'updated')
      assert.equal(chat.session.points.length,2)
      const editedBranch = chat.session.threadId
      decision = {allow:true}
      await send({type:'branch',id:source})
      assert.equal(fs.readFileSync(file,'utf8'),'second')
      await send({type:'branch',id:editedBranch})
      assert.equal(fs.readFileSync(file,'utf8'),'updated')
      assert.ok(!fs.existsSync(extraFile))
      await send({type:'branch',id:source})
      checkRows(source)
      console.log('Native diff, edit, retry, selective undo and multi-branch switch passed')
      // A selective rewind keeps the unchecked file and later Redo applies only
      // the missing changes. Test with a real image in the original prompt.
      const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
      await chat.ask('image question','',[img])
      await wait(()=>chat.session?.turn)
      const picture = chat.session
      fs.writeFileSync(extraFile,'extra')
      fs.writeFileSync(file,'third')
      await picture.client.request('turn/interrupt',{threadId:picture.threadId,turnId:picture.turn})
      await wait(()=>!chat.busy)
      const recorded = await chat.checkpoints.read(picture)
      const {inputFor} = require('./local/versions')
      assert.deepEqual(inputFor(recorded.at(-1),'edited'),{text:'edited',images:[img]})
      const third = picture.points.at(-1).id
      decision = {allow:true,selected:[0]}
      await send({type:'restore',id:third})
      assert.equal(chat.session.points.length,2)
      assert.ok(!fs.existsSync(extraFile))
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      decision = {allow:true}
      await send({type:'redo',id:third})
      assert.equal(fs.readFileSync(extraFile,'utf8'),'extra')
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      console.log('Image replay and selective rewind passed')
      await send({type:'branch',id:branchId})
      assert.equal(chat.session.threadId,branchId)
      await send({type:'redo',id:second})
      assert.equal(chat.session.points.length,2)
      assert.equal(fs.readFileSync(file,'utf8'),'second')
      await send({type:'redo',id:third})
      assert.equal(chat.session.threadId,source)
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      // Fork twice at the same completed answer, then fork a child again.
      const children = []
      for (const label of ['path B','path C']) {
        await send({type:'forkAfter',id:second})
        assert.equal(chat.session.points.length,2,JSON.stringify(events.slice(-3)))
        assert.equal(chat.session.origin.source,source)
        assert.equal(chat.session.redo,undefined)
        assert.equal(fs.readFileSync(file,'utf8'),'second')
        assert.ok(!events.filter(e=>e.type==='replay').at(-1).text.some(m=>m.faded))
        checkRows(chat.session.threadId)
        await ask(label)
        children.push(chat.session.threadId)
        await send({type:'branch',id:source})
        assert.equal(fs.readFileSync(file,'utf8'),'third')
      }
      await send({type:'branch',id:children[0]})
      assert.equal(fs.readFileSync(file,'utf8'),'path B')
      const parent = chat.session.threadId
      await send({type:'forkAfter',id:chat.session.points.at(-1).id})
      assert.notEqual(chat.session.threadId,parent)
      assert.equal(chat.session.origin.source,parent)
      await ask('path B1')
      checkRows(chat.session.threadId)
      await send({type:'branch',id:source})
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      console.log('Fork after answer, sibling and nested branches passed')
      const nested = {workspace:base,threadId:'nested',points:[],redo:{source:branchId}}
      await chat.checkpoints.save(nested)
      await chat.history.remember(base,'nested','分支 · first')
      checkRows('nested')
      await chat.history.remember(base,'independent','first')
      assert.equal(chat.rows(base).length,2)
      const group = () => chat.rows(base).find(row => row.members.some(m=>m.id===source))
      const manage = async action => {
        vscode.window.showQuickPick = async items => items.find(item =>
          item.row ? item.row.rootId === group().rootId : item.action === action)
        vscode.window.showInputBox = async () => 'Renamed fork family'
        await send({type:'manageHistory'})
        return events.at(-1).text.rows
      }
      await manage('rename')
      assert.equal(group().title,'Renamed fork family')
      assert.equal((await manage('pin'))[0].title,group().title)
      assert.equal((await manage('archive')).length,1)
      assert.ok(chat.checkpoints.branches(chat,chat.session).length > 1)
      assert.equal((await manage('archive')).length,2)
      assert.equal(group().archived,false)
      assert.equal(chat.rows(base).find(r=>r.id==='independent').title,'first')
      console.log('Rename, pin and archive across branches preserve independent conversations')
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      await chat.ask('three files')
      await wait(()=>chat.session?.turn)
      const active = chat.session
      fs.writeFileSync(extraFile,'keep this')
      fs.writeFileSync(file,'undo this')
      fs.writeFileSync(base + '/z.py','another edit')
      await active.client.request('turn/interrupt',{threadId:active.threadId,turnId:active.turn})
      await wait(()=>!chat.busy)
      const last = active.points.at(-1).id
      assert.equal(chat.review.rows.length,3)
      await send({type:'keepFile',id:last,path:'config.py'})
      assert.equal(chat.review.rows.length,2)
      fs.writeFileSync(file,'manual')
      await send({type:'undoFile',id:last,path:'test.py'})
      assert.equal(fs.readFileSync(file,'utf8'),'manual')
      assert.equal(chat.review.rows.length,2)
      decision = {allow:true,resolutions:['target']}
      await send({type:'undoFile',id:last,path:'test.py'})
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      await send({type:'undoRestore',id:chat.lastRestore.id})
      assert.equal(fs.readFileSync(file,'utf8'),'manual')
      decision = {defer:true}
      let mergeOutput
      vscode.commands.executeCommand = async (cmd,args)=>{
        assert.equal(cmd,'_open.mergeEditor')
        mergeOutput = args.output.path
        assert.equal(fs.readFileSync(args.base.path,'utf8'),'undo this')
      }
      const merging = send({type:'undoFile',id:last,path:'test.py'})
      await wait(()=>chat.pendingApproval?.rows[0]?.conflict)
      const approval = chat.pendingApproval.data.id
      await send({type:'openMerge',id:approval,index:0})
      assert.ok(mergeOutput)
      fs.writeFileSync(mergeOutput,'hand merged')
      await send({type:'sealMerge',id:approval,index:0})
      fs.writeFileSync(mergeOutput,'changed after seal')
      await send({type:'approvalDecision',id:approval,allow:true,resolutions:['manual']})
      assert.equal(chat.pendingApproval.data.id,approval)
      assert.equal(fs.readFileSync(file,'utf8'),'manual')
      fs.writeFileSync(mergeOutput,'hand merged')
      await send({type:'sealMerge',id:approval,index:0})
      await send({type:'approvalDecision',id:approval,allow:true,resolutions:['manual']})
      await merging
      assert.equal(fs.readFileSync(file,'utf8'),'hand merged')
      await send({type:'undoRestore',id:chat.lastRestore.id})
      assert.equal(fs.readFileSync(file,'utf8'),'manual')
      decision = {allow:true}
      fs.writeFileSync(file,'undo this')
      await send({type:'undoFile',id:last,path:'test.py'})
      assert.equal(fs.readFileSync(file,'utf8'),'third')
      assert.equal(chat.review.rows[0].path,'z.py')
      await send({type:'undoFiles',id:last})
      assert.equal(fs.existsSync(base + '/z.py'),false)
      assert.equal(fs.readFileSync(extraFile,'utf8'),'keep this')
      assert.equal(chat.review,null)
      assert.equal(chat.session,active)
      console.log('Single-file keep/undo, conflict protection and filtered bulk undo passed')
      await send({type:'restore',id:last})
      assert.notEqual(chat.session,active)
      assert.equal(fs.readFileSync(extraFile,'utf8'),'extra')
      await send({type:'undoRestore',id:chat.lastRestore.id})
      assert.equal(chat.session.threadId,active.threadId)
      assert.equal(fs.readFileSync(extraFile,'utf8'),'keep this')
      console.log('Manual merge and undo of forced restore, file and conversation passed')
      const digits = base + '/数字.txt'
      const four = '1\n2\n3\n4'
      const five = four + '\n5'
      fs.writeFileSync(digits,four)
      await chat.ask('换行写一个数字5')
      await wait(()=>chat.session?.turn)
      const original = chat.session
      fs.writeFileSync(digits,five)
      await original.client.request('turn/interrupt',{threadId:original.threadId,turnId:original.turn})
      await wait(()=>!chat.busy)
      const fifth = original.points.at(-1).id
      await send({type:'undoFile',id:fifth,path:'数字.txt'})
      assert.equal(fs.readFileSync(digits,'utf8'),four)
      await restore(fifth)
      assert.equal(fs.readFileSync(digits,'utf8'),four)
      await restore(fifth,true)
      assert.equal(fs.readFileSync(digits,'utf8'),five)
      assert.equal(chat.lastRestore.count,1)
      chat.close()
      await chat.selectHistory(original.threadId)
      await restore(fifth)
      assert.equal(fs.readFileSync(digits,'utf8'),four)
      await restore(fifth,true)
      assert.equal(fs.readFileSync(digits,'utf8'),five)
      await send({type:'reviewTurn',id:fifth})
      await send({type:'undoFile',id:fifth,path:'数字.txt'})
      assert.equal(fs.readFileSync(digits,'utf8'),four)
      const activeId = chat.session.threadId
      await send({type:'restoreFiles',id:fifth})
      assert.equal(fs.readFileSync(digits,'utf8'),five)
      assert.equal(chat.session.threadId,activeId)
      console.log('数字.txt: file undo, rewind, redo to 5 and reopen passed')
      console.log('Offline SSH simulation: fork, new turn, reopen, redo, first turn passed')
      const oldFiles = await snap()
      fs.writeFileSync(digits,'local recovery sample')
      const updatedFiles = await snap()
      const pending = await snap('preview',[[updatedFiles,oldFiles]])
      await snap('begin',[pending.ticket,[[0,'auto']]])
      assert.equal(fs.readFileSync(digits,'utf8'),five)
      const requests = []
      const originalRequest = chat.session.client.request.bind(chat.session.client)
      chat.session.client.request = (method,...params) => {
        requests.push(method)
        return originalRequest(method,...params)
      }
      await chat.ask('blocked during recovery')
      assert.equal(chat.session,null)
      assert.ok(events.some(e=>e.type==='error' && e.text.includes('管理检查点')))
      assert.ok(!requests.includes('turn/start'))
      vscode.window.showWarningMessage = async (title,options,...choices)=>{
        assert.match(options.detail,/数字.txt/)
        assert.ok(choices.includes('撤回文件修改'))
        return '撤回文件修改'
      }
      vscode.window.showInformationMessage = () => {}
      vscode.window.showErrorMessage = message => assert.fail(message)
      await commands['remoteBridge.manageCheckpoints']()
      assert.equal(fs.readFileSync(digits,'utf8'),'local recovery sample')
      assert.equal((await snap('status')).token,undefined)
      console.log('Interrupted restore blocks new turns and can be recovered from the command palette')
      await treeFlow()
    } finally {
      chat.close()
      fs.rmSync(home,{recursive:true,force:true,maxRetries:5})
    }
  }
})().finally(() => fs.rmSync(base, { recursive: true }))
