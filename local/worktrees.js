'use strict'
const v = require('vscode')
const fs = require('node:fs')
const os = require('node:os')
const nodePath = require('node:path')
const path = require('node:path').posix
const { randomUUID } = require('node:crypto')
const project = require('./workspace')
const remote = require('./remote')
const targets = require('./targets')
const {
  normalizeUriKey,
  normalizeComparePath,
  toWindowsFsPath,
  relativeInside,
} = targets.detect

const key = 'bridge.worktrees.v1'
const quote = targets.posix.quote
const rootCheck = targets.posix.rootCheck
const psQuote = targets.windows.psQuote
const psRootCheck = targets.windows.psRootCheck

function isLocalWindows(uri) {
  const info = remote.targetInfo(uri)
  return info.locality === 'local' && info.os === 'windows'
}

function isRemoteWindowsPs(uri) {
  const info = remote.targetInfo(uri)
  return info.locality === 'remote' && info.os === 'windows' && info.shell === 'powershell'
}

async function assertLocalWindowsRepoRoot(uri) {
  const top = (await remote.gitExecLocal(['rev-parse', '--show-toplevel'], { base: uri })).trim()
  if (
    !top ||
    normalizeComparePath(top, 'windows') !== normalizeComparePath(uri, 'windows')
  ) {
    throw Error('请打开仓库根目录')
  }
}

function list(ctx) {
  const result = []
  const available = project.folders(v)
  for (const tree of ctx.globalState.get(key, [])) {
    const parentKey = normalizeUriKey(tree.parent)
    const base = available.find((f) => normalizeUriKey(f.uri) === parentKey)?.uri
    if (!base || !/^codex-remote-[a-f0-9-]{36}$/.test(tree.name)) continue
    const uri = base.with({ path: path.join(path.dirname(base.path), tree.name) })
    result.push({
      uri,
      base,
      tree,
      label: '工作树 · ' + tree.name.slice(13, 21),
      description: remote.host(base) + ' · ' + uri.path,
    })
  }
  return result
}

async function create(manager, t) {
  const base = t.base
  const name = 'codex-remote-' + randomUUID()
  const folder = path.join(path.dirname(base.path), name)
  const folderUri = base.with({ path: folder })
  const info = remote.targetInfo(base)
  const displayFolder = info.os === 'windows' ? toWindowsFsPath(folderUri) : folder
  if (
    (await v.window.showWarningMessage(
      '从已提交的 HEAD 创建独立工作树？',
      {
        modal: true,
        detail:
          remote.host(base) +
          ' · ' +
          displayFolder +
          '\n未提交的修改不会复制。将创建同名本地分支，工作树和分支在关闭对话后保留。',
      },
      '创建',
    )) !== '创建'
  )
    return

  const root = { base, uri: base }
  let commit
  if (isLocalWindows(base)) {
    commit = await project.run(root, async () => {
      await assertLocalWindowsRepoRoot(base)
      return (await remote.gitExecLocal(['rev-parse', '--verify', 'HEAD'], { base })).trim()
    })
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error('无法确定起始提交')
    await project.run(root, async () => {
      await assertLocalWindowsRepoRoot(base)
      await remote.gitExecLocal(
        ['worktree', 'add', '-b', name, '--', toWindowsFsPath(folderUri), commit],
        { base },
      )
    })
  } else if (isRemoteWindowsPs(base)) {
    commit = (
      await project.run(root, () =>
        remote.gitCommand(psRootCheck + 'git rev-parse --verify HEAD'),
      )
    ).trim()
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error('无法确定起始提交')
    await project.run(root, () =>
      remote.gitCommand(
        psRootCheck +
          'git worktree add -b ' +
          psQuote(name) +
          ' -- ' +
          psQuote(toWindowsFsPath(folderUri)) +
          ' ' +
          commit,
      ),
    )
  } else {
    const folderArg = info.os === 'windows' ? toWindowsFsPath(folderUri) : folder
    commit = (
      await project.run(root, () =>
        remote.gitCommand(rootCheck + 'git rev-parse --verify HEAD'),
      )
    ).trim()
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error('无法确定起始提交')
    await project.run(root, () =>
      remote.gitCommand(
        rootCheck + 'git worktree add -b ' + name + ' -- ' + quote(folderArg) + ' ' + commit,
      ),
    )
  }

  const tree = { parent: base.toString(), name, commit }
  await manager.ctx.globalState.update(key, [tree, ...manager.ctx.globalState.get(key, [])])
  manager.select(manager.create(base, { uri: folderUri, tree }))
}

