'use strict'
const { replay } = require('./trace')
const key = 'codexRemote.threads.v1'
class History {
  constructor(state) {
    this.state = state
  }
  list(workspace) {
    return this.state
      .get(key, [])
      .filter((row) => row.workspace === workspace)
      .sort((a, b) => b.time - a.time)
  }
  async remember(workspace, id, text, options) {
    const rows = this.state.get(key, [])
    const previous = rows.find((x) => x.id === id && x.workspace === workspace)
    const title = previous?.title || text.trim().split('\n')[0].slice(0, 90)
    const item = {
      workspace,
      id,
      title,
      time: Date.now(),
      options: options || previous?.options,
    }
    await this.state.update(key, [
      item,
      ...rows.filter((x) => x.id !== id || x.workspace !== workspace),
    ])
  }
}
function transcript(turns) {
  const out = []
  for (const turn of turns) {
    for (const item of turn.items || []) {
      if (item.type === 'userMessage') {
        const text = item.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n')
          .replace(/^Current remote editor: ".*"\n/, '')
        if (text) out.push({ type: 'user', text })
      } else if (['agentMessage', 'plan'].includes(item.type) && item.text)
        out.push({ type: 'end', text: item.text })
      else if (
        item.type === 'dynamicToolCall' &&
        item.tool?.startsWith('remote_')
      )
        out.push({ type: 'trace', text: replay(item) })
    }
    if (turn.status === 'interrupted')
      out.push({ type: 'tool', text: '该轮已中断' })
    if (turn.error?.message)
      out.push({ type: 'error', text: turn.error.message })
  }
  return out
}
module.exports = { History, transcript }
