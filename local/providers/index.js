'use strict'
const { CodexProvider } = require('./codex')

const registry = new Map()

function registerProvider(provider) {
  if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) {
    throw Error('Provider must define a non-empty string id')
  }
  registry.set(provider.id, provider)
  return provider
}

function ensureBuiltins() {
  if (!registry.has('codex')) {
    registerProvider(new CodexProvider())
  }
  if (!registry.has('agy')) {
    try {
      const agyMod = require('./agy')
      const AgyProvider = agyMod.AgyProvider || agyMod
      if (typeof AgyProvider === 'function') {
        registerProvider(new AgyProvider())
      } else if (AgyProvider && typeof AgyProvider.id === 'string') {
        registerProvider(AgyProvider)
      }
    } catch (e) {
      if (e?.code !== 'MODULE_NOT_FOUND') throw e
    }
  }
}

function getProvider(name = 'codex') {
  ensureBuiltins()
  const id = typeof name === 'string' && name.trim() ? name.trim() : 'codex'
  const found = registry.get(id)
  if (!found) throw Error('未知的 AI 提供者：' + id)
  return found
}

function listProviders() {
  ensureBuiltins()
  return [...registry.values()].map((p) => ({
    id: p.id,
    label: p.label,
    capabilities: p.capabilities,
  }))
}

function resolveProviderName(config) {
  ensureBuiltins()
  const raw = config?.get?.('provider', 'codex')
  if (typeof raw === 'string' && registry.has(raw.trim())) {
    return raw.trim()
  }
  return 'codex'
}

ensureBuiltins()

module.exports = {
  registerProvider,
  getProvider,
  listProviders,
  resolveProviderName,
  CodexProvider,
}