// Use a disposable index so that staged changes and untracked, non-ignored
// files can be compared without touching either checkout's real index.
async function snapshot(t) {
  if (isLocalWindows(t.uri)) {
    return project.run(t, async () => {
      await assertLocalWindowsRepoRoot(t.uri)
      const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'cbr-wt-'))
      const indexFile = nodePath.join(dir, 'index')
      const env = { GIT_INDEX_FILE: indexFile }
      try {
        await remote.gitExecLocal(['read-tree', 'HEAD'], { base: t.uri, env })
        await remote.gitExecLocal(['add', '-A', '--', '.'], { base: t.uri, env })
        const out = await remote.gitExecLocal(['write-tree'], { base: t.uri, env })
        const id = out.trim().split(/\r?\n/).at(-1)
        if (!/^[a-f0-9]{40,64}$/.test(id)) throw Error('无法生成 Git 比较版本')
        return id
      } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
      }
    })
  }

  if (isRemoteWindowsPs(t.uri)) {
    const psCmd =
      psRootCheck +
      '$__d = Join-Path ([System.IO.Path]::GetTempPath()) ("cbr-wt-" + [System.Guid]::NewGuid().ToString("N")); ' +
      '[System.IO.Directory]::CreateDirectory($__d) | Out-Null; ' +
      'try { ' +
      '$env:GIT_INDEX_FILE = Join-Path $__d "index"; ' +
      'git read-tree HEAD; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ' +
      'git add -A -- .; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ' +
      'git write-tree; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } ' +
      '} finally { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $__d -Recurse -Force -ErrorAction SilentlyContinue }'
    const output = await project.run(t, () => remote.gitCommand(psCmd))
    const id = output.trim().split(/\r?\n/).at(-1)
    if (!/^[a-f0-9]{40,64}$/.test(id)) throw Error('无法生成 Git 比较版本')
    return id
  }

  const output = await project.run(t, () =>
    remote.gitCommand(
      rootCheck +
        'd=$(mktemp -d); trap \'rm -f -- "$d/index" "$d/index.lock"; rmdir "$d"\' EXIT; ' +
        'export GIT_INDEX_FILE="$d/index"; git read-tree HEAD; git add -A -- .; git write-tree',
    ),
  )
  const id = output.trim().split(/\r?\n/).at(-1)
  if (!/^[a-f0-9]{40,64}$/.test(id)) throw Error('无法生成 Git 比较版本')
  return id
}

