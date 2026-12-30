'use strict'
const { observe, checkRead } = require('./operations')
const projectUri = require('./workspace')
const v = require('vscode')
const path = require('node:path').posix
const { randomUUID } = require('node:crypto')
const commandRule = require('./command-rule')
const targets = require('./targets')
const {
  normalizeUriKey,
  relativeInside,
  hostLabel,
} = targets.detect

const jobs = new Map()
const previews = new Map()
const limit = 524288
const fs = v.workspace.fs

function root() {
  const uri = projectUri(v)
  if (!uri) throw Error('请打开一个受信任的本机、WSL 或 Remote SSH 项目文件夹')
  return uri
}

function host(u) {
  return hostLabel(u)
}

function targetInfo(rootUri) {
  const u = rootUri || projectUri(v)
  return targets.targetInfo(u, v)
}

function doctorCommand(rootUri) {
  const u = rootUri || projectUri(v)
  const cfg = v.workspace.getConfiguration?.('remoteBridge')
  return targets.detect.doctorCommand(u, { env: v.env, config: cfg })
}

function toolPromptContext(rootUri) {
  const u = rootUri || projectUri(v)
  const cfg = v.workspace.getConfiguration?.('remoteBridge')
  return targets.detect.toolPromptContext(u, { env: v.env, config: cfg })
}

