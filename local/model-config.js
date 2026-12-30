'use strict'
const v = require('vscode')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { getProvider, listProviders } = require('./providers')

const BUILTIN_ROLES = [
  { id: 'researcher', desc: '只读调研、搜代码、分析架构' },
  { id: 'coder', desc: '核心编码与模块实现' },
  { id: 'reviewer', desc: '跨引擎对抗代码审查' },
  { id: 'tester', desc: '编写并运行测试验证' },
]

const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh']
const CACHE_KEY = 'bridge.modelCatalogCache.v1'
const CACHE_STALE_MS = 10 * 60 * 1000 // 10 minutes

const memoryCache = new Map() // providerId -> { items, updatedAt }
const inFlight = new Map() // providerId -> Promise<items>

function getGlobalState(ctxOrState, manager) {
  if (ctxOrState && typeof ctxOrState.get === 'function') return ctxOrState
  if (ctxOrState?.globalState && typeof ctxOrState.globalState.get === 'function') {
    return ctxOrState.globalState
  }
  if (manager?.ctx?.globalState && typeof manager.ctx.globalState.get === 'function') {
    return manager.ctx.globalState
  }
  return null
}

function getCachedEntry(ctxOrState, providerId, manager) {
  const mem = memoryCache.get(providerId)
  if (mem?.items?.length) return mem
  const gs = getGlobalState(ctxOrState, manager)
  const stored = gs?.get?.(CACHE_KEY, null)
  const entry = stored && typeof stored === 'object' ? stored[providerId] : null
  if (entry && Array.isArray(entry.items) && entry.items.length) {
    memoryCache.set(providerId, entry)
    return entry
  }
  return null
}

function getCachedModels(ctxOrState, providerId, manager) {
  const entry = getCachedEntry(ctxOrState, providerId, manager)
  return entry ? entry.items : null
}

function setCachedModels(ctxOrState, providerId, items, manager) {
  if (!providerId || !Array.isArray(items) || !items.length) return
  const entry = { items, updatedAt: Date.now() }
  memoryCache.set(providerId, entry)
  const gs = getGlobalState(ctxOrState, manager)
  if (gs && typeof gs.update === 'function') {
    const prev = gs.get(CACHE_KEY, {})
    const next = prev && typeof prev === 'object' ? { ...prev } : {}
    next[providerId] = entry
    Promise.resolve(gs.update(CACHE_KEY, next)).catch(() => {})
  }
}

function clearModelCache() {
  memoryCache.clear()
  inFlight.clear()
}

async function fetchProviderModels(providerId, manager, { ctx, force = false } = {}) {
  const provider = getProvider(providerId)

  if (!force) {
    const cached = getCachedEntry(ctx, provider.id, manager)
    if (cached?.items?.length) {
      // Silently refresh in background if stale
      if (Date.now() - (cached.updatedAt || 0) > CACHE_STALE_MS && !inFlight.has(provider.id)) {
        fetchProviderModels(provider.id, manager, { ctx, force: true }).catch(() => {})
      }
      return cached.items
    }
  }

  if (inFlight.has(provider.id)) {
    return inFlight.get(provider.id)
  }

  const run = (async () => {
    // 1. Reuse an already-initialized session for this provider if available
    if (manager?.tasks) {
      for (const t of manager.tasks.values()) {
        const s = t.chat?.session
        if (!s?.ready || !s.client || s.client.dead) continue
        const sid = s.providerId || s.provider?.id || t.provider
        if (sid !== provider.id) continue
        if (!force && Array.isArray(s.catalog) && s.catalog.length) {
          setCachedModels(ctx, provider.id, s.catalog, manager)
          return s.catalog
        }
        try {
          const items = await provider.listModels(s.client)
          if (Array.isArray(items) && items.length) {
            s.catalog = items
            setCachedModels(ctx, provider.id, items, manager)
            return items
          }
        } catch {}
      }
    }

    // 2. Otherwise start a short-lived isolated client to query live model/list
    const cfg = v.workspace.getConfiguration('remoteBridge')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-models-'))
    const emptyCwd = path.join(tmpDir, 'empty')
    fs.mkdirSync(emptyCwd)
    let client = null
    try {
      client = provider.createClient({
        config: cfg,
        cwd: emptyCwd,
        onEvent: () => {},
        invoke: async () => '',
      })
      await client.start(undefined, undefined, null, null)
      const items = await provider.listModels(client)
      const list = Array.isArray(items) ? items : []
      if (list.length) setCachedModels(ctx, provider.id, list, manager)
      return list
    } finally {
      try {
        await client?.close?.()
      } catch {}
      fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 }, () => {})
    }
  })()

  inFlight.set(provider.id, run)
  try {
    return await run
  } finally {
    if (inFlight.get(provider.id) === run) inFlight.delete(provider.id)
  }
}

