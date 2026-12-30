'use strict'
const { randomUUID } = require('node:crypto')

const VALID_CATEGORIES = new Set([
  'contract',
  'finding',
  'decision',
  'file_claim',
  'note',
])

const MAX_ENTRIES_PER_SCOPE = 200
const MAX_CONTENT_LENGTH = 8000

/**
 * Lightweight in-memory shared blackboard scoped by orchestration root or workspace.
 * Allows parallel subagents (Codex & AGY) to share interface contracts, research
 * findings, architectural decisions, and file ownership claims without duplication.
 */
class Blackboard {
  constructor() {
    this.scopes = new Map()
    this.listeners = new Set()
  }

  _bucket(scope) {
    const key = String(scope || 'default')
    let bucket = this.scopes.get(key)
    if (!bucket) {
      bucket = new Map()
      this.scopes.set(key, bucket)
    }
    return bucket
  }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {}
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  _notify(scope) {
    for (const fn of this.listeners) {
      try {
        fn(scope, this.read(scope))
      } catch {}
    }
  }

  post(scope, { category = 'note', key, content, author = null } = {}) {
    const normCat = VALID_CATEGORIES.has(category) ? category : 'note'
    const text = typeof content === 'string' ? content.trim() : ''
    if (!text) throw Error('黑板内容不能为空')
    if (text.length > MAX_CONTENT_LENGTH) {
      throw Error('黑板单条内容超出长度限制（最多 8000 字符）')
    }
    const entryKey =
      typeof key === 'string' && key.trim()
        ? key.trim().slice(0, 120)
        : normCat + ':' + randomUUID().slice(0, 8)
    const bucket = this._bucket(scope)
    if (!bucket.has(entryKey) && bucket.size >= MAX_ENTRIES_PER_SCOPE) {
      const oldestKey = bucket.keys().next().value
      bucket.delete(oldestKey)
    }
    const now = Date.now()
    const prev = bucket.get(entryKey)
    const entry = {
      key: entryKey,
      category: normCat,
      content: text,
      author: author || prev?.author || null,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    }
    bucket.set(entryKey, entry)
    this._notify(scope)
    return entry
  }

  read(scope, { category, prefix } = {}) {
    const bucket = this.scopes.get(String(scope || 'default'))
    if (!bucket) return []
    const items = []
    for (const entry of bucket.values()) {
      if (category && entry.category !== category) continue
      if (prefix && !entry.key.startsWith(prefix)) continue
      items.push({ ...entry })
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return items
  }

  remove(scope, key) {
    const bucket = this.scopes.get(String(scope || 'default'))
    if (!bucket) return false
    const ok = bucket.delete(String(key))
    if (ok) this._notify(scope)
    return ok
  }

  clear(scope) {
    if (scope === undefined) {
      this.scopes.clear()
      this._notify('*')
      return
    }
    const key = String(scope || 'default')
    if (this.scopes.delete(key)) this._notify(key)
  }

  summary(scope, maxItems = 12) {
    const items = this.read(scope).slice(0, maxItems)
    if (!items.length) return ''
    return items
      .map(
        (e) =>
          `- [${e.category}] ${e.key}` +
          (e.author?.role ? ` (${e.author.role}/${e.author.provider || '?'})` : '') +
          `: ${e.content.slice(0, 400)}`,
      )
      .join('\n')
  }

  snapshotAll() {
    const out = {}
    for (const [scope, bucket] of this.scopes.entries()) {
      out[scope] = Array.from(bucket.values(), (e) => ({ ...e }))
    }
    return out
  }
}

module.exports = { Blackboard, VALID_CATEGORIES }