async function action(manager, t) {
  if (!t.base || t.removed) return
  const choices = [
    { label: '新建隔离对话', description: '从项目 HEAD 创建 Git Worktree', action: 'new' },
    { label: '切换项目或已有工作树', action: 'switch' },
  ]
  if (t.tree)
    choices.push({ label: '预览并合入原项目', description: '检查冲突后写入，不提交', action: 'apply' })
  const targetsMap = new Map()
  const baseKey = normalizeUriKey(t.base)
  const curKey = normalizeUriKey(t.uri)
  for (const other of manager.tasks.values()) {
    if (
      normalizeUriKey(other.base) === baseKey &&
      normalizeUriKey(other.uri) !== curKey
    )
      targetsMap.set(normalizeUriKey(other.uri), other)
  }
  if (t.tree && !targetsMap.has(baseKey))
    targetsMap.set(baseKey, { uri: t.base, base: t.base, title: '原项目' })
  for (const target of targetsMap.values())
    choices.push({ label: '比较 · ' + target.title, description: target.uri.path, target })
  const choice = await v.window.showQuickPick(choices, { title: 'Git 工作树 · ' + t.uri.path })
  if (!choice || t.removed) return
  if (choice.action === 'new') return create(manager, t)
  if (choice.action === 'switch') return manager.switchProject()
  const apply = choice.action === 'apply'
  const target = choice.target || { uri: t.base, base: t.base }
  if (manager.treeLock) throw Error('请先完成上一次工作树操作')
  if (t.readonly && apply) throw Error('只读对话不能合入')
  const dirty = () =>
    v.workspace.textDocuments.some(
      (d) =>
        d.isDirty &&
        [t.uri, target.uri].some((u) => {
          const rel = relativeInside(u, d.uri, { env: v.env })
          return rel !== null && rel !== ''
        }),
    )
  if (dirty()) throw Error('请先保存两个目录中的文件')
  if (
    manager.conflict(t) ||
    manager.conflict(target) ||
    t.chat.busy ||
    t.lock ||
    t.queued ||
    t.chat.session?.goalActive
  )
    throw Error('请等待两个目录的任务结束')
  t.lock = true
  manager.treeLock = target.uri
  manager.refresh()
  try {
    const from = apply ? t.tree.commit : await snapshot(target)
    const to = await snapshot(t)
    if (!/^[a-f0-9]{40,64}$/.test(from)) throw Error('起始版本无效')

    if (isLocalWindows(target.uri)) {
      const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', from, to, '--']
      const patchBuf = await project.run(target, async () => {
        await assertLocalWindowsRepoRoot(target.uri)
        return remote.gitExecLocal(diffArgs, { base: target.uri, binary: true })
      })
      const patch = patchBuf.toString('utf8')
      if (!patch.trim()) return v.window.showInformationMessage('没有差异。')
      await v.window.showTextDocument(
        await v.workspace.openTextDocument({ language: 'diff', content: patch }),
        { preview: true },
      )
      if (!apply) return
      const fingerprint = await snapshot(target)
      await project.run(target, async () => {
        await assertLocalWindowsRepoRoot(target.uri)
        await remote.gitExecLocal(['apply', '--check', '--whitespace=nowarn'], {
          base: target.uri,
          input: patchBuf,
        })
      })
      if (
        (await v.window.showWarningMessage(
          '将预览中的工作树改动合入原项目？',
          {
            modal: true,
            detail:
              toWindowsFsPath(t.uri) +
              ' → ' +
              toWindowsFsPath(target.uri) +
              '\n包含新增、修改和删除，不会自动提交。',
          },
          '确认合入',
        )) !== '确认合入'
      )
        return
      if (
        t.removed ||
        dirty() ||
        (await snapshot(target)) !== fingerprint ||
        (await snapshot(t)) !== to
      )
        throw Error('预览后文件已变化，请重新比较')
      await project.run(target, async () => {
        await assertLocalWindowsRepoRoot(target.uri)
        await remote.gitExecLocal(['apply', '--check', '--whitespace=nowarn'], {
          base: target.uri,
          input: patchBuf,
        })
        await remote.gitExecLocal(['apply', '--whitespace=nowarn'], {
          base: target.uri,
          input: patchBuf,
        })
      })
      v.window.showInformationMessage('改动已合入，请检查原项目的 Git 差异。')
      return
    }

    if (isRemoteWindowsPs(target.uri)) {
      const diffBase = 'git diff --no-ext-diff --no-textconv --binary --full-index ' + from + ' ' + to
      const runPs = (cmd) => project.run(target, () => remote.gitCommand(psRootCheck + cmd))
      const patch = await runPs(diffBase + ' --')
      if (!patch.trim()) return v.window.showInformationMessage('没有差异。')
      await v.window.showTextDocument(
        await v.workspace.openTextDocument({ language: 'diff', content: patch }),
        { preview: true },
      )
      if (!apply) return
      const fingerprint = await snapshot(target)
      // Write diff to a temp binary file so PowerShell never corrupts CRLF or binary patches via string piping.
      const runApplyPs = (doApply) =>
        runPs(
          '$__p = Join-Path ([System.IO.Path]::GetTempPath()) ("cbr-patch-" + [System.Guid]::NewGuid().ToString("N") + ".diff"); ' +
            'try { ' +
            diffBase + ' --output=$__p --' +
            '; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ' +
            'git apply --check --whitespace=nowarn $__p; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ' +
            (doApply ? 'git apply --whitespace=nowarn $__p; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } ' : '') +
            '} finally { Remove-Item -LiteralPath $__p -Force -ErrorAction SilentlyContinue }',
        )
      await runApplyPs(false)
      if (
        (await v.window.showWarningMessage(
          '将预览中的工作树改动合入原项目？',
          {
            modal: true,
            detail:
              toWindowsFsPath(t.uri) +
              ' → ' +
              toWindowsFsPath(target.uri) +
              '\n包含新增、修改和删除，不会自动提交。',
          },
          '确认合入',
        )) !== '确认合入'
      )
        return
      if (
        t.removed ||
        dirty() ||
        (await snapshot(target)) !== fingerprint ||
        (await snapshot(t)) !== to
      )
        throw Error('预览后文件已变化，请重新比较')
      await runApplyPs(true)
      v.window.showInformationMessage('改动已合入，请检查原项目的 Git 差异。')
      return
    }

    const diff = 'git diff --no-ext-diff --no-textconv --binary --full-index ' + from + ' ' + to + ' --'
    const run = (cmd) => project.run(target, () => remote.gitCommand(rootCheck + cmd))
    const patch = await run(diff)
    if (!patch.trim()) return v.window.showInformationMessage('没有差异。')
    await v.window.showTextDocument(
      await v.workspace.openTextDocument({ language: 'diff', content: patch }),
      { preview: true },
    )
    if (!apply) return
    const fingerprint = await snapshot(target)
    const check = 'set -o pipefail; ' + diff + ' | git apply --check --whitespace=nowarn'
    await run(check)
    if (
      (await v.window.showWarningMessage(
        '将预览中的工作树改动合入原项目？',
        {
          modal: true,
          detail: t.uri.path + ' → ' + target.uri.path + '\n包含新增、修改和删除，不会自动提交。',
        },
        '确认合入',
      )) !== '确认合入'
    )
      return
    if (
      t.removed ||
      dirty() ||
      (await snapshot(target)) !== fingerprint ||
      (await snapshot(t)) !== to
    )
      throw Error('预览后文件已变化，请重新比较')
    await run(check + '; ' + diff + ' | git apply --whitespace=nowarn')
    v.window.showInformationMessage('改动已合入，请检查原项目的 Git 差异。')
  } finally {
    t.lock = false
    manager.treeLock = null
    manager.refresh()
  }
}

module.exports = { list, action, snapshot }
