'use strict'
const Client = require('../client')
const { resolveCodexBinary } = require('./codex-bin')

const CAPABILITIES = Object.freeze({
  supportsDynamicTools: true,
  supportsRemoteSSH: true,
  supportsFork: true,
  supportsSteer: true,
  supportsGoals: true,
  supportsReasoningEffort: true,
  supportsFastTier: true,
  supportsBackgroundRelay: true,
  supportsImages: true,
})

class CodexProvider {
  constructor() {
    this.id = 'codex'
    this.label = 'Codex'
    this.capabilities = CAPABILITIES
  }

  inspectBinarySettings(config) {
    // Only honor machine/global settings to prevent untrusted workspace settings from hijacking executables.
    const bin = config?.inspect?.('codexPath')?.globalValue || 'codex'
    const node = config?.inspect?.('nodePath')?.globalValue || 'node'
    return { bin, node }
  }

  resolveBinary(config, options = {}) {
    const { bin, node } = this.inspectBinarySettings(config)
    return resolveCodexBinary(bin, { nodePath: node, ...options })
  }

  createClient({ task, session, registry, config, cwd, onEvent, invoke, promptContext }) {
    const { bin, node } = this.inspectBinarySettings(config)
    if (task && registry) {
      return registry.client(task, session, bin, node, cwd, onEvent, invoke)
    }
    return new Client(bin, node, cwd, onEvent, invoke, { promptContext })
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
        recommended: x.isDefault,
        fastTier:
          x.serviceTiers?.find((t) => ['priority', 'fast'].includes(t.id))?.id ??
          (x.additionalSpeedTiers?.includes('fast') ? 'priority' : null),
        defaultTier: x.defaultServiceTier,
      }))
    for (const m of items) {
      if (!m.levels.length) m.levels = [m.default]
    }
    return items
  }

  startTurn(client, { threadId, input, taskMode, options, selection }) {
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
      ...options,
      input,
    })
  }

  interruptTurn(client, { threadId, turnId }) {
    return client.request('turn/interrupt', { threadId, turnId })
  }

  steerTurn(client, { threadId, expectedTurnId, text }) {
    return client.request('turn/steer', {
      threadId,
      expectedTurnId,
      input: [{ type: 'text', text, text_elements: [] }],
    })
  }

  async readThread(client, threadId) {
    const r = await client.request('thread/read', { threadId, includeTurns: true })
    return r.thread.turns
  }

  getGoal(client, threadId) {
    return client.request('thread/goal/get', { threadId })
  }

  setGoal(client, { threadId, status, objective }) {
    const params = { threadId, origin: 'user', status }
    if (objective !== undefined) params.objective = objective
    return client.request('thread/goal/set', params)
  }
}

module.exports = { CodexProvider, CAPABILITIES }
