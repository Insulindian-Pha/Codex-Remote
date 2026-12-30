'use strict'
const assert = require('node:assert/strict')
const Module = require('node:module')

// Lightweight vscode stub for unit testing Sessions + Orchestrator + Blackboard
const configStore = {
  provider: 'codex',
  maxParallel: 1,
  enableOrchestration: true,
  maxAgentDepth: 2,
  maxSubagentsPerTask: 6,
  background: false,
}

const makeUri = (p) => ({
  scheme: 'file',
  authority: '',
  path: p,
  fsPath: p,
  toString: () => 'file://' + p,
  with(patch) {
    const nextPath = patch.path ?? p
    return makeUri(nextPath)
  },
})

const rootUri = makeUri('/tmp/demo-project')

const vscodeStub = {
  Uri: {
    file: makeUri,
    parse: (s) => makeUri(String(s).replace(/^file:\/\//, '')),
    joinPath: (base, ...parts) => makeUri([base.path.replace(/\/+$/, ''), ...parts].join('/')),
  },
  env: { remoteName: undefined },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: rootUri, name: 'demo-project' }],
    textDocuments: [],
    getConfiguration: () => ({
      get: (k, d) => (Object.prototype.hasOwnProperty.call(configStore, k) ? configStore[k] : d),
      inspect: () => ({}),
    }),
    getWorkspaceFolder: () => ({ uri: rootUri, name: 'demo-project' }),
  },
  window: {
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showQuickPick: async () => undefined,
    showInputBox: async () => undefined,
  },
  commands: {
    executeCommand: async () => undefined,
  },
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub
  return origLoad.apply(this, arguments)
}

const Client = require('./local/client')
const { buildRemoteTools } = require('./local/providers/mcp-bridge')
const { Blackboard } = require('./local/blackboard')
const {
  buildOrchestrationTools,
  oppositeProvider,
  resolveChildProvider,
} = require('./local/orchestrator')
const Sessions = require('./local/sessions')

class FakeChat {
  constructor() {
    this.mode = 'auto'
    this.busy = false
    this.switching = false
    this.providerId = 'codex'
    this.session = { ready: true, operations: [], points: [], usage: { totalTokens: 42 } }
    this.prompts = []
  }
  currentHistoryId() {
    return this.task?.id
  }
  showHome() {}
  close() {
    this.busy = false
  }
  async receive(m) {
    if (m.type === 'ready') return
    if (m.type === 'stop') {
      this.busy = false
      this.task.emit('idle', '')
      return
    }
    if (m.type === 'ask') {
      this.prompts.push(m.text)
      this.busy = true
      await new Promise((r) => setTimeout(r, 15))
      if (!this.busy) return
      this.task.emit('end', `Done by ${this.task.provider}/${this.task.role || 'main'}: ${m.text.slice(0, 60)}`)
      this.busy = false
      this.task.emit('idle', '')
    }
  }
}

