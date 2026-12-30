'use strict'
const assert = require('node:assert/strict')
const Module = require('node:module')

const configStore = {
  codexModel: '',
  codexEffort: '',
  agyModel: '',
  agyEffort: '',
  agentRolePresets: {},
}

let pickQueue = []
const infos = []

const vscodeStub = {
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
  workspace: {
    getConfiguration: () => ({
      get: (k, d) => (Object.prototype.hasOwnProperty.call(configStore, k) ? configStore[k] : d),
      update: async (k, val) => {
        configStore[k] = val
      },
      inspect: () => ({}),
    }),
  },
  window: {
    withProgress: async (_opts, fn) => fn(),
    showQuickPick: async (items) => {
      const selector = pickQueue.shift()
      if (typeof selector === 'function') return selector(items)
      return items[selector]
    },
    showInputBox: async () => undefined,
    showInformationMessage: (msg) => infos.push(msg),
    showWarningMessage: (msg) => infos.push('WARN:' + msg),
  },
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub
  return origLoad.apply(this, arguments)
}

const {
  configureModels,
  getCachedModels,
  setCachedModels,
  clearModelCache,
} = require('./local/model-config')

async function main() {
  clearModelCache()
  const persisted = new Map()
  const fakeGlobalState = {
    get: (k, d) => (persisted.has(k) ? persisted.get(k) : d),
    update: async (k, val) => {
      persisted.set(k, val)
    },
  }
  setCachedModels(fakeGlobalState, 'codex', [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', levels: ['low', 'medium', 'high'], recommended: true },
  ])
  clearModelCache()
  // Should restore instantly from persistent globalState cache even after restart
  const restored = getCachedModels(fakeGlobalState, 'codex')
  assert.equal(restored.length, 1)
  assert.equal(restored[0].id, 'gpt-6.3-astra')

  // Fake manager with pre-populated catalogs for both codex and agy
  const fakeManager = {
    ctx: { globalState: fakeGlobalState },
    tasks: new Map([
      [
        't1',
        {
          provider: 'codex',
          chat: {
            session: {
              ready: true,
              providerId: 'codex',
              client: { dead: null },
              catalog: [
                { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', levels: ['low', 'medium', 'high'], recommended: true },
              ],
            },
          },
        },
      ],
      [
        't2',
        {
          provider: 'agy',
          chat: {
            session: {
              ready: true,
              providerId: 'agy',
              client: { dead: null },
              catalog: [
                { id: 'gemini-4-neon', label: 'Gemini 4 Neon', levels: ['low', 'medium', 'high'], recommended: true },
              ],
            },
          },
        },
      ],
    ]),
  }

  // 1. Configure Codex default model & effort
  pickQueue = [
    (items) => items.find((i) => i.action === 'codex'),
    (items) => items.find((i) => i.modelId === 'gpt-6.3-astra'),
    (items) => items.find((i) => i.effort === 'high'),
  ]
  assert.equal(await configureModels(fakeManager), true)
  assert.equal(configStore.codexModel, 'gpt-6.3-astra')
  assert.equal(configStore.codexEffort, 'high')

  // 2. Configure reviewer role preset -> AGY + gemini-4-neon + medium + shared/ask
  pickQueue = [
    (items) => items.find((i) => i.action === 'roles'),
    (items) => items.find((i) => i.role === 'reviewer'),
    (items) => items.find((i) => i.providerId === 'agy'),
    (items) => items.find((i) => i.modelId === 'gemini-4-neon'),
    (items) => items.find((i) => i.effort === 'medium'),
    (items) => items.find((i) => i.isolation === 'shared'),
    (items) => items.find((i) => i.runtimeMode === 'ask'),
  ]
  assert.equal(await configureModels(fakeManager), true)
  assert.deepEqual(configStore.agentRolePresets.reviewer, {
    provider: 'agy',
    model: 'gemini-4-neon',
    effort: 'medium',
    isolation: 'shared',
    runtimeMode: 'ask',
  })

  // 3. Reset all
  pickQueue = [(items) => items.find((i) => i.action === 'reset')]
  assert.equal(await configureModels(fakeManager), true)
  assert.equal(configStore.codexModel, '')
  assert.deepEqual(configStore.agentRolePresets, {})

  console.log('Interactive model & role preset configurator passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
