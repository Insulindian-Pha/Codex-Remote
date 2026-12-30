'use strict'
const v = require('vscode')
const { randomUUID } = require('node:crypto')
const trees = require('./worktrees')
const { getProvider, listProviders } = require('./providers')
const {
  ORCHESTRATION_TOOL_NAMES,
  isOrchestrationTool,
  buildOrchestrationTools,
  buildOrchestrationInstructions,
} = require('./orchestrator-tools')

function extractLastAssistantSummary(task) {
  if (!task?.events?.length) return ''
  for (let i = task.events.length - 1; i >= 0; i--) {
    const ev = task.events[i]
    if (ev.type === 'end' && typeof ev.text === 'string' && ev.text.trim()) {
      return ev.text.trim().slice(0, 6000)
    }
  }
  const deltas = task.events
    .filter((e) => e.type === 'delta' && typeof e.text === 'string')
    .map((e) => e.text)
    .join('')
    .trim()
  return deltas.slice(-6000)
}

function extractModifiedFiles(task) {
  const files = new Set()
  const ops = task?.chat?.session?.operations
  if (Array.isArray(ops)) {
    for (const op of ops) {
      if (op?.path) files.add(op.path)
    }
  }
  const lastPoint = task?.chat?.session?.points?.at(-1)
  if (Array.isArray(lastPoint?.changes)) {
    for (const ch of lastPoint.changes) {
      if (ch?.path) files.add(ch.path)
    }
  }
  return [...files]
}

function oppositeProvider(currentId) {
  const available = listProviders().map((p) => p.id)
  if (currentId === 'codex' && available.includes('agy')) return 'agy'
  if (currentId === 'agy' && available.includes('codex')) return 'codex'
  return available.find((id) => id !== currentId) || currentId || 'codex'
}

function resolveChildProvider(parentProvider, requested) {
  const base = parentProvider || 'codex'
  if (!requested || requested === 'same') return base
  if (requested === 'other') return oppositeProvider(base)
  return getProvider(requested).id
}

function sanitizeSlug(text) {
  const cleaned = String(text || 'agent')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return cleaned || 'agent'
}

const RUNTIME_MODE_RANK = Object.freeze({
  ask: 1,
  auto: 2,
  full: 3,
})

const RUNTIME_MODE_ALIASES = Object.freeze({
  inherit: 'inherit',
  ask: 'ask',
  'approval-required': 'ask',
  auto: 'auto',
  'auto-accept-edits': 'auto',
  full: 'full',
  'full-access': 'full',
})

function normalizeRuntimeMode(raw) {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(RUNTIME_MODE_ALIASES, key)
    ? RUNTIME_MODE_ALIASES[key]
    : null
}

function resolveChildRuntimeMode(parentTask, requestedRaw) {
  const parentMode = normalizeRuntimeMode(parentTask?.chat?.mode) || 'ask'
  const effectiveParent = parentMode === 'inherit' ? 'ask' : parentMode
  const requested = normalizeRuntimeMode(requestedRaw)
  if (!requested || requested === 'inherit') {
    return effectiveParent
  }
  if (RUNTIME_MODE_RANK[requested] > RUNTIME_MODE_RANK[effectiveParent]) {
    throw Error(
      `请求的权限模式 (${requested}) 高于父会话当前权限 (${effectiveParent})，已拒绝（子 Agent 权限不可高于父会话）`,
    )
  }
  return requested
}

function resolveProviderDefaults(providerId) {
  const cfg = v.workspace.getConfiguration?.('remoteBridge')
  if (!cfg?.get || !providerId) return {}
  const model = String(cfg.get(providerId + 'Model', '') || '').trim()
  const effort = String(cfg.get(providerId + 'Effort', '') || '').trim()
  const out = {}
  if (model) out.model = model
  if (effort) out.effort = effort
  return out
}

