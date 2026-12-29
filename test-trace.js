const assert = require('node:assert/strict'),
  { track, replay } = require('./local/trace')
const events = [],
  send = (e) => events.push(e),
  req = { name: 'remote_run', args: { command: 'echo ok' } }
;(async () => {
  const output = '\x1b[32mok\x1b[0m'
  const value = await track(
    req,
    async ({ progress }) => {
      progress('approval')
      progress('terminal')
      progress('running', 'partial')
      await new Promise((r) => setTimeout(r, 130))
      return { code: 0, output }
    },
    send,
  )
  assert.equal(value.output, output)
  assert.equal(events[3].output, 'partial')
  assert.equal(events.at(-1).output, 'ok')
  assert.equal(new Set(events.map((x) => x.id)).size, 1)
  await assert.rejects(
    track(
      req,
      async () => {
        throw Error('用户拒绝')
      },
      send,
    ),
  )
  assert.equal(events.at(-1).state, 'denied')
  const r = replay({
    id: 'x',
    tool: 'remote_run',
    status: 'completed',
    arguments: req.args,
    success: true,
    contentItems: [
      {
        type: 'inputText',
        text: JSON.stringify({ code: 1, output: 'failed' }),
      },
    ],
  })
  assert.equal(r.state, 'failed')
  assert.equal(r.output, 'failed')
  assert.equal(
    replay({ tool: 'remote_run', status: 'completed' }).state,
    'unknown',
  )
  console.log(
    'Trace event ordering, terminal color cleanup, denial and failure passed',
  )
})()

const { transcript } = require('./local/history')
const image = {type:'imageGeneration',status:'completed',result:'iVBORw0KGgo='}
assert.deepEqual(transcript([{items:[image,{type:'agentMessage',text:'done'},image]}]),[
  {type:'generatedImage',text:'data:image/png;base64,iVBORw0KGgo='},
  {type:'end',text:'done'},
  {type:'generatedImage',text:'data:image/png;base64,iVBORw0KGgo='},
])
for (const item of [{...image,status:'failed'},{...image,result:'https://example.com/test.png'},
  {type:'imageGeneration',fileId:'file',savedPath:'/tmp/test.png'}])
  assert.equal(transcript([{items:[item]}])[0].type,'error')
