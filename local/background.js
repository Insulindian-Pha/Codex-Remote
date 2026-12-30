'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const v = require('vscode')
const project = require('./workspace')
const trees = require('./worktrees')
const Client = require('./client')
const { endpointFor, readyFileFor, isPidAlive } = require('./relay')
const { buildSpawnEnv } = require('./providers/codex-bin')

function write(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}

function uriKey(u) {
  if (!u) return ''
  if (typeof project.normalizeUriKey === 'function') {
    try {
      return project.normalizeUriKey(u)
    } catch {}
  }
  return typeof u === 'string' ? u : u.toString()
}

function sameDir(a, b) {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb
}

function isRelayAlive(dir) {
  if (process.platform !== 'win32') {
    return fs.existsSync(endpointFor(dir))
  }
  const readyFile = readyFileFor(dir)
  if (!fs.existsSync(readyFile)) return false
  try {
    const info = JSON.parse(fs.readFileSync(readyFile, 'utf8'))
    return isPidAlive(info.pid)
  } catch {
    return false
  }
}

function describe(t) {
  return {
    id: t.id,
    workspace: t.uri.toString(),
    readonly: t.readonly,
    title: t.title,
    started: t.started,
    provider: t.provider || t.chat.session?.provider?.id || t.chat.providerId || 'codex',
    options: t.chat.session?.options,
    resumeId:
      t.chat.session?.resumeId || t.started || t.chat.session?.points?.length
        ? t.chat.currentHistoryId()
        : undefined,
  }
}

class RemoteClient {
  constructor(registry, t, s, exe, node, cwd, event, invoke, providerId = 'codex') {
    Object.assign(this, { registry, t, s, exe, node, cwd, event, invoke })
    this.providerId =
      typeof providerId === 'string' && providerId.trim()
        ? providerId.trim()
        : s?.providerId || t?.provider || 'codex'
    this.pending = new Map()
    this.n = 0
    this.buffer = []
    this.file = path.join(registry.root, path.basename(s.dir) + '.json')
  }
  async connect(existing) {
    const dir = this.s.dir
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink())
      throw Error('后台会话目录权限异常')
    if (process.platform !== 'win32') {
      if (st.uid !== process.getuid() || (st.mode & 0o077))
        throw Error('后台会话目录权限异常')
    }
    const endpoint = endpointFor(dir)
    const readyFile = readyFileFor(dir)
    const isReady = () =>
      fs.existsSync(readyFile) ||
      (process.platform !== 'win32' && fs.existsSync(endpoint))