function resolveRolePreset(role) {
  const cfg = v.workspace.getConfiguration?.('remoteBridge')
  const presets = cfg?.get?.('agentRolePresets', null)
  if (!presets || typeof presets !== 'object' || Array.isArray(presets) || !role) return null
  const exact = presets[role]
  if (exact && typeof exact === 'object') return exact
  const lower = String(role).toLowerCase()
  for (const [k, val] of Object.entries(presets)) {
    if (k.toLowerCase() === lower && val && typeof val === 'object') return val
  }
  return null
}

function isTaskActive(t) {
  return Boolean(
    t &&
      !t.removed &&
      (t.queued || t.lock || t.chat?.busy || t.chat?.switching || t.chat?.session?.goalActive),
  )
}

class Orchestrator {
  constructor(manager) {
    this.manager = manager
    this.waiters = new Map() // childId -> Set<{ resolve }>
    this.spawnCounts = new Map() // rootId -> count
  }

  config() {
    const cfg = v.workspace.getConfiguration?.('remoteBridge')
    const enabled = cfg?.get?.('enableOrchestration', true) !== false
    const maxDepthRaw = cfg?.get?.('maxAgentDepth', 2)
    const maxDepth = Number.isInteger(maxDepthRaw) ? Math.max(0, Math.min(5, maxDepthRaw)) : 2
    const maxSubRaw = cfg?.get?.('maxSubagentsPerTask', 6)
    const maxSubagents = Number.isInteger(maxSubRaw) ? Math.max(1, Math.min(20, maxSubRaw)) : 6
    return { enabled, maxDepth, maxSubagents }
  }

  isEnabledForTask(task) {
    const { enabled, maxDepth } = this.config()
    if (!enabled || maxDepth <= 0) return false
    const depth = task?.depth || 0
    return depth < maxDepth
  }

  scopeFor(task) {
    return task?.rootId || task?.id || task?.uri?.toString() || 'default'
  }

  onTaskSettled(task) {
    if (!task?.id) return
    if (task.parentId && !task.removed && this.manager.blackboard) {
      try {
        const info = this.summarizeChild(task)
        const parts = []
        if (info.state) parts.push(`状态: ${info.state}`)
        if (info.modifiedFiles?.length) parts.push(`改动文件: ${info.modifiedFiles.join(', ')}`)
        if (info.error) parts.push(`错误: ${String(info.error).slice(0, 300)}`)
        if (info.summary) parts.push(info.summary.slice(0, 800))
        if (parts.length) {
          this.manager.blackboard.post(this.scopeFor(task), {
            category: 'finding',
            key: `result/${sanitizeSlug(task.role || 'agent')}-${task.id.slice(0, 6)}`,
            content: parts.join('\n'),
            author: {
              id: task.id,
              role: task.role || 'agent',
              provider: info.provider,
            },
          })
        }
      } catch {}
    }
    const set = this.waiters.get(task.id)
    if (!set || !set.size) return
    this.waiters.delete(task.id)
    for (const waiter of set) {
      try {
        waiter.resolve(task)
      } catch {}
    }
  }

  childrenOf(parentId) {
    const out = []
    for (const t of this.manager.tasks.values()) {
      if (t.parentId === parentId && !t.removed) out.push(t)
    }
    return out
  }

  descendantsOf(parentId) {
    const out = []
    const queue = this.childrenOf(parentId)
    while (queue.length) {
      const cur = queue.shift()
      out.push(cur)
      for (const child of this.childrenOf(cur.id)) queue.push(child)
    }
    return out
  }

  async stopChildren(parentTask) {
    const children = this.descendantsOf(parentTask.id)
    for (const child of children) {
      if (isTaskActive(child)) {
        await this.manager.stop(child).catch(() => {})
      }
    }
  }

