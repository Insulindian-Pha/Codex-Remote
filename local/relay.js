'use strict'
// One detached process per Codex thread. No TCP listener. Only the UI host
// can authorize tools. While disconnected keep the model and its requests alive.
const net = require('node:net')
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const Client = require('./client')
const dir = process.cwd()
const endpoint = path.join(dir,'session.sock')
process.umask(0o077)
let socket,client,active,last,usage,metadata,timer,seq=0,connected=false,quitting=false
let sessionFull=false
const waiting = new Map()
const reads = new Map()
function send(msg) {
  if (socket?.writable) socket.write(JSON.stringify(msg)+'\n')
}
function deliver(row) {
  if (!connected || row.sent) return
  row.sent = true
  send({call:row.id,kind:row.kind,args:row.args})
}
function call(kind,args) {
  return new Promise((resolve,reject)=>{
    const row = {kind,args,id:++seq,resolve,reject}
    waiting.set(row.id,row)
    deliver(row)
  })
}
function quit() {
  if (quitting) return
  quitting = true
  clearTimeout(timer)
  client?.close()
  socket?.end()
  server.close()
  fs.rmSync(endpoint,{force:true})
  if (/^cbr-[a-zA-Z0-9]{6}$/.test(path.basename(dir))) {
    try { fs.rmdirSync(path.join(dir,'empty')); fs.rmdirSync(dir) } catch {}
  }
  setTimeout(()=>process.exit(0),300).unref()
}
function expire(ms) {
  clearTimeout(timer)
  timer = setTimeout(quit,ms)
}
function event(method,p) {
  if (method==='turn/started') { active=p.turn.id; last=null }
  if (method==='turn/completed') {
    last=p.turn.id
    active=null
    for (const row of waiting.values()) {
      row.reject(Error('该轮已结束'))
      waiting.delete(row.id)
    }
  }
  if (method==='thread/tokenUsage/updated') usage=p.tokenUsage
  if (connected) send({event:method,p})
  if (method==='exit') quit()
}
async function handle(m) {
  if (m.op==='close') return quit()
  if (m.op==='commit') {
    const row=waiting.get(m.call)
    if (!row || row.committed || !connected) throw Error('工具请求已失效')
    if (metadata) Object.assign(metadata,{before:m.before,untracked:true})
    row.committed=true
    return
  }
  if (m.op==='sessionFull' && connected) {
    sessionFull=m.enabled===true
    return
  }
  if (m.op==='reply') {
    const row = waiting.get(m.call)
    if (!row) return
    if (m.read) reads.set(...m.read)
    if (metadata && row.committed) Object.assign(metadata,{operations:m.operations,untracked:m.untracked})
    waiting.delete(m.call)
    if (m.error) row.reject(Error(m.error))
    else row.resolve(m.result)
    return
  }
  if (m.op==='start') {
    if (client) throw Error('已有会话')
    connected = true
    client = new Client(m.exe,m.node,path.join(dir,'empty'),event,(...args)=>call('tool',args))
    client.askQuestions = p=>call('question',[p])
    await client.start(m.resumeId,m.forkThrough,m.project)
    return {threadId:client.threadId,turns:client.turns,label:client.label,selection:client.selection}
  }
  if (!client?.threadId || client.dead) throw Error('会话已结束')
  if (m.op==='recover') {
    if (m.threadId!==client.threadId || m.workspace!==metadata?.workspace) throw Error('会话与项目不匹配')
    const result = await client.request('thread/read',{threadId:m.threadId,includeTurns:true})
    connected = true
    return {threadId:client.threadId,label:client.label,selection:client.selection,
      turns:result.thread.turns,active,last,usage,metadata,sessionFull,reads:[...reads]}
  }
  if (m.op==='ready') {
    for (const row of waiting.values()) deliver(row)
    return
  }
  if (m.op==='request' && connected) {
    if (m.metadata) metadata=m.metadata
    return client.request(m.method,m.params)
  }
  throw Error('无效请求')
}
const server = net.createServer(peer=>{
  peer.on('error',()=>peer.destroy())
  if (socket) return peer.end(JSON.stringify({error:'该会话已在另一窗口连接'})+'\n')
  clearTimeout(timer)
  socket = peer
  peer.on('close',()=>{
    if (socket!==peer || quitting) return
    socket=null
    connected=false
    for (const row of waiting.values()) {
      // A delivered write/command may already have taken effect. Never replay it.
      if (row.committed) {
        waiting.delete(row.id)
        row.reject(Error('窗口连接中断，工具执行结果未知，请检查磁盘，勿自动重试'))
      } else row.sent=false
    }
    expire(metadata ? 86400000 : 60000)
  })
  readline.createInterface({input:peer}).on('line',line=>{
    let m
    try { m=JSON.parse(line) } catch { return peer.destroy() }
    if (socket!==peer) return
    handle(m).then(result=>{
      if (peer===socket && m.id) send({id:m.id,result})
    },error=>{if(peer===socket) send({id:m.id,error:error.message})})
  })
})
server.listen(endpoint)
expire(30000)
process.on('SIGTERM',quit)
