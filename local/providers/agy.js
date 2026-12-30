'use strict'
const AgyClient = require('./agy-client')
const { resolveAgyBinary } = require('./agy-bin')

const CAPABILITIES = Object.freeze({
  supportsDynamicTools: true,
  supportsRemoteSSH: true,
  supportsFork: true,
  supportsSteer: false,
  supportsGoals: true,
  supportsReasoningEffort: true,
  supportsFastTier: false,
  supportsBackgroundRelay: true,
  supportsImages: true,
})

const CLIENT_MODULE_PATH = require.resolve('./agy-client.js')

function extractConfig(configOrVscode) {
  if (!configOrVscode) return null
  if (typeof configOrVscode.inspect === 'function') {
    return configOrVscode
  }
  if (typeof configOrVscode.workspace?.getConfiguration === 'function') {
    return configOrVscode.workspace.getConfiguration('remoteBridge')
  }
  return null
}

class AgyProvider {
  constructor() {
    this.id = 'agy'
    this.name = 'agy'
    this.label = 'AGY (Antigravity)'
    this.settingKey = 'agyPath'
    this.capabilities = CAPABILITIES
    this.clientModulePath = CLIENT_MODULE_PATH
  }

  inspectBinarySettings(configOrVscode) {
    const cfg = extractConfig(configOrVscode)
    // Only honor machine/global settings to prevent untrusted workspace settings from hijacking executables.
    const bin = cfg?.inspect?.('agyPath')?.globalValue || 'agy'
    const node = cfg?.inspect?.('nodePath')?.globalValue || 'node'
    return { bin, node }
  }

  resolveBinary(configOrVscode, options = {}) {
    const { bin, node } = this.inspectBinarySettings(configOrVscode)
    return resolveAgyBinary(bin, { nodePath: node, ...options })
  }

  createClient({
    task,
    session,
    registry,
    config,
    exe,
    node,
    cwd,
    onEvent,
    invoke,
    promptContext,
    toolPromptContext,
  } = {}) {
    const inspected = this.inspectBinarySettings(config)
    const bin = config ? inspected.bin : exe || inspected.bin
    const nodeBin = config ? inspected.node : node || inspected.node
    const ctx = promptContext || toolPromptContext || null

    if (task && registry && (session?.recover || registry.enabled?.())) {
      return registry.client(
        task,
        session,
        bin,
        nodeBin,
        cwd,
        onEvent,
        invoke,
        this.id,
      )
    }

    return new AgyClient(bin, nodeBin, cwd, onEvent, invoke, {
      promptContext: ctx,
    })
  }

  async listModels(client) {
    const r = await client.request('model/list', { limit: 100 })
    const items = (r.data || [])
      .filter((x) => !x.hidden)
      .map((x) => ({
        id: x.model,
        label: x.displayName || x.model,
        default: x.defaultReasoningEffort || null,
        levels: (x.supportedReasoningEfforts || []).map((o) => o.reasoningEffort),
        recommended: Boolean(x.isDefault),
        fastTier: null,
        defaultTier: null,
      }))
    for (const m of items) {
      if (!m.levels.length) m.levels = [m.default]
    }
    return items
  }

  startTurn(client, { threadId, input, taskMode, options, selection }) {
    const opts = options ? { ...options } : {}
    delete opts.serviceTier
    return client.request('turn/start', {
      collaborationMode: {
        mode: taskMode === 'plan' ? 'plan' : 'default',
        settings: {
          model: selection?.model,
          reasoning_effort: selection?.effort ?? null,
          developer_instructions: null,
        },
      },
      threadId,
      ...opts,
      input,
    })
  }

  interruptTurn(client, { threadId, turnId }) {
    return client.request('turn/interrupt', { threadId, turnId })
  }

  steerTurn() {
    return Promise.reject(
      Error('AGY 暂不支持在运行中引导，请等待本轮结束或先停止当前轮次'),
    )
  }

  async readThread(client, threadId) {
    const r = await client.request('thread/read', { threadId, includeTurns: true })
    return r.thread.turns
  }

  getGoal(client, threadId) {
    if (!client?.request) return Promise.resolve({ goal: null, supported: true })
    return client.request('thread/goal/get', { threadId })
  }

  setGoal(client, { threadId, status, objective } = {}) {
    if (!client?.request) return Promise.resolve({ goal: null, supported: true })
    const params = { threadId, origin: 'user', status }
    if (objective !== undefined) params.objective = objective
    return client.request('thread/goal/set', params)
  }
}

AgyProvider.CAPABILITIES = CAPABILITIES
AgyProvider.clientModulePath = CLIENT_MODULE_PATH

module.exports = {
  AgyProvider,
  CAPABILITIES,
  clientModulePath: CLIENT_MODULE_PATH,
}