function prefetchModels(ctx, manager, delayMs = 1500) {
  const timer = setTimeout(() => {
    const providers = listProviders()
    for (const p of providers) {
      fetchProviderModels(p.id, manager, { ctx, force: true }).catch(() => {})
    }
  }, delayMs)
  timer.unref?.()
  return timer
}

async function pickModelAndEffort(providerId, manager, current = {}, forceRefresh = false) {
  const provider = getProvider(providerId)
  let items = !forceRefresh ? getCachedModels(null, providerId, manager) : null
  if (!items || !items.length) {
    try {
      items = await v.window.withProgress(
        {
          location: v.ProgressLocation?.Notification ?? 15,
          title: `正在拉取 ${provider.label} 可用模型列表…`,
          cancellable: false,
        },
        () => fetchProviderModels(providerId, manager, { force: forceRefresh }),
      )
    } catch (e) {
      items = []
      v.window.showWarningMessage(
        `无法自动拉取 ${provider.label} 模型列表（${e.message}），可改为手动输入模型 ID。`,
      )
    }
  }

  const modelChoices = [
    {
      label: '$(sparkle) 使用 CLI 默认模型',
      description: '清空手动覆盖，沿用本机默认配置',
      modelId: '',
      levels: FALLBACK_EFFORTS,
    },
    ...items.map((m) => ({
      label: m.label || m.id,
      description:
        m.id +
        (m.recommended ? ' · 推荐' : '') +
        (current.model === m.id ? ' · 当前' : ''),
      detail: m.levels?.length ? '支持推理强度：' + m.levels.filter(Boolean).join(', ') : undefined,
      modelId: m.id,
      levels: (m.levels || []).filter(Boolean),
    })),
    {
      label: '$(refresh) 重新拉取最新模型列表',
      description: '绕过缓存，立即向本机 CLI 重新查询',
      refresh: true,
    },
    {
      label: '$(edit) 手动输入自定义模型 ID…',
      description: '输入任意模型 ID',
      custom: true,
      levels: FALLBACK_EFFORTS,
    },
  ]

  const chosenModel = await v.window.showQuickPick(modelChoices, {
    title: `选择 ${provider.label} 模型`,
    placeHolder: current.model ? `当前：${current.model}` : '选择要使用的模型',
    matchOnDescription: true,
  })
  if (!chosenModel) return null
  if (chosenModel.refresh) {
    return pickModelAndEffort(providerId, manager, current, true)
  }

  let modelId = chosenModel.modelId
  if (chosenModel.custom) {
    const typed = await v.window.showInputBox({
      title: `输入 ${provider.label} 模型 ID`,
      value: current.model || '',
      placeHolder: providerId === 'codex' ? '例如 gpt-6.3-astra' : '例如 gemini-4-neon',
    })
    if (typed === undefined) return null
    modelId = typed.trim()
  }

  const levels = chosenModel.levels?.length ? chosenModel.levels : FALLBACK_EFFORTS
  const effortChoices = [
    {
      label: '使用默认推理强度',
      description: '留空',
      effort: '',
    },
    ...levels.map((lv) => ({
      label: lv,
      description: current.effort === lv ? '当前' : '',
      effort: lv,
    })),
  ]

  const chosenEffort = await v.window.showQuickPick(effortChoices, {
    title: `选择 ${provider.label} 推理强度`,
    placeHolder: current.effort ? `当前：${current.effort}` : '选择推理强度（可选）',
  })
  if (!chosenEffort) return null

  return { model: modelId, effort: chosenEffort.effort }
}

