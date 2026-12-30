'use strict'
const { snapshot } = require('./remote')
const { showChanges } = require('./versions')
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
        const saved = state.get(key({workspace, threadId:row.id}))
        const source = row.redo?.source || saved?.origin?.source || saved?.redo?.source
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
        visible.set(first.id, {
          ...row,
          rootId: first.id,
          title: first.title,
          provider: row.provider || first.provider || 'codex',
          members: [],
        })
      visible.get(first.id).members.push(row)
    }
    return [...visible.values()]
  }
  version(workspace, threadId) {
    return this.state.get(key({workspace,threadId}), {})
  }
  branches(chat, s) {
    const rows = chat.rows(s.workspace)
    const current = chat.currentHistoryId()
    const group = rows.find(row=>row.members.some(m=>m.id === current))
    const pins = group ? this.state.get('treePins.v1.' + s.workspace + ':' + group.rootId,[]) : []
    const members = (group?.members || []).filter(m=>!m.id.startsWith('empty:') || m.id === current)
    return members.map(m=>{
      const data = m.redo ? m : this.version(s.workspace, m.id)
      const parent = data.origin || data.redo
      const meta = require('./tree').describe(this.state,s.workspace,m.id)
      return {id:m.id, current:m.id === current, time:m.time, created:data.created || m.time, options:m.options,
        count:data.points?.length || 0, fork:parent?.index, afterTurn:!!data.origin,
        label:meta.name || data.label || m.title, parent:parent?.source,
        note:meta.note,star:meta.star,result:meta.result,
        pins:pins.filter(pin=>pin.source===m.id).map(pin=>({name:pin.name,count:pin.count}))}
    })
  }
  // Group by the first different turn, even when a fork was made from a fork.
  alternatives(s, branches) {
    const result = new Map()
    if (branches.length < 2) return result
    let paths = branches.map(branch=>({
      branch, points:branch.current ? s.points : this.version(s.workspace,branch.id).points || [],
    })).sort((a,b)=>a.branch.created-b.branch.created || a.branch.id.localeCompare(b.branch.id))
    for (let i=0; i<s.points.length && paths.length>1; i++) {
      const groups = new Map()
      for (const path of paths) {
        const point = path.points[i]
        if (!point?.id) continue
        if (!groups.has(point.id)) groups.set(point.id,[])
        groups.get(point.id).push(path)
      }
      const id = s.points[i].id
      paths = groups.get(id) || []
      if (groups.size < 2 || !paths.length) continue
      const index = [...groups.keys()].indexOf(id)
      const choices = [...groups.values()].map(group=>group.reduce((a,b)=>
        a.branch.time >= b.branch.time ? a : b).branch.id)
      result.set(id,{index,total:choices.length,prev:choices[index-1],next:choices[index+1]})
    }
    return result
  }
  publish(chat, s) {
    if (chat.session !== s) return
    chat.treeRequest = chat.comparison = null
    const branches = this.branches(chat,s).map(({options,...b})=>b)
    // Assign compact keys by turn identity, independent of which thread was
    // active when a sibling was forked. No transcript text is sent here.
    const keys = new Map()
    for (const branch of branches) {
      const points = branch.current ? s.points : this.version(s.workspace,branch.id).points || []
      branch.path = points.map(p=>{
        if (!p.id) return null
        if (!keys.has(p.id)) keys.set(p.id,keys.size)
        return keys.get(p.id)
      })
    }
    const alternatives = this.alternatives(s,branches)
    chat.post('versions',{branches, turns:s.points.map(p=>({
      alternatives:alternatives.get(p.id),
      id:p.id, count:p.changes?.length, added:p.changes?.reduce((n,c)=>n+(c.added||0),0),
      removed:p.changes?.reduce((n,c)=>n+(c.removed||0),0),
    }))})
  }
  // Empty threads have no persisted Codex rollout until the first turn.
  empty(workspace) {
    return this.state.get('emptyBranch.' + workspace, null)
  }
  async setEmpty(s) {
    const row = s.redo && !s.points.length ? {
      id:'empty:' + s.redo.source, time:Date.now(), title:'回退分支 · 第一轮之前',
      redo:s.redo, options:s.options, extras:s.extras,
    } : null
    await this.state.update('emptyBranch.' + s.workspace, row)
  }
  async promoteEmpty(s) {
    if (!s.redo || this.empty(s.workspace)?.redo?.source !== s.redo.source) return
    await this.save(s)
    // A retry of a partial migration must not resurrect a promoted branch.
    await this.state.update('emptyBranch.' + s.workspace, null)
  }
  load(s) {
    const data = this.state.get(key(s), {})
    const saved = new Map((data.points || []).map(p => [p.id, p]))
    s.points = s.client.turns.map(t => saved.get(t.id) || {id:t.id})
    s.origin = data.origin
    s.redo = s.redo || data.redo
    s.extras = s.extras || data.extras || []
    s.created = data.created || Date.now()
    s.label = data.label
  }
  save(s) {
    return this.state.update(key(s), { points: s.points, origin:s.origin, redo: s.redo, extras:s.extras, label:s.label, created:s.created })
  }
  async read(s, threadId = s.threadId) {
    if (s.provider?.readThread) return s.provider.readThread(s.client, threadId)
    const r = await s.client.request('thread/read', {threadId, includeTurns:true})
    return r.thread.turns
  }
  async original(s) {
    const turns = await this.read(s, s.redo.source)
    if (s.redo.ids.some((id,i)=>turns[i]?.id !== id))
      throw Error('原对话已变化，无法恢复')
    return turns
  }
  async replay(chat, s, preserve = false) {
    const messages = []
    const append = (turn, faded, checkpoint) => {
      for (const msg of transcript([turn])) {
        if (msg.type === 'user') msg.snippets = this.state.get('snippets.' + turn.id,[])
        if (msg.type === 'user') msg.images = turn.items.find(i=>i.type === 'userMessage')?.content
          .filter(c=>c.type === 'image' && c.url?.startsWith('data:image/')).map(c=>c.url)
        messages.push({ ...msg, turn:turn.id, faded, checkpoint })
      }
    }
    let future = []
    if (s.redo) {
      try {
        const original = s.original || await this.original(s)
        future = original.slice(s.redo.index,s.redo.ids.length)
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
    const point = { id, finishedAt:Date.now(), before: s.before, taskMode:s.taskMode, title:s.promptLabel }
    if (s.promptLabel) s.label = s.promptLabel
    s.promptLabel = null
    s.before = null
    s.points.push(point)
    if (!point.before) {
      try {
        await this.save(s)
        if (chat.session===s) this.publish(chat,s)
      } catch(e) { if (chat.session===s) chat.post('error','对话索引保存失败：'+e.message) }
      return
    }
    try {
      chat.post('loading', '正在保存检查点…')
      if (s.untracked) {
        point.before=null
        throw Error('部分操作未能完整记录，已停用本轮回退')
      }
      const result = s.operations?.length || chat.task?.sharing || s.scoped
        ? await snapshot(s.workspace,'compose',[point.before,s.operations || [],s.scanOptions?.[1] || 0])
        : await snapshot(s.workspace,'finish',[point.before,...(s.scanOptions || [])])
      if (result.before) point.before=result.before
      point.after = result.after
      point.changes = result.changes
      point.omitted = result.omitted
      await this.save(s)
      if (chat.session === s) {
        chat.post('checkpoint', id)
        chat.post('scanStats',result.stats)
        if (result.omitted?.length)
          chat.post('error','以下文件有交叉修改或超出快照范围，回退时将保持现状：' + result.omitted.slice(0,10).join('、'))
        this.publish(chat,s)
        await showChanges(chat,s,id)
      }
    } catch (e) {
      if (!point.after) await this.save(s).catch(()=>{})
      if (chat.session === s) {
        this.publish(chat,s)
        chat.post('error', '检查点保存失败：' + e.message)
      }
    }
  }
}
module.exports = { Checkpoints, plan }
