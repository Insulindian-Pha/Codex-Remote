'use strict'
const v = require('vscode')
const path = require('node:path').posix
const { randomUUID } = require('node:crypto')
const project = require('./workspace')
const { host } = require('./remote')
const trees = require('./worktrees')
const background = require('./background')
const { getProvider, resolveProviderName } = require('./providers')

const changes = new Set([
  'restore', 'redo', 'forkAfter', 'branch', 'retry', 'editSend',
  'undoFiles', 'undoFile', 'restoreFiles', 'undoRestore',
])
const transient = new Set([
  'historyList', 'recents', 'projectPicker', 'host', 'mode', 'directRestore',
  'file', 'pasteSource', 'suggestions', 'openAddPanel', 'catalog', 'treeData',
  'treeHistory', 'treeComparison', 'treeBlocks', 'treeExcerpt', 'treeError',
  'question', 'approvalRequest', 'approvalClosed', 'usage', 'provider',
])
const running = (t) => t.lock || t.chat.busy || t.chat.switching || t.chat.session?.goalActive
const { Operations, overlaps } = require('./operations')

function uriKey(u) {
  if (!u) return ''
  if (typeof project.normalizeUriKey === 'function') {
    try {
      return project.normalizeUriKey(u)
    } catch {}
  }
  return typeof u === 'string' ? u : u.toString()
}

function displayPath(u) {
  if (!u) return ''
  if (u.scheme === 'file' && process.platform === 'win32' && u.fsPath) return u.fsPath
  return u.path || ''
}

function projectBasename(u) {
  if (!u?.path) return ''
  return path.basename(u.path.replace(/\/+$/, '')) || u.path
}

function status(t) {
  if (t.chat.pendingApproval) return '等待审批'
  if (t.chat.question?.resolve) return '等待回答'
  if (t.writer) return '等待写入'
  if (t.offline) return '等待 SSH'
  if (t.queued) return '排队中'
  if (running(t)) return t.stopping ? '正在停止' : '运行中'
  if (t.failure) return '有错误'
  if (t.stopping) return '已停止'
  return t.started ? '已完成' : t.chat.session?.ready ? '已打开' : '新对话'
}