// Probe the remote filesystem before dispatch. Retrying a failed operation
// itself could repeat a write or run a shell command twice.
async function waitForRoot(task, current) {
  if (task?.uri?.scheme !== 'vscode-remote') return
  const deadline = Date.now() + 120000
  const isWsl = task?.uri?.authority?.startsWith('wsl+') || v.env?.remoteName === 'wsl'
  try {
    for (;;) {
      if (!current() || !projectUri(v)) throw Error('项目已关闭或操作已取消')
      try {
        await fs.stat(task.uri)
        return
      } catch (e) {
        if (
          Date.now() >= deadline ||
          !['Unavailable', 'ECONNRESET', 'ETIMEDOUT', 'ENOTCONN'].includes(e.code)
        )
          throw e
        if (!task.offline) {
          task.offline = true
          task.emit('loading', isWsl ? '等待 WSL 重新连接…' : '等待 Remote SSH 重新连接…')
        }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
  } finally {
    if (task.offline) {
      task.offline = false
      if (current()) task.emit('loading', '正在处理…')
      task.refresh()
    }
  }
}
exports.waitForRoot = waitForRoot

async function resolve(base, file, create = false) {
  if (
    !file ||
    typeof file !== 'string' ||
    /[\\\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file) ||
    path.isAbsolute(file) ||
    file.split('/').includes('..')
  )
    throw Error('需要项目内相对路径')
  const parts = file.split('/').filter((x) => x && x !== '.')
  let u = base
  for (const [i, part] of parts.entries()) {
    u = v.Uri.joinPath(u, part)
    try {
      const st = await fs.stat(u)
      if (st.type & v.FileType.SymbolicLink) throw Error('拒绝符号链接')
    } catch (e) {
      if (!create || e.code !== 'FileNotFound' || i !== parts.length - 1)
        throw e
      const entries = await fs.readDirectory(v.Uri.joinPath(u, '..'))
      if (entries.some(([n]) => n === part)) throw Error('文件状态异常')
    }
  }
  return u
}

function run(base, command, id, progress, internal = false) {
  return targets.runCommand({
    v,
    fs,
    base,
    command,
    id,
    progress,
    internal,
    host,
    task: projectUri.task(),
    root,
    jobs,
  })
}

// An isolated worktree may be outside VS Code's indexed workspace.
async function treeFiles(rootUri) {
  const dirs = [rootUri],
    files = []
  for (let i = 0; i < dirs.length && i < 1500; i++) {
    for (const [name, type] of await fs.readDirectory(dirs[i])) {
      const child = v.Uri.joinPath(dirs[i], name)
      if (type === v.FileType.File) files.push(child)
      if (files.length > 1500) return files
      if (
        type === v.FileType.Directory &&
        !['.git', 'node_modules', 'dist', '.venv', 'build'].includes(name)
      )
        dirs.push(child)
    }
  }
  return files
}

async function perform({
  name,
  args: a,
  id,
  workspace,
  mode = 'ask',
  currentMode = () => mode,
  requestApproval,
  commandRules,
  authorize,
  session,
  progress = () => {},
}) {
  const uri = root()
  const wsKey = normalizeUriKey(workspace)
  if (normalizeUriKey(uri) !== wsKey) throw Error('项目已变更')
  const base = uri
  let cancelled = false
  jobs.set(id, () => {
    cancelled = true
  })
  const task = projectUri.task()
  const turn = session?.turn
  const valid = () =>
    session?.turn === turn &&
    !cancelled &&
    !task?.stopping &&
    !session?.cancelled &&
    (!task || task.chat.session === session)
  const mutate = (file, work) => {
    if (!task?.manager?.operations) return work()
    return task.manager.operations.run(task, file, valid, async () => {
      progress('running')
      if (!session?.before || !session.scanOptions) return work()
      const operations = session.operations
      const capture = () =>
        file
          ? exports.snapshot(workspace, 'single', [
              Buffer.from(file).toString('hex'),
              session.scanOptions[1],
            ])
          : exports.snapshot(workspace, 'capture', session.scanOptions)
      const before = await capture()
      if (!valid() || session.operations !== operations) throw Error('操作已取消')
      try {
        return await work()
      } finally {
        try {
          operations.push([before, await capture()])
        } catch {
          session.untracked = true
        }
      }
    })
  }
  const expiry = Date.now() + 210000
  const confirm = async (title, detail) => {
    const rule = name === 'remote_run' && commandRules && commandRule(detail)
    const key = rule && JSON.stringify([wsKey, rule.key])
    if (rule && commandRules.has(key)) return
    progress('approval')
    const decision = requestApproval
      ? requestApproval({
          ruleLabel: rule?.label,
          name,
          title,
          detail,
          location: host(uri) + ' · ' + base.path,
          reason: typeof a.reason === 'string' ? a.reason.slice(0, 240) : '',
        })
      : name === 'remote_write'
        ? v.window.showWarningMessage(
            host(uri) + ' · ' + title + ' ' + detail,
            '允许一次',
            '拒绝',
          )
        : v.window.showWarningMessage(
            title,
            {
              modal: true,
              detail: host(uri) + ' · ' + base.path + '\n\n' + detail,
            },
            '允许一次',
          )
    let timer
    const choice = await Promise.race([
      decision,
      new Promise((ok) => {
        timer = setTimeout(ok, 210000)
      }),
    ]).finally(() => clearTimeout(timer))
    if (
      (choice !== '允许一次' && !(rule && choice === '允许类似')) ||
      cancelled ||
      Date.now() > expiry ||
      normalizeUriKey(root()) !== wsKey
    )
      throw Error(
        cancelled
          ? '已取消'
          : normalizeUriKey(root()) !== wsKey
            ? '工作区已切换'
            : Date.now() >= expiry
              ? '审批超时'
              : '用户拒绝',
      )
    if (choice === '允许类似') commandRules.add(key)
    progress('running')
  }
  if (name === 'remote_run') {
    if (typeof a.command !== 'string' || !a.command.trim())
      throw Error('命令不能为空')
    const command = a.command.replace(/\r\n/g, '\n')
    // CB_CMD is passed as base64 in a single environment variable.
    if (Buffer.byteLength(command) > 48 * 1024)
      throw Error('命令超过 48 KiB，请拆分执行')
    if (/[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/.test(command))
      throw Error('命令包含不支持的控制字符')
    const info = targetInfo(base)
    const permission = currentMode()
    const query = targets.isInspectCommand(command, info)
    if (permission !== 'full' && !(permission === 'auto' && query)) {
      const promptTitle =
        info.locality === 'local'
          ? '以本机当前用户的完整权限执行命令？'
          : info.remoteName === 'wsl'
            ? '执行 WSL 终端命令？此命令具有 WSL 用户的完整权限'
            : '执行远程命令？此命令具有 SSH 用户的完整权限'
      await confirm(promptTitle, command)
    }
    const execute = async () => {
      if (authorize) await authorize()
      if (permission === 'full' && currentMode() !== 'full')
        throw Error('完全访问权限已撤销')
      if (!valid() || normalizeUriKey(root()) !== wsKey)
        throw Error('执行已取消或项目已切换')
      const cmdToRun = query ? targets.prepareInspectCommand(command, info) : command
      return run(base, cmdToRun, id, progress)
    }
    return query ? execute() : mutate(null, execute)
  }
  if (name === 'remote_search') {
    if (typeof a.query !== 'string' || !a.query.trim())
      throw Error('请输入关键词')
    const files = projectUri.task()?.tree
      ? await treeFiles(uri)
      : await v.workspace.findFiles(
          v.workspace.workspaceFolders.length > 1
            ? new v.RelativePattern(uri, '**/*')
            : '**/*',
          '**/{.git,node_modules,dist,.venv,build}/**',
          1501,
        )
    const hits = []
    for (const f of files.slice(0, 1500)) {
      try {
        const file = relativeInside(uri, f, { env: v.env })
        if (!file) continue
        const p = await resolve(base, file)
        const st = await fs.stat(p)
        if (st.type !== v.FileType.File || st.size > limit) continue
        const text = Buffer.from(await fs.readFile(p)).toString('utf8')
        if (text.includes('\0')) continue
        let i = 0
        for (const line of text.split('\n')) {
          i++
          const j = line.indexOf(a.query)
          if (j >= 0)
            hits.push({
              file,
              line: i,
              text: line.slice(Math.max(0, j - 80), j + 200),
            })
          if (hits.length >= 80) return { hits, limited: true }
        }
      } catch {}
    }
    return { hits, limited: files.length > 1500 }
  }
  const writing = name === 'remote_write'
  const p = await resolve(base, a.path, writing)
  if (name === 'remote_list')
    return (await fs.readDirectory(p))
      .slice(0, 500)
      .map((d) => d[0] + (d[1] === v.FileType.Directory ? '/' : ''))
  if (!writing && name !== 'remote_read') throw Error('未知工具')
  const target = p
  const st = await fs.stat(p).catch((e) => {
    if (!writing || e.code !== 'FileNotFound') throw e
  })
  if (st && (st.type !== v.FileType.File || st.size > limit))
    throw Error('只支持 512 KiB 内的文本')
  const doc = st ? await v.workspace.openTextDocument(target) : null
  const old = doc?.getText() ?? ''
  if (old.includes('\0')) throw Error('不支持二进制')
  const file = relativeInside(base, p, { env: v.env }) ?? path.relative(base.path, p.path)
  if (!writing) {
    observe(session, file, old)
    return old
  }
  checkRead(session, file, old)
  if (
    doc?.isDirty ||
    typeof a.content !== 'string' ||
    Buffer.byteLength(a.content) > limit
  )
    throw Error('请先保存文件，或检查写入大小')
  if (old === a.content && st) return '无变化'
  const preview = (content) => {
    const u = v.Uri.from({
      scheme: 'bridge-review',
      path: '/' + randomUUID() + '/' + path.basename(p.path),
    })
    previews.set(u.toString(), content)
    return u
  }
  const before = preview(old),
    after = preview(a.content)
  try {
    const permission = currentMode()
    if (permission !== 'full') {
      await v.commands.executeCommand(
        'vscode.diff',
        before,
        after,
        '审核 · ' + a.path,
      )
      await confirm(
        '保存修改？',
        a.path + '  (' + old.length + ' → ' + a.content.length + ')',
      )
    }
    return await mutate(file, async () => {
      if (
        normalizeUriKey(await resolve(base, a.path, true)) !== normalizeUriKey(p) ||
        doc?.isDirty ||
        doc?.isClosed ||
        (doc && doc.getText() !== old)
      )
        throw Error('文件已变动')
      const edit = new v.WorkspaceEdit()
      if (doc) {
        const now = await fs.stat(p)
        if (
          now.mtime !== st.mtime ||
          now.size !== st.size ||
          Buffer.from(await fs.readFile(p)).toString('utf8').replace(/^\uFEFF/, '') !== old
        )
          throw Error('磁盘文件已变动')
        edit.replace(
          target,
          new v.Range(doc.positionAt(0), doc.positionAt(old.length)),
          a.content,
        )
      } else {
        const exists = await fs.stat(p).catch((e) => {
          if (e.code !== 'FileNotFound') throw e
        })
        if (exists) throw Error('文件已由其他任务创建，请重新读取')
        edit.createFile(target, { overwrite: false })
        edit.insert(target, new v.Position(0, 0), a.content)
      }
      if (authorize) await authorize()
      if (permission === 'full' && currentMode() !== 'full')
        throw Error('完全访问权限已撤销')
      if (!valid() || normalizeUriKey(root()) !== wsKey)
        throw Error('已取消或项目已切换')
      if (doc && (doc.isDirty || doc.isClosed || doc.getText() !== old))
        throw Error('文件已变动')
      if (!(await v.workspace.applyEdit(edit))) throw Error('应用修改失败')
      const updated = await v.workspace.openTextDocument(target)
      if (!(await updated.save())) throw Error('保存失败')
      observe(session, file, updated.getText())
      return '已保存'
    })
  } finally {
    previews.delete(before.toString())
    previews.delete(after.toString())
  }
}

exports.activate = (ctx) =>
  ctx.subscriptions.push(
    v.workspace.registerTextDocumentContentProvider('bridge-review', {
      provideTextDocumentContent: (u) => previews.get(u.toString()) ?? '',
    }),
  )

exports.host = host
exports.targetInfo = targetInfo
exports.doctorCommand = doctorCommand
exports.toolPromptContext = toolPromptContext
exports.isInspectCommand = (command, info) =>
  targets.isInspectCommand(command, info || targetInfo())

exports.gitCommand = async (command) => {
  const id = randomUUID()
  try {
    return await targets.runGitCommand({
      v,
      fs,
      base: root(),
      command,
      id,
      host,
      task: projectUri.task(),
      root,
      jobs,
    })
  } finally {
    jobs.delete(id)
  }
}

exports.gitExecLocal = async (args, opts = {}) => {
  const id = randomUUID()
  try {
    return await targets.runGitArgsLocal({
      base: opts.base || root(),
      args,
      input: opts.input,
      env: opts.env,
      binary: opts.binary,
      id,
      jobs,
    })
  } finally {
    jobs.delete(id)
  }
}

exports.remote = async (key, req) => {
  if (key === 'stop') return jobs.get(req)?.()
  if (key === 'info') {
    const u = root()
    return { workspace: u.toString(), rootPath: u.path }
  }
  try {
    return await perform(req)
  } finally {
    jobs.delete(req.id)
  }
}

// Only the extension can invoke this fixed helper. No model-provided commands.
exports.snapshot = async (workspace, op = 'capture', steps = []) => {
  const base = root()
  if (normalizeUriKey(base) !== normalizeUriKey(workspace))
    throw Error('工作区已切换')
  const payload = JSON.stringify([op, steps])
  if (!/^[a-z0-9",\[\]]+$/.test(payload) || payload.length > 50000)
    throw Error('检查点数据无效或跨度过大，请分段恢复')
  const id = randomUUID()
  try {
    return await targets.runSnapshot({
      v,
      fs,
      base,
      payload,
      snapshotPath: targets.defaultSnapshotPath,
      id,
      host,
      task: projectUri.task(),
      root,
      jobs,
    })
  } finally {
    jobs.delete(id)
  }
}

exports.reviewDiff = async (workspace, item, title, pinned) => {
  if (item.binary) throw Error('无法预览二进制文件')
  const data = await exports.snapshot(workspace, 'diff', item.blobs)
  if (normalizeUriKey(root()) !== normalizeUriKey(workspace))
    throw Error('项目已切换')
  const uris = data.map((encoded) => {
    const uri = v.Uri.from({
      scheme: 'bridge-review',
      path: '/' + randomUUID() + '/' + path.basename(item.path),
    })
    previews.set(uri.toString(), Buffer.from(encoded, 'base64').toString('utf8'))
    return uri
  })
  try {
    await v.commands.executeCommand(
      'vscode.diff',
      ...uris,
      title + ' · ' + item.path,
      { preview: !pinned, preserveFocus: true },
    )
  } finally {
    for (const uri of uris) previews.delete(uri.toString())
  }
}
