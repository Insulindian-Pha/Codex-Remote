'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const {once} = require('node:events')
const {setTimeout:delay} = require('node:timers/promises')
const Module = require('node:module')
const tmp = fs.mkdtempSync('/tmp/bridge-parallel-')
const uri = p=>({scheme:'file',authority:'',path:p,fsPath:p,toString:()=>'file://'+p,with:spec=>uri(spec.path)})
const folders=['one','two','one/sub'].map(name=>{
  const dir=tmp+'/'+name
  fs.mkdirSync(dir)
  fs.writeFileSync(dir+'/id.txt',name)
  return {name,uri:uri(dir)}
})
const messages=[],warnings=[]
const vscode={
  FileType:{Directory:2,File:1,SymbolicLink:64},
  Uri:{joinPath:(u,...parts)=>uri(path.join(u.path,...parts))},
  workspace:{isTrusted:true,workspaceFolders:folders,textDocuments:[],
    openTextDocument:async u=>({getText:()=>fs.readFileSync(u.path,"utf8")}),
    fs:{stat:async u=>({type:fs.statSync(u.path).isDirectory()?2:1,size:fs.statSync(u.path).size}),
      readFile:async u=>fs.readFileSync(u.path)},
    getConfiguration:()=>({get:(key,d)=>({maxParallel:3,checkpoints:false})[key]??d,inspect:()=>null})},
  env:{},window:{showInformationMessage:async msg=>messages.push(msg),
    showWarningMessage:async msg=>warnings.push(msg),showQuickPick:async options=>options[1]},
}
const load=Module._load
Module._load=function(name,...args){return name==='vscode'?vscode:load.call(this,name,...args)}
const Sessions=require('./local/sessions')
const {Chat}=require('./local/extension')
Module._load=load
const memory=()=>{
  const data=new Map()
  return {get:(k,d)=>data.get(k)??d,update:async(k,v)=>data.set(k,v)}
}
const ctx={storageUri:uri(tmp+'/storage'),globalState:memory(),workspaceState:memory()}
const held=new Map(),outputs=[],seen=[]
let manager,requests=0
const server=http.createServer(async(req,res)=>{
  const chunks=[]
  for await (const chunk of req) chunks.push(chunk)
  const body=JSON.parse(Buffer.concat(chunks))
  const input=JSON.stringify(body.input)
  const key=['probe-one','probe-two','probe-queued','probe-stop','probe-sub','probe-offline','probe-limit','probe-owner','probe-writer'].find(k=>input.includes(k))
  const output=body.input.find(i=>i.type==='function_call_output' && i.call_id==='read')
  const id='resp_'+ ++requests
  seen.push(key)
  const answer=(tool=false)=>{
    const item=tool?{type:'function_call',id:'fc_1',name:'remote_read',call_id:'read',
      arguments:JSON.stringify({path:'id.txt'}),status:'completed'}:
      {type:'message',id:'msg_1',role:'assistant',status:'completed',
        content:[{type:'output_text',text:key+' finished',annotations:[]}]}
    if (tool && key==='probe-writer') {
      item.name='remote_run'
      item.arguments=JSON.stringify({command:'pwd'})
    }
    res.writeHead(200,{'content-type':'text/event-stream'})
    function emit(type,data){res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')}
    emit('response.created',{response:{id,status:'in_progress',output:[]}})
    emit('response.output_item.added',{output_index:0,item:{...item,status:'in_progress'}})
    emit('response.output_item.done',{output_index:0,item})
    emit('response.completed',{response:{id,status:'completed',output:[item]}})
    res.end()
  }
  if (output && key==='probe-owner') held.set('owner-read',answer)
  else if (output) { outputs.push([key,JSON.stringify(output.output)]); answer() }
  else if (key==='probe-queued') answer()
  else held.set(key,answer)
})
const send=(type,fields={})=>manager.receive({type,sessionId:manager.active.id,...fields})
const ask=text=>send('ask',{text})
const open=async()=>{
  manager=new Sessions(ctx,Chat,()=>'')
  await manager.restore()
  manager.resolveWebviewView({visible:true,webview:{onDidReceiveMessage(){},postMessage(){}},onDidDispose(){}})
  await send('ready')
}
async function wait(fn) {
  for(let i=0;i<320;i++) { if(fn()) return; await delay(50) }
  throw Error(JSON.stringify({warnings,seen,outputs,tasks:[...manager.tasks.values()].map(t=>[t.title,t.chat.busy,t.events.filter(e=>e.type==='error')])}))
}
async function main(){
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  process.env.CODEX_HOME=process.env.HOME=tmp
  process.env.OPENAI_API_KEY='offline-test'
  process.env.NO_PROXY=process.env.no_proxy='127.0.0.1'
  fs.writeFileSync(tmp+'/config.toml',`model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Local Test"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`)
  await open()
  const first=manager.active
  vscode.window.showWarningMessage=async (msg,opts)=>opts?.modal?'允许本次对话':warnings.push(msg)
  await send('mode',{mode:'full'})
  await ask('probe-one')
  const queued=manager.create(folders[2].uri)
  manager.select(queued)
  await ask('probe-queued')
  assert.ok(queued.queued)
  assert.equal(queued.chat.mode,'ask')
  const nested=manager.create(folders[2].uri)
  manager.select(nested)
  await ask('probe-sub')
  assert.ok(nested.queued)
  await send('stop')
  assert.ok(!nested.queued)
  manager.select(first)
  await send('new')
  const stop=manager.active

  await ask('probe-stop')
  await send('switchProject')
  const second=manager.active
  await ask('probe-two')
  await wait(()=>held.size>=3)
  assert.ok(first.chat.busy && second.chat.busy && stop.chat.busy)
  assert.notEqual(first.chat.session.threadId,second.chat.session.threadId)
  await send('new',{readonly:true})
  const limited=manager.active
  await assert.rejects(limited.chat.runTool({name:'remote_run'}),/只读/)
  await ask('probe-limit')
  assert.ok(limited.queued)
  await send('stop')
  assert.ok(stop.sharing)
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const locked=manager.operations.run(first,'same.py',()=>true,()=>gate)
  const blocked=manager.operations.run(stop,'same.py',()=>!stop.stopping,()=>assert.fail('cancelled write'))
  const cancelled=assert.rejects(blocked,/已取消/)
  assert.ok(stop.writer)
  await send('stopTask',{id:stop.id})
  await cancelled
  release()
  await locked
  await wait(()=>!stop.chat.busy)
  assert.ok(first.chat.busy && second.chat.busy)
  assert.equal(seen.includes('probe-queued'),false)
  await send('selectTask',{id:first.id})
  await manager.receive({type:'stop',sessionId:second.id})
  assert.ok(first.chat.busy)
  held.get('probe-two')(true)
  await wait(()=>!second.chat.busy)
  assert.ok(second.unread)
  assert.ok(outputs.some(([k,o])=>k==='probe-two' && o.includes('two')))
  assert.ok(!first.events.some(e=>e.text==='probe-two finished'))
  console.log('Parallel tasks, nested root queue, read-only, scoped stops, tool routing and unread status passed')
  await send('new',{readonly:true})
  const offline=manager.active
  await ask('probe-offline')
  await wait(()=>held.has('probe-offline'))
  manager.dispose()
  await delay(250)
  held.get('probe-offline')()
  held.get('probe-one')(true)
  await delay(300)
  await open()
  const recovered=manager.tasks.get(first.id)
  assert.ok(recovered,JSON.stringify(warnings))
  assert.equal(recovered.chat.mode,'full')
  assert.equal(recovered.chat.sessionFull,true)
  const completed=manager.tasks.get(offline.id)
  assert.ok(completed,JSON.stringify(warnings))
  await wait(()=>!completed.chat.busy)
  assert.match(JSON.stringify(completed.events),/probe-offline finished/)
  await wait(()=>!recovered.chat.busy && manager.tasks.get(queued.id)?.started && !manager.tasks.get(queued.id)?.chat.busy)
  assert.ok(outputs.some(([k,o])=>k==='probe-one' && o.includes('one')))
  assert.equal(seen.filter(k=>k==='probe-queued').length,1)
  assert.equal(recovered.chat.session.threadId,first.chat.session.threadId)
  assert.ok(recovered.events.some(e=>e.text==='probe-one finished'))
  assert.equal(warnings.length,0,JSON.stringify(warnings))
  console.log('Detached Codex kept generating, held an offline tool, reattached and drained the durable queue once')
  manager.select(recovered)
  await send('new')
  const owner=manager.active
  await ask('probe-owner')
  await send('new')
  const writer=manager.active
  await ask('probe-writer')
  await wait(()=>held.has('probe-owner') && held.has('probe-writer'))
  held.get('probe-writer')(true)
  await wait(()=>writer.chat.pendingApproval)
  assert.ok(owner.chat.busy && !writer.writer)
  held.get('probe-owner')(true)
  await wait(()=>held.has('owner-read'))
  const oldApproval=writer.chat.pendingApproval.data.id
  manager.dispose()
  await delay(200)
  await open()
  const restoredReads=manager.tasks.get(owner.id).chat.session.reads
  assert.ok(restoredReads.get('id.txt'))
  assert.equal(restoredReads.get('id.txt'),owner.chat.session.reads.get('id.txt'))
  held.get('owner-read')()
  await wait(()=>!manager.tasks.get(owner.id).chat.busy)
  const pending=manager.tasks.get(writer.id)
  assert.ok(pending,JSON.stringify(warnings))
  await wait(()=>pending.chat.pendingApproval)
  assert.notEqual(oldApproval,pending.chat.pendingApproval.data.id)
  let invokes=0
  vscode.window.createTerminal=()=>{invokes++; throw Error('terminal fixture')}
  manager.select(pending)
  await send('approvalDecision',{id:oldApproval,allow:true})
  assert.equal(invokes,0)
  await send('approvalDecision',{id:pending.chat.pendingApproval.data.id,allow:true})
  await wait(()=>!pending.chat.busy)
  assert.equal(invokes,1)
  assert.ok(outputs.some(([k,o])=>k==='probe-writer' && o.includes('terminal fixture')))
  console.log('Concurrent same-project generation, serialized command, approval reattachment and single dispatch passed')
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{
  if (manager) for (const t of [...manager.tasks.values()]) manager.remove(t)
  server.closeAllConnections()
  server.close()
  await delay(400)
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5})
})
