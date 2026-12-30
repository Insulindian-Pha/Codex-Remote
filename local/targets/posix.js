'use strict'
const path = require('node:path').posix
const { randomUUID } = require('node:crypto')
const { normalizeUriKey } = require('./detect')

// Launch a dedicated remote Bash. Only release the approved command after
// the SSH/local filesystem sees this terminal's private directory and nonce.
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

function isInspectCommand(command) {
  return inspectCommands.has(command)
}

function wrapInspectCommand(command) {
  return '/usr/bin/' + command
}

function runTerminal({ v, fs, base, command, id, progress, internal = false, host, task, root, jobs }) {
  const cap = internal ? 16 * 1024 * 1024 : 48000
  progress('terminal')
  const dir = base.with({ path: '/tmp/codex-bridge-' + randomUUID() })
  const file = (name) => v.Uri.joinPath(dir, name)
  const nonce = randomUUID()
  const terminal = v.window.createTerminal({
    name: 'Codex · ' + host(base) + ' · ' + (task?.id?.slice(0, 6) || path.basename(base.path)),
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
          if (normalizeUriKey(root()) !== normalizeUriKey(base)) throw Error('项目已切换')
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

async function runSnapshot({ run, source, payload }) {
  const cmd = "/usr/bin/python3 -I -S - '" + payload + "' <<'CB_SNAPSHOT'\n" + source + '\nCB_SNAPSHOT'
  const { code, output, truncated } = await run(cmd, true)
  if (truncated) throw Error('检查点输出超过 16 MiB，无法读取。请缩小工作区或分段恢复。')
  if (code) throw Error(output.slice(-300) || '快照程序失败')
  const data = JSON.parse(output.trim().split('\n').pop())
  if (data.error) throw Error(data.error)
  return data.result
}

const quote = (x) => "'" + x.replaceAll("'", "'\\''") + "'"
const rootCheck =
  'set -e; unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; test "$(git rev-parse --show-toplevel)" -ef . || { echo 请打开仓库根目录; exit 1; }; '

module.exports = {
  runner,
  inspectCommands,
  isInspectCommand,
  wrapInspectCommand,
  runTerminal,
  runSnapshot,
  quote,
  rootCheck,
}
