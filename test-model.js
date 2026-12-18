'use strict'
// Real app-server with a scripted Responses stream on an ephemeral loopback port.
const http = require('node:http')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const {once} = require('node:events')
const Client = require('./local/client')

async function main() {
  const dir = fs.mkdtempSync('/tmp/cbr-model-')
  let client, timer, requests = 0, result, failure
  const server = http.createServer(async (req,res)=>{
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      requests++
      assert.match(JSON.stringify(body.input), /LOCAL Linux workspace/)
      assert.ok(body.tools.some(t=>t.name==='remote_read' && t.description.includes('workspace')))

      const output = body.input.find(i=>i.type==='function_call_output' && i.call_id==='call_1')
      if (output) result = JSON.stringify(output.output)
      const answer = body.input.find(i=>i.type==='function_call_output' && i.call_id==='call_q')
      if (answer) assert.match(JSON.stringify(answer.output),/Only A/)
      const item = !answer ? {type:'function_call',id:'fc_q',name:'request_user_input',call_id:'call_q',
        arguments:JSON.stringify({questions:[{id:'scope',header:'Scope',question:'Which project?',options:[
          {label:'Only A',description:'First project'},{label:'Both',description:'All projects'}]}]}),status:'completed'} : !output ? {type:'function_call',id:'fc_1',name:'remote_read',call_id:'call_1',
        arguments:'{"path":"demo.txt"}',status:'completed'} :
        {type:'message',id:'msg_1',role:'assistant',status:'completed',
          content:[{type:'output_text',text:'fixture complete',annotations:[]}]}
      const id = 'resp_' + requests
      res.writeHead(200,{'content-type':'text/event-stream'})
      function emit(type, data) {
        res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
      }
      emit('response.created',{response:{id,status:'in_progress',output:[]}})
      emit('response.output_item.added',{output_index:0,item:{...item,status:'in_progress'}})
      emit('response.output_item.done',{output_index:0,item})
      emit('response.completed',{response:{id,status:'completed',output:[item]}})
      res.end()
    } catch(e) {
      failure = e
      res.writeHead(400).end()
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    process.env.CODEX_HOME = process.env.HOME = dir
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:'+server.address().port+'/v1'
    process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1'
    fs.writeFileSync(dir+'/config.toml',`model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Local Test"
base_url = "${process.env.OPENAI_BASE_URL}"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`)
    process.env.OPENAI_API_KEY = 'offline-test'
    fs.writeFileSync(dir+'/demo.txt','fixture contents')
    const errors = []
    let finish
    const done = new Promise(resolve=>{finish=resolve})
    client = new Client('codex',process.execPath,dir,(event,p)=>{
      if (event==='error' || event==='bridge/error') errors.push(p.error?.additionalDetails || p.error?.message || p.message)
      if (event==='turn/completed') finish(p.turn)
    },async (name,args)=>{
      assert.equal(name,'remote_read')
      assert.equal(args.path,'demo.txt')
      return fs.readFileSync(dir+'/demo.txt','utf8')
    })
    client.askQuestions = async ({questions}) => ({scope:{answers:[questions[0].options[0].label]}})
    const threadId = await client.start(undefined, undefined, {scheme:'file',path:'/tmp/demo'})
    await client.request('turn/start',{threadId,input:[{type:'text',text:'local fixture',text_elements:[]}]})
    timer = setTimeout(()=>finish(),15000)
    const turn = await done
    if (failure) throw failure
    assert.equal(turn?.status,'completed',JSON.stringify({requests,errors}))
    assert.equal(requests,3)
    assert.match(result,/fixture contents/)
    const read = await client.request('thread/read',{threadId,includeTurns:true})
    assert.ok(read.thread.turns[0].items.some(x=>x.type==='agentMessage' && x.text==='fixture complete'))
    const summary = require('./local/history').overview(read.thread.turns[0])
    assert.equal(summary.title,'local fixture')
    assert.equal(summary.answer,'fixture complete')
    console.log('Loopback model → Codex App Server → remote_read → reply and history passed')
  } finally {
    clearTimeout(timer)
    if (client) {
      client.close()
      if (!client.dead) await once(client.p,'close')
    }
    server.close()
    fs.rmSync(dir,{recursive:true,force:true})
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
