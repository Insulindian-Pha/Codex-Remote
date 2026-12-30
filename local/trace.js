'use strict'
const { randomUUID } = require('node:crypto')
const { stripVTControlCharacters } = require('node:util')
function clean(text) {
  const s = stripVTControlCharacters(String(text ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
  return s.length > 48000 ? s.slice(0, 48000) + '\n… 输出已截断' : s
}
function describe(id, name, args = {}) {
  let target = ''
  if (name === 'agent_spawn') {
    const parts = [
      args?.role || 'agent',
      args?.provider || 'same',
      args?.isolation || args?.mode || 'shared',
      args?.runtimeMode || 'inherit',
    ]
    const task = typeof args?.task === 'string' ? args.task.split('\n')[0].slice(0, 60) : ''
    target = parts.join(' · ') + (task ? ' — ' + task : '')
  } else if (name === 'agent_wait') {
    const ids = Array.isArray(args?.agentIds) ? args.agentIds : []
    target = `${args?.waitMode || 'all'} (${ids.length} agents)`
  } else if (name === 'agent_message') {
    target = String(args?.agentId || '').slice(0, 8) + ' · ' + String(args?.message || '').slice(0, 50)
  } else if (name === 'agent_stop') {
    target = String(args?.agentId || '').slice(0, 8)
  } else if (name === 'agent_review') {
    target = `${args?.target || 'current'} → ${args?.reviewer || 'other'}` + (args?.focus ? ' · ' + args.focus : '')
  } else if (name === 'agent_board_post') {
    target = `[${args?.category || 'note'}] ${args?.key || ''}`
  } else if (name === 'agent_board_read') {
    target = args?.category ? `category=${args.category}` : 'all'
  } else {
    target = String(args?.command ?? args?.path ?? args?.query ?? '')
  }
  return {
    id,
    name,
    target,
  }
}
function result(name, value) {
  if (name === 'remote_run' && value && typeof value === 'object') {
    const code = value.code
    return {
      state: value.stopped
        ? 'stopped'
        : code === 0
          ? 'ok'
          : code == null
            ? 'unknown'
            : 'failed',
      code,
      output: clean(value.output) + (value.truncated ? '\n… 输出已截断' : ''),
    }
  }
  if (Array.isArray(value)) value = value.join('\n')
  if (Array.isArray(value?.hits))
    value =
      value.hits.map((x) => x.file + ':' + x.line + '  ' + x.text).join('\n') +
      (value.limited ? '\n… 搜索范围受限' : '')
  return {
    state: 'ok',
    output: clean(
      typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    ),
  }
}
async function track(req, invoke, send) {
  const id = randomUUID(),
    start = Date.now()
  let timer, latest
  const update = (patch) => send({ id, ...patch, ms: Date.now() - start })
  update({ ...describe(id, req.name, req.args), state: 'starting' })
  function progress(state, output) {
    if (output === undefined) return update({ state })
    latest = output
    if (!timer)
      timer = setTimeout(() => {
        timer = null
        update({ state, output: clean(latest) })
      }, 90)
  }
  try {
    const r = await invoke({ ...req, progress })
    update({ ...result(req.name, r), done: true })
    return r
  } catch (e) {
    const state = /已停止|已取消/.test(e.message)
      ? 'stopped'
      : /用户拒绝/.test(e.message)
        ? 'denied'
        : 'failed'
    update({
      state,
      done: true,
      output: (latest ? clean(latest) + '\n' : '') + e.message,
    })
    throw e
  } finally {
    clearTimeout(timer)
  }
}
function replay(item) {
  let value = item.contentItems
    ?.filter((x) => x.type === 'inputText')
    .map((x) => x.text)
    .join('\n')
  if (item.tool !== 'remote_read' && value) {
    try {
      value = JSON.parse(value)
    } catch {}
  }
  const r = result(item.tool, value)
  if (item.status === 'failed' || item.success === false) r.state = 'failed'
  else if (item.status === 'inProgress') r.state = 'stopped'
  else if (!value && item.tool === 'remote_run') r.state = 'unknown'
  return {
    ...describe(item.id || randomUUID(), item.tool, item.arguments),
    ...r,
    done: true,
    ms: item.durationMs,
  }
}
module.exports = { track, replay }
