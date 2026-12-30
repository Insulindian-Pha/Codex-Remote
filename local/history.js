'use strict'
const { replay } = require('./trace')

const indexKey = (workspace) => 'codexRemote.threads.v2.' + workspace

function alternateDriveWorkspace(workspace) {
  if (typeof workspace !== 'string') return null
  const m = workspace.match(/^(file:\/\/\/)([a-zA-Z])(:|%3A)(\/.*|$)/)
  if (!m) return null
  const flipped = m[2] === m[2].toLowerCase() ? m[2].toUpperCase() : m[2].toLowerCase()
  return m[1] + flipped + m[3] + m[4]
}

class History {
  constructor(state) {
    this.state = state
  }
  list(workspace) {
    const primary = this.state
      .get(indexKey(workspace), [])
      .filter((row) => row && row.workspace === workspace)
    const alt = alternateDriveWorkspace(workspace)
    if (!alt) return primary.sort((a, b) => b.time - a.time)
    const secondary = this.state
      .get(indexKey(alt), [])
      .filter((row) => row && (row.workspace === alt || row.workspace === workspace))
    if (!secondary.length) return primary.sort((a, b) => b.time - a.time)
    const byId = new Map()
    for (const row of secondary) byId.set(row.id, { ...row, workspace })
    for (const row of primary) byId.set(row.id, row)
    return [...byId.values()].sort((a, b) => b.time - a.time)
  }
  // Presentation metadata belongs to the shared conversation, not its latest fork.
  organize(workspace, groups) {
    return groups
      .map((group) => {
        const key = 'historyView.v1.' + workspace + ':' + group.rootId
        const { alias, pinned, archived } = this.state.get(key, {})
        return {
          ...group,
          key,
          title: alias || group.title,
          pinned: !!pinned,
          archived: !!archived,
        }
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time)
  }
  async manage(window, groups, current) {
    if (!groups.length) return window.showInformationMessage('此项目还没有历史对话。')
    const selected = await window.showQuickPick(
      groups.map((row) => ({
        label: row.title,
        row,
        description: [
          row.archived ? '已归档' : row.pinned ? '已置顶' : '',
          new Date(row.time).toLocaleString(),
          row.members.length + ' 个分支',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
      { title: '管理历史对话', placeHolder: '按标题查找，包括已归档对话' },
    )
    if (!selected || !current()) return
    const row = selected.row
    const actions = [
      { label: '重命名', action: 'rename' },
      { label: row.archived ? '取消归档' : '归档', action: 'archive' },
    ]
    if (!row.archived)
      actions.push({ label: row.pinned ? '取消置顶' : '置顶', action: 'pin' })
    const choice = await window.showQuickPick(actions, { title: row.title })
    if (!choice || !current()) return
    const changes = {}
    if (choice.action === 'rename') {
      const value = await window.showInputBox({
        title: '重命名对话',
        value: row.title,
        prompt: '最多 90 个字符，留空恢复原始标题',
        validateInput: (text) => (text.trim().length > 90 ? '标题过长' : undefined),
      })
      if (value === undefined || !current()) return
      changes.alias = value.trim() || null
    } else if (choice.action === 'archive') {
      changes.archived = !row.archived
      changes.pinned = false
    } else if (choice.action === 'pin') changes.pinned = !row.pinned
    await this.state.update(row.key, { ...this.state.get(row.key, {}), ...changes })
  }
  async remember(workspace, id, text, options, provider) {
    const key = indexKey(workspace)
    const rows = this.state.get(key, [])
    const previous = rows.find((x) => x.id === id && x.workspace === workspace)
    const title = previous?.title || text.trim().split('\n')[0].slice(0, 90)
    const resolvedProvider = provider || previous?.provider
    const item = {
      workspace,
      id,
      title,
      time: Date.now(),
      options: options || previous?.options,
      ...(resolvedProvider ? { provider: resolvedProvider } : {}),
    }
    await this.state.update(key, [
      item,
      ...rows.filter((x) => x.id !== id || x.workspace !== workspace),
    ])
  }
}

// App Server returns raw base64 for generated images. Never open paths from messages.
function generatedImage(item) {
  if (item.failure || item.status === 'failed')
    return { type: 'error', text: '图片生成失败' }
  const data = typeof item.result === 'string' ? item.result : ''
  const mime = data.startsWith('iVBORw0KGgo')
    ? 'png'
    : data.startsWith('/9j/')
      ? 'jpeg'
      : data.startsWith('R0lGOD')
        ? 'gif'
        : data.startsWith('UklGR')
          ? 'webp'
          : null
  if (mime && /^[A-Za-z0-9+/]+={0,2}$/.test(data))
    return { type: 'generatedImage', text: 'data:image/' + mime + ';base64,' + data }
  return {
    type: 'error',
    text: '未收到可预览的图片数据' + (item.savedPath ? '，本机路径为 ' + item.savedPath : ''),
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
          .replace(
            '\n\n引用远程路径（以 / 结尾的是文件夹，请按需列目录和读取）：',
            '\n\n引用项目路径（以 / 结尾的是文件夹，请按需列目录和读取）：',
          )
          .replace(/^Current (?:remote|workspace) editor: ".*"\n/, '')
        if (text) out.push({ type: 'user', text })
      } else if (['agentMessage', 'plan'].includes(item.type) && item.text)
        out.push({ type: 'end', text: item.text })
      else if (item.type === 'imageGeneration') out.push(generatedImage(item))
      else if (item.type === 'dynamicToolCall' && item.tool?.startsWith('remote_'))
        out.push({ type: 'trace', text: replay(item) })
    }
    if (turn.status === 'interrupted') out.push({ type: 'tool', text: '该轮已中断' })
    if (turn.error?.message) out.push({ type: 'error', text: turn.error.message })
  }
  return out
}

// Only short plain-text excerpts leave the host. Never use progress updates as results.
function overview(turn) {
  const items = turn.items || []
  const prompts = transcript([{ items: items.filter((x) => x.type === 'userMessage') }])
  const question = prompts
    .map(
      (x) =>
        x.text.split(
          '\n\n引用项目路径（以 / 结尾的是文件夹，请按需列目录和读取）：',
        )[0],
    )
    .join(' ')
  const final = items.findLast(
    (x) => x.type === 'agentMessage' && x.phase === 'final_answer',
  )
  const answer =
    final ||
    (turn.status === 'completed' &&
      items.findLast(
        (x) => x.type === 'plan' || (x.type === 'agentMessage' && !x.phase),
      ))
  function clip(text, limit) {
    const clean = text
      .slice(0, 8192)
      .replace(/```[\s\S]*?(?:```|$)/g, ' [代码] ')
      .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^\s*#{1,6}\s+/gm, '')
      .replace(/\*\*|`/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    const chars = Array.from(clean.slice(0, limit * 2 + 2))
    return chars.length > limit ? chars.slice(0, limit).join('') + '…' : clean
  }
  return {
    title: clip(question, 120),
    answer: clip(answer?.text || '', 180),
    state: { failed: '失败', interrupted: '已中断' }[turn.status],
    time: turn.completedAt ? turn.completedAt * 1000 : undefined,
  }
}

module.exports = { indexKey, History, transcript, overview, generatedImage }
