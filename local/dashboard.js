'use strict'
const v = require('vscode')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

class DashboardManager {
  constructor(ctx, manager) {
    this.ctx = ctx
    this.manager = manager
    this.panel = null
    this.unsubManager = null
    this.unsubBoard = null
  }

  open() {
    if (this.panel) {
      this.panel.reveal(v.ViewColumn.One)
      this.syncAll()
      return this.panel
    }

    const panel = v.window.createWebviewPanel(
      'remoteBridge.dashboard',
      'Codex & AGY 多 Agent 指挥台',
      v.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      },
    )
    this.panel = panel
    panel.webview.html = this._html()

    panel.webview.onDidReceiveMessage((m) => {
      this._handleMessage(m).catch((e) =>
        v.window.showWarningMessage('指挥台操作失败：' + e.message),
      )
    })

    this.unsubManager = this.manager.subscribeDashboard((kind, payload) => {
      if (!this.panel) return
      if (kind === 'tasks') {
        this._post('tasks', payload)
      } else if (kind === 'arenas') {
        this._post('arenas', payload)
      } else if (kind === 'event') {
        this._post('event', payload)
      }
    })

    this.unsubBoard = this.manager.blackboard.subscribe(() => {
      if (!this.panel) return
      this._post('blackboard', this.manager.blackboard.snapshotAll())
    })

    panel.onDidDispose(() => {
      this.panel = null
      this.unsubManager?.()
      this.unsubBoard?.()
      this.unsubManager = null
      this.unsubBoard = null
    })

    return panel
  }

  _html() {
    const file = path.join(__dirname, 'dashboard.html')
    return fs.readFileSync(file, 'utf8').replaceAll('NONCE', randomUUID())
  }

  _post(type, data) {
    try {
      this.panel?.webview.postMessage({ type, data })
    } catch {}
  }

  syncAll() {
    if (!this.panel) return
    const cfg = v.workspace.getConfiguration('remoteBridge')
    const maxParallel = cfg.get('maxParallel', 3)
    const snapshots = {}
    for (const [id, t] of this.manager.tasks.entries()) {
      snapshots[id] = (t.events || []).slice(-40)
    }
    this._post('init', {
      maxParallel,
      snapshots,
      arenas: this.manager.arena?.list() || [],
      blackboard: this.manager.blackboard.snapshotAll(),
    })
    this.manager.publish()
  }

  async _handleMessage(m) {
    if (!m || typeof m !== 'object') return
    if (m.type === 'ready') return this.syncAll()
    if (m.type === 'selectTask') {
      const t = this.manager.tasks.get(m.id)
      if (t) this.manager.select(t)
      return
    }
    if (m.type === 'stopTask') {
      const t = this.manager.tasks.get(m.id)
      if (t) await this.manager.stop(t)
      return
    }
    if (m.type === 'stopAll') {
      for (const t of this.manager.tasks.values()) {
        await this.manager.stop(t).catch(() => {})
      }
      return
    }
    if (m.type === 'handoff') {
      const t = this.manager.tasks.get(m.id)
      if (t) await this.manager.handoff(t, m.provider)
      return
    }
    if (m.type === 'sendFollowup') {
      const t = this.manager.tasks.get(m.id)
      if (t && typeof m.text === 'string' && m.text.trim()) {
        await this.manager.steerOrQueue(t, {
          type: 'ask',
          text: m.text.trim(),
          steer: Boolean(m.steer),
        })
      }
      return
    }
    if (m.type === 'approvalDecision') {
      const t = this.manager.tasks.get(m.taskId)
      if (t) {
        t.chat.finishApproval(m.approvalId, m.allowed === true, m.similar === true)
        this.manager.refresh()
      }
      return
    }
    if (m.type === 'answerQuestion') {
      const t = this.manager.tasks.get(m.taskId)
      if (t) {
        await t.run(() =>
          t.chat.answerQuestion({
            id: m.questionId,
            index: m.index,
            value: m.value,
            dismiss: m.dismiss,
          }),
        )
        this.manager.refresh()
      }
      return
    }
    if (m.type === 'configureModels') {
      await v.commands.executeCommand('remoteBridge.configureModels')
      return
    }
    if (m.type === 'startArena') {
      await this.manager.arena?.start(this.manager.active, {
        prompt: m.prompt,
        verifyCommand: m.verifyCommand,
      })
      return
    }
    if (m.type === 'refreshArena') {
      await this.manager.arena?.refreshStats(m.arenaId)
      return
    }
    if (m.type === 'compareArena') {
      await this.manager.arena?.compareCandidate(m.arenaId, m.taskId)
      return
    }
    if (m.type === 'cleanupArena') {
      await this.manager.arena?.cleanup(m.arenaId, m.keepTaskId || null)
      return
    }
  }

  dispose() {
    this.panel?.dispose()
  }
}

module.exports = { DashboardManager }