async function main() {
  // 1. Tool injection (default 5 tools vs orchestration 12 tools)
  assert.equal(Client.buildTools(null).length, 5)
  assert.equal(Client.buildTools({ orchestration: true }).length, 12)
  assert.equal(buildRemoteTools(null).length, 5)
  assert.equal(buildRemoteTools({ orchestration: true }).length, 12)
  assert.equal(buildOrchestrationTools().length, 7)

  // 2. Cross-engine resolution
  assert.equal(oppositeProvider('codex'), 'agy')
  assert.equal(oppositeProvider('agy'), 'codex')
  assert.equal(resolveChildProvider('codex', 'other'), 'agy')
  assert.equal(resolveChildProvider('agy', 'other'), 'codex')
  assert.equal(resolveChildProvider('codex', 'same'), 'codex')

  // 3. Blackboard operations
  const board = new Blackboard()
  let notified = 0
  const unsub = board.subscribe(() => notified++)
  board.post('root-1', { category: 'contract', key: 'api/v1', content: 'GET /health -> 200', author: { role: 'coder', provider: 'codex' } })
  board.post('root-1', { category: 'finding', key: 'bug/1', content: 'Missing null check' })
  assert.equal(notified, 2)
  assert.equal(board.read('root-1').length, 2)
  assert.equal(board.read('root-1', { category: 'contract' }).length, 1)
  assert.match(board.summary('root-1'), /api\/v1/)
  unsub()

  // 4. Orchestrator spawn + anti-deadlock agent_wait with maxParallel=1!
  const ctx = {
    globalState: { get: (_k, d) => d, update: async () => {} },
    workspaceState: { get: (_k, d) => d, update: async () => {} },
  }
  const manager = new Sessions(ctx, FakeChat, () => '')
  const parent = manager.active
  parent.provider = 'codex'
  parent.chat.busy = true // Parent occupies the ONLY slot (maxParallel = 1)!
  parent.inTurn = true

  // Post to blackboard before spawning child
  await manager.orchestrator.invoke(parent, 'agent_board_post', {
    category: 'contract',
    key: 'schema/user',
    content: '{ id: string }',
  })
  const boardRead = await manager.orchestrator.invoke(parent, 'agent_board_read', { category: 'contract' })
  assert.equal(boardRead.count, 1)

  // Spawn child on opposite engine ("other" -> agy) with T3-style orthogonal isolation + runtimeMode
  const spawned = await manager.orchestrator.invoke(parent, 'agent_spawn', {
    role: 'researcher',
    task: 'Inspect schema/user usage',
    provider: 'other',
    isolation: 'shared',
    runtimeMode: 'approval-required', // alias for 'ask', narrower than parent's 'auto'
  })
  assert.equal(spawned.provider, 'agy')
  assert.equal(spawned.isolation, 'shared')
  assert.equal(spawned.runtimeMode, 'ask')
  assert.equal(manager.tasks.get(spawned.agentId).readonly, false) // Narrowing pauses for approval, NOT readonly!
  assert.equal(spawned.status, 'queued') // Because maxParallel=1 and parent is busy!

  // Parent calls agent_wait -> MUST release slot (waitingForChild=true) so child runs and completes!
  const waited = await manager.orchestrator.invoke(parent, 'agent_wait', {
    agentIds: [spawned.agentId],
    waitMode: 'all',
    timeoutSec: 5,
  })
  assert.equal(waited.timedOut, false)
  assert.equal(waited.results.length, 1)
  assert.equal(waited.results[0].state, 'completed')
  assert.equal(waited.results[0].provider, 'agy')
  assert.match(waited.results[0].summary, /Done by agy\/researcher/)
  assert.equal(parent.waitingForChild, false)

  // Verify blackboard summary was injected into child's prompt AND auto-recorded spawn + result!
  const childTask = manager.tasks.get(spawned.agentId)
  assert.match(childTask.chat.prompts[0], /schema\/user/)
  const boardAfter = manager.blackboard.read(parent.rootId)
  assert.ok(boardAfter.some((e) => e.key.startsWith('spawn/researcher-')), 'Expected auto spawn entry on blackboard')
  assert.ok(boardAfter.some((e) => e.key.startsWith('result/researcher-')), 'Expected auto result entry on blackboard')

  // 5. agent_message reuses existing child context
  const msgRes = await manager.orchestrator.invoke(parent, 'agent_message', {
    agentId: spawned.agentId,
    message: 'Check edge case 2',
  })
  assert.ok(['queued', 'running'].includes(msgRes.status))
  const waited2 = await manager.orchestrator.invoke(parent, 'agent_wait', {
    agentIds: [spawned.agentId],
    timeoutSec: 5,
  })
  assert.equal(waited2.results[0].state, 'completed')
  assert.equal(childTask.chat.prompts.length, 2)

  // 6. Monotonic permission guardrails (T3 Code iron rule: above parent is REJECTED)
  // Parent is 'auto' -> requesting 'full' or 'full-access' MUST be rejected!
  await assert.rejects(
    () =>
      manager.orchestrator.invoke(parent, 'agent_spawn', {
        role: 'coder',
        task: 'Escalate to full',
        runtimeMode: 'full',
      }),
    /高于父会话当前权限/,
  )
  await assert.rejects(
    () =>
      manager.orchestrator.invoke(parent, 'agent_spawn', {
        role: 'coder',
        task: 'Escalate via alias',
        runtimeMode: 'full-access',
      }),
    /高于父会话当前权限/,
  )

  // Parent is explicit readonly tab -> child stays readonly
  const readonlyParent = manager.create(rootUri, { readonly: true, provider: 'codex' })
  const forcedChild = await manager.orchestrator.invoke(readonlyParent, 'agent_spawn', {
    role: 'coder',
    task: 'Try to write',
    isolation: 'shared',
  })
  assert.equal(forcedChild.runtimeMode, 'readonly')
  assert.equal(manager.tasks.get(forcedChild.agentId).readonly, true)

  // 7. Depth guardrail
  const deepTask = manager.create(rootUri, { depth: 2, provider: 'codex' })
  assert.equal(manager.orchestrator.isEnabledForTask(deepTask), false)
  await assert.rejects(
    () => manager.orchestrator.invoke(deepTask, 'agent_spawn', { role: 'x', task: 'y' }),
    /递归深度上限/,
  )

  // 8. agent_review cross-engine adversarial review
  const reviewRes = await manager.orchestrator.invoke(parent, 'agent_review', {
    target: 'current',
    reviewer: 'other',
    focus: 'concurrency safety',
  })
  assert.equal(reviewRes.reviewerProvider, 'agy')
  assert.equal(reviewRes.state, 'completed')
  assert.match(reviewRes.review, /Done by agy\/reviewer/)

  // 9. agent_stop stops child cleanly
  const stopTarget = await manager.orchestrator.invoke(parent, 'agent_spawn', {
    role: 'tester',
    task: 'Long task',
    isolation: 'shared',
    runtimeMode: 'inherit',
  })
  assert.equal(stopTarget.runtimeMode, 'auto') // inherited from parent
  const stopRes = await manager.orchestrator.invoke(parent, 'agent_stop', {
    agentId: stopTarget.agentId,
  })
  assert.equal(stopRes.stopped, true)

  // 10. Provider default models & role presets routing (T3 orthogonal isolation + runtimeMode)
  configStore.codexModel = 'gpt-6.3-astra'
  configStore.codexEffort = 'high'
  configStore.agyModel = 'gemini-4-neon'
  configStore.agyEffort = 'medium'
  configStore.agentRolePresets = {
    coder: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', isolation: 'shared', runtimeMode: 'inherit' },
    researcher: { provider: 'agy', effort: 'low', isolation: 'shared', runtimeMode: 'ask' },
  }
  const presetCoder = await manager.orchestrator.invoke(parent, 'agent_spawn', {
    role: 'coder',
    task: 'Implement feature X',
  })
  assert.equal(presetCoder.provider, 'codex')
  assert.equal(presetCoder.isolation, 'shared')
  assert.equal(presetCoder.runtimeMode, 'auto')
  assert.deepEqual(manager.tasks.get(presetCoder.agentId).nextOptions, {
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
  })
  const presetResearcher = await manager.orchestrator.invoke(parent, 'agent_spawn', {
    role: 'researcher',
    task: 'Read docs',
  })
  assert.equal(presetResearcher.provider, 'agy')
  assert.equal(presetResearcher.isolation, 'shared')
  assert.equal(presetResearcher.runtimeMode, 'ask')
  assert.deepEqual(manager.tasks.get(presetResearcher.agentId).nextOptions, {
    model: 'gemini-4-neon',
    effort: 'low',
  })
  delete configStore.codexModel
  delete configStore.codexEffort
  delete configStore.agyModel
  delete configStore.agyEffort
  delete configStore.agentRolePresets

  manager.dispose()
  console.log('Orchestrator, blackboard, anti-deadlock wait, guardrails and cross-engine review passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