async function configureProviderDefault(providerId, manager) {
  const cfg = v.workspace.getConfiguration('remoteBridge')
  const current = {
    model: String(cfg.get(providerId + 'Model', '') || '').trim(),
    effort: String(cfg.get(providerId + 'Effort', '') || '').trim(),
  }
  const result = await pickModelAndEffort(providerId, manager, current)
  if (!result) return false
  const target = v.ConfigurationTarget?.Global ?? true
  await cfg.update(providerId + 'Model', result.model, target)
  await cfg.update(providerId + 'Effort', result.effort, target)
  const provider = getProvider(providerId)
  const summary = [result.model || '默认模型', result.effort || '默认强度'].join(' · ')
  v.window.showInformationMessage(`已保存 ${provider.label} 默认配置：${summary}`)
  return true
}

async function configureRolePresets(manager) {
  const cfg = v.workspace.getConfiguration('remoteBridge')
  const raw = cfg.get('agentRolePresets', {})
  const presets = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}

  const existingKeys = new Set(Object.keys(presets))
  const roleItems = BUILTIN_ROLES.map((r) => {
    existingKeys.delete(r.id)
    const p = presets[r.id]
    return {
      role: r.id,
      label: r.id,
      description: p
        ? `${p.provider || '跟随父级'} · ${p.model || '默认模型'} · ${p.effort || '默认强度'} · ${p.isolation || 'shared'} / ${p.runtimeMode || 'inherit'}`
        : r.desc,
    }
  })
  for (const extra of existingKeys) {
    const p = presets[extra]
    roleItems.push({
      role: extra,
      label: extra,
      description: p
        ? `${p.provider || '跟随父级'} · ${p.model || '默认模型'} · ${p.effort || '默认强度'} · ${p.isolation || 'shared'} / ${p.runtimeMode || 'inherit'}`
        : '自定义角色',
    })
  }
  roleItems.push({
    custom: true,
    label: '$(add) 自定义角色名…',
    description: '例如 architect / security / docs',
  })

  const chosenRole = await v.window.showQuickPick(roleItems, {
    title: '选择要配置的子 Agent 角色预设',
    placeHolder: '不同角色可绑定不同的 AI 引擎与模型',
  })
  if (!chosenRole) return false

  let role = chosenRole.role
  if (chosenRole.custom) {
    const typed = await v.window.showInputBox({
      title: '输入子 Agent 角色名',
      placeHolder: '例如 architect、security、docs',
    })
    if (!typed || !typed.trim()) return false
    role = typed.trim()
  }

  const prev = presets[role] || {}
  const providers = listProviders()
  const provChoices = [
    ...providers.map((p) => ({
      label: p.label,
      description: prev.provider === p.id ? '当前' : p.id,
      providerId: p.id,
    })),
    ...(presets[role]
      ? [{ label: '$(trash) 删除此角色预设', description: '恢复默认路由', remove: true }]
      : []),
  ]

  const chosenProv = await v.window.showQuickPick(provChoices, {
    title: `为角色「${role}」选择 AI 引擎`,
  })
  if (!chosenProv) return false

  const target = v.ConfigurationTarget?.Global ?? true
  if (chosenProv.remove) {
    delete presets[role]
    await cfg.update('agentRolePresets', presets, target)
    v.window.showInformationMessage(`已删除角色「${role}」预设。`)
    return true
  }

  const picked = await pickModelAndEffort(chosenProv.providerId, manager, {
    model: prev.provider === chosenProv.providerId ? prev.model || '' : '',
    effort: prev.provider === chosenProv.providerId ? prev.effort || '' : '',
  })
  if (!picked) return false

  const isolationChoices = [
    { label: 'shared（同目录 + 文件锁）', description: '默认，与父会话共用工作区，受文件写锁保护', isolation: 'shared' },
    { label: 'worktree（独立 Git 分支）', description: '从 HEAD 创建隔离工作树，适合并行大改代码', isolation: 'worktree' },
  ]
  const chosenIsolation = await v.window.showQuickPick(isolationChoices, {
    title: `为角色「${role}」选择工作区隔离方式 (isolation)`,
    placeHolder: prev.isolation ? `当前：${prev.isolation}` : '选择工作区隔离方式',
  })
  if (!chosenIsolation) return false

  const runtimeChoices = [
    { label: 'inherit（继承父会话权限）', description: '推荐：与父会话保持一致，不放大权限', runtimeMode: 'inherit' },
    { label: 'ask（写入与命令均需审批）', description: '收窄为人工审批，不禁止执行命令', runtimeMode: 'ask' },
    { label: 'auto（自动写入，命令需审批）', description: '文件修改自动放行，终端命令需审批', runtimeMode: 'auto' },
    { label: 'full（完全访问，受父会话上限约束）', description: '仅当父会话为 full 时生效', runtimeMode: 'full' },
  ]
  const chosenRuntime = await v.window.showQuickPick(runtimeChoices, {
    title: `为角色「${role}」选择执行权限模式 (runtimeMode)`,
    placeHolder: prev.runtimeMode ? `当前：${prev.runtimeMode}` : '选择执行权限模式',
  })
  if (!chosenRuntime) return false

  const entry = {
    provider: chosenProv.providerId,
    isolation: chosenIsolation.isolation,
    runtimeMode: chosenRuntime.runtimeMode,
  }
  if (picked.model) entry.model = picked.model
  if (picked.effort) entry.effort = picked.effort
  presets[role] = entry

  await cfg.update('agentRolePresets', presets, target)
  v.window.showInformationMessage(
    `已保存角色「${role}」预设：${entry.provider} · ${entry.model || '默认模型'} · ${entry.effort || '默认强度'} · ${entry.isolation} / ${entry.runtimeMode}`,
  )
  return true
}