  summarizeChild(child) {
    const state = child.removed
      ? 'removed'
      : child.failure
        ? 'failed'
        : child.stopping
          ? 'stopped'
          : isTaskActive(child)
            ? 'running'
            : 'completed'
    const lastErr = child.failure
      ? child.events?.findLast?.((e) => e.type === 'error')?.text ||
        [...(child.events || [])].reverse().find((e) => e.type === 'error')?.text ||
        null
      : null
    return {
      agentId: child.id,
      role: child.role || 'agent',
      title: child.title,
      provider: child.provider || child.chat?.providerId || 'codex',
      isolation: child.tree ? 'worktree' : 'shared',
      runtimeMode: child.readonly ? 'readonly' : child.chat?.mode || 'ask',
      worktreePath: child.tree ? child.uri?.path : undefined,
      branch: child.tree?.name,
      state,
      summary: extractLastAssistantSummary(child),
      modifiedFiles: extractModifiedFiles(child),
      usage: child.chat?.session?.usage || null,
      durationMs: child.started ? Math.max(0, Date.now() - child.started) : 0,
      ...(lastErr ? { error: lastErr } : {}),
    }
  }

  async invoke(parentTask, toolName, args = {}) {
    if (!parentTask || parentTask.removed) throw Error('父会话已失效')
    switch (toolName) {
      case 'agent_spawn':
        return this.spawn(parentTask, args)
      case 'agent_wait':
        return this.wait(parentTask, args)
      case 'agent_message':
        return this.message(parentTask, args)
      case 'agent_stop':
        return this.stopChild(parentTask, args)
      case 'agent_review':
        return this.review(parentTask, args)
      case 'agent_board_read':
        return this.boardRead(parentTask, args)
      case 'agent_board_post':
        return this.boardPost(parentTask, args)
      default:
        throw Error('未知的编排工具：' + toolName)
    }
  }