    if (!existing) {
      const child = spawn(this.node, [path.join(__dirname, 'relay.js')], {
        detached: true,
        windowsHide: true,
        cwd: dir,
        stdio: 'ignore',
        env: buildSpawnEnv({
          prependPath: [this.node ? path.dirname(this.node) : ''],
        }),
      })
      let failure
      child.on('error', (e) => {
        failure = e
      })
      child.unref()
      for (let i = 0; i < 250 && !isReady(); i++) {
        if (failure || child.exitCode != null || this.dead) break
        await delay(20)
      }
      if (!isReady())
        throw Error(
          '后台进程启动失败，请检查 remoteBridge.nodePath。' +
            (failure?.message || ''),
        )
    }
    if (this.dead) throw Error('连接已取消')
    const socket = (this.socket = net.createConnection(endpoint))
    socket.on('error', (e) => this.fail(e))
    socket.on('close', () => this.fail(Error('后台会话已断开')))
    const lines = readline.createInterface({ input: socket })
    lines.on('error', (e) => this.fail(e))
    lines.on('line', (line) => {
      if (this.dead) return
      let m
      try {
        m = JSON.parse(line)
      } catch {
        return this.fail(Error('后台消息格式异常'))
      }
      if (m.id != null) {
        const row = this.pending.get(m.id)
        if (!row) return
        this.pending.delete(m.id)
        clearTimeout(row.timer)
        if (m.error) row.reject(Error(m.error))
        else row.resolve(m.result)
      } else if (m.error) this.fail(Error(m.error))
      else if (this.buffer) this.buffer.push(m)
      else this.dispatch(m)
    })
  }
  dispatch(m) {
    this.t.run(() => {
      if (m.event) return this.event(m.event, m.p)
      const work = m.kind === 'tool' ? this.invoke : this.askQuestions
      const authorize = () =>
        this.rpc({ op: 'commit', call: m.call, before: this.s.before })
      const reply = (data) => {
        const [name, args] = m.args
        const file =
          ['remote_read', 'remote_write'].includes(name) &&
          typeof args?.path === 'string'
            ? path.posix.normalize(args.path)
            : null
        const digest = file && this.s.reads?.get(file)
        this.send({
          op: 'reply',
          call: m.call,
          read: digest && [file, digest],
          operations: this.s.operations,
          untracked: this.s.untracked,
          ...data,
        })
      }
      Promise.resolve()
        .then(() => work(...m.args, authorize))
        .then(
          (result) => reply({ result }),
          (e) => reply({ error: e.message }),
        )
    })
  }
  flush() {
    const messages = this.buffer
    this.buffer = null
    for (const msg of messages) this.dispatch(msg)
    this.send({ op: 'ready' })
  }
  fail(error) {
    if (this.dead) return
    this.dead = error
    for (const row of this.pending.values()) {
      clearTimeout(row.timer)
      row.reject(error)
    }
    this.pending.clear()
    if (!this.closing && this.threadId)
      this.t.run(() => this.event('exit', { message: error.message }))
  }
  send(m) {
    if (this.socket?.writable) this.socket.write(JSON.stringify(m) + '\n')
  }
  rpc(m) {
    if (this.dead) return Promise.reject(this.dead)
    return new Promise((resolve, reject) => {
      const id = ++this.n
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error('后台请求超时'))
      }, 95000)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ ...m, id })
    })
  }
  async start(resumeId, forkThrough, uri, promptContext) {
    const record = this.s.recover
    await this.connect(!!record)
    const r = await this.rpc(
      record
        ? {
            op: 'recover',
            threadId: record.threadId,
            workspace: record.workspace,
          }
        : {
            op: 'start',
            provider: this.providerId,
            exe: this.exe,
            node: this.node,
            resumeId,
            forkThrough,
            project: { scheme: uri.scheme, path: uri.path },
            promptContext,
          },
    )
    Object.assign(this, {
      providerId: r.provider || this.providerId,
      threadId: r.threadId,
      selection: r.selection,
      label: r.label,
      turns: r.turns || [],
    })
    if (record) {
      this.recovered = r
      this.t.sharing = !!r.metadata.sharing
      Object.assign(this.s, { operations: [] }, r.metadata, {
        reads: new Map(r.reads),
        scoped: true,
        turn: r.active,
        usage: r.usage,
      })
    } else this.flush()
    return this.threadId
  }
  request(method, params) {
    const m = { op: 'request', method, params }
    if (method === 'turn/start') {
      const {
        workspace,
        options,
        before,
        scanOptions,
        promptLabel,
        taskMode,
      } = this.s
      m.metadata = {
        workspace,
        options,
        before,
        scanOptions,
        promptLabel,
        taskMode,
        provider: this.providerId,
        sharing: this.t.sharing,
      }
      write(this.file, {
        ...describe(this.t),
        provider: this.providerId,
        threadId: this.threadId,
        dir: this.s.dir,
      })
    }
    return this.rpc(m)
  }
  setSessionFull(enabled) {
    // This grant lives only in the running relay, never in history or the queue file.
    if (this.threadId) this.send({ op: 'sessionFull', enabled })
  }
  detach() {
    this.closing = true
    this.socket?.end()
  }
  async shutdown() {
    if (this.closing) return
    this.closing = true
    try {
      await Promise.race([
        this.rpc({ method: '_relay/shutdown', op: 'close' }).catch(() => {}),
        delay(2000),
      ])
    } finally {
      this.socket?.end()
      this.fail(Error('会话已关闭'))
      if (this.threadId) fs.rmSync(this.file, { force: true })
    }
  }
  close() {
    if (this.closing) return
    this.closing = true
    this.send({ method: '_relay/shutdown', op: 'close' })
    this.socket?.end()
    this.fail(Error('会话已关闭'))
    if (this.threadId) fs.rmSync(this.file, { force: true })
  }
}