async function configureModels(manager) {
  const cfg = v.workspace.getConfiguration('remoteBridge')
  const codexCur = [cfg.get('codexModel', '') || '默认模型', cfg.get('codexEffort', '') || '默认强度'].join(' · ')
  const agyCur = [cfg.get('agyModel', '') || '默认模型', cfg.get('agyEffort', '') || '默认强度'].join(' · ')
  const presets = cfg.get('agentRolePresets', {})
  const presetCount = presets && typeof presets === 'object' ? Object.keys(presets).length : 0

  const choice = await v.window.showQuickPick(
    [
      {
        action: 'codex',
        label: '配置 Codex 默认模型与推理强度',
        description: `当前：${codexCur}`,
      },
      {
        action: 'agy',
        label: '配置 AGY (Antigravity) 默认模型与推理强度',
        description: `当前：${agyCur}`,
      },
      {
        action: 'roles',
        label: '配置子 Agent 角色预设（researcher / coder / reviewer / tester）',
        description: presetCount ? `已配置 ${presetCount} 个角色` : '未配置',
      },
      {
        action: 'reset',
        label: '恢复全部模型配置为 CLI 默认',
        description: '清空 codexModel / agyModel / agentRolePresets',
      },
    ],
    {
      title: 'Codex & AGY Remote · 模型与角色预设配置',
      placeHolder: '自动拉取本机真实可用模型，点选即可保存到全局设置',
    },
  )
  if (!choice) return false

  if (choice.action === 'codex') return configureProviderDefault('codex', manager)
  if (choice.action === 'agy') return configureProviderDefault('agy', manager)
  if (choice.action === 'roles') return configureRolePresets(manager)
  if (choice.action === 'reset') {
    const target = v.ConfigurationTarget?.Global ?? true
    await cfg.update('codexModel', '', target)
    await cfg.update('codexEffort', '', target)
    await cfg.update('agyModel', '', target)
    await cfg.update('agyEffort', '', target)
    await cfg.update('agentRolePresets', {}, target)
    v.window.showInformationMessage('已清空所有自定义模型配置，恢复 CLI 默认。')
    return true
  }
  return false
}

module.exports = {
  configureModels,
  configureProviderDefault,
  configureRolePresets,
  fetchProviderModels,
  prefetchModels,
  getCachedModels,
  setCachedModels,
  clearModelCache,
}
