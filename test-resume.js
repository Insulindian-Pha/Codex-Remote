const Client = require('./local/client'),
  fs = require('node:fs'),
  assert = require('node:assert/strict'),
  { once } = require('node:events')
const dir = fs.mkdtempSync('/tmp/cbr-session-')
process.env.CODEX_HOME = dir
process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1/v1'
process.env.OPENAI_API_KEY = 'offline-test'
const client = () =>
  new Client(
    'codex',
    process.execPath,
    fs.mkdtempSync(dir + '/empty-'),
    () => {},
    () => {},
  )
;(async () => {
  let c = client()
  try {
    const threadId = await c.start()
    const { turn } = await c.request('turn/start', {
      threadId,
      input: [
        { type: 'text', text: 'offline history check', text_elements: [] },
      ],
    })
    await new Promise((r) => setTimeout(r, 350))
    await c
      .request('turn/interrupt', { threadId, turnId: turn.id })
      .catch(() => {})
    await new Promise((r) => setTimeout(r, 200))
    c.close()
    await once(c.p, 'close')
    fs.rmSync(c.cwd, { recursive: true })
    c = client()
    assert.equal(await c.start(threadId), threadId)
    const { History, transcript } = require('./local/history')
    assert.equal(transcript(c.turns)[0].text, 'offline history check')
    const second = await c.request('turn/start', {
      threadId, input: [{type:'text', text:'excluded', text_elements:[]}]
    })
    await new Promise(r => setTimeout(r, 400))
    await c.request('turn/interrupt', { threadId, turnId:second.turn.id }).catch(()=>{})
    await new Promise(r => setTimeout(r, 300))
    c.close()
    await once(c.p, 'close')
    c = client()
    assert.notEqual(await c.start(threadId, turn.id), threadId)
    assert.deepEqual(c.turns.map(t => t.id), [turn.id])
    assert.equal(transcript(c.turns)[0].text, 'offline history check')
    const store = new Map()
    const state = {
      get: (key, value) => store.has(key) ? store.get(key) : value,
      update: (key, value) => store.set(key, value),
    }
    const history = new History(state)
    await history.remember('ssh-remote+a/project', threadId, 'First question')
    await history.remember('ssh-remote+a/project', threadId, 'Next question')
    assert.equal(
      new History(state).list('ssh-remote+a/project')[0].title,
      'First question',
    )
    assert.equal(history.list('ssh-remote+b/project').length, 0)
    assert.equal(history.list('ssh-remote+a/other').length, 0)
    const {importHistory} = require('./local/migrate-history')
    const project = 'file:///project', ssh = 'vscode-remote://ssh-remote%2Ba/project'
    const old = {workspace:project,id:'first',title:'old',time:1}
    const checkpoint = 'checkpoint.v1.'+project+':first'
    const view = 'historyView.v1.'+project+':first'
    const branch = 'emptyBranch.'+project
    const single = {
      'codexRemote.threads.v1':[old,{...old,workspace:ssh}],
      [checkpoint]:{points:[{id:'turn'}]},
      [view]:{alias:'custom',pinned:true},
      ['tree.v1.'+project+':first']:{name:'branch'},
      ['treePins.v1.'+project+':first']:[{name:'start'}],
      'snippets.turn':['src'],
      [branch]:{redo:{source:'first'}},
      ['approvalMode.v1.'+project]:'full',
      ['directRestore.'+project]:true,
    }
    const multi = {
      'codexRemote.threads.v1':[{...old,id:'second'}, {...old,title:'new',time:2}],
      [checkpoint]:{points:[{id:'turn'},{id:'next'}]},
    }
    await importHistory(state,[multi,single])
    assert.deepEqual(history.list(project).map(r=>r.title),['new','old'])
    assert.deepEqual(history.list(ssh),[{...old,workspace:ssh}])
    assert.equal(store.get(checkpoint).points.length,2)
    for (const key of Object.keys(single).filter(k=>/^(tree|snippets|historyView|emptyBranch)/.test(k)))
      assert.deepEqual(store.get(key),single[key])
    assert.equal(store.has('approvalMode.v1.'+project),false)
    assert.equal(store.has('directRestore.'+project),false)
    store.set(view,{archived:true})
    store.set(branch,null)
    await history.remember(project,'third','latest')
    await importHistory(state,[single,multi])
    assert.deepEqual(history.list(project).map(r=>r.id),['third','first','second'])
    assert.deepEqual(store.get(view),{archived:true})
    assert.equal(store.get(branch),null)
    console.log('Single-folder and multi-root migration, duplicate indexes, metadata and isolation passed')
    console.log(
      'Native thread resume, history index and workspace isolation passed',
    )
  } finally {
    c.close()
    await once(c.p, 'close')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})()
