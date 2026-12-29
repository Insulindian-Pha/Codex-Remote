'use strict'
const assert = require('node:assert/strict')
const Module = require('node:module')
const load = Module._load
let openAdd, chat, change, send, decision, dialog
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
    getConfiguration:()=>({get:(key,d)=>d}),
    fs: { stat: async () => ({ type: 2 }) },
    workspaceFolders: [{ uri }],
    onDidChangeWorkspaceFolders(fn) {
      change = fn
    },
    registerTextDocumentContentProvider() {},
  },
  env: { remoteName: 'ssh-remote' },
  commands: { registerCommand(name, fn) {
    if (name === 'remoteBridge.attachFiles') openAdd = fn
  } },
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
const savedModes = new Map([['codexRemote.threads.v1',
  [1, 4, 3, 2].map(time=>({workspace:'demo',time,title:'chat',id:String(time)}))
    .concat({workspace:'other',id:'5',time:5})]])
const history = new Map()
const memento = data => ({
  keys: () => [...data.keys()],
  update: async (key,value) => data.set(key,value),
  get: (key,fallback) => data.get(key) ?? fallback,
})
;(async () => {
  await require('./local/extension').activate({
    subscriptions: [],
    workspaceState: memento(savedModes),
    globalState: memento(history),
  })
  Module._load = load
  const {waitForRoot}=require('./local/remote')
  let probes=0
  const stat=v.workspace.fs.stat
  v.workspace.fs.stat=async()=>{
    if (++probes===1) throw Object.assign(Error('SSH disconnected'),{code:'Unavailable'})
    return {type:2}
  }
  const task=chat.active
  await task.run(()=>waitForRoot(task,()=>true))
  assert.equal(probes,2)
  assert.equal(task.offline,false)
  v.workspace.fs.stat=stat
  const messages = []
  const manager = chat
  manager.resolveWebviewView({
    visible: true,
    webview: {
      onDidReceiveMessage(fn) {
        send = m=>fn({...m,sessionId:manager.active.id})
      },
      postMessage(m) {
        if (!['tasks','conversation'].includes(m.type)) messages.push(m)
      },
    },
    onDidDispose() {},
  })
  chat = manager.active.chat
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
  chat.session = { catalog: [{ id: 'astra', levels: ['low'], fastTier: 'priority' }] }
  const select = fast => send({ type: 'selectModel', model: 'astra', effort: 'low', fast })
  await select(true)
  assert.equal(chat.session.options.serviceTier, 'priority')
  await select(false)
  assert.equal(chat.session.options.serviceTier, 'default')
  chat.session.catalog[0].fastTier = null
  await select(true)
  assert.equal(chat.session.options.serviceTier, 'default')
  chat.session = null
  await openAdd()
  assert.equal(dialog, undefined)
  assert.equal(messages.at(-1).type, 'openAddPanel')
  chat.loaded = false
  const count = messages.length
  await openAdd()
  assert.equal(messages.length, count)
  send({type:'ready'})
  assert.equal(messages.at(-1).type, 'openAddPanel')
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
  chat = manager.active.chat
  assert.equal(chat.mode, 'ask')
  await chat.selectMode('auto')
  assert.equal(chat.mode, 'auto')
  send({type:'new'})
  chat = manager.active.chat
  assert.equal(chat.mode,'auto')
  change()
  chat = manager.active.chat
  assert.equal(chat.mode,'auto')
  decision = '始终允许此项目'
  await chat.selectMode('full')
  send({type:'new'})
  chat = manager.active.chat
  assert.equal(chat.mode,'full')
  const otherUri = {...uri, path:'/other', toString:()=> 'another-project'}
  v.workspace.workspaceFolders = [{uri,name:'demo'},{uri:otherUri,name:'other'}]
  change()
  chat = manager.active.chat
  v.window.showQuickPick = async options => options[1]
  await send({type:'switchProject'})
  chat = manager.active.chat
  assert.equal(chat.mode,'ask')
  assert.equal(chat.modeWorkspace,'another-project')
  assert.equal(messages.filter(m=>m.type==='projectPicker').at(-1).text.name,'other')
  v.window.showQuickPick = async options => options[0]
  await send({type:'switchProject'})
  chat = manager.active.chat
  assert.equal(chat.mode,'full')
  v.workspace.workspaceFolders = [{uri:otherUri}]
  change()
  chat = manager.active.chat
  assert.equal(chat.mode,'ask')
  v.workspace.workspaceFolders = [{uri}]
  change()
  chat = manager.active.chat
  assert.equal(chat.mode,'full')
  await chat.selectMode('ask')
  send({type:'new'})
  chat = manager.active.chat
  assert.equal(chat.mode, 'ask')
  const pending = chat.selectMode('full')
  send({ type: 'new' })
  chat = manager.active.chat
  await pending
  assert.equal(chat.mode, 'ask')
  chat.busy = true
  decision = undefined
  await chat.selectMode('full')
  assert.equal(chat.mode, 'ask')
  decision = '允许本次对话'
  await chat.selectMode('full')
  assert.equal(chat.mode, 'full')
  assert.equal(savedModes.get('approvalMode.v1.demo'),'ask')
  await chat.selectMode('ask')
  const request = () => chat.runTool({
    id: 'job', name: 'remote_run', workspace: 'demo',
    args: { command: 'pwd', reason: '查看当前目录' },
  })
  const rejected = request()
  const first = messages.at(-1)
  assert.equal(first.type, 'approvalRequest')
  assert.equal(first.text.detail, 'pwd')
  assert.equal(first.text.reason, '查看当前目录')
  const originalTask=manager.active
  await send({type:'new'})
  await send({type:'approvalDecision',id:first.text.id,allow:true})
  assert.equal(originalTask.chat.pendingApproval.data.id,first.text.id)
  await send({type:'selectTask',id:originalTask.id})
  assert.equal(messages.filter(m=>m.type==='approvalRequest').at(-1).text.id,first.text.id)
  send({type: 'approvalDecision', id: first.text.id, allow: false})
  await assert.rejects(rejected, /用户拒绝/)
  const allowed = request()
  const second = messages.at(-1).text
  send({type: 'approvalDecision', id: first.text.id, allow: true})
  assert.equal(chat.pendingApproval.data.id, second.id)
  uri.with = fields => ({...uri, ...fields})
  v.window.createTerminal = () => { throw Error('mock terminal reached') }
  send({type: 'approvalDecision', id: second.id, allow: true})
  await assert.rejects(allowed, /mock terminal reached/)
  const run = command => chat.runTool({id:'rule',name:'remote_run',workspace:'demo',args:{command}})
  const check = file => 'for file in legged_gym/AGENTS.md legged_gym/scripts/AGENTS.md; do if test -f "$file"; then cat "$file"; fi; done; git status --short -- ' + file + '; git diff HEAD --stat -- ' + file
  const initial = run(check('src/a.py'))
  assert.match(chat.pendingApproval.data.ruleLabel, /同目录/)
  send({type:'approvalDecision', id:chat.pendingApproval.data.id, allow:true, similar:true})
  await assert.rejects(initial, /mock terminal reached/)
  const next = run(check('src/b.py'))
  assert.equal(chat.pendingApproval, null)
  await assert.rejects(next, /mock terminal reached/)
  for (const command of [check('other/b.py'),check('src/../a'),check('src/b.py') + '; pwd',check('src/$(pwd)')]) {
    const other = run(command)
    send({type:'approvalDecision',id:chat.pendingApproval.data.id, allow:false})
    await assert.rejects(other, /用户拒绝/)
  }
  chat.session={}
  const waiting=assert.rejects(request(),/mock terminal reached/)
  assert.ok(chat.pendingApproval)
  await send({type:'new'})
  decision='允许本次对话'
  await send({type:'mode',mode:'full'})
  assert.ok(chat.pendingApproval,'one conversation cannot authorize another')
  decision='始终允许此项目'
  const separate=manager.create({...uri,toString:()=>'another-project'})
  const checkpoint=manager.create(uri)
  checkpoint.chat.busy=true
  checkpoint.chat.pendingApproval={data:{id:'keep',name:'checkpoint'},resolve:()=>assert.fail('checkpoint auto-approved')}
  await send({type:'mode',mode:'full'})
  await waiting
  assert.equal(separate.chat.mode,'ask')
  assert.equal(checkpoint.chat.pendingApproval.data.id,'keep')
  assert.equal(chat.pendingApproval,null)
  await assert.rejects(request(),/mock terminal reached/)
  assert.equal(chat.pendingApproval,null)
  await send({type:'mode',mode:'ask'})
  assert.equal(chat.mode,'ask')
  manager.select(originalTask)
  chat.session=null
  const stopped = request()
  send({type: 'stop'})
  await assert.rejects(stopped, /用户拒绝|已取消/)
  assert.equal(chat.pendingApproval, null)
  assert.equal(chat.commandRules.size, 0)
  const sent = []
  const session = chat.session = {turn:'turn1',threadId:'thread1',client:{request:async (...args)=>sent.push(args)}}
  chat.offerChoices(session,'是否影响独立任务？\n- 只改 MGDP\n- 两者都改')
  const id = chat.question.data.id
  await send({type:'answerQuestion',id,index:0})
  await send({type:'answerQuestion',id,index:1})
  assert.equal(sent.length,1)
  assert.equal(sent[0][0],'turn/steer')
  assert.equal(sent[0][1].input[0].text,'只改 MGDP')
  assert.equal(sent[0][1].expectedTurnId,'turn1')
  chat.offerChoices(session,'工作总结\n- 修改代码\n- 测试')
  assert.equal(chat.question,null)
  chat.question = {s:session,turn:session.turn,data:{id:'native',options:[{label:'选择 A'}]},resolve:value=>sent.push(value)}
  await send({type:'answerQuestion',id:'native',index:0})
  assert.equal(sent[1],'选择 A')
  assert.equal(sent.length,2)
  console.log(
    'Approval confirmation, session resets and project history passed',
  )
})()
