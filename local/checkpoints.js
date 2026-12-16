'use strict'
const { snapshot } = require('./remote')
const { transcript } = require('./history')

const key = s => 'checkpoint.v1.' + s.workspace + ':' + s.threadId
function reverse(points) {
  return points.slice().reverse().map(p => {
    if (!p.before || !p.after) throw Error('所选范围有未完整记录的轮次，不能安全恢复')
    return [p.after, p.before]
  })
}
function plan(points, id, redo) {
  const index = redo ? redo.index : points.findIndex(p => p.id === id)
  if (index < 0 || index > points.length) throw Error('检查点已失效')
  const steps = reverse(points.slice(index))
  if (!redo) return { index, steps }
  const end = id == null ? redo.ids.length : redo.ids.indexOf(id) + 1
  if (end <= index || redo.steps.length !== redo.ids.length - index)
    throw Error('恢复目标已失效')
  steps.push(...redo.steps.slice(0, end - index))
  return { index, steps, end }
}

class Checkpoints {
  constructor(state) { this.state = state }
  // Keep thread IDs for resume and Redo, but show one recent chat per lineage.
  conversations(workspace, rows) {
    const empty = this.empty(workspace)
    if (empty?.redo) rows = [empty, ...rows].sort((a,b) => b.time - a.time)
    const byId = new Map(rows.map(row => [row.id, row]))
    const roots = new Map()
    function root(row, state) {
      const path = new Set()
      while (!roots.has(row.id) && !path.has(row.id)) {
        path.add(row.id)
        const source = row.redo?.source ||
          state.get(key({workspace, threadId:row.id}))?.redo?.source
        if (!byId.has(source)) break
        row = byId.get(source)
      }
      const first = roots.get(row.id) || row
      for (const id of path) roots.set(id, first)
      return first
    }
    const visible = new Map()
    for (const row of rows) {
      const first = root(row, this.state)
      if (!visible.has(first.id))
        visible.set(first.id, { ...row, title:first.title })
    }
    return [...visible.values()]
  }
  // Empty threads have no persisted Codex rollout until the first turn.
  empty(workspace) {
    return this.state.get('emptyBranch.' + workspace, null)
  }
  async setEmpty(s) {
    const row = s.redo && !s.points.length ? {
      id:'empty:' + s.redo.source, time:Date.now(), title:'回退分支 · 第一轮之前',
      redo:s.redo, options:s.options,
    } : undefined
    await this.state.update('emptyBranch.' + s.workspace, row)
  }
  async promoteEmpty(s) {
    if (!s.redo || this.empty(s.workspace)?.redo?.source !== s.redo.source) return
    await this.save(s)
    await this.state.update('emptyBranch.' + s.workspace, undefined)
  }
  load(s) {
    const data = this.state.get(key(s), {})
    const saved = new Map((data.points || []).map(p => [p.id, p]))
    s.points = s.client.turns.map(t => saved.get(t.id) || {id:t.id})
    s.redo = s.redo || data.redo
  }
  save(s) {
    return this.state.update(key(s), { points: s.points, redo: s.redo })
  }
  async read(s, threadId = s.threadId) {
    const r = await s.client.request('thread/read', {threadId, includeTurns:true})
    return r.thread.turns
  }
  async original(s) {
    const turns = await this.read(s, s.redo.source)
    if (turns.length !== s.redo.ids.length || turns.some((t,i) => t.id !== s.redo.ids[i]))
      throw Error('原对话已变化，无法恢复')
    return turns
  }
  async replay(chat, s, preserve = false) {
    const messages = []
    const append = (turn, faded, checkpoint) => {
      for (const msg of transcript([turn]))
        messages.push({ ...msg, turn:turn.id, faded, checkpoint })
    }
    let future = []
    if (s.redo) {
      try {
        const original = s.original || await this.original(s)
        future = original.slice(s.redo.index)
      } catch (e) {
        if (chat.session === s) chat.post('error', e.message)
      }
    }
    if (chat.session !== s) return
    for (let i = 0; i <= s.client.turns.length; i++) {
      if (i === s.redo?.index)
        for (const turn of future) append(turn, true, turn.id)
      const turn = s.client.turns[i]
      if (turn) append(turn, false, s.points[i]?.after ? turn.id : undefined)
    }
    chat.post(preserve ? 'timeline' : 'replay', messages)
    if (s.redo && !future.length) chat.post('error', '原对话暂不可用，无法显示已回退消息')
  }
  async finish(chat, s, id) {
    const point = { id, before: s.before }
    s.before = null
    s.points.push(point)
    if (!point.before) return
    try {
      chat.post('loading', '正在保存检查点…')
      point.after = await snapshot(s.workspace)
      await this.save(s)
      if (chat.session === s) chat.post('checkpoint', id)
    } catch (e) {
      if (chat.session === s) chat.post('error', '检查点保存失败：' + e.message)
    }
  }
}
module.exports = { Checkpoints, plan }
