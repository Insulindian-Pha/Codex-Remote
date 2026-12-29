'use strict'
const {observe,checkRead} = require('./operations')
const projectUri = require('./workspace')
const v = require('vscode'),
  path = require('node:path').posix
const { randomUUID } = require('node:crypto')
const commandRule = require('./command-rule')
const jobs = new Map(),
  previews = new Map(),
  limit = 524288
const fs = v.workspace.fs
function root() {
  const uri = projectUri(v)
  if (!uri) throw Error('请打开一个受信任的本机或 Remote SSH 项目文件夹')
  return uri
}
function host(u) {
  if (u.scheme === 'file') return '本机'
  const raw = u.authority.slice('ssh-remote+'.length)
  if (/^(?:[0-9a-f]{2})+$/i.test(raw)) {
    try {
      const obj = JSON.parse(Buffer.from(raw, 'hex').toString())
      if (typeof obj.hostName === 'string') return obj.hostName
    } catch {}
  }
  return raw
}
// Probe the SSH filesystem before dispatch. Retrying a failed operation
// itself could repeat a write or run a shell command twice.
async function waitForRoot(task, current) {
  if (task?.uri?.scheme !== 'vscode-remote') return
  const deadline = Date.now()+120000
  try {
    for (;;) {
      if (!current() || !projectUri(v)) throw Error('项目已关闭或操作已取消')
      try {
        await fs.stat(task.uri)
        return
      } catch (e) {
        if (Date.now()>=deadline || !['Unavailable','ECONNRESET','ETIMEDOUT','ENOTCONN'].includes(e.code)) throw e
        if (!task.offline) {
          task.offline=true
          task.emit('loading','等待 Remote SSH 重新连接…')
        }
        await new Promise(resolve=>setTimeout(resolve,1000))
      }
    }
  } finally {
    if (task.offline) {
      task.offline=false
      if (current()) task.emit('loading','正在处理…')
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
// Launch a dedicated remote Bash. Only release the approved command after
// the SSH filesystem sees this terminal's private directory and nonce.
const runner = [
  'set +e',
  'set +m',
  'set +H',
  'shopt -u expand_aliases',
  '[[ -x /usr/bin/stdbuf && -x /usr/bin/head ]] || exit 1',
  'unset HISTFILE',
  'd=$CB_DIR',
  'oldmask=$(umask)',
  'umask 077',
  '/bin/mkdir -m 700 -- "$d" || exit 1',
  'trap \'/bin/rm -f -- "$d"/{ready,go,out,status,tmp}; /bin/rmdir -- "$d"\' EXIT',
  'trap "exit 1" HUP TERM',
  'if [[ . -ef "$CB_ROOT" ]]; then echo "$CB_NONCE" > "$d/ready"; else echo mismatch > "$d/ready"; fi',
  'for ((i=0;i<150;i++)); do [[ -s "$d/go" ]] && break; /bin/sleep .1; done',
  '[[ $(<"$d/go") == "$CB_NONCE" && . -ef "$CB_ROOT" ]] || exit 1',
  'cmd=$(printf %s "$CB_CMD" | /usr/bin/base64 -d) || exit 1',
  'unset CB_DIR CB_NONCE CB_CMD CB_ROOT',
  '( umask "$oldmask"; eval "$cmd" ) </dev/null 2>&1 | { /usr/bin/stdbuf -o0 /usr/bin/head -c 192000; /bin/cat >/dev/null; } > "$d/out"',
  'echo "$PIPESTATUS" > "$d/tmp"',
  '/bin/mv "$d/tmp" "$d/status"',
  'for ((i=0;i<100;i++)); do [[ -e "$d/go" ]] || break; /bin/sleep .1; done',
].join('\n')

function run(base, command, id, progress, internal = false) {
  const cap = internal ? 16 * 1024 * 1024 : 48000
  progress('terminal')
  const dir = base.with({ path: '/tmp/codex-bridge-' + randomUUID() })
  const file = (name) => v.Uri.joinPath(dir, name)
  const nonce = randomUUID()
  const terminal = v.window.createTerminal({
    name: 'Codex · ' + host(base) + ' · ' + (projectUri.task()?.id.slice(0,6) || path.basename(base.path)),
    cwd: base,
    shellPath: '/bin/bash',
    shellArgs: ['-ic', internal ? runner.replace('head -c 192000', 'head -c ' + cap) : runner],
    env: {
      CB_DIR: dir.path,
      CB_ROOT: base.path,
      CB_NONCE: nonce,
      CB_CMD: Buffer.from(command).toString('base64'),
    },
    hideFromUser: true,
    isTransient: true,
  })
  return new Promise((ok, fail) => {
    let done = false,
      started = false,
      output = '',
      poll
    let timer = setTimeout(
      () =>
        finish(
          Error(
            ' Bash 启动超过 15 秒，未放行命令。请检查 .bashrc 和 /tmp 权限。',
          ),
        ),
      15000,
    )
    const close = v.window.onDidCloseTerminal((t) => {
      if (t === terminal)
        finish(Error(' Bash 提前关闭，请检查启动脚本和 /tmp 权限'))
    })
    function finish(err, code) {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(poll)
      close.dispose()
      if (err) {
        terminal.dispose()
        fail(err)
      } else {
        fs.delete(file('go')).catch(() => {})
        ok({ code, output, truncated: output.length >= cap })
      }
    }
    jobs.set(id, () => finish(Error('已停止')))
    async function read(name) {
      try {
        return Buffer.from(await fs.readFile(file(name))).toString()
      } catch (e) {
        if (e.code !== 'FileNotFound') throw e
      }
    }
    async function check() {
      if (done) return
      if (!started) {
        const ready = (await read('ready'))?.trim()
        if (done) return
        if (ready) {
          if (ready !== nonce)
            throw Error('终端目录或身份不匹配，未执行命令')
          if (root().toString() !== base.toString()) throw Error('项目已切换')
          clearTimeout(timer)
          timer = setTimeout(
            () =>
              finish(
                Error('命令执行超过 120 秒，已请求停止。请核对执行结果。'),
              ),
            120000,
          )
          await fs.writeFile(file('go'), Buffer.from(nonce))
          if (done) return
          started = true
          progress('running')
        }
      } else {
        const status = (await read('status'))?.trim()
        if (done) return
        const data = internal && status === undefined ? undefined : output.length >= cap ? output : await read('out')
        if (done) return
        if (data !== undefined && output !== data.slice(0, cap)) {
          output = data.slice(0, cap)
          progress('running', output)
        }
        if (status !== undefined) {
          if (!/^\d{1,3}$/.test(status) || data === undefined)
            throw Error('命令结果不完整')
          return finish(null, Number(status))
        }
      }
      poll = setTimeout(() => check().catch(finish), started ? 250 : 100)
    }
    check().catch(finish)
  })
}
// Only exact commands qualify. Never classify arguments or shell syntax by prefix.
const inspectCommands = new Set([
  'pwd',
  'whoami',
  'hostname',
  'ls',
  'ls -l',
  'ls -a',
  'ls -la',
])
// An isolated worktree may be outside VS Code's indexed workspace.
async function treeFiles(root) {
  const dirs = [root], files = []
  for (let i=0; i<dirs.length && i<1500; i++) {
    for (const [name,type] of await fs.readDirectory(dirs[i])) {
      const child = v.Uri.joinPath(dirs[i],name)
      if (type===v.FileType.File) files.push(child)
      if (files.length>1500) return files
      if (type===v.FileType.Directory && !['.git','node_modules','dist','.venv','build'].includes(name))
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
  if (uri.toString() !== workspace) throw Error('项目已变更')
  const base = uri
  let cancelled = false
  jobs.set(id, () => {
    cancelled = true
  })
  const task = projectUri.task()
  const turn=session?.turn
  const valid = () => session?.turn===turn && !cancelled && !task?.stopping && !session?.cancelled &&
    (!task || task.chat.session===session)
  const mutate = (file,work) => {
    if (!task?.manager?.operations) return work()
    return task.manager.operations.run(task,file,valid,async () => {
      progress('running')
      if (!session?.before || !session.scanOptions) return work()
      const operations=session.operations
      const capture = () => file
        ? exports.snapshot(workspace,'single',[Buffer.from(file).toString('hex'),session.scanOptions[1]])
        : exports.snapshot(workspace,'capture',session.scanOptions)
      const before=await capture()
      if (!valid() || session.operations!==operations) throw Error('操作已取消')
      try {
        return await work()
      } finally {
        try { operations.push([before,await capture()]) }
        catch { session.untracked=true }
      }
    })
  }
  const expiry = Date.now() + 210000
  const confirm = async (title, detail) => {
    const rule = name === 'remote_run' && commandRules && commandRule(detail)
    const key = rule && JSON.stringify([workspace, rule.key])
    if (rule && commandRules.has(key)) return
    progress('approval')
    const decision =
      requestApproval
        ? requestApproval({
            ruleLabel: rule?.label,
            name, title, detail, location: host(uri) + ' · ' + base.path,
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
      root().toString() !== workspace
    )
      throw Error(
        cancelled
          ? '已取消'
          : root().toString() !== workspace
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
    const permission = currentMode()
    if (permission !== 'full' && !(permission === 'auto' && inspectCommands.has(command)))
      await confirm(uri.scheme === 'file' ? '以本机当前用户的完整权限执行命令？' : '执行远程命令？此命令具有 SSH 用户的完整权限', command)
    const query=inspectCommands.has(command)
    const execute=async () => {
      if (authorize) await authorize()
      if (permission==='full' && currentMode()!=='full') throw Error('完全访问权限已撤销')
      if (!valid() || root().toString() !== workspace)
        throw Error('执行已取消或项目已切换')
      return run(base, query ? '/usr/bin/'+command : command, id, progress)
    }
    return query ? execute() : mutate(null,execute)
  }
  if (name === 'remote_search') {
    if (typeof a.query !== 'string' || !a.query.trim())
      throw Error('请输入关键词')
    const files = projectUri.task()?.tree ? await treeFiles(uri) : await v.workspace.findFiles(
      v.workspace.workspaceFolders.length > 1 ? new v.RelativePattern(uri, '**/*') : '**/*',
      '**/{.git,node_modules,dist,.venv,build}/**',
      1501,
    )
    const hits = []
    for (const f of files.slice(0, 1500)) {
      try {
        const file = path.relative(uri.path, f.path)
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
  const file=path.relative(base.path,p.path)
  if (!writing) {
    observe(session,file,old)
    return old
  }
  checkRead(session,file,old)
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
    return await mutate(file,async () => {
      if (
        (await resolve(base, a.path, true)).toString() !== p.toString() ||
        doc?.isDirty ||
        doc?.isClosed ||
        (doc && doc.getText() !== old)
      )
        throw Error('文件已变动')
      const edit = new v.WorkspaceEdit()
      if (doc) {
        const now = await fs.stat(p)
        if (now.mtime !== st.mtime || now.size !== st.size ||
            Buffer.from(await fs.readFile(p)).toString('utf8').replace(/^\uFEFF/,'') !== old)
          throw Error('磁盘文件已变动')
        edit.replace(
          target,
          new v.Range(doc.positionAt(0), doc.positionAt(old.length)),
          a.content,
        )
      } else {
        const exists=await fs.stat(p).catch(e=>{ if (e.code!=='FileNotFound') throw e })
        if (exists) throw Error('文件已由其他任务创建，请重新读取')
        edit.createFile(target, { overwrite: false })
        edit.insert(target, new v.Position(0, 0), a.content)
      }
      if (authorize) await authorize()
      if (permission==='full' && currentMode()!=='full') throw Error('完全访问权限已撤销')
      if (!valid() || root().toString() !== workspace)
        throw Error('已取消或项目已切换')
      if (doc && (doc.isDirty || doc.isClosed || doc.getText()!==old)) throw Error('文件已变动')
      if (!(await v.workspace.applyEdit(edit))) throw Error('应用修改失败')
      const updated = await v.workspace.openTextDocument(target)
      if (!(await updated.save())) throw Error('保存失败')
      observe(session,file,updated.getText())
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
exports.gitCommand = async command => {
  const id = randomUUID()
  try {
    const {output,code,truncated} = await run(root(), command, id, () => {}, true)
    if (code || truncated) throw Error(truncated ? 'Git 输出超过上限' : output.slice(-800) || 'Git 执行失败')
    return output
  } finally { jobs.delete(id) }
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
  if (base.toString() !== workspace) throw Error('工作区已切换')
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, 'snapshot.py'), 'utf8')
  const payload = JSON.stringify([op, steps])
  if (!/^[a-z0-9",\[\]]+$/.test(payload) || payload.length > 50000)
    throw Error('检查点数据无效或跨度过大，请分段恢复')
  const id = randomUUID()
  try {
    const cmd = "/usr/bin/python3 -I -S - '" + payload + "' <<'CB_SNAPSHOT'\n" + source + "\nCB_SNAPSHOT"
    const { code, output, truncated } = await run(base, cmd, id, () => {}, true)
    if (truncated) throw Error('检查点输出超过 16 MiB，无法读取。请缩小工作区或分段恢复。')
    if (code) throw Error(output.slice(-300) || '快照程序失败')
    const data = JSON.parse(output.trim().split('\n').pop())
    if (data.error) throw Error(data.error)
    return data.result
  } finally {
    jobs.delete(id)
  }
}

exports.reviewDiff = async (workspace, item, title, pinned) => {
  if (item.binary) throw Error('无法预览二进制文件')
  const data = await exports.snapshot(workspace, 'diff', item.blobs)
  if (root().toString() !== workspace) throw Error('项目已切换')
  const uris = data.map(encoded => {
    const uri = v.Uri.from({scheme:'bridge-review', path:'/' + randomUUID() + '/' + path.basename(item.path)})
    previews.set(uri.toString(), Buffer.from(encoded,'base64').toString('utf8'))
    return uri
  })
  try {
    await v.commands.executeCommand('vscode.diff', ...uris, title + ' · ' + item.path,
      {preview:!pinned, preserveFocus:true})
  } finally {
    for (const uri of uris) previews.delete(uri.toString())
  }
}
