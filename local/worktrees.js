'use strict'
const v = require('vscode')
const path = require('node:path').posix
const {randomUUID} = require('node:crypto')
const project = require('./workspace')
const {gitCommand,host} = require('./remote')
const key = 'bridge.worktrees.v1'
const quote = x => "'" + x.replaceAll("'", "'\\''") + "'"
const rootCheck = 'set -e; unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; test "$(git rev-parse --show-toplevel)" -ef . || { echo 请打开仓库根目录; exit 1; }; '
function list(ctx) {
  const result = []
  for (const tree of ctx.globalState.get(key,[])) {
    const base = project.folders(v).find(f=>f.uri.toString()===tree.parent)?.uri
    if (!base || !/^codex-remote-[a-f0-9-]{36}$/.test(tree.name)) continue
    const uri = base.with({path:path.join(path.dirname(base.path),tree.name)})
    result.push({uri,base,tree,label:'工作树 · '+tree.name.slice(13,21),description:host(base)+' · '+uri.path})
  }
  return result
}
async function create(manager,t) {
  const base = t.base
  const name = 'codex-remote-'+randomUUID()
  const folder = path.join(path.dirname(base.path),name)
  if (await v.window.showWarningMessage('从已提交的 HEAD 创建独立工作树？',
    {modal:true,detail:host(base)+' · '+folder+'\n未提交的修改不会复制。将创建同名本地分支，工作树和分支在关闭对话后保留。'},'创建')!=='创建') return
  const root = {base,uri:base}
  const commit = (await project.run(root,()=>gitCommand(rootCheck+'git rev-parse --verify HEAD'))).trim()
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error('无法确定起始提交')
  await project.run(root,()=>gitCommand(rootCheck+'git worktree add -b '+name+' -- '+quote(folder)+' '+commit))
  const tree = {parent:base.toString(),name,commit}
  await manager.ctx.globalState.update(key,[tree,...manager.ctx.globalState.get(key,[])])
  manager.select(manager.create(base,{uri:base.with({path:folder}),tree}))
}

// Use a disposable index so that staged changes and untracked, non-ignored
// files can be compared without touching either checkout's real index.
async function snapshot(t) {
  const output = await project.run(t,()=>gitCommand(rootCheck+
    'd=$(mktemp -d); trap \'rm -f -- "$d/index" "$d/index.lock"; rmdir "$d"\' EXIT; '+
    'export GIT_INDEX_FILE="$d/index"; git read-tree HEAD; git add -A -- .; git write-tree'))
  const id = output.trim().split('\n').at(-1)
  if (!/^[a-f0-9]{40,64}$/.test(id)) throw Error('无法生成 Git 比较版本')
  return id
}
async function action(manager,t) {
  if (!t.base || t.removed) return
  const choices = [{label:'新建隔离对话',description:'从项目 HEAD 创建 Git Worktree',action:'new'},
    {label:'切换项目或已有工作树',action:'switch'}]
  if (t.tree) choices.push({label:'预览并合入原项目',description:'检查冲突后写入，不提交',action:'apply'})
  const targets = new Map()
  for (const other of manager.tasks.values()) {
    if (other.base?.toString()===t.base.toString() && other.uri.toString()!==t.uri.toString())
      targets.set(other.uri.toString(),other)
  }
  if (t.tree && !targets.has(t.base.toString())) targets.set(t.base.toString(),{uri:t.base,base:t.base,title:'原项目'})
  for (const target of targets.values()) choices.push({label:'比较 · '+target.title,description:target.uri.path,target})
  const choice = await v.window.showQuickPick(choices,{title:'Git 工作树 · '+t.uri.path})
  if (!choice || t.removed) return
  if (choice.action==='new') return create(manager,t)
  if (choice.action==='switch') return manager.switchProject()
  const apply = choice.action==='apply'
  const target = choice.target || {uri:t.base,base:t.base}
  if (manager.treeLock) throw Error('请先完成上一次工作树操作')
  if (t.readonly && apply) throw Error('只读对话不能合入')
  const dirty = ()=>v.workspace.textDocuments.some(d=>d.isDirty && [t.uri,target.uri].some(u=>
    d.uri.scheme===u.scheme && d.uri.authority===u.authority && d.uri.path.startsWith(u.path+'/')))
  if (dirty()) throw Error('请先保存两个目录中的文件')
  if (manager.conflict(t) || manager.conflict(target) || t.chat.busy || t.lock || t.queued || t.chat.session?.goalActive)
    throw Error('请等待两个目录的任务结束')
  t.lock = true
  manager.treeLock = target.uri
  manager.refresh()
  try {
    const from = apply ? t.tree.commit : await snapshot(target)
    const to = await snapshot(t)
    if (!/^[a-f0-9]{40,64}$/.test(from)) throw Error('起始版本无效')
    const diff = 'git diff --no-ext-diff --no-textconv --binary --full-index '+from+' '+to+' --'
    const run = cmd=>project.run(target,()=>gitCommand(rootCheck+cmd))
    const patch = await run(diff)
    if (!patch.trim()) return v.window.showInformationMessage('没有差异。')
    await v.window.showTextDocument(await v.workspace.openTextDocument({language:'diff',content:patch}),{preview:true})
    if (!apply) return
    const fingerprint = await snapshot(target)
    const check = 'set -o pipefail; '+diff+' | git apply --check --whitespace=nowarn'
    await run(check)
    if (await v.window.showWarningMessage('将预览中的工作树改动合入原项目？',
      {modal:true,detail:t.uri.path+' → '+target.uri.path+'\n包含新增、修改和删除，不会自动提交。'},'确认合入')!=='确认合入') return
    if (t.removed || dirty() || await snapshot(target)!==fingerprint || await snapshot(t)!==to)
      throw Error('预览后文件已变化，请重新比较')
    await run(check+'; '+diff+' | git apply --whitespace=nowarn')
    v.window.showInformationMessage('改动已合入，请检查原项目的 Git 差异。')
  } finally {
    t.lock=false
    manager.treeLock=null
    manager.refresh()
  }
}
module.exports = {list,action,snapshot}
