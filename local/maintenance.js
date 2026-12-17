'use strict'
const v = require('vscode')
const {remote, snapshot} = require('./remote')

async function manage(chat) {
  if (chat.busy || chat.switching || chat.session?.goalActive)
    return v.window.showWarningMessage('请先等待本轮结束并暂停自动目标。')
  chat.switching = true
  try {
    const {workspace} = await remote('info')
    const {stats, size, directory, token, paths} = await snapshot(workspace, 'status')
    const detail = [workspace, directory, '快照对象占用 ' + (size / 1048576).toFixed(2) + ' MiB（不含草稿和扫描缓存）']
    if (stats) detail.push('上次扫描 ' + stats.files + ' 个文件，复用 ' + stats.reused +
      ' 个，跳过 ' + stats.skipped + ' 个，耗时 ' + stats.ms + ' ms')
    if (!token) return await v.window.showInformationMessage('检查点 · 没有待处理的恢复', {
      modal:true, detail:detail.join('\n'),
    })
    const options = new Map([['撤回文件修改','rollback'], ['完成文件恢复','complete'], ['保留磁盘现状','accept']])
    detail.push('上次写入中断，或未收到确认。请先核对文件和历史对话。以下操作仅处理文件，不切换对话。保留现状将关闭本次恢复记录。',
      ...paths.slice(0,15), paths.length > 15 ? '共 ' + paths.length + ' 个文件' : '')
    const choice = await v.window.showWarningMessage('如何处理未确认的文件恢复？',
      {modal:true, detail:detail.join('\n')}, ...options.keys())
    if (!options.has(choice)) return
    if (chat.busy || chat.session?.goalActive ||
        v.workspace.textDocuments.some(doc => doc.isDirty && v.workspace.getWorkspaceFolder(doc.uri)))
      throw Error('请先停止任务并保存项目文件')
    await snapshot(workspace, 'resolve', [token,options.get(choice)])
    chat.close()
    chat.post('reset','')
    chat.showHome()
    v.window.showInformationMessage('已处理恢复记录。请从历史中打开与文件对应的对话。')
  } catch (e) {
    v.window.showErrorMessage('检查点管理失败：' + e.message)
  } finally {
    chat.switching = false
  }
}

async function acknowledge(workspace, result) {
  if (!result?.token) return
  try {
    await snapshot(workspace,'resolve',[result.token,'accept'])
  } catch (e) {
    throw Error('文件已写入，但确认失败。请运行 Codex Remote: 管理检查点。' + e.message)
  }
}
module.exports = {manage, acknowledge}
