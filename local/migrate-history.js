'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { indexKey } = require('./history')

const legacyKey = 'codexRemote.threads.v1'
const v2Prefix = 'codexRemote.threads.v2.'
const upstreamExtKey = 'local-dev.codex-remote-bridge'
const migrated = 'historyMigration.v2'

function defaultUserDirs(platform = process.platform, env = process.env) {
  const home = os.homedir()
  const dirs = []
  if (platform === 'win32') {
    const appData = env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '')
    if (appData) {
      dirs.push(path.join(appData, 'Code', 'User'))
      dirs.push(path.join(appData, 'Code - Insiders', 'User'))
    }
  } else if (platform === 'darwin') {
    if (home) {
      dirs.push(path.join(home, 'Library', 'Application Support', 'Code', 'User'))
      dirs.push(path.join(home, 'Library', 'Application Support', 'Code - Insiders', 'User'))
    }
  } else {
    if (home) {
      dirs.push(path.join(home, '.config', 'Code', 'User'))
      dirs.push(path.join(home, '.config', 'Code - Insiders', 'User'))
    }
  }
  return dirs
}

function resolveUserDir(storagePath, globalStoragePath) {
  if (storagePath) {
    const current = path.dirname(storagePath)
    const wsRoot = path.dirname(current)
    if (path.basename(wsRoot).toLowerCase() === 'workspacestorage') {
      return path.dirname(wsRoot)
    }
  }
  if (globalStoragePath) {
    const gsRoot = path.dirname(globalStoragePath)
    if (path.basename(gsRoot).toLowerCase() === 'globalstorage') {
      return path.dirname(gsRoot)
    }
  }
  for (const candidate of defaultUserDirs()) {
    if (
      fs.existsSync(path.join(candidate, 'workspaceStorage')) ||
      fs.existsSync(path.join(candidate, 'globalStorage'))
    ) {
      return candidate
    }
  }
  return null
}

function readExtensionStore(dbFile, key) {
  const { DatabaseSync } = require('node:sqlite')
  let db
  try {
    if (!fs.lstatSync(dbFile, { throwIfNoEntry: false })?.isFile()) return null
    db = new DatabaseSync(dbFile, { readOnly: true })
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key)
    if (!row) return null
    const store = JSON.parse(Buffer.from(row.value).toString('utf8'))
    if (!store || typeof store !== 'object') throw Error('历史索引格式错误')
    if (store[legacyKey] !== undefined && !Array.isArray(store[legacyKey]))
      throw Error('历史索引格式错误')
    return store
  } finally {
    db?.close()
  }
}

// VS Code exposes only the active extension's Memento. On upgrades (including
// renaming from local-dev.codex-remote-bridge to local-dev.codex-agy-remote-bridge),
// read upstream globalStorage and workspaceStorage databases read-only.
function legacyStores(storagePath, globalStoragePath) {
  const userDir = resolveUserDir(storagePath, globalStoragePath)
  if (!userDir) throw Error('无法定位旧工作区')

  const stores = []
  let failed = 0

  // 1. Read upstream v0.13.1 globalStorage (codexRemote.threads.v2.* + metadata)
  const globalDb = path.join(userDir, 'globalStorage', 'state.vscdb')
  try {
    const globalStore = readExtensionStore(globalDb, upstreamExtKey)
    if (globalStore) stores.push(globalStore)
  } catch {
    failed++
  }

  // 2. Read upstream workspaceStorage (codexRemote.threads.v1 + metadata)
  const wsRoot = path.join(userDir, 'workspaceStorage')
  if (fs.existsSync(wsRoot)) {
    for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = path.join(wsRoot, entry.name, 'state.vscdb')
      try {
        const store = readExtensionStore(file, upstreamExtKey)
        if (store) stores.push(store)
      } catch {
        failed++
      }
    }
  }
  return { stores, failed }
}

// Merge before publishing the index. A newer thread and its checkpoints must
// come from the same source. Never import approval or one-click restore grants.
async function importHistory(state, stores) {
  const projects = new Map()
  const metadata = new Map()
  function keep(key, value, time = 0) {
    if (value !== undefined && (!metadata.has(key) || metadata.get(key).time < time))
      metadata.set(key, { value, time })
  }
  function ingestRow(store, row, fallbackWorkspace) {
    const w = row?.workspace || fallbackWorkspace
    if (!w || !row?.id) return
    const item = row.workspace ? row : { ...row, workspace: w }
    if (!projects.has(w)) projects.set(w, new Map())
    const rows = projects.get(w)
    if (!rows.has(item.id) || (rows.get(item.id).time || 0) < (item.time || 0))
      rows.set(item.id, item)
    for (const prefix of ['checkpoint.v1.', 'historyView.v1.', 'tree.v1.', 'treePins.v1.']) {
      const key = prefix + w + ':' + item.id
      keep(key, store[key], item.time || 0)
    }
  }

  for (const store of stores) {
    if (!store || typeof store !== 'object') continue
    // v1 workspace-scoped array
    for (const row of store[legacyKey] || []) {
      ingestRow(store, row)
    }
    // v2 global-scoped per-workspace arrays (codexRemote.threads.v2.<workspace>)
    for (const [key, value] of Object.entries(store)) {
      if (key.startsWith(v2Prefix) && Array.isArray(value)) {
        const w = key.slice(v2Prefix.length)
        for (const row of value) ingestRow(store, row, w)
        continue
      }
      if (
        key.startsWith('emptyBranch.') ||
        key.startsWith('snippets.') ||
        key.startsWith('checkpoint.v1.') ||
        key.startsWith('historyView.v1.') ||
        key.startsWith('tree.v1.') ||
        key.startsWith('treePins.v1.')
      ) {
        keep(key, value, value?.time || 0)
      }
    }
  }

  const writes = []
  for (const [key, { value }] of metadata) {
    if (state.get(key) === undefined) writes.push(state.update(key, value))
  }
  for (const [workspace, rows] of projects) {
    const key = indexKey(workspace)
    const existing = state.get(key, [])
    for (const row of existing) rows.set(row.id, row)
    if (rows.size > existing.length) writes.push(state.update(key, [...rows.values()]))
  }
  await Promise.all(writes)
}

async function migrate(ctx) {
  const state = ctx.globalState
  if (state.get(migrated)) return
  const local = ctx.workspaceState
  const current = Object.fromEntries(local.keys().map((key) => [key, local.get(key)]))
  const storagePath = ctx.storageUri?.fsPath
  const globalStoragePath = ctx.globalStorageUri?.fsPath
  if (!storagePath && !globalStoragePath) return importHistory(state, [current])
  let previous
  try {
    previous = legacyStores(storagePath, globalStoragePath)
  } catch {
    // Older extension hosts may lack node:sqlite. Opening a previous
    // workspace still imports it via the public workspaceState API.
    await importHistory(state, [current])
    return
  }
  await importHistory(state, [current, ...previous.stores])
  if (previous.failed)
    throw Error('有 ' + previous.failed + ' 个工作区暂时无法读取，下次启动会重试')
  await state.update(migrated, true)
}

module.exports = { migrate, importHistory, legacyStores, defaultUserDirs }
