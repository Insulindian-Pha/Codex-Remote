'use strict'
const assert = require('node:assert/strict')
const Module = require('node:module')

const configStore = {
  provider: 'codex',
  maxParallel: 3,
  enableOrchestration: true,
  background: false,
}

const makeUri = (p) => ({
  scheme: 'file',
  authority: '',
  path: p,
  fsPath: p,
  toString: () => 'file://' + p,
  with(patch) {
    return makeUri(patch.path ?? p)
  },
})

const rootUri = makeUri('/tmp/demo-steer')

const vscodeStub = {
  Uri: {
    file: makeUri,
    parse: (s) => makeUri(String(s).replace(/^file:\/\//, '')),
    joinPath: (base, ...parts) => makeUri([base.path.replace(/\/+$/, ''), ...parts].join('/')),
  },
  env: { remoteName: undefined },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: rootUri, name: 'demo-steer' }],
    textDocuments: [],
    getConfiguration: () => ({
      get: (k, d) => (Object.prototype.hasOwnProperty.call(configStore, k) ? configStore[k] : d),
      inspect: () => ({}),
    }),
    getWorkspaceFolder: () => ({ uri: rootUri, name: 'demo-steer' }),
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

const Sessions = require('./local/sessions')
const trees = require('./local/worktrees')
const { ArenaManager, summarizePatchStats } = require('./local/arena')

class SteerChat {
  constructor() {
    this.mode = 'auto'
    this.busy = false
    this.switching = false
    this.providerId = 'codex'
    this.steered = []
    this.asked = []
    this.session = {
      ready: true,
      threadId: 'thr-1',
      turn: null,
      client: {},
      operations: [{ path: 'src/app.js' }],
      points: [],
      provider: {
        id: 'codex',
        capabilities: { supportsSteer: true },
        steerTurn: async (_c, params) => {
          this.steered.push(params.text)
        },
      },
    }
  }
  currentHistoryId() {
    return this.session.threadId
  }
  showHome() {}
  close() {
    this.busy = false
  }
  async receive(m) {
    if (m.type === 'ready') return
    if (m.type === 'ask') {
      this.asked.push(m.text)
      this.busy = true
      this.session.turn = 'turn-' + this.asked.length
      this.task.emit('user', m.text)
      await new Promise((r) => setTimeout(r, 20))
      this.task.emit('end', 'Reply to: ' + m.text.slice(0, 40))
      this.session.turn = null
      this.busy = false
      this.task.emit('idle', '')
    }
  }
}

async function main() {
  // 1. Semantic worktree names & legacy UUID compatibility
  assert.equal(trees.isValidWorktreeName('codex-remote-12345678-1234-1234-1234-1234567890ab'), true)
  const semName = trees.makeWorktreeName('Arena Codex!')
  assert.match(semName, /^codex-remote-arena-codex-[a-f0-9]{8}$/)
  assert.equal(trees.isValidWorktreeName(semName), true)
  assert.equal(trees.isValidWorktreeName('malicious/../name'), false)

  // 2. Patch stats summary
  const sampleDiff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '+const x = 1',
    '+const y = 2',
    '-const old = 0',
    'diff --git a/b.js b/b.js',
    '+hello',
  ].join('\n')
  assert.deepEqual(summarizePatchStats(sampleDiff), { files: 2, insertions: 3, deletions: 1 })

  // 3. Running-turn Steer (Ctrl+Enter) & Follow-up Queue (Enter)
  const ctx = {
    globalState: { get: (_k, d) => d, update: async () => {} },
    workspaceState: { get: (_k, d) => d, update: async () => {} },
  }
  const manager = new Sessions(ctx, SteerChat, () => '')
  const t = manager.active
  manager.enqueue(t, { type: 'ask', text: 'First turn' })

  // Immediately while busy: steer once, then queue two follow-ups, remove one
  await manager.steerOrQueue(t, { type: 'ask', text: 'Use strict mode', steer: true })
  assert.deepEqual(t.chat.steered, ['Use strict mode'])

  await manager.steerOrQueue(t, { type: 'ask', text: 'Second turn queued' })
  await manager.steerOrQueue(t, { type: 'ask', text: 'Drop me' })
  assert.equal(t.followups.length, 2)
  manager.removeFollowup(t, 1)
  assert.equal(t.followups.length, 1)

  // Wait for first turn + auto-dispatched second turn to complete
  await new Promise((r) => setTimeout(r, 90))
  assert.deepEqual(t.chat.asked, ['First turn', 'Second turn queued'])
  assert.equal(t.followups.length, 0)

  // 4. Cross-engine handoff (Codex -> AGY)
  const handed = await manager.handoff(t, 'agy')
  assert.equal(handed.provider, 'agy')
  assert.equal(handed.handoffFrom, t.id)
  assert.equal(manager.active, handed)
  await new Promise((r) => setTimeout(r, 40))
  assert.match(handed.chat.asked[0], /Cross-Engine Handoff from codex -> agy/)
  assert.match(handed.chat.asked[0], /src\/app\.js/)

  // 5. Arena team template dispatch
  const arena = new ArenaManager(manager)
  const teamTask = manager.create(rootUri, { provider: 'codex' })
  const teamRes = await arena.startTeam(teamTask, 'implement-review Add rate limiter')
  assert.equal(teamRes.template, 'implement-review')
  assert.equal(teamRes.goal, 'Add rate limiter')
  await new Promise((r) => setTimeout(r, 40))
  assert.match(teamTask.chat.asked[0], /Implement & Adversarial Review/)
  assert.match(teamTask.chat.asked[0], /agent_review/)

  manager.dispose()
  console.log('Steer, follow-up queue, cross-engine handoff, semantic worktree and Arena team passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
