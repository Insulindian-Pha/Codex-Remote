'use strict'
const { snapshot, reviewDiff } = require('./remote')

// A file-only undo or files retained during a rewind are changes between turns.
// Include them in both directions so switching branches is reversible.
function pathOf(version) {
  const path = []
  for (let i = 0; i <= version.points.length; i++) {
    if (i) {
      const {id, before, after} = version.points[i-1]
      path.push([id, before, after])
    }
    for (const extra of version.extras || [])
      if (extra.index === i) path.push(['files', ...extra.pair])
  }
  return path
}
function route(from, to) {
  const a = pathOf(from), b = pathOf(to)
  let i = 0
  while (i < a.length && i < b.length && a[i].every((v,k)=>v === b[i][k])) i++
  const steps = a.slice(i).reverse().map(([,x,y])=>[y,x])
    .concat(b.slice(i).map(([,x,y])=>[x,y]))
  if (steps.some(([x,y])=>!x || !y)) throw Error('路径中有未记录的检查点，无法切换')
  return steps
}

function publicRows(rows) {
  return rows.map(({blobs,...row}) => row)
}

async function showChanges(chat,s,id) {
  const point = s.points.find(p=>p.id === id)
  if (!point?.after) return
  const rows = point.changes || await snapshot(s.workspace,'stats',[point.before,point.after])
  if (chat.session !== s || chat.switching) return
  point.changes = rows
  publishReview(chat,s,id,rows)
}

function publishReview(chat,s,id,rows) {
  if (chat.session !== s) return
  chat.review = rows.length ? {id, rows, s} : null
  chat.post('changes',rows.length ? {id, root:s.rootPath, rows:publicRows(rows)} : null)
}

async function diff(chat,m) {
  const pending = chat.pendingApproval?.data
  const approval = pending?.name === 'checkpoint' && pending.id === m.id
  const review = chat.review
  const rows = approval ? chat.pendingApproval.rows :
    review?.id === m.id && review.s === chat.session ? review.rows : null
  if (!rows) throw Error('文件列表已变化，请重新打开')
  const selection = m.all ? rows.filter(row=>!row.binary) :
    Number.isInteger(m.index) && rows[m.index] ? [rows[m.index]] : []
  if (!selection.length) throw Error('没有可预览的文本文件')
  const s = chat.session
  for (const row of selection) {
    if (chat.session !== s) return
    await reviewDiff(s.workspace,row,approval ? (row.conflict ? '当前 → 恢复目标' : '当前 → 恢复后') : '修改前 → 修改后',m.all)
  }
}

function inputFor(turn, edited) {
  const input = turn?.items.find(item=>item.type === 'userMessage')?.content
  if (!input) throw Error('无法读取原提问')
  const text = input.filter(c=>c.type === 'text').map(c=>c.text).join('\n')
          .replace('\n\n引用远程路径（以 / 结尾的是文件夹，请按需列目录和读取）：', '\n\n引用项目路径（以 / 结尾的是文件夹，请按需列目录和读取）：')
    .replace(/^Current (?:remote|workspace) editor: ".*"\n/,'')
  const images = input.filter(c=>c.type === 'image').map(c=>c.url)
  if (input.some(c=>!['text','image'].includes(c.type)) ||
      images.some(url=>typeof url !== 'string' || !url.startsWith('data:image/')))
    throw Error('原附件暂不可用，无法自动重发')
  if (edited !== undefined && (typeof edited !== 'string' || !edited.trim()))
    throw Error('请填写新的提问')
  const refs = '\n\n引用项目路径（以 / 结尾的是文件夹，请按需列目录和读取）：'
  const suffix = text.lastIndexOf(refs)
  if (edited && suffix >= 0 && !edited.includes(refs)) edited += text.slice(suffix)
  return {text:edited ?? text, images}
}

module.exports = {route,publicRows,showChanges,publishReview,diff,inputFor}
