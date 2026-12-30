'use strict'
const v = require('vscode')
const { randomUUID } = require('node:crypto')
const trees = require('./worktrees')
const { listProviders } = require('./providers')

const TEAM_TEMPLATES = Object.freeze({
  'plan-code-review': {
    label: 'Plan → Parallel Code → Cross-Review',
    description: '先拆解契约并写入黑板，再并行编码，最后跨引擎对抗审查',
    buildPrompt: (goal) =>
      `[Team Pipeline: Plan → Parallel Code → Cross-Review]\n` +
      `Goal: ${goal}\n\n` +
      `Execution protocol:\n` +
      `1. Analyze the codebase and post interface contracts / file ownership claims to the shared blackboard via agent_board_post.\n` +
      `2. Spawn parallel implementation subagents via agent_spawn (using "shared" for disjoint files or "worktree" for isolated modules) and join them with agent_wait.\n` +
      `3. Call agent_review (reviewer: "other") to perform a cross-engine adversarial review.\n` +
      `4. Fix any CRITICAL/HIGH findings and report the final summary.`,
  },
  'implement-review': {
    label: 'Implement & Adversarial Review',
    description: '主引擎实现后自动触发另一引擎对抗审查并修复',
    buildPrompt: (goal) =>
      `[Team Pipeline: Implement & Adversarial Review]\n` +
      `Goal: ${goal}\n\n` +
      `Execution protocol:\n` +
      `1. Implement the requested change cleanly and run relevant tests.\n` +
      `2. Call agent_review (target: "current", reviewer: "other") to get an independent cross-engine adversarial review.\n` +
      `3. Address all valid CRITICAL/HIGH findings and verify tests pass.`,
  },
})

function summarizePatchStats(patch) {
  if (!patch || !patch.trim()) return { files: 0, insertions: 0, deletions: 0 }
  let files = 0
  let insertions = 0
  let deletions = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) files++
    else if (line.startsWith('+') && !line.startsWith('+++')) insertions++
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++
  }
  return { files, insertions, deletions }
}

class ArenaManager {
  constructor(manager) {
    this.manager = manager
    this.arenas = new Map() // arenaId -> arena record
  }

