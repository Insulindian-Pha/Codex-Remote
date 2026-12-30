'use strict'
const projectUri = require('./workspace')
const v = require('vscode'),
  path = require('node:path'),
  os = require('node:os'),
  fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const pkg = require('./package.json')
const { getProvider, listProviders, resolveProviderName } = require('./providers')
const drop = require('./drop')
const {manage, acknowledge} = require('./maintenance')
const { track } = require('./trace')
const conflicts = require('./conflicts')
const tree = require('./tree')
const {route, showChanges, publishReview, diff, inputFor} = require('./versions')
const { Checkpoints, plan } = require('./checkpoints')
const remoteMod = require('./remote')
const { remote, host, snapshot, waitForRoot } = remoteMod
const { History, transcript, generatedImage } = require('./history')
const { isOrchestrationTool } = require('./orchestrator')
const {
  getCachedModels,
  setCachedModels,
} = require('./model-config')

function uriKey(u) {
  if (!u) return ''
  if (typeof projectUri.normalizeUriKey === 'function') {
    try {
      return projectUri.normalizeUriKey(u)
    } catch {}
  }
  return typeof u === 'string' ? u : u.toString()
}

function displayPath(u) {
  if (!u) return ''
  if (u.scheme === 'file' && process.platform === 'win32' && u.fsPath) return u.fsPath
  return u.path || ''
}

function getDoctorCommand(uri) {
  if (typeof remoteMod.doctorCommand === 'function') {
    try {
      const cmd = remoteMod.doctorCommand(uri)
      if (typeof cmd === 'string' && cmd.trim()) return cmd
    } catch {}
  }
  if (uri?.scheme === 'file' && process.platform === 'win32') {
    return '$env:COMPUTERNAME; whoami; (Get-Location).Path; if (Get-Command conda -ErrorAction SilentlyContinue) { conda env list }'
  }
  return 'hostname && whoami && pwd && { if command -v conda >/dev/null; then conda env list; fi; }'
}

function getPromptContext(uri) {
  if (typeof remoteMod.toolPromptContext === 'function') {
    try {
      return remoteMod.toolPromptContext(uri)
    } catch {}
  }
  return undefined
}

