'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { indexKey } = require('./history')

const legacyKey = 'codexRemote.threads.v1'
const migrated = 'historyMigration.v1'

// VS Code exposes only the active workspace's Memento. On upgrades, read just
// our extension's row from the previous workspace databases, never write them.
function legacyStores(storagePath) {
  const current = path.dirname(storagePath)
  const root = path.dirname(current)
  if (path.basename(root) !== 'workspaceStorage') throw Error('无法定位旧工作区')
  const { DatabaseSync } = require('node:sqlite')
  const stores = []
  let failed = 0
  for (const entry of fs.readdirSync(root, {withFileTypes:true})) {
    const folder = path.join(root, entry.name)
    if (!entry.isDirectory() || folder === current) continue
    const file = path.join(folder, 'state.vscdb')
    let db
    try {
      if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isFile()) continue
      db = new DatabaseSync(file, {readOnly:true})
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('local-dev.codex-remote-bridge')
      if (row) {
        const store = JSON.parse(Buffer.from(row.value).toString('utf8'))
        if (!Array.isArray(store[legacyKey] || [])) throw Error('历史索引格式错误')
        stores.push(store)
      }
    } catch {
      failed++
    } finally {
      db?.close()
    }
  }
  return {stores, failed}
}

// Merge before publishing the index. A newer thread and its checkpoints must
// come from the same source. Never import approval or one-click restore grants.
async function importHistory(state, stores) {
  const projects = new Map()
  const metadata = new Map()
  function keep(key, value, time = 0) {
    if (value !== undefined && (!metadata.has(key) || metadata.get(key).time < time))
      metadata.set(key, {value, time})
  }
  for (const store of stores) {
    for (const row of store[legacyKey] || []) {
      if (!row?.workspace || !row.id) continue
      const w = row.workspace
      if (!projects.has(w)) projects.set(w, new Map())
      const rows = projects.get(w)
      if (!rows.has(row.id) || rows.get(row.id).time < row.time) rows.set(row.id, row)
      for (const prefix of ['checkpoint.v1.', 'historyView.v1.', 'tree.v1.', 'treePins.v1.']) {
        const key = prefix + w + ':' + row.id
        keep(key, store[key], row.time)
      }
    }
    for (const [key, value] of Object.entries(store)) {
      if (key.startsWith('emptyBranch.') || key.startsWith('snippets.')) keep(key, value, value?.time)
    }
  }
  const writes = []
  for (const [key, {value}] of metadata)
    if (state.get(key) === undefined) writes.push(state.update(key, value))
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
  const current = Object.fromEntries(local.keys().map(key => [key, local.get(key)]))
  if (!ctx.storageUri) return importHistory(state, [current])
  let previous
  try {
    previous = legacyStores(ctx.storageUri.fsPath)
  } catch {
    // Older extension hosts may lack node:sqlite. Opening a previous
    // workspace still imports it via the public workspaceState API.
    await importHistory(state, [current])
    return
  }
  await importHistory(state, [current, ...previous.stores])
  if (previous.failed) throw Error('有 ' + previous.failed + ' 个工作区暂时无法读取，下次启动会重试')
  await state.update(migrated, true)
}
module.exports = { migrate, importHistory }
