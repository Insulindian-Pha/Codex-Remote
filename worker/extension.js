'use strict'
const v = require('vscode'),
  fs = require('node:fs/promises'),
  path = require('node:path')
const { spawn } = require('node:child_process'),
  { randomUUID } = require('node:crypto')
const jobs = new Map(),
  previews = new Map()
const limit = 524288
function root() {
  const folders = v.workspace.workspaceFolders
  if (
    !v.workspace.isTrusted ||
    v.env.remoteName !== 'ssh-remote' ||
    folders?.length !== 1 ||
    !['file', 'vscode-remote'].includes(folders[0].uri.scheme)
  )
    throw Error('请在受信任的 Remote SSH 窗口打开单个项目')
  return folders[0].uri
}
async function resolve(base, file, create = false) {
  if (
    !file ||
    typeof file !== 'string' ||
    /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file) ||
    path.isAbsolute(file) ||
    file.split(/[\\/]/).includes('..')
  )
    throw Error('需要项目内相对路径')
  const p = path.resolve(base, file)
  const check = (x) => {
    const r = path.relative(base, x)
    if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r))
      throw Error('路径越界')
  }
  check(p)
  try {
    check(await fs.realpath(p))
  } catch (e) {
    if (!create || e.code !== 'ENOENT') throw e
    check(await fs.realpath(path.dirname(p)))
    if (await fs.lstat(p).catch(() => null)) throw Error('拒绝悬空链接')
  }
  return p
}
async function run(base, command, id) {
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn(command, {
      shell: true,
      cwd: base,
      detached: group,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = '',
      stopped = false
    const collect = (b) => {
      if (output.length < 48000)
        output += b.toString().slice(0, 48000 - output.length)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const stop = () => {
      stopped = true
      try {
        group ? process.kill(-child.pid, 'SIGKILL') : child.kill()
      } catch {}
    }
    jobs.set(id, stop)
    const timer = setTimeout(stop, 120000)
    child.on('error', reject).on('close', (code) => {
      clearTimeout(timer)
      jobs.delete(id)
      resolve({ code, stopped, output, truncated: output.length >= 48000 })
    })
  })
}
async function perform({ name, args: a, id, workspace }) {
  const uri = root()
  if (uri.toString() !== workspace) throw Error('项目已变更')
  const base = await fs.realpath(uri.fsPath)
  let cancelled = false
  jobs.set(id, () => {
    cancelled = true
  })
  const expiry = Date.now() + 210000
  const confirm = async (title, detail) => {
    const decision =
      name === 'remote_write'
        ? v.window.showWarningMessage(
            (uri.authority || require('node:os').hostname()) +
              ' · ' +
              title +
              ' ' +
              detail,
            '允许一次',
            '拒绝',
          )
        : v.window.showWarningMessage(
            title,
            {
              modal: true,
              detail:
                (uri.authority || require('node:os').hostname()) +
                ' · ' +
                base +
                '\n\n' +
                detail,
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
      choice !== '允许一次' ||
      cancelled ||
      Date.now() > expiry ||
      root().toString() !== workspace
    )
      throw Error('用户拒绝或项目已变更')
  }
  if (name === 'remote_run') {
    if (
      !a.command ||
      typeof a.command !== 'string' ||
      a.command.length > 4000 ||
      /[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/.test(a.command)
    )
      throw Error('命令无效或过长')
    await confirm('执行远程命令？此命令具有 SSH 用户的完整权限', a.command)
    return run(base, a.command, id)
  }
  if (name === 'remote_search') {
    if (typeof a.query !== 'string' || !a.query.trim())
      throw Error('请输入关键词')
    const files = await v.workspace.findFiles(
      '**/*',
      '**/{.git,node_modules,dist,.venv,build}/**',
      1501,
    )
    const hits = []
    for (const f of files.slice(0, 1500)) {
      try {
        const file = path.relative(uri.fsPath, f.fsPath)
        const p = await resolve(base, file)
        const st = await fs.stat(p)
        if (!st.isFile() || st.size > limit) continue
        const text = await fs.readFile(p, 'utf8')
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
    return (await fs.readdir(p, { withFileTypes: true }))
      .slice(0, 500)
      .map((d) => d.name + (d.isDirectory() ? '/' : ''))
  if (!writing && name !== 'remote_read') throw Error('未知工具')
  const target = v.Uri.joinPath(uri, ...a.path.split('/'))
  const st = await fs.stat(p).catch((e) => {
    if (!writing || e.code !== 'ENOENT') throw e
  })
  if (st && (!st.isFile() || st.size > limit))
    throw Error('只支持 512 KiB 内的文本')
  const doc = st ? await v.workspace.openTextDocument(target) : null
  const old = doc?.getText() ?? ''
  if (old.includes('\0')) throw Error('不支持二进制')
  if (!writing) return old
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
      path: '/' + randomUUID() + '/' + path.basename(p),
    })
    previews.set(u.toString(), content)
    return u
  }
  const before = preview(old),
    after = preview(a.content)
  try {
    await v.commands.executeCommand(
      'vscode.diff',
      before,
      after,
      '审核 · ' + a.path,
    )
    await confirm(
      '保存远程修改？',
      a.path + '  (' + old.length + ' → ' + a.content.length + ')',
    )
    if (
      (await resolve(base, a.path, true)) !== p ||
      doc?.isDirty ||
      doc?.isClosed ||
      (doc && doc.getText() !== old)
    )
      throw Error('文件已变动')
    const edit = new v.WorkspaceEdit()
    if (doc) {
      const now = await fs.stat(p)
      if (now.mtimeMs !== st.mtimeMs || now.ino !== st.ino)
        throw Error('磁盘文件已变动')
      edit.replace(
        target,
        new v.Range(doc.positionAt(0), doc.positionAt(old.length)),
        a.content,
      )
    } else {
      edit.createFile(target, { overwrite: false })
      edit.insert(target, new v.Position(0, 0), a.content)
    }
    if (cancelled) throw Error('已取消')
    if (!(await v.workspace.applyEdit(edit))) throw Error('应用修改失败')
    const updated = await v.workspace.openTextDocument(target)
    if (!(await updated.save())) throw Error('保存失败')
    return '已保存'
  } finally {
    previews.delete(before.toString())
    previews.delete(after.toString())
  }
}
exports.activate = (ctx) => {
  const register = (key, fn) =>
    ctx.subscriptions.push(
      v.commands.registerCommand('remoteBridgeWorker.' + key, fn),
    )
  ctx.subscriptions.push(
    v.workspace.registerTextDocumentContentProvider('bridge-review', {
      provideTextDocumentContent: (u) => previews.get(u.toString()) ?? '',
    }),
  )
  register('info', () => ({
    workspace: root().toString(),
    rootPath: root().path,
    platform: process.platform,
  }))
  register('call', async (req) => {
    try {
      return await perform(req)
    } finally {
      jobs.delete(req.id)
    }
  })
  register('stop', (id) => jobs.get(id)?.())
}
exports.deactivate = () => {
  for (const stop of jobs.values()) stop()
}
exports.test = { resolve, run, perform }