class Chat {
  constructor(ctx) {
    this.mode = 'ask'
    this.generation = 0
    this.providerId = null
    this.commandRules = new Set()
    this.preferences = ctx.workspaceState
    this.state = ctx.globalState
    this.checkpoints = new Checkpoints(this.state)
    this.history = new History(this.state)
    this.restoreMode()
  }
  activeProvider(overrideId) {
    const cfg = v.workspace.getConfiguration('remoteBridge')
    const id =
      overrideId ||
      this.session?.providerId ||
      this.task?.provider ||
      this.providerId ||
      resolveProviderName(cfg)
    return getProvider(id)
  }
  isProviderLocked() {
    return Boolean(
      this.task?.started ||
        this.session?.resumeId ||
        this.session?.points?.length ||
        this.busy ||
        this.switching,
    )
  }
  publishProvider() {
    const provider = this.activeProvider()
    this.post('provider', {
      id: provider.id,
      label: provider.label,
      capabilities: provider.capabilities,
      locked: this.isProviderLocked(),
      available: listProviders().map(({ id, label }) => ({ id, label })),
    })
  }
  rows(workspace) {
    const groups = this.checkpoints.conversations(workspace, this.history.list(workspace))
    return this.history.organize(workspace,groups)
  }
  async manageHistory() {
    if (this.busy || this.switching) return
    try {
      const {workspace} = await remote('info')
      const current = () => !this.busy && !this.switching &&
        workspace === projectUri(v)?.toString()
      await this.history.manage(v.window,this.rows(workspace),current)
      if (current()) this.showHome()
    } catch (e) {
      v.window.showWarningMessage('管理历史对话失败：' + e.message)
    }
  }
  currentHistoryId() {
    const s = this.session
    return s?.redo && !s.points.length ? 'empty:' + s.redo.source : s?.threadId
  }
  showHome(all = false) {
    const workspace = projectUri(v)?.toString()
    const rows = this.rows(workspace).filter(row=>!row.archived)
    this.post(all ? 'historyList' : 'recents', {
      current: this.currentHistoryId(),
      total: rows.length,
      rows: rows
        .slice(0, all ? rows.length : 3)
        .map(({ id, title, time, pinned, provider }) => ({
          id,
          title,
          time,
          pinned,
          provider: provider || 'codex',
        })),
    })
  }
  restoreMode() {
    const workspace = projectUri(v)?.toString()
    const saved = workspace && this.preferences.get('approvalMode.v1.' + workspace)
    this.mode = saved === 'auto' || saved === 'full' ? saved : 'ask'
    this.modeWorkspace = workspace
    this.sessionFull = false
    this.commandRules = new Set()
  }
  async selectMode(mode) {
    if (this.switching || this.task?.readonly || !['ask', 'auto', 'full'].includes(mode)) return
    const version = ++this.generation
    const info = await remote('info')
    let persist = true
    if (mode === 'full') {
      const result = await v.window.showWarningMessage(
        '允许完全访问此项目？',
        {
          modal: true,
          detail:
            host(projectUri(v)) +
            ' · ' +
            info.rootPath +
            '\n\n命令和写入将不再逐次确认。命令能以项目所在机器的当前用户权限访问网络、修改或删除项目以外的文件。“允许本次对话”只对当前对话生效，包括切换到后台后。“始终允许此项目”也适用于此工作区同一项目的后台、排队和未来对话。所选范围内正在等待审批的命令和写入会立即放行。',
        },
        '允许本次对话',
        '始终允许此项目',
      )
      persist = result === '始终允许此项目'
      if (!persist && result !== '允许本次对话') return
    }
    if (
      (await remote('info')).workspace !== info.workspace ||
      this.generation !== version ||
      (this.task && this.task.manager.active!==this.task) ||
      this.switching
    ) return
    if (!persist) return this.applyMode(mode,true)
    try {
      await this.preferences.update('approvalMode.v1.' + info.workspace, mode)
    } catch (error) {
      throw Error('审批设置未能保存，请重新选择。' + error.message)
    }
    if (!this.task) return this.applyMode(mode)
    for (const task of this.task.manager.tasks.values()) {
      if (uriKey(task.uri) !== uriKey(info.workspace) || task.readonly) continue
      task.chat.applyMode(mode)
    }
  }
  applyMode(mode,sessionFull=false) {
    this.commandRules = new Set()
    this.mode = mode
    this.sessionFull = sessionFull
    this.session?.client?.setSessionFull?.(sessionFull)
    this.post('mode',mode)
    const pending = this.pendingApproval?.data
    if (mode==='full' && ['remote_run','remote_write'].includes(pending?.name) &&
        this.busy && !this.session?.cancelled && !this.task?.stopping)
      this.finishApproval(pending.id,true)
  }
  directRestore(workspace) {
    return this.preferences.get('directRestore.' + workspace, false) === true
  }
  async setDirectRestore(workspace, enabled) {
    await this.preferences.update('directRestore.' + workspace, enabled)
    this.post('directRestore', enabled)
  }
  finishApproval(id, allowed = false, similar = false, direct = false, selected, resolutions) {
    const pending = this.pendingApproval
    if (!pending || pending.data.id !== id) return
    this.pendingApproval = null
    this.post('approvalClosed', id)
    if (pending.data.name === 'checkpoint')
      return pending.resolve({ allowed, selected, resolutions, direct: allowed && direct })
    const remember = similar && pending.data.name === 'remote_run'
    pending.resolve(!allowed ? '拒绝' : remember ? '允许类似' : '允许一次')
  }
  async runTool(req) {
    if (this.task?.readonly && ['remote_write','remote_run'].includes(req.name))
      throw Error('此对话为只读分析，请使用读取、搜索或列目录工具')
    const session = this.session
    const currentMode = () => {
      if (this.modeWorkspace !== req.workspace) return 'ask'
      if (this.mode==='full') return 'full'
      return this.mode
    }
    const id = randomUUID()
    const generation = this.generation
    const requestApproval = details => new Promise(resolve => {
      if (!this.view || this.pendingApproval || generation !== this.generation ||
          this.session?.cancelled || !this.busy) return resolve('拒绝')
      if (currentMode()==='full') return resolve('允许一次')
      const data = { ...details, id }
      this.pendingApproval = { data, resolve }
      this.post('approvalRequest', data)
    })
    try {
      return await remote('call', { ...req, currentMode, requestApproval,
        commandRules: this.commandRules, session })
    } finally {
      this.finishApproval(id)
    }
  }
  async selectHistory(id) {
    const info = await remote('info')
    const rows = this.rows(info.workspace)
    if (!rows.length)
      return v.window.showInformationMessage(
        '此项目还没有历史对话。旧版临时会话不会出现在这里。',
      )
    const choice = rows.find(row => row.id === id)
    if (!choice || this.busy || choice.id === this.currentHistoryId()) return
    const current = await remote('info')
    if (this.busy || current.workspace !== info.workspace) return
    this.close()
    const choiceProvider = choice.provider || 'codex'
    this.providerId = choiceProvider
    if (this.task) this.task.provider = choiceProvider
    const s = (this.session = {
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
      resumeId: choice.redo ? undefined : choice.id,
      redo: choice.redo,
      extras: choice.extras,
      workspace: info.workspace,
      options: choice.options,
      providerId: choiceProvider,
    })
    this.busy = true
    this.publishProvider()
    this.post('reset', '')
    this.post('loading', '正在恢复对话…')
    try {
      await this.init(s)
      if (this.session !== s) return
      const messages = transcript(s.client.turns)
      if (!messages.length && !s.redo)
        throw Error('该线程未返回历史消息，请检查本机 ' + (s.provider?.label || 'AI') + ' 会话是否仍存在')
      await this.checkpoints.replay(this, s)
      this.checkpoints.publish(this,s)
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
  async receive(m) {
    if (m.type === 'answerQuestion') return this.answerQuestion(m)
    if (m.type === 'pasteSource') {
      let source
      try { source = require('./paste')(v,m.text) } catch {}
      return this.post('pasteSource',{id:m.id,source})
    }
    if (m.type === 'openMerge' || m.type === 'sealMerge') return conflicts.manual(this,m)
    if (m.type === 'undoRestore') return this.undoRestore(m.id)
    if (m.type === 'diff') return diff(this,m).catch(e=>this.post('error', e.message))
    if (m.type === 'approvalDecision')
      return conflicts.decide(this,m)
    if (this.switching && m.type !== 'ready') {
      if (m.type === 'stop' && this.pendingApproval?.data.name === 'checkpoint')
        this.finishApproval(this.pendingApproval.data.id)
      return
    }
    if (m.type === 'versionAction') return tree.handle(this,m)
    if (m.type === 'keepFile' && !this.busy) {
      const review = this.review
      if (review && review.s === this.session && review.id === m.id)
        publishReview(this,review.s,m.id,review.rows.filter(row=>row.path !== m.path))
      return
    }
    if (['restore','redo','forkAfter','branch','retry','editSend','undoFiles','undoFile','restoreFiles'].includes(m.type))
      return this.restore(m.id, m.type === 'redo', m)
    if (m.type === 'reviewTurn' && !this.busy && this.session?.ready)
      return showChanges(this,this.session,m.id).catch(e=>this.post('error',e.message))
    if (m.type === 'setDirectRestore' && !this.busy) {
      try {
        const { workspace } = await remote('info')
        await this.setDirectRestore(workspace, m.enabled === true)
      } catch (e) { this.post('error', e.message) }
      return
    }
    if (m.type === 'ready') {
      if (this.session?.goalActive) this.post('taskMode','goal')
      if (this.question) this.post('question',this.question.data)
      this.post('usage', this.session?.usage)
      if (this.pendingApproval) this.post('approvalRequest', this.pendingApproval.data)
      this.post('directRestore', this.directRestore(projectUri(v)?.toString()))
      this.loaded = true
      this.publishProvider()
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
      return this.selectMode(m.mode).catch((e) =>
        v.window.showWarningMessage(e.message),
      )
    if (m.type === 'manageHistory') return this.manageHistory()
    if (m.type === 'recent' && !m.id) return this.showHome(true)
    if (m.type === 'copy' && typeof m.text === 'string')
      v.env.clipboard.writeText(m.text)
    if (m.type === 'settings')
      v.commands.executeCommand(
        'workbench.action.openSettings',
        '@ext:' + pkg.publisher + '.' + pkg.name,
      )
    if (m.type === 'setProvider' && !this.isProviderLocked()) {
      const next = getProvider(m.provider)
      if (this.session) this.close()
      this.providerId = next.id
      if (this.task) this.task.provider = next.id
      this.publishProvider()
      this.post('model', '默认模型')
      this.post('fastMode', false)
      return
    }
    if (m.type === 'model' && !this.busy) this.pickModel()
    if (m.type === 'selectModel' && !this.busy) {
      const s = this.session
      const provider = s?.provider || this.activeProvider()
      const catalog = s?.catalog || getCachedModels(this.state, provider.id)
      const item = catalog?.find((x) => x.id === m.model)
      if (!item || !item.levels.includes(m.effort)) return
      const selected = {
        model: item.id,
        effort: m.effort,
        ...(provider.capabilities.supportsFastTier
          ? { serviceTier: m.fast === true && item.fastTier ? item.fastTier : 'default' }
          : {}),
      }
      if (s) s.options = selected
      else if (this.task) this.task.nextOptions = selected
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
    if (m.type === 'pauseGoal' && !this.busy && this.session?.goalActive) {
      const s = this.session
      const provider = s.provider || this.activeProvider()
      if (!provider.capabilities.supportsGoals) return
      this.busy = true
      try {
        await provider.setGoal(s.client, { threadId: s.threadId, status: 'paused' })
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
      this.clearQuestion()
      this.finishApproval(this.pendingApproval?.data.id)
      const s = this.session
      if (s) s.queuedFollowup = null
      if (s?.turn) {
        s.cancelled = true
        if (s.job) remote('stop', s.job).catch(() => {})
        const provider = s.provider || this.activeProvider()
        provider
          .interruptTurn(s.client, { threadId: s.threadId, turnId: s.turn })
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
      return this.ask(m.text, m.taskMode, m.images, false, m.snippets)
  }
  async attach(kind = 'file', relative) {
    const u = projectUri(v)
    if (!projectUri(v))
      throw Error('请先打开可信的本机或 SSH 项目')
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
    if (!projectUri(v))
      return this.post('error', '请先打开可信的本机或 SSH 项目')
    const activeProv = this.session?.provider || this.activeProvider()
    const cached = this.session?.catalog || getCachedModels(this.state, activeProv.id)
    if (Array.isArray(cached) && cached.length) {
      const cfg = v.workspace.getConfiguration('remoteBridge')
      const fallbackCurrent = {
        model: String(cfg.get(activeProv.id + 'Model', '') || '').trim() || undefined,
        effort: String(cfg.get(activeProv.id + 'Effort', '') || '').trim() || undefined,
      }
      this.post('catalog', {
        items: cached,
        current:
          this.session?.options ||
          this.session?.client?.selection ||
          this.task?.nextOptions ||
          fallbackCurrent,
      })
      return
    }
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
        const provider = s.provider || this.activeProvider()
        const items = await provider.listModels(s.client)
        if (this.session !== s) return
        s.catalog = items
        setCachedModels(this.state, provider.id, items)
      }
      if (!s.catalog.length) throw Error((s.provider?.label || 'AI') + ' 未返回可选模型')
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
  clearQuestion(value) {
    const pending = this.question
    this.question = null
    if (pending) {
      this.post('question', null)
      pending.resolve?.(value)
    }
  }
  offerChoices(s, text) {
    if (this.question?.resolve || !s.turn || s.cancelled) return
    const lines = text.trim().split(/\r?\n/).filter(line => line.trim())
    const labels = []
    while (lines.length) {
      const match = lines.at(-1).match(/^\s*(?:[-*+]|\d+[.)、]|[A-F][.)、])\s+(.{1,240})$/)
      if (!match) break
      labels.unshift(match[1].replace(/\*\*|`/g,'').trim())
      lines.pop()
    }
    const prompt = lines.at(-1)
    if (!prompt || !/[？?]/.test(prompt) || labels.length < 2 || labels.length > 6 ||
        text.includes('```') || labels.some(x=>!x)) return
    const data = {id:randomUUID(), question:prompt, options:labels.map(label=>({label}))}
    this.question = {s, turn:s.turn, data}
    this.post('question',data)
  }
  async answerQuestion(m) {
    const pending = this.question
    if (!pending || pending.data.id !== m.id || pending.s !== this.session) return
    const {data,s,turn,resolve} = pending
    if (m.dismiss) return this.clearQuestion()
    const value = Number.isInteger(m.index) ? data.options[m.index]?.label :
      data.custom && typeof m.value === 'string' ? m.value.trim() : ''
    if (!value || s.cancelled || (s.turn && turn !== s.turn)) return
    if (resolve) {
      this.post('choiceSent',value)
      return this.clearQuestion(value)
    }
    if (this.pendingApproval || this.switching || (!s.turn && this.busy))
      return v.window.showInformationMessage('请先等待当前操作结束，再选择回答。')
    this.clearQuestion()
    if (!s.turn) return this.ask(value, '', [], true)
    const provider = s.provider || this.activeProvider()
    if (!provider.capabilities.supportsSteer) {
      s.queuedFollowup = value
      this.post('choiceSent', value)
      this.post('loading', '已排队，将在本轮结束后发送…')
      return
    }
    try {
      await provider.steerTurn(s.client, {
        threadId: s.threadId,
        expectedTurnId: turn,
        text: value,
      })
      if (this.session === s) this.post('choiceSent',value)
    } catch (e) {
      if (this.session !== s || s.cancelled || this.question || (s.turn && s.turn !== turn)) return
      this.question = pending
      this.post('question',data)
      v.window.showWarningMessage('回答未发送，请在本轮结束后重试。' + e.message)
    }
  }
  showHost() {
    const u = projectUri(v)
    const folders = projectUri.folders(v)
    const matched = u && folders.find((f) => uriKey(f.uri) === uriKey(u))
    this.post('projectPicker', folders.length > 1 && u && !this.task?.tree
      ? {name: matched?.name || path.basename(displayPath(u)), location: host(u) + ' · ' + displayPath(u)}
      : null)
    this.post(
      'host',
      u
        ? host(u) + ' · ' + displayPath(u)
        : '请打开本机、WSL 或 SSH 文件夹',
    )
  }
  post(type, text) {
    if (this.task) return this.task.emit(type, text)
    this.view?.webview.postMessage({ type, text })
  }
  close() {
    this.clearQuestion()
    this.clearRestore()
    this.finishApproval(this.pendingApproval?.data.id)
    this.pendingAddPanel = false
    this.generation++
    this.restoreMode()
    this.post('mode', this.mode)
    this.showHome()
    if (this.diagnostic) {
      remote('stop', this.diagnostic).catch(() => {})
      this.diagnostic = null
    }
    const s = this.session
    this.session = null
    this.post('usage', null)
    this.comparison = this.treeRequest = null
    this.review = null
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
  rememberRestore(s,result,previous,review) {
    this.clearRestore()
    if (!result.count && !previous) return
    const id = randomUUID()
    this.lastRestore = {id,s,previous,review,pair:result.applied,count:result.count}
    this.undoTimer = setTimeout(()=>this.clearRestore(),60000)
    this.undoTimer.unref?.()
    this.post('restoreNotice',{id,count:result.count})
  }
  clearRestore() {
    clearTimeout(this.undoTimer)
    if (this.lastRestore) this.post('restoreNotice',null)
    this.lastRestore = null
  }
  async stage(workspace, operation, steps) {
    try {
      return await snapshot(workspace,operation,steps)
    } catch (e) {
      throw Error(e.message + '。若写入中断，请运行 Codex & AGY Remote: 管理检查点')
    }
  }
  async undoRestore(id) {
    const last = this.lastRestore
    if (this.busy || !last || last.id !== id || this.session !== last.s) return
    const {s,previous,pair,review} = last
    this.switching = this.busy = true
    this.post('loading','正在撤销上次恢复…')
    let next
    try {
      if (previous) {
        next = {
          ...previous,
          providerId: previous.providerId || s.providerId || this.providerId,
          dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
        }
        await this.init(next,s)
        if (next.goalActive || next.client.turns.length !== previous.ids.length ||
          next.client.turns.some((t,i)=>t.id !== previous.ids[i]))
          throw Error('原对话已变化，无法撤销')
      }
      if (this.session !== s || s.turn || s.goalActive || next?.client.dead) throw Error('会话已变化')
      if (v.workspace.textDocuments.some(doc=>doc.isDirty && v.workspace.getWorkspaceFolder(doc.uri)))
        throw Error('请先保存工作区中的修改')
      const receipt = last.count && await this.stage(s.workspace,'undo',[[pair[1],pair[0]]])
      this.clearRestore()
      if (this.session !== s) return
      if (previous) {
        this.session = next
        this.post('usage', next.usage)
        next = null
        this.disposeSession(s)
        const current = this.session
        if (!s.points.length || !current.points.length) await this.checkpoints.setEmpty(current)
        if (current.points.length)
          await this.history.remember(
            current.workspace,
            current.threadId,
            current.label || '检查点',
            current.options,
            current.providerId || current.provider?.id,
          )
        this.review = null
        this.restoreMode()
        this.post('mode',this.mode)
        this.post('model',current.options ? [current.options.model,current.options.effort].filter(Boolean).join(' · ') : current.client.label)
        this.post(
          'fastMode',
          Boolean(
            current.provider?.capabilities?.supportsFastTier &&
              ['priority', 'fast'].includes(
                current.options?.serviceTier ?? current.client.selection?.serviceTier,
              ),
          ),
        )
        await this.checkpoints.replay(this,current)
        this.checkpoints.publish(this,current)
        this.showHome()
      } else {
        s.extras.pop()
        await this.checkpoints.save(s)
        if (review) publishReview(this,s,review.id,review.rows)
      }
      await acknowledge(s.workspace,receipt)
    } catch (e) {
      this.post('error','撤销恢复：' + e.message)
    } finally {
      if (next) this.disposeSession(next)
      this.switching = this.busy = false
      this.post('idle','')
    }
  }
  async restore(id, redo, request = {}) {
    const s = this.session
    if (this.busy || !s?.ready || this.switching) return
    if (s.goalActive) return this.post('error', '请先暂停自动目标')
    if (redo && !s.redo) return
    const pin = request.type === 'pinFork' ? request.pin : null
    const forkAfter = !!pin || request.type === 'forkAfter'
    const switching = request.type === 'branch'
    const single = request.type === 'undoFile'
    const reapply = request.type === 'restoreFiles'
    const filesOnly = single || reapply || request.type === 'undoFiles'
    const resend = request.type === 'retry' || request.type === 'editSend'
    this.busy = this.switching = true
    this.post('loading', '正在核对检查点…')
    let next, followup
    const guard = () => {
      if (this.session !== s || s.turn || s.client.dead) throw Error('会话已变化')
      if (v.workspace.textDocuments.some(doc => doc.isDirty && v.workspace.getWorkspaceFolder(doc.uri)))
        throw Error('请先保存工作区中未保存的文件')
    }
    try {
      guard()
      const turns = await this.checkpoints.read(s)
      if (turns.length !== s.points.length || turns.some((t,i)=>t.id !== s.points[i].id))
        throw Error('对话记录已变化，请重新打开历史对话')
      if (filesOnly) {
        const point = s.points.find(p=>p.id === id)
        if (!point?.after) throw Error('找不到这一轮修改')
        const steps = reapply ? [[point.before,point.after]] : [[point.after,point.before]]
        const review = reapply ? {id,s,rows:point.changes ||
          await snapshot(s.workspace,'stats',[point.before,point.after])} : this.review
        if (!review || review.s !== s || review.id !== id)
          throw Error('文件列表已变化，请重新打开')
        const {changes,ticket} = await snapshot(s.workspace,'preview',steps)
        guard()
        const paths = new Set(review.rows.map(row=>row.path))
        const visible = changes.filter(row=>paths.has(row.path) && (!single || row.path === request.path))
        if (reapply && visible.every(row=>row.unchanged && !row.conflict)) {
          this.post('restoreNotice',{count:0,matched:true})
          return
        }
        if (!visible.length) throw Error('该文件已处理，请重新打开修改列表')
        const choices = await conflicts.confirm(this,s,ticket,
          reapply ? '恢复到此轮结束时的文件内容' : '撤销此轮文件修改',visible,
          reapply ? '恢复文件' : '撤销修改',!single,false,single)
        if (!choices) return
        guard()
        const result = await this.stage(s.workspace,'begin',[ticket,choices])
        if (this.session !== s) return
        if (result.count) {
          const files = choices.filter(([,a])=>a!=='keep').map(([i])=>({path:changes[i].path}))
          s.extras.push({index:s.points.length,time:Date.now(),pair:result.applied,files,
            label:(reapply ? '恢复' : '撤销')+'第 '+(s.points.indexOf(point)+1)+' 轮文件'})
          this.rememberRestore(s,result,null,review)
          await this.checkpoints.save(s)
          await acknowledge(s.workspace,result)
        }
        const chosen = new Set(choices.map(([i])=>changes[i].path))
        publishReview(this,s,id,review.rows.filter(row=>!chosen.has(row.path)))
        return
      }
      const branch = (pin || switching) && this.checkpoints.branches(this,s).find(b=>b.id === id && (pin || !b.current))
      if ((pin || switching) && !branch) throw Error('分支不可用')
      const anchor = pin ? pin.count-1 : forkAfter ? s.points.findIndex(p=>p.id===id && p.after) : -1
      if (forkAfter && anchor < 0) throw Error('该轮没有完整的结束检查点')
      const {index, steps:reverseSteps, end} = switching ? {} :
        forkAfter ? {index:anchor+1} : plan(s.points,id,redo && s.redo)
      const source = pin || switching ? branch.id : redo ? s.redo.source : s.threadId
      const original = pin || switching ? await this.checkpoints.read(s,source) :
        redo ? await this.checkpoints.original(s) : turns
      const partial = redo && end < original.length
      const fork = !switching && (!redo || partial)
      const length = switching ? original.length : redo ? end : index
      const expected = original.slice(0,length).map(t=>t.id)
      const stored = pin || switching || redo ? this.checkpoints.version(s.workspace,source) : s
      const target = {
        points:(stored.points || []).slice(0,length),
        extras:(stored.extras || []).filter(e=>forkAfter ? e.index < length : e.index <= length),
      }
      if (target.points.length !== length || target.points.some((p,i)=>p.id !== expected[i]))
        throw Error('分支检查点与对话不一致，未修改文件')
      if (pin) {
        const last = target.points.at(-1)
        if (!last?.after || last.id!==pin.last) throw Error('节点的原始对话已变化')
        if (pin.digest!==last.after)
          target.extras.push({index:length,pair:[last.after,pin.digest]})
      }
      // Branch switching restores the working tree including later file actions.
      // Redo on a message instead selects that turn's completed result.
      const trailing = target.extras.filter(e=>e.index === length)
      if (redo && trailing.length) {
        const point = target.points[length-1]
        const retained = await snapshot(s.workspace,'turn',
          [point.before,point.after,trailing.map(e=>e.pair)])
        target.extras = target.extras.filter(e=>e.index < length)
          .concat(retained.map(pair=>({index:length,pair})))
      }
      const steps = pin ? null : route(s,target)
      let input
      if (resend) {
        input = inputFor(turns[index],request.type === 'editSend' ? request.text : undefined)
        if (request.type === 'retry') input.snippets = this.state.get('snippets.' + turns[index].id,[])
        input.mode = s.points[index].taskMode === 'plan' ? 'plan' : ''
      }
      const {changes,ticket,omitted} = pin ?
        await snapshot(s.workspace,'named',[tree.tip(s),pin.digest]) :
        await snapshot(s.workspace,'preview',steps)
      guard()
      const label = pin ? '恢复命名节点「'+pin.name+'」并从第 '+length+' 轮新建分支' : forkAfter ? '恢复第 '+length+' 轮回答结束时的代码和对话，并新建分支' : switching ? '切换到分支「' + branch.label + '」' :
        redo ? '恢复到第 ' + end + ' 轮结束时' : resend ? '回退到此轮之前并重新发送' : '回退到此消息之前'
      const action = forkAfter ? '新建分支' : switching ? '切换分支' : redo ? '恢复到此轮' : resend ? '重新发送' : '确认回退'
      const notice = omitted.length ? '（' + omitted.length + ' 个文件超出快照范围，将保持原样：' +
        omitted.slice(0,4).join('、') + '）' : ''
      const choices = forkAfter && !pin && !changes.length && !notice ? [] :
        await conflicts.confirm(this,s,ticket,label+notice,changes,action,fork && !forkAfter,!notice && !switching && !resend && !forkAfter)
      if (!choices) return
      guard()
      this.post('loading', '正在切换对话和文件…')
      next = {
        dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
        workspace: s.workspace,
        providerId: s.providerId || s.provider?.id || this.providerId,
        options: pin || switching ? branch.options : redo ? s.redo.options : s.options,
        resumeId: length ? source : undefined,
        forkThrough: fork && length ? expected[length-1] : undefined,
      }
      await this.init(next,s)
      guard()
      if (next.client.turns.length !== length ||
          next.client.turns.some((t,i)=>t.id !== expected[i]) ||
          (fork ? next.threadId === source : next.threadId !== source) || next.goalActive)
        throw Error('目标对话与检查点不一致，已取消恢复')
      next.points = target.points
      next.extras = target.extras
      if (forkAfter) {
        // A new conversation inherits the prefix only. It has no Redo tail.
        next.origin = {source,index:length}
      } else if (partial) {
        const remaining = stored.points.slice(end)
        next.redo = { ...s.redo, index:end, ids:original.map(t=>t.id),
          steps:remaining.map(p=>[p.before,p.after]) }
        next.original = original
      } else if (fork) {
        const forward = reverseSteps.slice().reverse().map(([a,b])=>[b,a])
        if (s.redo && s.points.length === s.redo.index) {
          next.original = await this.checkpoints.original(s)
          next.redo = { ...s.redo, index, steps:forward.concat(s.redo.steps) }
        } else {
          next.original = turns
          next.redo = {source:s.threadId, options:s.options, index, ids:turns.map(t=>t.id), steps:forward}
        }
      }
      guard()
      if (next.client.dead) throw Error('目标会话已关闭')
      const applied = await this.stage(s.workspace,'begin',[ticket,choices])
      if (applied.retained) next.extras.push({index:length,pair:applied.retained})
      if (this.session !== s) return
      this.session = next
      this.post('usage', next.usage)
      next = null
      this.disposeSession(s)
      this.restoreMode()
      this.post('mode',this.mode)
      this.post('taskMode','')
      const current = this.session
      this.rememberRestore(current,applied,{
        workspace:s.workspace,providerId:s.providerId || s.provider?.id,options:s.options,resumeId:s.points.length ? s.threadId : undefined,
        redo:s.redo,extras:s.extras,ids:s.points.map(p=>p.id),
      })
      if (fork) {
        current.label = pin ? '从「'+pin.name+'」分叉' : forkAfter ? '新分支 · 第 '+length+' 轮后' : length ? '检查点 · 第 ' + length + ' 轮' : '第一轮之前'
      }
      if (fork || applied.retained || (redo && trailing.length)) await this.checkpoints.save(current)
      this.post('model', current.options ? [current.options.model,current.options.effort].filter(Boolean).join(' · ') : current.client.label)
      this.post(
        'fastMode',
        Boolean(
          current.provider?.capabilities?.supportsFastTier &&
            ['priority', 'fast'].includes(
              current.options?.serviceTier ?? current.client.selection?.serviceTier,
            ),
        ),
      )
      this.review = null
      this.post('changes',null)
      await this.checkpoints.replay(this,current,!switching && !forkAfter)
      if (!length || !s.points.length) await this.checkpoints.setEmpty(current)
      if (length)
        await this.history.remember(
          current.workspace,
          current.threadId,
          transcript(current.client.turns)[0]?.text || '检查点',
          current.options,
          current.providerId || current.provider?.id,
        )
      this.showHome()
      this.checkpoints.publish(this,current)
      const last = current.points.at(-1)
      if (switching && last?.changes && !trailing.length)
        publishReview(this,current,last.id,last.changes)
      await acknowledge(s.workspace,applied)
      if (this.session === current && forkAfter) this.post('forkReady',length)
      if (this.session === current) followup = input
    } catch (e) {
      this.post('error','检查点：' + e.message + (this.session !== s ? '。文件可能已写入，请运行 Codex & AGY Remote: 管理检查点' : ''))
    } finally {
      if (next) this.disposeSession(next)
      this.switching = this.busy = false
      this.post('idle','')
    }
    if (followup) return this.ask(followup.text,followup.mode,followup.images,true,followup.snippets)
  }
  disposeSession(s) {
    s.client?.close()
    if (s.client?.detach || s.recover) return
    fs.rm(s.dir, { recursive:true, force:true, maxRetries:3 }, () => {})
  }
  async reconnect(record) {
    const providerId = record.provider || 'codex'
    this.providerId = providerId
    if (this.task) this.task.provider = providerId
    const s = (this.session = {
      dir: record.dir,
      workspace: record.workspace,
      recover: record,
      providerId,
    })
    const t = this.task
    t.started = record.started
    this.busy = true
    await this.init(s)
    const client = s.client
    const {active,last,sessionFull} = client.recovered
    if (sessionFull && !t.readonly) this.applyMode('full',true)
    await this.checkpoints.replay(this,s)
    if (active && s.points.at(-1)?.id===active) s.points.pop()
    if (last && !this.checkpoints.version(s.workspace,s.threadId).points?.some(p=>p.id===last)) {
      // A disk scan after a disconnected interval cannot be claimed as the
      // exact end of this turn. Preserve the transcript without a false undo.
      await this.checkpoints.save(s)
    }
    this.checkpoints.publish(this,s)
    if (!this.history.list(s.workspace).some(row=>row.id===s.threadId))
      await this.history.remember(s.workspace,s.threadId,t.title,s.options,providerId)
    if (last && !active) {
      t.unread = true
      if (client.turns.at(-1)?.status==='failed') t.failure = true
    }
    this.busy = t.inTurn = !!active
    if (active) this.post('loading','已重新连接，正在处理…')
    else this.post('idle','')
    client.flush()
    delete s.recover
    delete client.recovered
  }
  async init(s, staging) {
    const info = await remote('info')
    const uri = projectUri(v)
    if (
      this.session !== (staging || s) ||
      !uri ||
      uriKey(info.workspace) !== uriKey(uri) ||
      (info.rootPath !== uri.path && info.rootPath !== uri.fsPath) ||
      (s.workspace && uriKey(s.workspace) !== uriKey(info.workspace))
    )
      throw Error('工作区不匹配')
    s.workspace = info.workspace
    s.rootPath = info.rootPath
    const cfg = v.workspace.getConfiguration('remoteBridge')
    const provider = (s.provider = this.activeProvider(s.providerId))
    s.providerId = provider.id
    const basePromptContext = getPromptContext(uri)
    const orchestrationEnabled = Boolean(
      this.task?.manager?.orchestrator?.isEnabledForTask(this.task),
    )
    const promptContext = orchestrationEnabled
      ? { ...(basePromptContext || {}), orchestration: true }
      : basePromptContext
    const invoke = async (name, args, turn, authorize) => {
      await waitForRoot(this.task,()=>this.session===s && !s.cancelled && s.turn===turn)
      if (
        this.session !== s ||
        !this.busy ||
        s.cancelled ||
        !s.turn ||
        turn !== s.turn ||
        !v.workspace.isTrusted
      )
        throw Error('会话无效')
      if (isOrchestrationTool(name)) {
        if (!this.task?.manager?.orchestrator) {
          throw Error('当前会话未启用多 Agent 编排器')
        }
        return track(
          { name, args, id: randomUUID(), workspace: info.workspace },
          () => this.task.manager.orchestrator.invoke(this.task, name, args),
          (update) => {
            if (this.session === s && turn === s.turn)
              this.post('trace', update)
          },
        )
      }
      const id = randomUUID()
      s.job = id
      try {
        return await track(
          { name, args, id, workspace: info.workspace },
          (req) => this.runTool({...req,authorize}),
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
    if (!s.recover) fs.mkdirSync(cwd)
    const pendingUsage = new Map()
    const onEvent = (method, p) => {
      if (method === 'thread/tokenUsage/updated') {
        if (!s.threadId) pendingUsage.set(p.threadId, p.tokenUsage)
        else if (s.threadId === p.threadId) {
          s.usage = p.tokenUsage
          if (this.session === s) this.post('usage', s.usage)
        }
        return
      }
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
      if (method === 'item/completed' && p.item?.type === 'imageGeneration') {
        const image = generatedImage(p.item)
        this.post(image.type, image.text)
      }
      if (method === 'item/completed' && ['agentMessage', 'plan'].includes(p.item?.type))
        {
          this.post('end', p.item.text)
          if (p.item.type === 'agentMessage') this.offerChoices(s,p.item.text || '')
        }
      if (method === 'bridge/error') this.post('error', p.message)
      if (method === 'error') this.post('error', p.error?.message)
      if (method === 'turn/started') {
        this.clearQuestion()
        s.cancelled = false
        s.turn = p.turn.id
        if (this.task) this.task.inTurn=true
        if (!this.busy) {
          this.busy = true
          this.post('loading', provider.label + ' 正在继续执行目标…')
        }
      }
      if (method === 'turn/completed') {
        if (this.question?.resolve || s.cancelled) this.clearQuestion()
        this.finishApproval(this.pendingApproval?.data.id)
        s.turn = null
        if (p.turn.error) this.post('error', p.turn.error.message)
        const finish=()=>this.checkpoints.finish(this,s,p.turn.id)
        const done = this.task && s.before && !s.operations?.length && !this.task.sharing
          ? this.task.manager.operations.run(this.task,null,()=>this.session===s,finish) : finish()
        done.catch(e=>this.post('error',e.message)).finally(() => {
          if (this.session !== s || s.turn) return
          this.busy = false
          const queuedFollowup = !s.cancelled && !this.task?.stopping ? s.queuedFollowup : null
          s.queuedFollowup = null
          if (queuedFollowup) {
            this.ask(queuedFollowup, '', [], true)
            return
          }
          this.post('idle', '等待输入')
        })
      }
    }
    const bg = this.task?.manager?.background
    const useBackground = Boolean(
      this.task &&
        bg &&
        provider.capabilities.supportsBackgroundRelay &&
        (s.recover || bg.enabled()),
    )
    const binSettings =
      typeof provider.inspectBinarySettings === 'function'
        ? provider.inspectBinarySettings(cfg)
        : {
            bin: cfg.inspect(provider.settingKey || provider.id + 'Path')?.globalValue || '',
            node: cfg.inspect('nodePath')?.globalValue || 'node',
          }
    const c = (s.client = useBackground
      ? bg.client(this.task, s, binSettings.bin, binSettings.node, cwd, onEvent, invoke, provider.id)
      : provider.createClient({
          task: this.task,
          session: s,
          registry: null,
          config: cfg,
          cwd,
          onEvent,
          invoke,
          promptContext,
        }))
    c.askQuestions = async ({ turnId, questions }) => {
      const answers = Object.create(null)
      const current = () => this.session === s && s.turn === turnId && !s.cancelled
      for (const question of questions) {
        if (!current()) break
        const prompt = question.question
        const title = question.header
        let value
        this.clearQuestion()
        if (question.isSecret) {
          value = await v.window.showInputBox({ title, prompt, password:true })
        } else {
          const options = question.options || []
          const data = {id:randomUUID(),native:true,header:title,question:prompt,options,
            custom:!options.length || question.isOther}
          value = await new Promise(resolve => {
            this.question = {s,turn:turnId,data,resolve}
            this.post('question',data)
          })
        }
        if (!current() || value === undefined) break
        answers[question.id] = { answers: [value] }
      }
      return answers
    }
    s.threadId = await c.start(s.resumeId, s.forkThrough, uri, promptContext)
    if (!s.recover && this.sessionFull && !staging) c.setSessionFull?.(true)
    s.usage = pendingUsage.get(s.threadId) || s.usage
    pendingUsage.clear()
    if (this.session === s) this.post('usage', s.usage)
    this.checkpoints.load(s)
    if ((s.resumeId || s.recover) && provider.capabilities.supportsGoals) {
      const result = await provider.getGoal(c, s.threadId)
      if (staging) s.goalActive = result.goal?.status === 'active'
      else this.syncGoal(s, result.goal)
    }
    s.ready = true
    if (this.session === s) {
      this.publishProvider()
      this.post(
        'fastMode',
        Boolean(
          provider.capabilities.supportsFastTier &&
            ['priority', 'fast'].includes(
              s.options?.serviceTier ?? c.selection?.serviceTier,
            ),
        ),
      )
      this.post(
        'model',
        s.options
          ? [s.options.model, s.options.effort].filter(Boolean).join(' · ')
          : c.label,
      )
    }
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
      const uri = projectUri(v)
      const cfg = v.workspace.getConfiguration('remoteBridge')
      const provider = this.activeProvider()
      let resolvedBin = null
      try {
        resolvedBin = provider.resolveBinary?.(cfg)
      } catch (e) {
        resolvedBin = { error: e.message }
      }
      let target = null
      try {
        target = remoteMod.targetInfo?.(uri)
      } catch {}
      const caps = Object.entries(provider.capabilities || {})
        .filter(([, val]) => val)
        .map(([k]) => k)
      const diagLines = [
        '### 诊断摘要',
        '- **AI 后端**：' + provider.label + ' (`' + provider.id + '`)',
        '- **可执行文件**：' +
          (resolvedBin?.error
            ? '解析失败：' + resolvedBin.error
            : (resolvedBin?.displayPath || resolvedBin?.command || '未知') +
              (resolvedBin?.source ? '（来源：' + resolvedBin.source + '）' : '')),
        '- **桥接模式**：' +
          (provider.id === 'agy'
            ? 'ACP stdio + 内置 loopback HTTP MCP (`remote_bridge`)'
            : 'Codex App Server stdio dynamicTools'),
        '- **能力集**：' + (caps.join(', ') || '默认'),
        '- **目标工作区**：' +
          (target
            ? `${target.locality} / ${target.os} / shell=${target.shell}` +
              (target.remoteName ? ` (${target.remoteName})` : '')
            : host(uri) + ' · ' + displayPath(uri)),
      ]
      this.post('end', diagLines.join('\n'))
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
        args: { command: getDoctorCommand(uri) },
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
    this.task?.refresh()
  }
  async ask(text, taskMode, images = [], replayed = false, snippets = []) {
    if (!Array.isArray(images) || images.length > 6 ||
        images.some(url => typeof url !== 'string' || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) ||
        images.reduce((sum, url) => sum + url.length, 0) > 16 * 1024 ** 2 + 256)
      return this.post('error', '图片格式或大小不符合要求')
    if (!text.trim() && images.length) text = images.length > 1 ? '请分析这些图片' : '请分析这张图片'
    if (!projectUri(v)) {
      this.post('error', '请打开受信任的本机或 SSH 项目文件夹')
      return
    }
    this.clearQuestion()
    if (!images.length && text.trim() === '/doctor') return this.doctor()
    if (!images.length && /^\/arena(?:\s+|$)/.test(text.trim())) {
      const prompt = text.trim().replace(/^\/arena\s*/, '')
      if (this.task?.manager?.arena) {
        return this.task.manager.arena.start(this.task, { prompt })
      }
    }
    if (!images.length && /^\/team(?:\s+|$)/.test(text.trim())) {
      const rest = text.trim().replace(/^\/team\s*/, '')
      if (this.task?.manager?.arena) {
        return this.task.manager.arena.startTeam(this.task, rest)
      }
    }
    this.busy = true
    this.clearRestore()
    snippets = Array.isArray(snippets) ? snippets.filter(r=>r && typeof r.path==='string' &&
      [r.from,r.to,r.start,r.end].every(Number.isSafeInteger)) : []
    if (replayed) this.post('resubmitted',{text,images,snippets})
    else if (snippets.length) this.post('taggedUser',{text,snippets})
    else this.post('user', text)
    let s = this.session
    try {
      if (!s) {
        s = this.session = {
          dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-')),
          providerId: this.task?.provider || this.providerId,
        }
        await this.init(s)
      }
      if (s !== this.session) return
      this.publishProvider()
      const active = v.window.activeTextEditor?.document.uri
      const file =
        active && uriKey(v.workspace.getWorkspaceFolder(active)?.uri) === uriKey(s.workspace)
          ? v.workspace.asRelativePath(active, false)
          : null
      if (
        uriKey(s.workspace) !== uriKey((await remote('info')).workspace) ||
        this.session !== s
      )
        throw Error('项目已变更')
      s.cancelled = false
      const prov = s.provider || this.activeProvider()
      let pendingOpts = null
      if (this.task?.nextOptions) {
        pendingOpts = { ...this.task.nextOptions }
        delete this.task.nextOptions
      } else if (!s.options) {
        const cfgForModel = v.workspace.getConfiguration('remoteBridge')
        const cfgModel = String(cfgForModel.get(prov.id + 'Model', '') || '').trim()
        const cfgEffort = String(cfgForModel.get(prov.id + 'Effort', '') || '').trim()
        if (cfgModel || cfgEffort) {
          pendingOpts = {
            ...(cfgModel ? { model: cfgModel } : {}),
            ...(cfgEffort ? { effort: cfgEffort } : {}),
          }
        }
      }
      if (pendingOpts) {
        if (pendingOpts.model && typeof prov.listModels === 'function') {
          try {
            if (!s.catalog) s.catalog = await prov.listModels(s.client)
            const matched = s.catalog?.find((item) => item.id === pendingOpts.model)
            if (!matched) {
              delete pendingOpts.model
              if (pendingOpts.effort && s.client?.selection?.model) {
                const defItem = s.catalog?.find((item) => item.id === s.client.selection.model)
                if (defItem && !defItem.levels.includes(pendingOpts.effort)) delete pendingOpts.effort
              }
            } else if (pendingOpts.effort && !matched.levels.includes(pendingOpts.effort)) {
              pendingOpts.effort = matched.default || undefined
            }
          } catch {
            // If model catalog cannot be queried, drop unverified override to avoid provider rejection.
            delete pendingOpts.model
          }
        }
        if (pendingOpts.model || pendingOpts.effort || pendingOpts.serviceTier) {
          s.options = {
            ...(s.client?.selection || {}),
            ...pendingOpts,
          }
          this.post(
            'model',
            [s.options.model, s.options.effort].filter(Boolean).join(' · ') || s.client?.label || '默认模型',
          )
        }
      }
      s.taskMode = taskMode
      s.promptLabel = text.trim().split('\n')[0].slice(0,80)
      s.before = s.scanOptions = null
      s.scoped = false
      s.operations = []
      s.untracked = false
      const config = v.workspace.getConfiguration('remoteBridge')
      await waitForRoot(this.task,()=>this.session===s && !s.cancelled)
      if (this.session!==s) return
      if (!this.task?.readonly && config.get('checkpoints', true)) {
        const quota = config.get('snapshotLimitMiB',0)
        s.scanOptions = [Number(config.get('incrementalSnapshots',false) === true),
          Number.isSafeInteger(quota) && quota > 0 ? quota : 0]
        this.post('loading', '正在创建检查点…')
        try {
          const capture=()=>snapshot(s.workspace,'capture',s.scanOptions)
          s.before = this.task ? await this.task.manager.operations.run(this.task,null,
            ()=>this.session===s && !s.cancelled,capture) : await capture()
        } catch (e) {
          throw Error('未能创建检查点，本次提问未发送。' + e.message)
        }
        if (this.session !== s) return
        this.post('loading','正在处理…')
      }
      const provider = s.provider || this.activeProvider()
      if (taskMode === 'goal' && !s.goalActive && provider.capabilities.supportsGoals) {
        const result = await provider.setGoal(s.client, {
          threadId: s.threadId,
          status: 'active',
          objective: text.trim(),
        })
        if (this.session !== s) return
        this.syncGoal(s, result.goal)
      }
      const selection = s.options || s.client.selection
      const started = await provider.startTurn(s.client, {
        threadId: s.threadId,
        taskMode,
        options: s.options,
        selection,
        input: [
          {
            type: 'text',
            text:
              (file
                ? 'Current workspace editor: ' + JSON.stringify(file) + '\n'
                : '') + text,
            text_elements: [],
          },
          ...images.map((url) => ({ type: 'image', url })),
        ],
      })
      if (snippets.length && started?.turn?.id)
        await this.state.update('snippets.' + started.turn.id,snippets)
          .catch(e=>this.post('error','引用标签保存失败：'+e.message))
      await this.checkpoints.promoteEmpty(s)
        .catch(e => this.post('error', '分支索引保存失败：' + e.message))
      await this.history
        .remember(s.workspace, s.threadId, text, s.options, s.providerId || provider.id)
        .catch((e) => this.post('error', '历史索引保存失败：' + e.message))
      this.showHome()
      this.task?.refresh()
    } catch (e) {
      if (s !== this.session) return
      const activeLabel = s.provider?.label || this.activeProvider().label
      this.post('error',e.message.startsWith('未能创建检查点') ? e.message :
        e.message + ' · 请检查当前工作区及本机 ' + activeLabel + ' 登录状态')
      this.close()
    }
  }
}
function page() {
  return fs
    .readFileSync(path.join(__dirname, 'chat.html'), 'utf8')
    .replaceAll('NONCE', randomUUID())
    .replace('/* TREE_VIEW */', () => fs.readFileSync(path.join(__dirname,'tree-view.js'),'utf8'))
    .replace('/* KATEX_STYLE */', () => fs.readFileSync(path.join(__dirname,'katex.css'),'utf8'))
    .replace('/* KATEX_BUNDLE */', () => fs.readFileSync(path.join(__dirname,'katex.js'),'utf8') + '\n;')
    .replace(
      '/* MARKED_BUNDLE */',
      () =>
        fs.readFileSync(path.join(__dirname, 'marked.js'), 'utf8') + '\n;',
    )
}
exports.Chat = Chat
exports.activate = async (ctx) => {
  try {
    await require('./migrate-history').migrate(ctx)
  } catch (e) {
    v.window.showWarningMessage('旧对话索引迁移未完成：' + e.message)
  }
  require('./remote').activate(ctx)
  const Sessions = require('./sessions')
  const { ArenaManager } = require('./arena')
  const { DashboardManager } = require('./dashboard')
  const {
    configureModels,
    configureProviderDefault,
    configureRolePresets,
    prefetchModels,
  } = require('./model-config')
  const manager = new Sessions(ctx, Chat, page)
  manager.arena = new ArenaManager(manager)
  manager.dashboard = new DashboardManager(ctx, manager)
  drop.install(v, ctx, manager)
  ctx.subscriptions.push(
    v.commands.registerCommand('remoteBridge.switchProject', () => manager.switchProject()),
    v.commands.registerCommand('remoteBridge.manageCheckpoints', () => manager.exclusive(manager.active, manage)),
    v.commands.registerCommand('remoteBridge.openDashboard', () => manager.dashboard.open()),
    v.commands.registerCommand('remoteBridge.startArena', (prompt, verifyCommand) =>
      manager.arena.start(manager.active, { prompt, verifyCommand }),
    ),
    v.commands.registerCommand('remoteBridge.configureModels', () => configureModels(manager)),
    v.commands.registerCommand('remoteBridge.configureCodexModel', () =>
      configureProviderDefault('codex', manager),
    ),
    v.commands.registerCommand('remoteBridge.configureAgyModel', () =>
      configureProviderDefault('agy', manager),
    ),
    v.commands.registerCommand('remoteBridge.configureRolePresets', () =>
      configureRolePresets(manager),
    ),
    v.window.registerWebviewViewProvider('remoteBridge.chat', manager, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    v.workspace.onDidChangeWorkspaceFolders(() => manager.foldersChanged()),
    v.workspace.onDidChangeConfiguration?.(e=>{
      if (e.affectsConfiguration('remoteBridge.maxParallel')) manager.refresh()
    }) || {dispose(){} },
    { dispose: () => manager.dashboard.dispose() },
    { dispose: () => manager.dispose() },
  )
  await manager.restore()
  prefetchModels(ctx, manager)
}
