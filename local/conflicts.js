'use strict'
const v = require('vscode')
const projectUri = require('./workspace')
const { randomUUID } = require('node:crypto')
const { snapshot } = require('./remote')
const { toUriPathFromWindows } = require('./targets/detect')

// Build a VS Code URI for a conflict draft file returned by snapshot.py.
// Handles Windows backslash paths on local file:// URIs and Windows SSH remotes.
function draftUri(root, filePath, vscodeApi = v) {
  if (root.scheme === 'file') {
    if (vscodeApi?.Uri?.file) return vscodeApi.Uri.file(filePath)
    return root.with({ path: toUriPathFromWindows(filePath) })
  }
  return root.with({ path: toUriPathFromWindows(filePath) })
}

// Only draft identifiers and content hashes generated here cross the SSH runner.
// The webview selects a row, never a path or a replacement blob.
async function manual(chat, m) {
  const pending = chat.pendingApproval
  if (!pending?.drafts || pending.data.id !== m.id || !Number.isInteger(m.index)) return
  const row = pending.rows[m.index]
  if (!row?.manual) return
  const workspace = pending.workspace
  const send = (state, message) => {
    if (chat.pendingApproval === pending)
      chat.post('mergeState', { id: m.id, index: m.index, state, message })
  }
  let draft = pending.drafts.get(m.index)
  if (draft?.busy) return
  if (!draft) {
    draft = { uid: randomUUID().replaceAll('-', '') }
    pending.drafts.set(m.index, draft)
  }
  draft.busy = true
  try {
    if (m.type === 'sealMerge') {
      if (!draft.output) throw Error('请先打开合并编辑器')
      if (
        v.workspace.textDocuments.some(
          (doc) =>
            doc.isDirty &&
            projectUri.normalizeUriKey(doc.uri) ===
              projectUri.normalizeUriKey(draft.output),
        )
      )
        throw Error('请先保存合并结果')
      draft.hash = await snapshot(workspace, 'seal', [draft.uid])
      send('sealed', '已选用保存的合并结果')
      return
    }
    draft.hash = null
    if (!draft.output) {
      const names = await snapshot(workspace, 'draft', [pending.ticket, row.index, draft.uid])
      if (chat.pendingApproval !== pending) return
      const root = projectUri(v)
      if (projectUri.normalizeUriKey(root) !== projectUri.normalizeUriKey(workspace))
        throw Error('项目已切换')
      for (const key of ['current', 'base', 'target', 'result'])
        draft[key] = draftUri(root, names[key], v)
      draft.output = draft.result
    }
    const { base, current, target, output } = draft
    try {
      await v.commands.executeCommand('_open.mergeEditor', {
        base,
        input1: { uri: current, title: '当前文件' },
        input2: { uri: target, title: '恢复目标' },
        output,
      })
      send('open', '在合并编辑器完成并保存结果后，点击「使用已保存结果」。')
    } catch {
      await v.window.showTextDocument(output)
      send('open', '当前 VS Code 不支持三方编辑器，请编辑并保存当前文件的副本。')
    }
  } catch (e) {
    send(draft.output ? 'open' : 'error', e.message)
  } finally {
    draft.busy = false
    if (chat.pendingApproval !== pending) await discard(workspace, draft)
  }
}

async function discard(workspace, draft) {
  if (draft.busy || !draft.output || draft.disposed) return
  draft.disposed = true
  try {
    await snapshot(workspace, 'discard', [draft.uid])
  } catch {}
}

async function confirm(chat, s, ticket, label, rows, action, selectable, direct, single = false) {
  const conflicts = rows.filter((row) => row.conflict).length
  if (!conflicts && (single || (direct && chat.directRestore(s.workspace))))
    return rows.map((row) => [row.index, 'auto'])
  if (!chat.view || chat.pendingApproval) throw Error('无法显示检查点确认卡片')
  const u = projectUri(v)
  const data = {
    id: randomUUID(),
    name: 'checkpoint',
    question: '是否' + label + '？',
    action,
    changes: require('./versions').publicRows(rows),
    selectable,
    direct: direct && !conflicts,
    detail:
      (action === '合入当前'
        ? '只合入勾选的文件，保留当前对话。'
        : action === '恢复文件'
          ? '仅恢复勾选的文件，保留当前对话。'
          : action === '撤销修改'
            ? '只撤销选中的文件，保留对话。'
            : '切换对话上下文。') +
      (conflicts
        ? '有 ' + conflicts + ' 个冲突。恢复目标会覆盖当前内容，保留当前会跳过该文件。'
        : (selectable ? '未勾选的文件保持现状。' : '') + '本轮期间手动保存的修改也可能被撤回。'),
    location: require('./remote').host(u) + ' · ' + u.path,
  }
  const drafts = new Map()
  try {
    const decision = await new Promise((resolve) => {
      chat.pendingApproval = { data, rows, resolve, ticket, drafts, workspace: s.workspace }
      chat.post('approvalRequest', data)
    })
    if (!decision.allowed || chat.session !== s) return
    const indices =
      selectable && Array.isArray(decision.selected)
        ? [...new Set(decision.selected)]
        : rows.map((_, i) => i)
    if (rows.length && !indices.length) throw Error('请至少选择一个文件')
    const choices = indices.map((i) => {
      if (!Number.isInteger(i) || !rows[i]) throw Error('文件选择已失效')
      const row = rows[i]
      if (!row.conflict) return [row.index, 'auto']
      const value = decision.resolutions?.[i]
      if (value === 'keep' || value === 'target') return [row.index, value]
      const draft = drafts.get(i)
      if (value === 'manual' && draft?.hash && !draft.busy) return [row.index, draft.hash]
      throw Error('未解决冲突：' + row.path)
    })
    if (data.direct && decision.direct) await chat.setDirectRestore(s.workspace, true)
    return choices
  } finally {
    for (const draft of drafts.values()) await discard(s.workspace, draft)
  }
}
// The editor may still be open after the user picked a saved result.
async function decide(chat, m) {
  const pending = chat.pendingApproval
  if (!pending || pending.data.id !== m.id || pending.checking) return
  if (m.allow === true && pending.drafts?.size) {
    pending.checking = true
    for (const [i, draft] of pending.drafts) {
      if (
        m.resolutions?.[i] !== 'manual' ||
        !draft.hash ||
        (pending.data.selectable && Array.isArray(m.selected) && !m.selected.includes(i))
      )
        continue
      try {
        const hash = await snapshot(pending.workspace, 'seal', [draft.uid])
        if (
          draft.hash !== hash ||
          v.workspace.textDocuments.some(
            (doc) =>
              doc.isDirty &&
              projectUri.normalizeUriKey(doc.uri) ===
                projectUri.normalizeUriKey(draft.output),
          )
        )
          throw Error('合并草稿已变化，请保存后重新选择结果。')
      } catch (e) {
        if (chat.pendingApproval !== pending) return
        draft.hash = null
        pending.checking = false
        chat.post('approvalRequest', pending.data)
        for (const [index, item] of pending.drafts) {
          if (item.output)
            chat.post('mergeState', {
              id: m.id,
              index,
              state: 'open',
              message: index === i ? e.message : '请重新选择已保存结果。',
            })
        }
        return
      }
    }
    if (chat.pendingApproval !== pending) return
  }
  chat.finishApproval(
    m.id,
    m.allow === true,
    m.similar === true,
    m.direct === true,
    m.selected,
    m.resolutions,
  )
}
module.exports = { manual, confirm, decide, draftUri }