class Sessions {
  constructor(ctx, Chat, page) {
    Object.assign(this, { ctx, Chat, page })
    this.tasks = new Map()
    this.queue = []
    this.operations = new Operations(this)
    this.background = new background.Registry(ctx)
    this.active = this.create(project(v))
  }
  create(base, options = {}) {
    const defaultProv = resolveProviderName(v.workspace.getConfiguration('remoteBridge'))
    const provider = options.provider || defaultProv
    const t = {
      base,
      uri: options.uri || base,
      tree: options.tree,
      readonly: !!options.readonly,
      provider,
      id: options.id || randomUUID(),
      title: options.title || '新对话',
      events: [],
      manager: this,
    }
    t.run = (fn) => project.run(t, fn)
    t.emit = (type, text) => this.emit(t, type, text)
    t.refresh = () => this.refresh()
    t.chat = t.run(() => new this.Chat(this.ctx))
    t.chat.providerId = provider
    t.chat.task = t
    t.chat.view = {
      get visible() {
        return t.manager.active === t && t.manager.view?.visible
      },
    }
    this.tasks.set(t.id, t)
    return t
  }
  async restore() {
    const blank = this.active
    await this.background.restore(this)
    if (blank !== this.active && !blank.chat.session && !blank.started && !this.ready)
      this.remove(blank)
    if (this.ready) this.render()
    this.refresh()
  }
  resolveWebviewView(view) {
    this.view = view
    this.ready = false
    const w = view.webview
    w.options = { enableScripts: true, localResourceRoots: [] }
    w.onDidReceiveMessage((m) => {
      if (this.view !== view) return
      return this.receive(m).catch((e) => v.window.showWarningMessage(e.message))
    })
    view.onDidDispose(() => {
      if (view === this.view) {
        this.view = null
        this.ready = false
      }
    })
    view.onDidChangeVisibility?.(() => {
      if (view.visible && view === this.view) this.render()
    })
    w.html = this.page()
  }
  post(type, text) {
    if (this.ready) this.view?.webview.postMessage({ type, text })
  }
  render() {
    const t = this.active
    if (!t || !this.ready) return
    t.unread = false
    this.post('conversation', {
      id: t.id,
      events: t.events,
      started: t.started,
      locked: Boolean(t.started || t.chat.session?.resumeId || t.chat.session?.points?.length),
      provider: t.provider || t.chat.providerId || 'codex',
      busy: !!(t.queued || t.chat.busy),
      readonly: t.readonly,
      model: t.chat.session?.options || t.chat.session?.client?.selection,
    })
    t.run(() => t.chat.receive({ type: 'ready' }))
    if (t.queued) this.post('loading', '已排队，等待并行名额或项目空闲…')
    this.publish()
  }
  select(t) {
    if (!t || t.removed) return
    this.active = t
    this.render()
  }
  publish() {
    if (this.closed) return
    const rows = Array.from(this.tasks.values(), (t) => ({
      id: t.id,
      title: t.title,
      active: t === this.active,
      state: status(t),
      unread: !!t.unread,
      running: !!running(t),
      queued: !!t.queued,
      started: t.started,
      provider: t.provider || t.chat.providerId || 'codex',
      tree: !!t.tree,
      readonly: t.readonly,
      project: projectBasename(t.uri),
      location: t.uri && host(t.uri) + ' · ' + displayPath(t.uri),
      thread: t.chat.currentHistoryId(),
      workspace: t.uri?.toString(),
    }))
    this.post('tasks', rows)
    if (this.view) {
      const count = rows.filter((r) => r.unread).length
      this.view.badge = count ? { value: count, tooltip: '未读对话' } : undefined
    }
  }
  refresh() {
    if (this.scheduled || this.closed) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.closed) return
      this.drain()
      this.publish()
    })
  }
  notify(t, reason) {
    if (this.closed || t.removed || (t === this.active && this.view?.visible)) return
    t.unread = true
    const label = projectBasename(t.uri) + ' · ' + t.title.slice(0, 46)
    v.window
      .showInformationMessage?.(reason + ' · ' + label, '查看对话')
      .then(async (choice) => {
        if (choice !== '查看对话' || t.removed || this.closed) return
        await v.commands.executeCommand('remoteBridge.chat.focus')
        this.select(t)
      })
  }
  emit(t, type, text) {
    if (this.closed || t.removed) return
    if (type === 'reset' || type === 'replay') t.events = []
    if (['user', 'taggedUser'].includes(type) && t !== this.active)
      this.post('sentDraft', t.id)
    if (type === 'error') t.failure = true
    if (type === 'historyList' || type === 'recents') {
      for (const row of text.rows) {
        const open = this.find(t.uri, row.id)
        if (open) row.state = status(open)
      }
    }
    if (!transient.has(type)) {
      const last = t.events.at(-1)
      if (type === 'delta' && last?.type === 'delta') last.text += text
      else if (type === 'trace' && last?.type === 'trace' && last.text.id === text.id)
        last.text = { ...last.text, ...text }
      else {
        if (
          ['versions', 'changes', 'model', 'fastMode', 'scanStats', 'restoreNotice', 'taskMode'].includes(
            type,
          )
        )
          t.events = t.events.filter((e) => e.type !== type)
        const event = { type, text, time: Date.now() }
        if (['user', 'taggedUser'].includes(type) && t.images?.length)
          Object.assign(event, {
            type: 'resubmitted',
            text: { ...(typeof text === 'string' ? { text } : text), images: t.images },
          })
        t.events.push(event)
      }
    }
    if (t === this.active) this.post(type, text)
    if (type === 'idle' && t.stopping && t.chat.session?.goalActive && !t.chat.busy)
      t.run(() => t.chat.receive({ type: 'pauseGoal' })).finally(() => this.refresh())
    if (type === 'approvalRequest' || (type === 'question' && t.chat.question?.resolve))
      this.notify(t, type === 'question' ? '需要回答' : '需要审批')
    if (type === 'idle' && t.inTurn && !t.chat.busy) {
      t.inTurn = false
      t.images = null
      this.notify(t, status(t))
      if (this.active !== t) this.active.run(() => this.active.chat.showHome())
    }
    if (!['delta', 'trace', 'usage'].includes(type)) this.refresh()
  }
  find(uri, id) {
    const key = uriKey(uri)
    return [...this.tasks.values()].find(
      (t) => uriKey(t.uri) === key && (t.chat.currentHistoryId() === id || t.opening === id),
    )
  }
  blockers(t) {
    return [...this.tasks.values()].filter(
      (other) => other !== t && !other.readonly && running(other) && overlaps(t.uri, other.uri),
    )
  }
  conflict(t) {
    return (
      overlaps(t.uri, this.treeLock) ||
      this.operations.occupied(t.uri) ||
      this.blockers(t).length > 0
    )
  }
  async exclusive(t, fn) {
    if (!t || t.readonly || running(t) || t.queued || this.conflict(t))
      return v.window.showWarningMessage('请在可写对话中操作，并等待同一目录的任务结束。')
    t.lock = true
    this.refresh()
    try {
      return await t.run(() => fn(t.chat))
    } finally {
      t.lock = false
      this.refresh()
    }
  }
  enqueue(t, m) {
    if (t.chat.busy || t.lock || t.chat.switching || t.queued || !t.run(() => project(v)))
      return
    if (typeof m.text !== 'string' || (!m.text.trim() && !m.images?.length)) return
    if (!t.started && !t.chat.session?.resumeId)
      t.title = m.text.trim().split('\n')[0].slice(0, 80) || '图片分析'
    t.queued = m
    this.queue.push(t)
    this.drain()
    if (t.queued) {
      t.emit('loading', '已排队，等待并行名额或项目空闲…')
      this.background.saveQueue(this.queue)
    }
  }
  drain() {
    this.operations.drain()
    if (this.closed || this.restoring || !this.queue.length) return
    const n = v.workspace.getConfiguration('remoteBridge').get('maxParallel', 3)
    let slots =
      (Number.isInteger(n) ? Math.min(12, Math.max(1, n)) : 3) -
      [...this.tasks.values()].filter(running).length
    for (const t of [...this.queue]) {
      if (slots <= 0 && !t.chat.session?.goalActive) continue
      const blockers = this.blockers(t)
      if (
        !t.readonly &&
        (overlaps(t.uri, this.treeLock) ||
          blockers.some(
            (other) => other.lock || uriKey(other.uri) !== uriKey(t.uri),
          ))
      )
        continue
      if (t.opening || t.removed || !t.run(() => project(v))) continue
      t.sharing = !t.readonly && blockers.length > 0
      if (t.sharing) for (const other of blockers) other.sharing = true
      const m = t.queued
      this.dequeue(t)
      slots--
      t.started = Date.now()
      t.inTurn = true
      t.failure = t.stopping = false
      t.images = m.images
      t.run(() => t.chat.receive(m))
        .catch((e) => t.emit('error', e.message))
        .finally(() => {
          if (!t.chat.busy && t.inTurn) t.emit('idle', '')
          this.refresh()
        })
    }
  }
  dequeue(t) {
    this.queue = this.queue.filter((row) => row !== t)
    t.queued = null
    this.background.saveQueue(this.queue)
  }
  async stop(t) {
    if (!t || t.removed || (!t.queued && !running(t))) return
    if ((t.lock || t.chat.switching) && !t.chat.pendingApproval)
      return v.window.showWarningMessage('文件操作正在执行，请等待完成。')
    t.stopping = true
    if (t.queued) {
      this.dequeue(t)
      t.emit('idle', '')
    } else if (t.chat.busy) {
      await t.run(() => t.chat.receive({ type: 'stop' }))
    } else if (t.chat.session?.goalActive)
      await t.run(() => t.chat.receive({ type: 'pauseGoal' }))
    this.refresh()
  }
  remove(t) {
    if (!t || t.removed) return
    if (t.queued) this.dequeue(t)
    t.removed = true
    this.operations.drain()
    this.tasks.delete(t.id)
    t.run(() => t.chat.close())
    this.post('forgot', t.id)
  }
  async switchProject() {
    const options = project.folders(v).map(({ uri, name }) => ({
      label: name,
      description: host(uri) + ' · ' + displayPath(uri),
      uri,
    }))
    for (const tree of trees.list(this.ctx)) options.push(tree)
    const chosen = await v.window.showQuickPick(options, {
      placeHolder: '切换项目，当前任务继续运行',
      matchOnDescription: true,
    })
    if (!chosen) return
    const prev = [...this.tasks.values()]
      .reverse()
      .find((t) => uriKey(t.uri) === uriKey(chosen.uri))
    this.select(prev || this.create(chosen.base || chosen.uri, chosen))
  }
  async receive(m) {
    const t = this.active
    if (m.type === 'ready') {
      this.ready = true
      return this.render()
    }
    if (!t || m.sessionId !== t.id) return
    if (m.type === 'selectTask') return this.select(this.tasks.get(m.id))
    if (m.type === 'stopTask' || m.type === 'stop')
      return this.stop(m.type === 'stop' ? t : this.tasks.get(m.id))
    if (m.type === 'closeTask') {
      const row = this.tasks.get(m.id)
      if (!row || running(row) || row.queued) return
      this.remove(row)
      return this.select(
        row === t
          ? [...this.tasks.values()].at(-1) ||
              this.create(t.base, { tree: t.tree, uri: t.uri })
          : t,
      )
    }
    if (m.type === 'switchProject') return this.switchProject()
    if (m.type === 'setProvider') {
      if (
        t.started ||
        t.chat.busy ||
        t.chat.switching ||
        t.queued ||
        t.chat.session?.resumeId ||
        t.chat.session?.points?.length
      )
        return
      const next = getProvider(m.provider)
      if (t.chat.session) t.run(() => t.chat.close())
      t.provider = next.id
      t.chat.providerId = next.id
      t.nextOptions = undefined
      t.run(() => {
        t.chat.publishProvider?.()
        t.chat.post('model', '默认模型')
        t.chat.post('fastMode', false)
      })
      this.refresh()
      return
    }
    if (m.type === 'new')
      return this.select(
        this.create(t.base, {
          uri: t.uri,
          tree: t.tree,
          readonly: m.readonly,
          provider: m.provider || t.provider,
        }),
      )
    if (m.type === 'worktree') return trees.action(this, t)
    if (m.type === 'recent' && m.id) {
      const prev = this.find(t.uri, m.id)
      if (prev) return this.select(prev)
      const row = t.chat.rows(t.uri?.toString()).find((r) => r.id === m.id)
      if (!row) return
      const next = this.create(t.base, {
        uri: t.uri,
        tree: t.tree,
        title: row.title,
        provider: row.provider || 'codex',
      })
      next.opening = row.id
      this.select(next)
      try {
        return await next.run(() => next.chat.selectHistory(row.id))
      } finally {
        next.opening = null
        this.refresh()
      }
    }
    if (m.type === 'ask') {
      if (!t.uri) return t.emit('error', '请先打开受信任的本机、WSL 或 SSH 项目文件夹')
      return this.enqueue(t, m)
    }
    if (t.queued && !['recent', 'copy', 'settings', 'mode'].includes(m.type)) return
    if (
      changes.has(m.type) ||
      (m.type === 'versionAction' && ['apply', 'fork', 'save'].includes(m.action))
    )
      return this.exclusive(t, (c) => c.receive(m))
    try {
      return await t.run(() => t.chat.receive(m))
    } finally {
      if (m.type === 'pauseGoal') this.refresh()
    }
  }
  addFiles(uris) {
    const t = this.active
    return t.run(() => t.chat.addFiles(uris))
  }
  openAddPanel() {
    const t = this.active
    return t.run(() => t.chat.openAddPanel())
  }
  foldersChanged() {
    for (const t of this.tasks.values()) if (!t.run(() => project(v))) this.remove(t)
    if (!project(v)) project.select(v, undefined)
    this.select(
      this.active.removed
        ? [...this.tasks.values()][0] || this.create(project(v))
        : this.active,
    )
  }
  dispose() {
    if (this.closed) return
    this.closed = true
    this.operations.drain()
    for (const t of this.tasks.values()) {
      if (!this.background.detach(t)) t.run(() => t.chat.close())
    }
  }
}

module.exports = Sessions
