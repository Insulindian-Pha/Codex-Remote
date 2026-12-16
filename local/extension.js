'use strict'
const v = require('vscode'),
  path = require('node:path'),
  os = require('node:os'),
  fs = require('node:fs')
const { randomUUID } = require('node:crypto'),
  Client = require('./client')
const drop = require('./drop')
const { track } = require('./trace')
const { Checkpoints, plan } = require('./checkpoints')
const { remote, host, snapshot } = require('./remote')
const { History, transcript } = require('./history')
class Chat {
  constructor(ctx) {
    this.mode = 'ask'
    this.generation = 0
    this.commandRules = new Set()
    this.checkpoints = new Checkpoints(ctx.workspaceState)
    this.state = ctx.workspaceState
    this.history = new History(ctx.workspaceState)
  }
  rows(workspace) {
    return this.checkpoints.conversations(workspace, this.history.list(workspace))
  }
  currentHistoryId() {
    const s = this.session
    return s?.redo && !s.points.length ? 'empty:' + s.redo.source : s?.threadId
  }
  showHome(all = false) {
    const workspace = v.workspace.workspaceFolders?.[0]?.uri.toString()
    const rows = this.rows(workspace)
    this.post(all ? 'historyList' : 'recents', {
      current: this.currentHistoryId(),
      total: rows.length,
      rows: rows
        .slice(0, all ? rows.length : 3)
        .map(({ id, title, time }) => ({ id, title, time })),
    })
  }
  async selectMode(mode) {
    if (this.busy || !['ask', 'auto', 'full'].includes(mode)) return
    const version = ++this.generation
    const info = await remote('info')
    if (mode === 'full' && this.mode !== 'full') {
      const result = await v.window.showWarningMessage(
        '允许当前对话完全访问远端？',
        {
          modal: true,
          detail:
            host(v.workspace.workspaceFolders[0].uri) +
            ' · ' +
            info.rootPath +
            '\n\n命令和写入将不再逐次确认。命令能以 SSH 用户权限访问网络、修改或删除项目以外的远端文件。仅对当前对话有效。',
        },
        '允许本次对话',
      )
      if (result !== '允许本次对话') return
    }
    if (
      (await remote('info')).workspace !== info.workspace ||
      this.generation !== version ||
      this.busy
    )
      return
    this.commandRules = new Set()
    this.mode = mode
    this.modeWorkspace = info.workspace
    this.post('mode', mode)
  }
  directRestore(workspace) {
    return this.state.get('directRestore.' + workspace, false) === true
  }
  async setDirectRestore(workspace, enabled) {
    await this.state.update('directRestore.' + workspace, enabled)
    this.post('directRestore', enabled)
  }
  finishApproval(id, allowed = false, similar = false, direct = false) {
    const pending = this.pendingApproval
    if (!pending || pending.data.id !== id) return
    this.pendingApproval = null
    this.post('approvalClosed', id)
    if (pending.data.name === 'checkpoint')
      return pending.resolve({ allowed, direct: allowed && direct })
    const remember = similar && pending.data.name === 'remote_run'
    pending.resolve(!allowed ? '拒绝' : remember ? '允许类似' : '允许一次')
  }
  async runTool(req) {
    const mode = this.modeWorkspace === req.workspace ? this.mode : 'ask'
    const id = randomUUID()
    const generation = this.generation
    const requestApproval = details => new Promise(resolve => {
      if (!this.view || this.pendingApproval || generation !== this.generation ||
          this.session?.cancelled || !this.busy) return resolve('拒绝')
      const data = { ...details, id }
      this.pendingApproval = { data, resolve }
      this.post('approvalRequest', data)
    })
    try {
      return await remote('call', { ...req, mode, requestApproval, commandRules: this.commandRules })
    } finally {
      this.finishApproval(id)
    }
  }
  async selectHistory(id) {
    const info = await remote('info')
    const rows = this.rows(info.workspace)
    if (!rows.length)
      return v.window.showInformationMessage(
        '此 SSH 项目还没有历史对话。旧版临时会话不会出现在这里。',
      )
    const choice = rows.find(row => row.id === id)
    if (!choice || this.busy || choice.id === this.currentHistoryId()) return
    const current = await remote('info')
    if (this.busy || current.workspace !== info.workspace) return
    this.close()
    const s = (this.session = {
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
      resumeId: choice.redo ? undefined : choice.id,
      redo: choice.redo,
      workspace: info.workspace,
      options: choice.options,
    })
    this.busy = true
    this.post('reset', '')
    this.post('loading', '正在恢复对话…')
    try {
      await this.init(s)
      if (this.session !== s) return
      const messages = transcript(s.client.turns)
      if (!messages.length && !s.redo)
        throw Error('该线程未返回历史消息，请检查本机 Codex 会话是否仍存在')
      await this.checkpoints.replay(this, s)
    } catch (e) {
      if (this.session === s) {
        this.close()
        this.post('error', '恢复失败：' + e.message)
      }
    } finally {
      if (this.session === s) {
        this.busy = false
        this.post('idle', '')
      }
    }
  }
  resolveWebviewView(view) {
    this.loaded = false
    this.view = view
    const w = view.webview
    w.options = { enableScripts: true, localResourceRoots: [] }
    w.onDidReceiveMessage(async (m) => {
      if (this.view !== view) return
      if (m.type === 'approvalDecision')
        return this.finishApproval(m.id, m.allow === true, m.similar === true, m.direct === true)
      if (this.switching && m.type !== 'ready') {
        if (m.type === 'stop' && this.pendingApproval?.data.name === 'checkpoint')
          this.finishApproval(this.pendingApproval.data.id)
        return
      }
      if (m.type === 'restore' || m.type === 'redo')
        return this.restore(m.id, m.type === 'redo')
      if (m.type === 'setDirectRestore' && !this.busy) {
        try {
          const { workspace } = await remote('info')
          await this.setDirectRestore(workspace, m.enabled === true)
        } catch (e) { this.post('error', e.message) }
        return
      }
      if (m.type === 'ready') {
        if (this.pendingApproval) this.post('approvalRequest', this.pendingApproval.data)
        this.post('directRestore', this.directRestore(v.workspace.workspaceFolders?.[0]?.uri.toString()))
        this.loaded = true
        this.showHost()
        this.showHome()
        this.post('mode', this.mode)
        this.flushFiles()
        this.flushAddPanel()
      }
      if (m.type === 'drop')
        this.dropFiles(m.text).catch((e) =>
          v.window.showWarningMessage(e.message),
        )
      if (m.type === 'mode')
        this.selectMode(m.mode).catch((e) =>
          v.window.showWarningMessage(e.message),
        )
      if (m.type === 'recent' && !this.busy && !m.id) return this.showHome(true)
      if (m.type === 'recent' && !this.busy)
        this.selectHistory(m.id).catch((e) => this.post('error', e.message))
      if (m.type === 'copy' && typeof m.text === 'string')
        v.env.clipboard.writeText(m.text)
      if (m.type === 'settings')
        v.commands.executeCommand(
          'workbench.action.openSettings',
          '@ext:local-dev.codex-remote-bridge',
        )
      if (m.type === 'model' && !this.busy) this.pickModel()
      if (m.type === 'selectModel' && !this.busy) {
        const s = this.session
        const item = s?.catalog?.find((x) => x.id === m.model)
        if (!item || !item.levels.includes(m.effort)) return
        s.options = {
          model: item.id, effort: m.effort,
          serviceTier: m.fast === true && item.fastTier ? item.fastTier : 'default',
        }
      }
      if (m.type === 'suggest' && !this.busy)
        drop.choices(v, m.query).then(
          (items) => this.post('suggestions', { id: m.id, items }),
          (e) => this.post('suggestions', { id: m.id, error: e.message }),
        )
      if (m.type === 'attach' && !this.busy)
        this.attach(m.kind, m.path).catch((e) =>
          v.window.showWarningMessage(e.message),
        )
      if (m.type === 'new') {
        this.close()
        this.post('reset', '')
      }
      if (m.type === 'pauseGoal' && !this.busy && this.session?.goalActive) {
        const s = this.session
        this.busy = true
        try {
          await s.client.request('thread/goal/set', {
            threadId: s.threadId, origin: 'user', status: 'paused',
          })
          if (this.session === s) {
            s.goalActive = false
            this.post('taskMode', m.next === 'plan' ? 'plan' : '')
          }
        } catch (e) {
          if (this.session === s) this.post('error', e.message)
        } finally {
          if (this.session === s) this.busy = false
        }
      }
      if (m.type === 'stop') {
        this.finishApproval(this.pendingApproval?.data.id)
        const s = this.session
        if (s?.turn) {
          s.cancelled = true
          if (s.job) remote('stop', s.job).catch(() => {})
          s.client
            .request('turn/interrupt', { threadId: s.threadId, turnId: s.turn })
            .catch(() => {
              if (this.session === s) this.close()
            })
        } else this.close()
      }
      if (
        m.type === 'ask' &&
        typeof m.text === 'string' &&
        (m.text.trim() || m.images?.length) &&
        !this.busy
      )
        this.ask(m.text, m.taskMode, m.images)
    })
    view.onDidDispose(() => {
      this.view = null
      this.close()
    })
    w.html = fs
      .readFileSync(path.join(__dirname, 'chat.html'), 'utf8')
      .replaceAll('NONCE', randomUUID())
      .replace(
        '/* MARKED_BUNDLE */',
        () =>
          fs.readFileSync(path.join(__dirname, 'marked.js'), 'utf8') + '\n;',
      )
  }
  async attach(kind = 'file', relative) {
    const u = v.workspace.workspaceFolders?.[0]?.uri
    if (!u || u.scheme !== 'vscode-remote' || !v.workspace.isTrusted)
      throw Error('请先打开可信的 SSH 项目')
    if (kind === 'editor') {
      const uri = v.window.activeTextEditor?.document.uri
      if (!uri) throw Error('请先打开项目中的文件')
      return this.addFiles([uri])
    }
    if (kind === 'path') {
      if (
        typeof relative !== 'string' ||
        !relative ||
        relative.startsWith('/') ||
        relative.split('/').includes('..')
      )
        throw Error('引用路径无效')
      return this.addFiles([v.Uri.joinPath(u, relative)])
    }
    const folder = kind === 'folder'
    const files = await v.window.showOpenDialog({
      defaultUri: u,
      canSelectMany: true,
      canSelectFiles: !folder,
      canSelectFolders: folder,
      openLabel: folder ? '引用文件夹' : '引用文件',
    })
    if (files?.length) await this.addFiles(files)
  }
  async dropFiles(text) {
    await this.addFiles(drop.parse(v, text))
  }
  async openAddPanel() {
    if (this.busy) return
    if (!this.view?.visible)
      await v.commands.executeCommand('remoteBridge.chat.focus')
    this.pendingAddPanel = true
    this.flushAddPanel()
  }
  flushAddPanel() {
    if (!this.pendingAddPanel || !this.loaded || !this.view) return
    this.pendingAddPanel = false
    if (!this.busy) this.post('openAddPanel', '')
  }
  flushFiles() {
    if (!this.loaded || !this.view) return
    for (const file of this.pendingFiles || []) this.post('file', file)
    this.pendingFiles?.clear()
  }
  async addFiles(uris) {
    const files = await drop.references(v, uris)
    this.pendingFiles ??= new Set()
    for (const file of files) this.pendingFiles.add(file)
    if (!this.view?.visible)
      await v.commands.executeCommand('remoteBridge.chat.focus')
    this.flushFiles()
  }
  async pickModel() {
    if (
      !v.workspace.isTrusted ||
      v.env.remoteName !== 'ssh-remote' ||
      v.workspace.workspaceFolders?.length !== 1
    )
      return this.post('error', '请先打开可信的 SSH 项目')
    this.busy = true
    this.post('loading', '正在读取模型…')
    let s = this.session
    try {
      if (!s) {
        s = this.session = {
          dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
        }
        await this.init(s)
      }
      if (this.session !== s) return
      if (!s.catalog) {
        const r = await s.client.request('model/list', { limit: 100 })
        if (this.session !== s) return
        s.catalog = r.data
          .filter((x) => !x.hidden)
          .map((x) => ({
            id: x.model,
            label: x.displayName || x.model,
            default: x.defaultReasoningEffort || null,
            levels: x.supportedReasoningEfforts.map((o) => o.reasoningEffort),
            recommended: x.isDefault,
            fastTier: x.serviceTiers?.find(t => ['priority', 'fast'].includes(t.id))?.id
              ?? (x.additionalSpeedTiers?.includes('fast') ? 'priority' : null),
            defaultTier: x.defaultServiceTier,
          }))
        for (const m of s.catalog) if (!m.levels.length) m.levels = [m.default]
      }
      if (!s.catalog.length) throw Error('Codex 未返回可选模型')
      this.post('catalog', {
        items: s.catalog,
        current: s.options || s.client.selection,
      })
    } catch (e) {
      if (this.session === s) {
        this.post('error', e.message)
        if (!s?.ready) this.close()
      }
    } finally {
      if (this.session === s) {
        this.busy = false
        this.post('idle', '')
      }
    }
  }
  showHost() {
    const u = v.workspace.workspaceFolders?.[0]?.uri
    this.post(
      'host',
      u?.authority.startsWith('ssh-remote+')
        ? host(u) + ' · ' + u.path
        : '等待 Remote SSH',
    )
  }
  post(type, text) {
    this.view?.webview.postMessage({ type, text })
  }
  close() {
    this.finishApproval(this.pendingApproval?.data.id)
    this.pendingAddPanel = false
    this.generation++
    this.commandRules = new Set()
    this.mode = 'ask'
    this.modeWorkspace = null
    this.post('mode', 'ask')
    this.showHome()
    if (this.diagnostic) {
      remote('stop', this.diagnostic).catch(() => {})
      this.diagnostic = null
    }
    const s = this.session
    this.session = null
    if (s) {
      if (s.job)
        remote('stop', s.job).then(
          () => {},
          () => {},
        )

      this.disposeSession(s)
    }
    this.busy = false
    this.post('fastMode', false)
    this.post('model', '默认模型')
    this.post('idle', '会话已结束')
  }
  async restore(id, redo) {
    const s = this.session
    if (this.busy || !s?.ready || this.switching) return
    if (s.goalActive) return this.post('error', '请先暂停自动目标')
    if (redo && !s.redo) return
    this.busy = this.switching = true
    this.post('loading', '正在核对检查点…')
    let next
    const guard = () => {
      if (this.session !== s || s.turn || s.client.dead) throw Error('会话已变化')
      if (v.workspace.textDocuments.some(doc => doc.isDirty && v.workspace.getWorkspaceFolder(doc.uri)))
        throw Error('请先保存工作区中未保存的文件')
    }
    try {
      guard()
      const { index, steps, end } = plan(s.points, id, redo && s.redo)
      const turns = await this.checkpoints.read(s)
      if (turns.length !== s.points.length || turns.some((t,i) => t.id !== s.points[i].id))
        throw Error('对话记录已变化，请重新打开历史对话')
      const partial = redo && end < s.redo.ids.length
      const original = redo ? await this.checkpoints.original(s) : turns
      const preview = await snapshot(s.workspace, 'preview', steps)
      const label = redo ? '恢复到第 ' + end + ' 轮结束时' : '回退到此消息之前'
      const detail = [
        '切换对话上下文并恢复 ' + preview.count + ' 个文件。聊天列表只显示最近使用的版本。',
        ...preview.files,
        preview.count > preview.files.length ? '…' : '',
        '本轮期间手动保存的修改也可能被撤回。仅恢复快照内的文件，进程和外部操作不变。'
      ].filter(Boolean).join('\n')
      guard()
      if (!this.directRestore(s.workspace)) {
        if (!this.view || this.pendingApproval) throw Error('无法显示检查点确认卡片')
        const u = v.workspace.workspaceFolders[0].uri
        const data = {
          id: randomUUID(), name: 'checkpoint', redo,
          question: '是否' + label + '？', detail, location: host(u) + ' · ' + u.path,
        }
        const decision = await new Promise(resolve => {
          this.pendingApproval = { data, resolve }
          this.post('approvalRequest', data)
        })
        if (!decision.allowed) return
        guard()
        if (decision.direct) await this.setDirectRestore(s.workspace, true)
      }
      this.post('loading', redo ? '正在恢复原分支…' : '正在回退…')
      guard()
      next = {
        dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
        workspace: s.workspace,
        options: redo ? s.redo.options : s.options,
        resumeId: redo ? s.redo.source : index ? s.threadId : undefined,
        forkThrough: partial ? original[end - 1].id : !redo && index ? turns[index - 1].id : undefined,
      }
      await this.init(next, s)
      guard()
      const expected = original.slice(0, redo ? end : index).map(t => t.id)
      if (next.client.turns.length !== expected.length ||
          next.client.turns.some((t,i) => t.id !== expected[i]) ||
          ((!redo || partial) && next.threadId === next.resumeId) || next.goalActive)
        throw Error('目标对话与检查点不一致，已取消恢复')
      if (partial) {
        const offset = end - index
        next.points = s.points.slice(0,index).concat(s.redo.steps.slice(0,offset)
          .map(([before,after],i) => ({id:original[index+i].id, before, after})))
        next.redo = { ...s.redo, index:end, steps:s.redo.steps.slice(offset) }
        next.original = original
      } else if (!redo) {
        next.points = s.points.slice(0,index)
        const forward = steps.slice().reverse().map(([a,b]) => [b,a])
        // Rewinding again on the same path keeps all later turns reachable.
        if (s.redo && s.points.length === s.redo.index) {
          next.original = await this.checkpoints.original(s)
          next.redo = { ...s.redo, index, steps:forward.concat(s.redo.steps) }
        } else {
          next.original = turns
          next.redo = {
            source:s.threadId, options:s.options, index, ids:turns.map(t=>t.id), steps:forward,
          }
        }
      }
      if (!redo || partial) await this.checkpoints.save(next)
      guard()
      if (next.client.dead) throw Error('目标会话已关闭')
      await snapshot(s.workspace, 'apply', steps)
      if (this.session !== s) return
      this.session = next
      next = null
      this.disposeSession(s)
      this.mode = 'ask'
      this.commandRules.clear()
      this.post('mode', 'ask')
      this.post('taskMode', '')
      const current = this.session
      this.post('model', current.options ? [current.options.model,current.options.effort].filter(Boolean).join(' · ') : current.client.label)
      this.post('fastMode', ['priority','fast'].includes(current.options?.serviceTier ?? current.client.selection.serviceTier))
      await this.checkpoints.replay(this, current, true)
      if (!current.client.turns.length || (!s.points.length && redo))
        await this.checkpoints.setEmpty(current)
      if (current.client.turns.length)
        await this.history.remember(current.workspace, current.threadId, transcript(current.client.turns)[0]?.text || '检查点', current.options)
      this.showHome()
    } catch (e) {
      this.post('error', '检查点：' + e.message)
    } finally {
      if (next) this.disposeSession(next)
      this.switching = this.busy = false
      this.post('idle', '')
    }
  }
  disposeSession(s) {
    s.client?.close()
    fs.rm(s.dir, { recursive:true, force:true, maxRetries:3 }, () => {})
  }
  async init(s, staging) {
    const info = await remote('info')
    const uri = v.workspace.workspaceFolders[0].uri
    if (
      this.session !== (staging || s) ||
      uri.scheme !== 'vscode-remote' ||
      info.rootPath !== uri.path ||
      (s.workspace && s.workspace !== info.workspace)
    )
      throw Error('远程工作区不匹配')
    s.workspace = info.workspace
    const cfg = v.workspace.getConfiguration('remoteBridge')
    const bin = cfg.inspect('codexPath')?.globalValue || 'codex'
    const node = cfg.inspect('nodePath')?.globalValue || 'node'
    const invoke = async (name, args, turn) => {
      if (
        this.session !== s ||
        !this.busy ||
        s.cancelled ||
        !s.turn ||
        turn !== s.turn ||
        !v.workspace.isTrusted
      )
        throw Error('会话无效')
      const id = randomUUID()
      s.job = id
      try {
        return await track(
          { name, args, id, workspace: info.workspace },
          (req) => this.runTool(req),
          (update) => {
            if (this.session === s && turn === s.turn)
              this.post('trace', update)
          },
        )
      } finally {
        s.job = null
      }
    }
    const cwd = path.join(s.dir, 'empty')
    fs.mkdirSync(cwd)
    const c = (s.client = new Client(
      bin,
      node,
      cwd,
      (method, p) => {
        if (this.session !== s) return
        if (method === 'exit') {
          this.post('error', p.message)
          this.close()
          return
        }
        if (method === 'thread/goal/updated' || method === 'thread/goal/cleared')
          this.syncGoal(s, p.goal)
        if (method === 'item/plan/delta') this.post('delta', p.delta)
        if (method === 'item/agentMessage/delta') this.post('delta', p.delta)
        if (method === 'item/completed' && ['agentMessage', 'plan'].includes(p.item?.type))
          this.post('end', p.item.text)
        if (method === 'bridge/error') this.post('error', p.message)
        if (method === 'error') this.post('error', p.error?.message)
        if (method === 'turn/started') {
          s.cancelled = false
          s.turn = p.turn.id
          if (!this.busy) {
            this.busy = true
            this.post('loading', 'Codex 正在继续执行目标…')
          }
        }
        if (method === 'turn/completed') {
          this.finishApproval(this.pendingApproval?.data.id)
          s.turn = null
          if (p.turn.error) this.post('error', p.turn.error.message)
          this.checkpoints.finish(this, s, p.turn.id).finally(() => {
            if (this.session !== s || s.turn) return
            this.busy = false
            this.post('idle', '等待输入')
          })
        }
      },
      invoke,
    ))
    c.askQuestions = async ({ turnId, questions }) => {
      const answers = Object.create(null)
      const current = () => this.session === s && s.turn === turnId && !s.cancelled
      for (const question of questions) {
        if (!current()) break
        const prompt = question.question
        const title = question.header
        let value
        if (question.options?.length) {
          const choices = question.options.map(({ label, description }) => ({ label, description }))
          if (question.isOther) choices.push({ label: '其他…', custom: true })
          const pick = await v.window.showQuickPick(choices, { title, placeHolder: prompt })
          if (!pick || !current()) break
          if (!pick.custom) value = pick.label
        }
        if (value === undefined)
          value = await v.window.showInputBox({ title, prompt, password: question.isSecret })
        if (!current() || value === undefined) break
        answers[question.id] = { answers: [value] }
      }
      return answers
    }
    s.threadId = await c.start(s.resumeId, s.forkThrough)
    this.checkpoints.load(s)
    if (s.resumeId) {
      const result = await c.request('thread/goal/get', { threadId: s.threadId })
      if (staging) s.goalActive = result.goal?.status === 'active'
      else this.syncGoal(s, result.goal)
    }
    s.ready = true
    if (this.session === s)
      this.post('fastMode', ['priority', 'fast'].includes(s.options?.serviceTier ?? c.selection.serviceTier))
    if (this.session === s)
      this.post(
        'model',
        s.options
          ? [s.options.model, s.options.effort].filter(Boolean).join(' · ')
          : c.label,
      )
  }
  async doctor() {
    this.busy = true
    this.post('user', '/doctor')
    const id = (this.diagnostic = randomUUID())
    const call = (req) =>
      track(
        req,
        (r) => this.runTool(r),
        (update) => {
          if (this.diagnostic === id) this.post('trace', update)
        },
      )
    try {
      const { workspace } = await remote('info')
      const list = await call({
        name: 'remote_list',
        args: { path: '.' },
        id,
        workspace,
      })
      if (this.diagnostic !== id) return
      this.post(
        'end',
        '工作区读取成功 · ' + list.length + ' 项。正在检查终端。',
      )
      const r = await call({
        name: 'remote_run',
        args: { command: 'hostname && whoami && pwd && conda env list' },
        id,
        workspace,
      })
      if (this.diagnostic === id)
        this.post('end', '终端退出码 ' + r.code + '\n' + r.output)
    } catch (e) {
      if (this.diagnostic === id) this.post('error', e.message)
    } finally {
      if (this.diagnostic === id) {
        this.busy = false
        this.diagnostic = null
        this.post('idle', '')
      }
    }
  }
  syncGoal(s, goal) {
    if (this.session !== s) return
    const active = goal?.status === 'active'
    if (active || s.goalActive) this.post('taskMode', active ? 'goal' : '')
    s.goalActive = active
  }
  async ask(text, taskMode, images = []) {
    if (!Array.isArray(images) || images.length > 6 ||
        images.some(url => typeof url !== 'string' || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) ||
        images.reduce((sum, url) => sum + url.length, 0) > 16 * 1024 ** 2 + 256)
      return this.post('error', '图片格式或大小不符合要求')
    if (!text.trim() && images.length) text = images.length > 1 ? '请分析这些图片' : '请分析这张图片'
    if (
      !v.workspace.isTrusted ||
      v.env.remoteName !== 'ssh-remote' ||
      v.workspace.workspaceFolders?.length !== 1
    ) {
      this.post('error', '请先使用 Remote SSH 打开一个受信任的单目录项目')
      return
    }
    if (!images.length && text.trim() === '/doctor') return this.doctor()
    this.busy = true
    this.post('user', text)
    let s = this.session
    try {
      if (!s) {
        s = this.session = {
          dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
        }
        await this.init(s)
      }
      if (s !== this.session) return
      const active = v.window.activeTextEditor?.document.uri
      const file =
        active && v.workspace.getWorkspaceFolder(active)
          ? v.workspace.asRelativePath(active)
          : null
      if (
        s.workspace !== (await remote('info')).workspace ||
        this.session !== s
      )
        throw Error('项目已变更')
      if (v.workspace.getConfiguration('remoteBridge').get('checkpoints', true)) {
        this.post('loading', '正在创建检查点…')
        try {
          s.before = await snapshot(s.workspace)
        } catch (e) {
          if (this.session === s) this.post('error', '本轮无检查点：' + e.message)
        }
        if (this.session !== s) return
        this.post('loading', '正在处理…')
      }
      if (taskMode === 'goal' && !s.goalActive) {
        const result = await s.client.request('thread/goal/set', {
          threadId: s.threadId, origin: 'user', status: 'active', objective: text.trim(),
        })
        if (this.session !== s) return
        this.syncGoal(s, result.goal)
      }
      const selection = s.options || s.client.selection
      await s.client.request('turn/start', {
        collaborationMode: {
          mode: taskMode === 'plan' ? 'plan' : 'default',
          settings: {
            model: selection.model,
            reasoning_effort: selection.effort ?? null,
            developer_instructions: null,
          },
        },
        threadId: s.threadId,
        ...s.options,
        input: [
          {
            type: 'text',
            text:
              (file
                ? 'Current remote editor: ' + JSON.stringify(file) + '\n'
                : '') + text,
            text_elements: [],
          },
          ...images.map(url => ({ type: 'image', url })),
        ],
      })
      await this.checkpoints.promoteEmpty(s)
        .catch(e => this.post('error', '分支索引保存失败：' + e.message))
      await this.history
        .remember(s.workspace, s.threadId, text, s.options)
        .catch((e) => this.post('error', '历史索引保存失败：' + e.message))
      this.showHome()
    } catch (e) {
      if (s !== this.session) return
      this.post(
        'error',
        e.message + ' · 请检查当前 SSH 工作区及本机 Codex 登录状态',
      )
      this.close()
    }
  }
}
exports.activate = (ctx) => {
  require('./remote').activate(ctx)
  const chat = new Chat(ctx)
  drop.install(v, ctx, chat)
  ctx.subscriptions.push(
    v.window.registerWebviewViewProvider('remoteBridge.chat', chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    v.workspace.onDidChangeWorkspaceFolders(() => {
      chat.pendingFiles?.clear()
      chat.close()
      chat.post('reset', '')
      chat.showHost()
      chat.post('directRestore', chat.directRestore(v.workspace.workspaceFolders?.[0]?.uri.toString()))
    }),
    { dispose: () => chat.close() },
  )
}
