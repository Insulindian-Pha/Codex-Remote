const Client = require('./local/client'),
  assert = require('node:assert/strict')
const dir = require('node:fs').mkdtempSync('/tmp/cbr-')
module.exports = async (call) => {
  let calls = 0,
    results = [],
    errors = []
  const c = new Client(
    'codex',
    process.execPath,
    dir,
    (event, p) => {
      if (event === 'bridge/error') errors.push(p.message)
    },
    async (name, args) => {
      calls++
      return call(name.slice(7), args)
    },
  )
  try {
    const threadId = await c.start()
    const models = await c.request('model/list', { limit: 100 })
    assert.ok(models.data.length)
    // Simulate the server's tool requests after a real thread/start handshake.
    c.send = (m) => results.push(m)
    const ask = (id, tool, args, thread = threadId) =>
      c.respond({
        id,
        method: 'item/tool/call',
        params: { threadId: thread, turnId: 'test', tool, arguments: args },
      })
    await ask(1, 'remote_list', { path: '.' })
    assert.match(results[0].result.contentItems[0].text, /created/)
    await ask(2, 'remote_run', { command: 'printf ok' })
    assert.match(results[1].result.contentItems[0].text, /"output":"ok"/)
    await ask(3, 'remote_run', { command: 'ignored' }, 'wrong')
    await ask(4, 'exec', { command: 'ignored' })
    await ask(5, 'remote_read', { path: '../outside' })
    assert.equal(calls, 3)
    assert.ok(results.slice(2).every((r) => !r.result.success))
    await c.respond({ method: 'item/commandExecution/requestApproval', id: 6 })
    assert.equal(results[5].result.decision, 'decline')
    assert.equal(errors.length, 4)
    console.log('Codex handshake and simulated request checks passed')
  } finally {
    c.close()
    require('node:fs').rmSync(dir, { recursive: true })
  }
}