class Registry {
  constructor(ctx) {
    if (
      !ctx.storageUri ||
      !['win32', 'linux', 'darwin'].includes(process.platform)
    )
      return
    this.preserved = []
    this.root = path.join(ctx.storageUri.fsPath, 'tasks-v1')
    this.queueFile = path.join(this.root, 'queue.json')
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 })
  }
  enabled() {
    return Boolean(
      this.root &&
        v.workspace.getConfiguration('remoteBridge').get('background', false),
    )
  }
  client(t, s, exe, node, cwd, event, invoke, providerId) {
    const resolvedProvider = providerId || s?.providerId || t?.provider || 'codex'
    if (!s.recover && !this.enabled()) {
      return new Client(exe, node, cwd, event, invoke)
    }
    return new RemoteClient(this, t, s, exe, node, cwd, event, invoke, resolvedProvider)
  }
  saveQueue(queue) {
    if (!this.root || this.loading) return
    const rows = this.enabled()
      ? queue.map((t) => ({ ...describe(t), message: t.queued }))
      : []
    rows.push(...this.preserved)
    if (rows.length) write(this.queueFile, rows)
    else fs.rmSync(this.queueFile, { force: true })
  }
  detach(t) {
    const s = t.chat.session
    if (
      !s?.client?.detach ||
      !s.threadId ||
      (!t.inTurn && !s.turn && !s.goalActive)
    )
      return false
    s.client.detach()
    t.chat.finishApproval(t.chat.pendingApproval?.data.id)
    t.chat.clearQuestion()
    return true
  }
  async restore(manager) {
    if (!this.root) return
    this.loading = manager.restoring = true
    const available = [...project.folders(v), ...trees.list(manager.ctx)]
    const locate = (r) =>
      available.find((f) => uriKey(f.uri) === uriKey(r.workspace))
    const warn = (e) =>
      v.window.showWarningMessage(
        '后台恢复：' + e.message + '。可在历史中打开对话，未自动重发。',
      )
    try {
      for (const file of fs
        .readdirSync(this.root)
        .filter((f) => /^cbr-[a-zA-Z0-9]{6}\.json$/.test(f))) {
        const full = path.join(this.root, file)
        let t
        try {
          const r = JSON.parse(fs.readFileSync(full, 'utf8'))
          const folder = locate(r)
          if (
            !folder ||
            !sameDir(r.dir, path.join(os.tmpdir(), file.slice(0, -5)))
          )
            continue
          if (!isRelayAlive(r.dir)) {
            fs.rmSync(full, { force: true })
            warn(Error('后台进程已退出'))
            continue
          }
          t = manager.create(folder.base || folder.uri, { ...folder, ...r })
          await t.run(() => t.chat.reconnect(r))
          manager.active = t
        } catch (e) {
          if (t) manager.remove(t)
          warn(e)
        }
      }
      if (fs.existsSync(this.queueFile)) {
        for (const r of JSON.parse(fs.readFileSync(this.queueFile, 'utf8'))) {
          const folder = locate(r)
          if (r.message?.type !== 'ask') continue
          if (!folder) {
            this.preserved.push(r)
            continue
          }
          const t =
            (r.resumeId && manager.find(folder.uri, r.resumeId)) ||
            manager.tasks.get(r.id) ||
            manager.create(folder.base || folder.uri, { ...folder, ...r })
          if (r.resumeId && !t.chat.session)
            await t.run(() => t.chat.selectHistory(r.resumeId))
          if (r.resumeId && t.chat.currentHistoryId() !== r.resumeId) {
            warn(Error('排队的会话不可用'))
            continue
          }
          if (r.options && !t.chat.session) t.nextOptions = r.options
          manager.enqueue(t, r.message)
        }
      }
    } catch (e) {
      if (fs.existsSync(this.queueFile))
        fs.renameSync(
          this.queueFile,
          this.queueFile + '.backup-' + Date.now(),
        )
      warn(e)
    } finally {
      this.loading = manager.restoring = false
      this.saveQueue(manager.queue)
    }
  }
}

module.exports = { Registry, RemoteClient, endpointFor, isRelayAlive }