  list() {
    const out = []
    for (const arena of this.arenas.values()) {
      out.push({
        id: arena.id,
        prompt: arena.prompt,
        verifyCommand: arena.verifyCommand || '',
        createdAt: arena.createdAt,
        candidates: arena.candidates.map((c) => {
          const t = this.manager.tasks.get(c.taskId)
          return {
            taskId: c.taskId,
            provider: c.provider,
            branch: c.tree?.name || '',
            worktreePath: c.uri?.path || '',
            state: t
              ? t.removed
                ? 'removed'
                : t.failure
                  ? 'failed'
                  : t.queued
                    ? 'queued'
                    : t.chat?.busy
                      ? 'running'
                      : 'completed'
              : 'removed',
            usage: t?.chat?.session?.usage || null,
            stats: c.stats || null,
          }
        }),
      })
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  async start(parentTask, options = {}) {
    const base = parentTask?.base || parentTask?.uri
    if (!base) throw Error('请先打开 Git 项目文件夹再启动 Arena 竞速')

    let prompt = typeof options.prompt === 'string' ? options.prompt.trim() : ''
    if (!prompt) {
      prompt = (
        (await v.window.showInputBox({
          title: '多模型 Arena 竞速（Codex vs AGY）',
          prompt: '输入要并行竞速实现的需求描述',
          placeHolder: '例如：重构认证中间件并补充边界单元测试',
        })) || ''
      ).trim()
    }
    if (!prompt) return null

    const verifyCommand =
      typeof options.verifyCommand === 'string' ? options.verifyCommand.trim() : ''

    const available = listProviders().map((p) => p.id)
    const providers =
      Array.isArray(options.providers) && options.providers.length
        ? options.providers
        : available.includes('codex') && available.includes('agy')
          ? ['codex', 'agy']
          : [available[0] || 'codex', available[0] || 'codex']

    const arenaId = 'arena-' + randomUUID().slice(0, 8)
    const arena = {
      id: arenaId,
      base,
      prompt,
      verifyCommand,
      createdAt: Date.now(),
      candidates: [],
    }
    this.arenas.set(arenaId, arena)

    const fullPrompt =
      prompt +
      (verifyCommand
        ? `\n\nAfter implementing, run this verification command and report its exit code and output:\n\`${verifyCommand}\``
        : '')

    for (let i = 0; i < providers.length; i++) {
      const prov = providers[i]
      const slug = `arena-${prov}`
      const created = await trees.createProgrammatic(this.manager, base, {
        slug,
        confirm: false,
      })
      const child = this.manager.create(base, {
        uri: created.uri,
        tree: created.tree,
        provider: prov,
        title: `[Arena · ${prov}] ${prompt.split('\n')[0].slice(0, 50)}`,
        role: 'arena-' + prov,
        arenaId,
        rootId: arenaId,
      })
      if (parentTask?.chat?.mode && !parentTask.readonly) {
        child.chat.mode = parentTask.chat.mode
        child.chat.sessionFull = Boolean(parentTask.chat.sessionFull)
      }
      arena.candidates.push({
        taskId: child.id,
        provider: prov,
        uri: created.uri,
        tree: created.tree,
        stats: null,
      })
      this.manager.enqueue(child, { type: 'ask', text: fullPrompt })
    }

    this.manager.notifyDashboard('arenas', this.list())
    this.manager.refresh()
    return arena
  }

  async refreshStats(arenaId) {
    const arena = this.arenas.get(arenaId)
    if (!arena) return null
    for (const c of arena.candidates) {
      const t = this.manager.tasks.get(c.taskId)
      if (!t || t.removed) continue
      try {
        const patch = await trees.diffPatch(t)
        c.stats = summarizePatchStats(patch)
      } catch {
        c.stats = { files: 0, insertions: 0, deletions: 0 }
      }
    }
    this.manager.notifyDashboard('arenas', this.list())
    return arena
  }

  async compareCandidate(arenaId, taskId) {
    const arena = this.arenas.get(arenaId)
    if (!arena) throw Error('找不到 Arena 记录')
    const t = this.manager.tasks.get(taskId)
    if (!t || t.removed) throw Error('候选方案会话已关闭')
    const patch = await trees.diffPatch(t)
    if (!patch.trim()) {
      v.window.showInformationMessage('该候选方案暂无代码差异。')
      return ''
    }
    await v.window.showTextDocument(
      await v.workspace.openTextDocument({ language: 'diff', content: patch }),
      { preview: true },
    )
    return patch
  }

  async cleanup(arenaId, keepTaskId = null) {
    const arena = this.arenas.get(arenaId)
    if (!arena) return
    for (const c of arena.candidates) {
      if (keepTaskId && c.taskId === keepTaskId) continue
      const t = this.manager.tasks.get(c.taskId)
      if (t && !t.removed) {
        await this.manager.stop(t).catch(() => {})
        await trees.removeWorktree(this.manager, t, { force: true }).catch(() => {})
        this.manager.remove(t)
      }
    }
    if (!keepTaskId) this.arenas.delete(arenaId)
    this.manager.notifyDashboard('arenas', this.list())
    this.manager.refresh()
  }

  async startTeam(parentTask, argsText = '') {
    const trimmed = String(argsText || '').trim()
    let templateKey = 'plan-code-review'
    let goal = trimmed
    const firstSpace = trimmed.indexOf(' ')
    const firstWord = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
    if (TEAM_TEMPLATES[firstWord]) {
      templateKey = firstWord
      goal = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim()
    }
    if (!goal) {
      const picked = await v.window.showQuickPick(
        Object.entries(TEAM_TEMPLATES).map(([id, tpl]) => ({
          id,
          label: tpl.label,
          description: tpl.description,
        })),
        { title: '选择多 Agent 编排流水线模板' },
      )
      if (!picked) return null
      templateKey = picked.id
      goal = (
        (await v.window.showInputBox({
          title: picked.label,
          prompt: '输入本次多 Agent 协作任务目标',
        })) || ''
      ).trim()
    }
    if (!goal) return null
    const prompt = TEAM_TEMPLATES[templateKey].buildPrompt(goal)
    this.manager.enqueue(parentTask, { type: 'ask', text: prompt })
    return { template: templateKey, goal }
  }
}

module.exports = { ArenaManager, TEAM_TEMPLATES, summarizePatchStats }
