'use strict'
const fs = require('node:fs')
const nodePath = require('node:path')
const detect = require('./detect')
const posix = require('./posix')
const windows = require('./windows')

function isInspectCommand(command, info) {
  if (info?.os === 'windows') {
    return windows.isInspectCommand(command, info.shell)
  }
  return posix.isInspectCommand(command)
}

function prepareInspectCommand(command, info) {
  if (info?.os === 'windows') {
    // On Windows PowerShell (-NoProfile) and Git Bash (shopt -u expand_aliases),
    // never prepend /usr/bin/ since built-ins like Get-Location / whoami / hostname
    // live outside /usr/bin/.
    return command
  }
  return posix.wrapInspectCommand(command)
}

function getConfig(v) {
  try {
    return v?.workspace?.getConfiguration?.('remoteBridge')
  } catch {
    return undefined
  }
}

function targetInfo(rootUri, v, overrides = {}) {
  return detect.detectTarget(rootUri, {
    env: overrides.env ?? v?.env,
    config: overrides.config ?? getConfig(v),
    platform: overrides.platform,
    windowsShell: overrides.windowsShell,
  })
}

function runCommand({ v, fs: vfs, base, command, id, progress, internal = false, host, task, root, jobs }) {
  const info = targetInfo(base, v)
  if (info.os === 'windows') {
    const cfg = getConfig(v)
    const gitBashPath = cfg?.get?.('gitBashPath', '') || ''
    return windows.runTerminal({
      v,
      fs: vfs,
      base,
      command,
      id,
      progress,
      internal,
      host,
      task,
      root,
      jobs,
      shell: info.shell,
      locality: info.locality,
      gitBashPath,
    })
  }
  return posix.runTerminal({
    v,
    fs: vfs,
    base,
    command,
    id,
    progress,
    internal,
    host,
    task,
    root,
    jobs,
  })
}

async function runSnapshot({ v, fs: vfs, base, payload, snapshotPath, id, host, task, root, jobs }) {
  const info = targetInfo(base, v)
  if (info.locality === 'local' && info.os === 'windows') {
    return windows.snapshotLocal({
      cwd: detect.toWindowsFsPath(base),
      snapshotPath,
      payload,
      id,
      jobs,
    })
  }
  const source = fs.readFileSync(snapshotPath, 'utf8')
  const run = (cmd, internal) =>
    runCommand({ v, fs: vfs, base, command: cmd, id, progress: () => {}, internal, host, task, root, jobs })
  if (info.os === 'windows') {
    return windows.runSnapshotRemote({ run, source, payload, shell: info.shell })
  }
  return posix.runSnapshot({ run, source, payload })
}

async function runGitCommand({ v, fs: vfs, base, command, id, host, task, root, jobs }) {
  const info = targetInfo(base, v)
  if (info.locality === 'local' && info.os === 'windows') {
    const cfg = getConfig(v)
    const gitBashPath = cfg?.get?.('gitBashPath', '') || ''
    return windows.gitShellLocal({
      cwd: detect.toWindowsFsPath(base),
      command,
      shell: info.shell,
      gitBashPath,
      id,
      jobs,
    })
  }
  const { output, code, truncated } = await runCommand({
    v,
    fs: vfs,
    base,
    command,
    id,
    progress: () => {},
    internal: true,
    host,
    task,
    root,
    jobs,
  })
  if (code || truncated) throw Error(truncated ? 'Git 输出超过上限' : output.slice(-800) || 'Git 执行失败')
  return output
}

function runGitArgsLocal({ base, args, input, env, binary = false, id, jobs }) {
  return windows.gitExecLocal({
    cwd: detect.toWindowsFsPath(base),
    args,
    input,
    env,
    binary,
    id,
    jobs,
  })
}

module.exports = {
  detect,
  posix,
  windows,
  targetInfo,
  isInspectCommand,
  prepareInspectCommand,
  runCommand,
  runSnapshot,
  runGitCommand,
  runGitArgsLocal,
  defaultSnapshotPath: nodePath.join(__dirname, '..', 'snapshot.py'),
}
