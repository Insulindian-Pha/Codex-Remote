'use strict'
// One detached process per thread (Codex or AGY). No TCP listener. Only the UI host
// can authorize tools. While disconnected keep the model and its requests alive.
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const readline = require('node:readline')
const Client = require('./client')
const { getProvider } = require('./providers')

function endpointFor(dir, platform = process.platform) {
  if (platform === 'win32') {
    const normalized = path.resolve(dir).toLowerCase()
    const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16)
    return '\\\\.\\pipe\\cbr-' + hash
  }
  return path.join(dir, 'session.sock')
}

function readyFileFor(dir) {
  return path.join(dir, 'relay.ready')
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

function createRelayClient(m, cwd, event, invoke) {
  const providerId = typeof m.provider === 'string' && m.provider.trim() ? m.provider.trim() : 'codex'
  if (providerId === 'codex') {
    return {
      providerId: 'codex',
      client: new Client(m.exe, m.node, cwd, event, invoke, {
        promptContext: m.promptContext,
      }),
    }
  }
  const provider = getProvider(providerId)
  const settingKey = provider.settingKey || providerId + 'Path'
  const syntheticConfig = {
    inspect: (k) => {
      if (k === settingKey || k === 'codexPath' || k === 'agyPath') {
        return { globalValue: m.exe }
      }
      if (k === 'nodePath') return { globalValue: m.node }
      return null
    },
    get: (k, d) => {
      if (k === settingKey) return m.exe || d
      if (k === 'nodePath') return m.node || d
      return d
    },
  }
  const client = provider.createClient({
    config: syntheticConfig,
    exe: m.exe,
    node: m.node,
    cwd,
    onEvent: event,
    invoke,
    promptContext: m.promptContext,
  })
  return { providerId: provider.id, client }
}

function startRelay() {
  const dir = process.cwd()
  const endpoint = endpointFor(dir)
  const readyFile = readyFileFor(dir)
  if (process.platform !== 'win32') {
    process.umask(0o077)
  }

  let socket, client, providerId = 'codex', active, last, usage, metadata, timer
  let seq = 0
  let connected = false
  let quitting = false
  let sessionFull = false
  const waiting = new Map()
  const reads = new Map()

  function send(msg) {
    if (socket?.writable) socket.write(JSON.stringify(msg) + '\n')
  }
  function deliver(row) {
    if (!connected || row.sent) return
    row.sent = true
    send({ call: row.id, kind: row.kind, args: row.args })
  }
  function call(kind, args) {
    return new Promise((resolve, reject) => {
      const row = { kind, args, id: ++seq, resolve, reject }
      waiting.set(row.id, row)
      deliver(row)
    })
  }
  function quit() {
    if (quitting) return
    quitting = true
    clearTimeout(timer)
    client?.close()
    try { socket?.end() } catch {}
    try { server.close() } catch {}
    fs.rmSync(readyFile, { force: true })
    if (process.platform !== 'win32') {
      fs.rmSync(endpoint, { force: true })
    }
    if (/^cbr-[a-zA-Z0-9]{6}$/.test(path.basename(dir))) {
      // On Windows a process cannot remove its own working directory.
      try { process.chdir(os.tmpdir()) } catch {}
      try {
        fs.rmdirSync(path.join(dir, 'empty'))
        fs.rmdirSync(dir)
      } catch {}
    }
    setTimeout(() => process.exit(0), 300).unref()
  }
  function expire(ms) {
    clearTimeout(timer)
    timer = setTimeout(quit, ms)
  }
  function event(method, p) {
    if (method === 'turn/started') {
      active = p.turn.id
      last = null
    }
    if (method === 'turn/completed') {
      last = p.turn.id
      active = null
      for (const row of waiting.values()) {
        row.reject(Error('该轮已结束'))
        waiting.delete(row.id)
      }
    }
    if (method === 'thread/tokenUsage/updated') usage = p.tokenUsage
    if (connected) send({ event: method, p })
    if (method === 'exit') quit()
  }
  async function handle(m) {
    if (m.method === '_relay/shutdown' || m.op === 'close') {
      if (m.id != null) {
        setImmediate(quit)
        return { ok: true }
      }
      return quit()
    }
    if (m.op === 'commit') {
      const row = waiting.get(m.call)
      if (!row || row.committed || !connected) throw Error('工具请求已失效')
      if (metadata) Object.assign(metadata, { before: m.before, untracked: true })
      row.committed = true
      return
    }
    if (m.op === 'sessionFull' && connected) {
      sessionFull = m.enabled === true
      return
    }
    if (m.op === 'reply') {
      const row = waiting.get(m.call)
      if (!row) return
      if (m.read) reads.set(...m.read)
      if (metadata && row.committed) {
        Object.assign(metadata, {
          operations: m.operations,
          untracked: m.untracked,
        })
      }
      waiting.delete(m.call)
      if (m.error) row.reject(Error(m.error))
      else row.resolve(m.result)
      return
    }
    if (m.op === 'start') {
      if (client) throw Error('已有会话')
      connected = true
      const created = createRelayClient(
        m,
        path.join(dir, 'empty'),
        event,
        (...args) => call('tool', args),
      )
      providerId = created.providerId
      client = created.client
      client.askQuestions = (p) => call('question', [p])
      await client.start(m.resumeId, m.forkThrough, m.project, m.promptContext)
      return {
        provider: providerId,
        threadId: client.threadId,
        turns: client.turns,
        label: client.label,
        selection: client.selection,
      }
    }
    if (!client?.threadId || client.dead) throw Error('会话已结束')
    if (m.op === 'recover') {
      if (m.threadId !== client.threadId || m.workspace !== metadata?.workspace)
        throw Error('会话与项目不匹配')
      const result = await client.request('thread/read', {
        threadId: m.threadId,
        includeTurns: true,
      })
      connected = true
      return {
        provider: providerId,
        threadId: client.threadId,
        label: client.label,
        selection: client.selection,
        turns: result.thread.turns,
        active,
        last,
        usage,
        metadata,
        sessionFull,
        reads: [...reads],
      }
    }
    if (m.op === 'ready') {
      for (const row of waiting.values()) deliver(row)
      return
    }
    if (m.op === 'request' && connected) {
      if (m.metadata) metadata = m.metadata
      return client.request(m.method, m.params)
    }
    throw Error('无效请求')
  }

  const server = net.createServer((peer) => {
    peer.on('error', () => peer.destroy())
    if (socket) {
      return peer.end(JSON.stringify({ error: '该会话已在另一窗口连接' }) + '\n')
    }
    clearTimeout(timer)
    socket = peer
    peer.on('close', () => {
      if (socket !== peer || quitting) return
      socket = null
      connected = false
      for (const row of waiting.values()) {
        // A delivered write/command may already have taken effect. Never replay it.
        if (row.committed) {
          waiting.delete(row.id)
          row.reject(Error('窗口连接中断，工具执行结果未知，请检查磁盘，勿自动重试'))
        } else {
          row.sent = false
        }
      }
      expire(metadata ? 86400000 : 60000)
    })
    readline.createInterface({ input: peer }).on('line', (line) => {
      let m
      try {
        m = JSON.parse(line)
      } catch {
        return peer.destroy()
      }
      if (socket !== peer) return
      handle(m).then(
        (result) => {
          if (peer === socket && m.id != null) send({ id: m.id, result })
        },
        (error) => {
          if (peer === socket) send({ id: m.id, error: error.message })
        },
      )
    })
  })
  server.on('error', () => quit())
  server.listen(endpoint, () => {
    try {
      const tmp = readyFile + '.tmp'
      fs.writeFileSync(
        tmp,
        JSON.stringify({ pid: process.pid, endpoint }),
        { mode: 0o600 },
      )
      fs.renameSync(tmp, readyFile)
    } catch {}
  })
  expire(30000)
  process.on('SIGTERM', quit)
  process.on('SIGINT', quit)
}

if (require.main === module) {
  startRelay()
}

module.exports = { endpointFor, readyFileFor, isPidAlive, createRelayClient, startRelay }