  async spawn(parentTask, args = {}) {
    const { enabled, maxDepth, maxSubagents } = this.config()
    if (!enabled || maxDepth <= 0) {
      throw Error('多 Agent 编排已在设置中禁用（remoteBridge.enableOrchestration / maxAgentDepth）')
    }
    const parentDepth = parentTask.depth || 0
    if (parentDepth >= maxDepth) {
      throw Error(`已达到最大递归深度上限 (${maxDepth})，请直接完成当前任务`)
    }
    const rootId = parentTask.rootId || parentTask.id
    const currentCount = this.spawnCounts.get(rootId) || 0
    if (currentCount >= maxSubagents) {
      throw Error(`当前编排组子 Agent 数量已达上限 (${maxSubagents})`)
    }

    const role = typeof args.role === 'string' && args.role.trim() ? args.role.trim().slice(0, 40) : 'agent'
    const taskPrompt = typeof args.task === 'string' ? args.task.trim() : ''
    if (!taskPrompt) throw Error('agent_spawn 需要非空的 task 描述')

    const rolePreset = resolveRolePreset(role)
    const parentProvider = parentTask.provider || parentTask.chat?.providerId || 'codex'
    const requestedProvider =
      typeof args.provider === 'string' && args.provider.trim()
        ? args.provider.trim()
        : rolePreset?.provider || 'same'
    const childProvider = resolveChildProvider(parentProvider, requestedProvider)
    const providerDefaults = resolveProviderDefaults(childProvider)

    // Orthogonal T3-style model:
    // 1) isolation: 'shared' (default, file-lock protected) | 'worktree' (isolated git worktree)
    // 2) runtimeMode: 'inherit' (default) | 'ask' | 'auto' | 'full' (strictly <= parent; above parent is rejected)
    const rawIsolation =
      args.isolation ||
      (args.mode === 'worktree' || args.mode === 'shared' ? args.mode : null) ||
      rolePreset?.isolation ||
      (rolePreset?.mode === 'worktree' || rolePreset?.mode === 'shared' ? rolePreset.mode : null) ||
      'shared'
    const isolation = rawIsolation === 'worktree' ? 'worktree' : 'shared'

    const rawRuntimeMode =
      args.runtimeMode ||
      rolePreset?.runtimeMode ||
      (args.mode === 'readonly' || rolePreset?.mode === 'readonly' ? 'ask' : 'inherit')
    const childRuntimeMode = resolveChildRuntimeMode(parentTask, rawRuntimeMode)

    // If parent itself is an explicit user-opened readonly tab, child stays readonly and cannot create worktrees
    const childReadonly = Boolean(parentTask.readonly)
    const effectiveIsolation = childReadonly ? 'shared' : isolation

    let childUri = parentTask.uri
    let childTree = parentTask.tree

    if (effectiveIsolation === 'worktree') {
      const slug = sanitizeSlug(role)
      const created = await trees.createProgrammatic(this.manager, parentTask.base || parentTask.uri, {
        slug,
        confirm: false,
      })
      childUri = created.uri
      childTree = created.tree
    }

    const title =
      typeof args.title === 'string' && args.title.trim()
        ? args.title.trim().slice(0, 80)
        : `[${role}] ${taskPrompt.split('\n')[0].slice(0, 60)}`

    const child = this.manager.create(parentTask.base || parentTask.uri, {
      uri: childUri,
      tree: childTree,
      readonly: childReadonly,
      provider: childProvider,
      title,
      parentId: parentTask.id,
      rootId,
      depth: parentDepth + 1,
      role,
    })

    // Apply validated monotonic runtimeMode
    if (!child.readonly) {
      child.chat.mode = childRuntimeMode
      child.chat.sessionFull =
        childRuntimeMode === 'full' && Boolean(parentTask.chat?.sessionFull)
    }

    const desiredModel =
      (typeof args.model === 'string' && args.model.trim()) ||
      (typeof rolePreset?.model === 'string' && rolePreset.model.trim()) ||
      providerDefaults.model ||
      ''
    const desiredEffort =
      (typeof args.effort === 'string' && args.effort.trim()) ||
      (typeof rolePreset?.effort === 'string' && rolePreset.effort.trim()) ||
      providerDefaults.effort ||
      ''
    if (desiredModel || desiredEffort) {
      child.nextOptions = {
        ...(desiredModel ? { model: desiredModel } : {}),
        ...(desiredEffort ? { effort: desiredEffort } : {}),
      }
    }

    this.spawnCounts.set(rootId, currentCount + 1)

    // Auto-record delegation & file claims to shared blackboard so dashboard & siblings stay synced
    if (this.manager.blackboard) {
      try {
        const hasFiles = Array.isArray(args.files) && args.files.length > 0
        const desc =
          `派发给 ${childProvider} (${effectiveIsolation}/${childReadonly ? 'readonly' : childRuntimeMode}): ` +
          taskPrompt.split('\n')[0].slice(0, 220) +
          (hasFiles ? `\n关联文件: ${args.files.map(String).join(', ')}` : '')
        this.manager.blackboard.post(rootId, {
          category: hasFiles ? 'file_claim' : 'note',
          key: `spawn/${sanitizeSlug(role)}-${child.id.slice(0, 6)}`,
          content: desc,
          author: {
            id: parentTask.id,
            role: parentTask.role || 'coordinator',
            provider: parentProvider,
          },
        })
      } catch {}
    }

    const boardSummary = this.manager.blackboard?.summary(rootId)
    const filesHint =
      Array.isArray(args.files) && args.files.length
        ? '\nRelevant files:\n' + args.files.map((f) => '- ' + String(f)).join('\n')
        : ''
    const boardHint = boardSummary
      ? '\n\nShared orchestration blackboard:\n' + boardSummary
      : ''
    const fullPrompt =
      `[Subagent Role: ${role} | Isolation: ${effectiveIsolation} | RuntimeMode: ${childReadonly ? 'readonly' : childRuntimeMode} | Provider: ${childProvider}]\n` +
      taskPrompt +
      filesHint +
      boardHint +
      '\n\nReturn a concise, factual summary of your findings or changes when finished.'

    this.manager.enqueue(child, { type: 'ask', text: fullPrompt })
    this.manager.refresh()

    return {
      agentId: child.id,
      role,
      provider: childProvider,
      isolation: effectiveIsolation,
      runtimeMode: childReadonly ? 'readonly' : childRuntimeMode,
      worktreePath: effectiveIsolation === 'worktree' ? childUri?.path : undefined,
      branch: effectiveIsolation === 'worktree' ? childTree?.name : undefined,
      status: child.queued ? 'queued' : 'running',
    }
  }

  async wait(parentTask, args = {}) {
    const ids = Array.isArray(args.agentIds) ? args.agentIds.filter((x) => typeof x === 'string' && x) : []
    if (!ids.length) throw Error('agent_wait 需要至少一个 agentId')
    const waitMode = args.waitMode === 'any' ? 'any' : 'all'
    const timeoutSec = Number.isFinite(args.timeoutSec)
      ? Math.max(5, Math.min(1800, args.timeoutSec))
      : 600

    const children = ids.map((id) => {
      const child = this.manager.tasks.get(id)
      if (!child) throw Error('找不到子 Agent：' + id)
      return child
    })

    const waitOne = (child) => {
      if (!isTaskActive(child)) return Promise.resolve(child)
      return new Promise((resolve) => {
        let set = this.waiters.get(child.id)
        if (!set) {
          set = new Set()
          this.waiters.set(child.id, set)
        }
        const entry = { resolve }
        set.add(entry)
      })
    }

    // Critical anti-deadlock mechanism:
    // Release parent's concurrency slot while awaiting children, then immediately drain queue!
    parentTask.waitingForChild = true
    this.manager.refresh()
    this.manager.drain()

    let timedOut = false
    let timer
    try {
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve('timeout')
        }, timeoutSec * 1000)
        timer.unref?.()
      })

      const pendingPromises = children.map(waitOne)
      const joinPromise =
        waitMode === 'any' ? Promise.race(pendingPromises) : Promise.all(pendingPromises)

      await Promise.race([joinPromise, timeoutPromise])
    } finally {
      clearTimeout(timer)
      parentTask.waitingForChild = false
      this.manager.refresh()
    }

    return {
      timedOut,
      waitMode,
      results: children.map((c) => this.summarizeChild(c)),
    }
  }

  async message(parentTask, args = {}) {
    const id = typeof args.agentId === 'string' ? args.agentId : ''
    const msg = typeof args.message === 'string' ? args.message.trim() : ''
    if (!id || !msg) throw Error('agent_message 需要 agentId 和 message')
    const child = this.manager.tasks.get(id)
    if (!child || child.removed) throw Error('找不到目标子 Agent：' + id)
    if (child.parentId !== parentTask.id && child.rootId !== (parentTask.rootId || parentTask.id)) {
      throw Error('无权向非同一编排组的 Agent 发送消息')
    }
    if (isTaskActive(child)) {
      this.manager.enqueueFollowup(child, { type: 'ask', text: msg })
      return { agentId: child.id, status: 'queued_followup' }
    }
    this.manager.enqueue(child, { type: 'ask', text: msg })
    this.manager.refresh()
    return { agentId: child.id, status: child.queued ? 'queued' : 'running' }
  }

  async stopChild(parentTask, args = {}) {
    const id = typeof args.agentId === 'string' ? args.agentId : ''
    if (!id) throw Error('agent_stop 需要 agentId')
    const child = this.manager.tasks.get(id)
    if (!child || child.removed) return { agentId: id, stopped: false, reason: 'not_found' }
    if (child.parentId !== parentTask.id && child.rootId !== (parentTask.rootId || parentTask.id)) {
      throw Error('无权停止非同一编排组的 Agent')
    }
    await this.manager.stop(child)
    return { agentId: child.id, stopped: true }
  }

  async review(parentTask, args = {}) {
    const targetRef = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'current'
    const targetTask =
      targetRef === 'current' ? parentTask : this.manager.tasks.get(targetRef)
    if (!targetTask || targetTask.removed) {
      throw Error('找不到审查目标：' + targetRef)
    }

    const parentProvider = targetTask.provider || targetTask.chat?.providerId || 'codex'
    const reviewerProvider = resolveChildProvider(parentProvider, args.reviewer || 'other')
    const focus = typeof args.focus === 'string' && args.focus.trim() ? args.focus.trim() : ''

    let diffExcerpt = ''
    try {
      const patch = await trees.diffPatch(targetTask)
      if (patch && patch.trim()) {
        diffExcerpt =
          patch.length > 24000
            ? patch.slice(0, 24000) + '\n... [diff truncated, inspect files with remote_read]'
            : patch
      }
    } catch {
      // Non-git workspace or no diff available — reviewer can still inspect files via remote_read
    }

    const reviewPrompt = [
      'You are performing an independent adversarial code review.',
      `Target workspace: ${targetTask.uri?.path || '.'}`,
      focus ? `Review focus: ${focus}` : '',
      diffExcerpt
        ? 'Patch to review:\n```diff\n' + diffExcerpt + '\n```'
        : 'Inspect the recent changes in the workspace using remote_list / remote_read / remote_search.',
      'Report concrete findings grouped by severity (CRITICAL / HIGH / MEDIUM / LOW) with exact file paths, line numbers, reproduction/failure mechanism, and concrete fixes. If no real defects exist, explicitly say LGTM.',
    ]
      .filter(Boolean)
      .join('\n\n')

    const spawned = await this.spawn(parentTask, {
      role: 'reviewer',
      title: `[交叉审查 · ${reviewerProvider}] ${focus || targetTask.title}`.slice(0, 80),
      task: reviewPrompt + '\n\nDo not modify project files during review.',
      provider: reviewerProvider,
      isolation: 'shared',
      runtimeMode: 'ask',
    })

    // Point reviewer at targetTask's worktree if targetTask is in a worktree
    const reviewerTask = this.manager.tasks.get(spawned.agentId)
    if (reviewerTask && targetTask.uri && targetTask.uri !== reviewerTask.uri) {
      reviewerTask.uri = targetTask.uri
      reviewerTask.tree = targetTask.tree
    }

    const waited = await this.wait(parentTask, { agentIds: [spawned.agentId], waitMode: 'all' })
    const result = waited.results[0]
    if (this.manager.blackboard && result?.summary) {
      try {
        this.manager.blackboard.post(this.scopeFor(parentTask), {
          category: 'finding',
          key: `review/${reviewerProvider}-${spawned.agentId.slice(0, 6)}`,
          content:
            (focus ? `审查重点: ${focus}\n` : '') +
            result.summary.slice(0, 1200),
          author: {
            id: spawned.agentId,
            role: 'reviewer',
            provider: reviewerProvider,
          },
        })
      } catch {}
    }
    return {
      reviewerAgentId: spawned.agentId,
      reviewerProvider,
      target: targetRef,
      state: result?.state || 'unknown',
      review: result?.summary || '',
      usage: result?.usage || null,
      durationMs: result?.durationMs || 0,
      ...(result?.error ? { error: result.error } : {}),
    }
  }

  boardRead(parentTask, args = {}) {
    const scope = this.scopeFor(parentTask)
    const entries = this.manager.blackboard.read(scope, {
      category: typeof args.category === 'string' ? args.category : undefined,
    })
    return { scope, count: entries.length, entries }
  }

  boardPost(parentTask, args = {}) {
    const scope = this.scopeFor(parentTask)
    const entry = this.manager.blackboard.post(scope, {
      category: args.category,
      key: args.key,
      content: args.content,
      author: {
        id: parentTask.id,
        role: parentTask.role || 'coordinator',
        provider: parentTask.provider || parentTask.chat?.providerId || 'codex',
      },
    })
    return { scope, saved: true, entry }
  }
}

module.exports = {
  Orchestrator,
  ORCHESTRATION_TOOL_NAMES,
  isOrchestrationTool,
  buildOrchestrationTools,
  buildOrchestrationInstructions,
  oppositeProvider,
  resolveChildProvider,
  resolveProviderDefaults,
  resolveRolePreset,
  normalizeRuntimeMode,
  resolveChildRuntimeMode,
  RUNTIME_MODE_RANK,
  sanitizeSlug,
}
