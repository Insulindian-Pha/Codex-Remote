'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const {
  normalizeUriKey,
  toWindowsFsPath,
  toUriPathFromWindows,
  uriBasename,
} = require('./detect')

const MAX_INTERNAL_BYTES = 16 * 1024 * 1024
const EXEC_TIMEOUT_MS = 120000

// Exact read-only commands allowed in auto mode on Windows PowerShell.
// Matched case-insensitively on PowerShell (cmdlets are case-insensitive),
// while strictly rejecting any extra arguments, pipes, or shell syntax.
const psInspectCommands = new Set([
  'pwd',
  'whoami',
  'hostname',
  'ls',
  'dir',
  'get-location',
  'get-childitem',
  'get-childitem -force',
  'get-childitem -name',
])

const gitBashInspectCommands = new Set([
  'pwd',
  'whoami',
  'hostname',
  'ls',
  'ls -l',
  'ls -a',
  'ls -la',
])

function isInspectCommand(command, shell = 'powershell') {
  if (typeof command !== 'string') return false
  if (shell === 'git-bash') return gitBashInspectCommands.has(command)
  return psInspectCommands.has(command.toLowerCase())
}

function expandWinPath(p) {
  if (!p || typeof p !== 'string') return ''
  let s = p.trim()
  if (s.startsWith('~') && (s.length === 1 || s[1] === '\\' || s[1] === '/')) {
    s = path.join(os.homedir(), s.slice(1))
  }
  s = s.replace(/%([^%]+)%/g, (_, name) => {
    const found = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase())
    return found ? process.env[found] : `%${name}%`
  })
  return s
}

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return
  try {
    child.kill()
  } catch {}
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {})
    } catch {}
  }
}

let cachedPython = undefined
function findPython({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedPython !== undefined) {
    if (cachedPython === null) return null
    if (!path.isAbsolute(cachedPython.command) || fs.existsSync(cachedPython.command)) {
      return cachedPython
    }
  }
  const candidates = [
    { command: 'python', argsPrefix: [] },
    { command: 'py', argsPrefix: ['-3'] },
    { command: 'python3', argsPrefix: [] },
  ]
  for (const cand of candidates) {
    try {
      const out = execFileSync(cand.command, [...cand.argsPrefix, '--version'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (/Python 3\.\d+/i.test(out)) {
        cachedPython = cand
        return cand
      }
    } catch {}
  }
  cachedPython = null
  return null
}

let cachedPowerShell = undefined
function findPowerShell({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedPowerShell) {
    if (!path.isAbsolute(cachedPowerShell) || fs.existsSync(cachedPowerShell)) {
      return cachedPowerShell
    }
  }
  const pf = process.env.ProgramFiles || 'C:\\Program Files'
  const candidates = [
    path.win32.join(pf, 'PowerShell', '7', 'pwsh.exe'),
  ]
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['pwsh.exe'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      for (const line of out.split(/\r?\n/)) {
        const p = line.trim()
        if (p) candidates.unshift(p)
      }
    } catch {}
  }
  for (const p of candidates) {
    if (!p) continue
    try {
      fs.accessSync(p, fs.constants.F_OK)
      cachedPowerShell = p
      return p
    } catch {}
  }
  try {
    const out = execFileSync('pwsh.exe', ['--version'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (/PowerShell/i.test(out)) {
      cachedPowerShell = 'pwsh.exe'
      return 'pwsh.exe'
    }
  } catch {}
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  const winPs = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  cachedPowerShell = fs.existsSync(winPs) ? winPs : 'powershell.exe'
  return cachedPowerShell
}

function findGitBash(configuredPath = '') {
  const explicit = expandWinPath(configuredPath)
  if (explicit && fs.existsSync(explicit)) return explicit

  const checked = new Set()
  const tryCandidate = (p) => {
    if (!p) return null
    const norm = path.win32.normalize(p)
    const lower = norm.toLowerCase()
    if (checked.has(lower)) return null
    checked.add(lower)
    // Never pick WSL's System32\bash.exe as Git Bash!
    if (/\\windows\\system32\\bash\.exe$/i.test(lower)) return null
    if (fs.existsSync(norm)) return norm
    return null
  }

  const probeGitRoot = (dir) => {
    let cur = dir
    for (let i = 0; i < 5 && cur; i++) {
      const found =
        tryCandidate(path.win32.join(cur, 'bin', 'bash.exe')) ||
        tryCandidate(path.win32.join(cur, 'usr', 'bin', 'bash.exe'))
      if (found) return found
      const parent = path.win32.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    return null
  }

  // 1. Resolve via `git --exec-path`
  try {
    const execPath = execFileSync('git', ['--exec-path'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (execPath) {
      const found = probeGitRoot(execPath.replace(/\//g, '\\'))
      if (found) return found
    }
  } catch {}

  // 2. Resolve via `where.exe git` (also handles Scoop shims -> ../apps/git/current)
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['git'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      for (const line of out.split(/\r?\n/)) {
        const gitBin = line.trim()
        if (!gitBin) continue
        const found = probeGitRoot(path.win32.dirname(gitBin))
        if (found) return found
        // Scoop shim heuristic: <scoop>\shims\git.exe -> <scoop>\apps\git\current
        const dir = path.win32.dirname(gitBin)
        if (path.win32.basename(dir).toLowerCase() === 'shims') {
          const scoopRoot = path.win32.dirname(dir)
          const fromScoop = probeGitRoot(path.win32.join(scoopRoot, 'apps', 'git', 'current'))
          if (fromScoop) return fromScoop
        }
      }
    } catch {}
  }

  // 3. Standard Git for Windows / Scoop install paths
  const pf = process.env.ProgramFiles || 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const localApp = process.env.LOCALAPPDATA || ''
  const scoop = process.env.SCOOP || path.win32.join(os.homedir(), 'scoop')
  const standardRoots = [
    path.win32.join(pf, 'Git'),
    path.win32.join(pf86, 'Git'),
    localApp ? path.win32.join(localApp, 'Programs', 'Git') : '',
    path.win32.join(scoop, 'apps', 'git', 'current'),
    'D:\\scoop\\apps\\git\\current',
    'C:\\scoop\\apps\\git\\current',
  ]
  for (const root of standardRoots) {
    if (!root) continue
    const found =
      tryCandidate(path.win32.join(root, 'bin', 'bash.exe')) ||
      tryCandidate(path.win32.join(root, 'usr', 'bin', 'bash.exe'))
    if (found) return found
  }

  // 4. Scan PATH for bash.exe (excluding System32\bash.exe)
  const pathEnv = process.env.PATH || process.env.Path || ''
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const found = tryCandidate(path.win32.join(dir, 'bash.exe'))
    if (found) return found
  }

  return null
}

function pythonUnavailableError() {
  const err = Error(
    '未找到 Python 3（PYTHON_UNAVAILABLE），无法创建或读取检查点快照。请安装 Python 3 或在设置中关闭 remoteBridge.checkpoints。',
  )
  err.code = 'PYTHON_UNAVAILABLE'
  return err
}

function cleanGitEnv(extra = {}) {
  const env = {}
  for (const [k, val] of Object.entries(process.env)) {
    const up = k.toUpperCase()
    if (up === 'GIT_DIR' || up === 'GIT_WORK_TREE' || up === 'GIT_INDEX_FILE') continue
    env[k] = val
  }
  return { ...env, ...extra }
}

// Local Windows fast-path: direct child_process.spawn for snapshot.py (~50ms, no hidden terminal).
function snapshotLocal({ cwd, snapshotPath, payload, id, jobs, pythonOverride }) {
  const py = pythonOverride !== undefined ? pythonOverride : findPython()
  if (!py) return Promise.reject(pythonUnavailableError())
  return new Promise((ok, fail) => {
    let done = false
    let truncated = false
    let outLen = 0
    const outChunks = []
    const errChunks = []
    let errLen = 0
    const child = spawn(py.command, [...py.argsPrefix, '-I', '-S', snapshotPath, payload], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
      },
    })
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) {
        killTree(child)
        fail(err)
      } else {
        ok(val)
      }
    }
    const timer = setTimeout(
      () => finish(Error('快照执行超过 120 秒，已停止')),
      EXEC_TIMEOUT_MS,
    )
    if (jobs && id) jobs.set(id, () => finish(Error('已停止')))
    child.stdout.on('data', (chunk) => {
      if (outLen < MAX_INTERNAL_BYTES) {
        const take = Math.min(chunk.length, MAX_INTERNAL_BYTES - outLen)
        outChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
        outLen += take
      }
      if (outLen >= MAX_INTERNAL_BYTES) truncated = true
    })
    child.stderr.on('data', (chunk) => {
      if (errLen < 65536) {
        errChunks.push(chunk)
        errLen += chunk.length
      }
    })
    child.on('error', (e) => {
      if (e.code === 'ENOENT') return finish(pythonUnavailableError())
      finish(Error('快照程序启动失败：' + e.message))
    })
    child.on('close', (code) => {
      if (done) return
      if (truncated)
        return finish(Error('检查点输出超过 16 MiB，无法读取。请缩小工作区或分段恢复。'))
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      const lastLine = stdout.trim().split(/\r?\n/).pop() || ''
      if (code) {
        try {
          const parsed = JSON.parse(lastLine)
          if (parsed?.error) return finish(Error(parsed.error))
        } catch {}
        return finish(Error((stderr || stdout).slice(-300) || '快照程序失败'))
      }
      try {
        const data = JSON.parse(lastLine)
        if (data.error) return finish(Error(data.error))
        return finish(null, data.result)
      } catch (e) {
        return finish(Error('快照输出解析失败：' + (stderr || stdout || e.message).slice(-300)))
      }
    })
  })
}

// Local Windows fast-path: direct child_process.spawn for git.exe (zero shell quoting issues).
function gitExecLocal({ cwd, args, input, env, binary = false, id, jobs }) {
  return new Promise((ok, fail) => {
    let done = false
    let truncated = false
    let outLen = 0
    const outChunks = []
    const errChunks = []
    let errLen = 0
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: cleanGitEnv(env),
    })
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) {
        killTree(child)
        fail(err)
      } else {
        ok(val)
      }
    }
    const timer = setTimeout(
      () => finish(Error('Git 命令执行超过 120 秒，已停止')),
      EXEC_TIMEOUT_MS,
    )
    if (jobs && id) jobs.set(id, () => finish(Error('已停止')))
    child.stdout.on('data', (chunk) => {
      if (outLen < MAX_INTERNAL_BYTES) {
        const take = Math.min(chunk.length, MAX_INTERNAL_BYTES - outLen)
        outChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
        outLen += take
      }
      if (outLen >= MAX_INTERNAL_BYTES) truncated = true
    })
    child.stderr.on('data', (chunk) => {
      if (errLen < 65536) {
        errChunks.push(chunk)
        errLen += chunk.length
      }
    })
    child.stdin.on('error', () => {})
    if (input !== undefined && input !== null) {
      child.stdin.end(input)
    } else {
      child.stdin.end()
    }
    child.on('error', (e) => finish(Error('Git 启动失败：' + e.message)))
    child.on('close', (code) => {
      if (done) return
      if (truncated) return finish(Error('Git 输出超过上限'))
      const outBuf = Buffer.concat(outChunks)
      const errText = Buffer.concat(errChunks).toString('utf8')
      if (code) {
        const detail = (errText || outBuf.toString('utf8')).slice(-800)
        return finish(Error(detail || 'Git 执行失败'))
      }
      return finish(null, binary ? outBuf : outBuf.toString('utf8'))
    })
  })
}

// Local Windows fast-path for arbitrary raw git shell commands (if called via remote.gitCommand).
function gitShellLocal({ cwd, command, shell = 'powershell', gitBashPath = '', id, jobs }) {
  return new Promise((ok, fail) => {
    let done = false
    let truncated = false
    let outLen = 0
    const chunks = []
    let exe, args
    if (shell === 'git-bash') {
      const bash = findGitBash(gitBashPath)
      if (!bash) return fail(Error('未找到 Git Bash (bash.exe)'))
      exe = bash
      args = ['-c', command]
    } else {
      exe = findPowerShell()
      const wrapped =
        'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; ' +
        '$OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
        command
      args = ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', wrapped]
    }
    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanGitEnv({ PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    })
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) {
        killTree(child)
        fail(err)
      } else {
        ok(val)
      }
    }
    const timer = setTimeout(
      () => finish(Error('Git 命令执行超过 120 秒，已停止')),
      EXEC_TIMEOUT_MS,
    )
    if (jobs && id) jobs.set(id, () => finish(Error('已停止')))
    const onData = (chunk) => {
      if (outLen < MAX_INTERNAL_BYTES) {
        const take = Math.min(chunk.length, MAX_INTERNAL_BYTES - outLen)
        chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
        outLen += take
      }
      if (outLen >= MAX_INTERNAL_BYTES) truncated = true
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (e) => finish(Error('Git 终端启动失败：' + e.message)))
    child.on('close', (code) => {
      if (done) return
      const output = Buffer.concat(chunks).toString('utf8')
      if (truncated) return finish(Error('Git 输出超过上限'))
      if (code) return finish(Error(output.slice(-800) || 'Git 执行失败'))
      return finish(null, output)
    })
  })
}

// Resolve a private temp directory URI on the Windows target (%TEMP% on local Windows,
// or user AppData\Local\Temp on Remote-SSH Windows).
async function resolveWindowsTempDir(v, vfs, base) {
  const leaf = 'codex-bridge-' + randomUUID()
  if (base.scheme === 'file') {
    const winDir = path.win32.join(os.tmpdir(), leaf)
    const uri = v.Uri?.file
      ? v.Uri.file(winDir)
      : base.with({ path: toUriPathFromWindows(winDir) })
    return { uri, winPath: winDir }
  }
  // Remote-SSH Windows: probe user AppData/Local/Temp
  const candidates = []
  const userMatch = /^\/([a-zA-Z]:\/Users\/[^/]+)(?:\/|$)/i.exec(base.path || '')
  if (userMatch) {
    candidates.push('/' + userMatch[1] + '/AppData/Local/Temp')
  }
  const auth = base.authority || ''
  if (auth.startsWith('ssh-remote+')) {
    const raw = auth.slice('ssh-remote+'.length)
    let user = ''
    if (/^(?:[0-9a-f]{2})+$/i.test(raw)) {
      try {
        const obj = JSON.parse(Buffer.from(raw, 'hex').toString())
        if (typeof obj.user === 'string') user = obj.user
      } catch {}
    } else if (raw.includes('@')) {
      user = raw.split('@')[0]
    }
    if (user && /^[a-zA-Z0-9._-]+$/.test(user)) {
      candidates.push('/C:/Users/' + user + '/AppData/Local/Temp')
    }
  }
  for (const cand of candidates) {
    try {
      const parentUri = base.with({ path: cand })
      await vfs.stat(parentUri)
      const dirUri = v.Uri.joinPath(parentUri, leaf)
      return { uri: dirUri, winPath: toWindowsFsPath(dirUri) }
    } catch {}
  }
  // Fallback: sibling hidden directory next to workspace parent (never inside workspace)
  const parentPosix = path.posix.dirname(base.path || '/C:/')
  const fallbackPosix = path.posix.join(parentPosix, '.' + leaf)
  const fallbackUri = base.with({ path: fallbackPosix })
  return { uri: fallbackUri, winPath: toWindowsFsPath(fallbackUri) }
}

// PowerShell terminal runner script. Compatible with both Windows PowerShell 5.1 and PowerShell 7+.
// Uses Base64 UTF-8 command transfer, nonce-verified temp dir, UTF-8 BOM sub-script execution,
// and deadlock-free Task.WhenAny streaming with strict byte cap.
const psRunnerScript = [
  "$ErrorActionPreference = 'Continue'",
  'try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  "$env:PYTHONUTF8 = '1'",
  "$env:PYTHONIOENCODING = 'utf-8'",
  '$d = $env:CB_DIR',
  '$root = $env:CB_ROOT',
  '$nonce = $env:CB_NONCE',
  '$b64 = $env:CB_CMD',
  '$cap = [int]$env:CB_CAP',
  '$utf8 = [System.Text.UTF8Encoding]::new($false)',
  '$utf8Bom = [System.Text.UTF8Encoding]::new($true)',
  "function norm($p) { [System.IO.Path]::GetFullPath($p).TrimEnd('\\','/') }",
  'try {',
  '  [System.IO.Directory]::CreateDirectory($d) | Out-Null',
  '  $cwd = norm (Get-Location).Path',
  '  $want = norm $root',
  '  if ($cwd -ieq $want) {',
  "    [System.IO.File]::WriteAllText((Join-Path $d 'ready'), $nonce, $utf8)",
  '  } else {',
  "    [System.IO.File]::WriteAllText((Join-Path $d 'ready'), 'mismatch', $utf8)",
  '    exit 1',
  '  }',
  "  $goPath = Join-Path $d 'go'",
  '  for ($i = 0; $i -lt 150; $i++) {',
  '    if ((Test-Path -LiteralPath $goPath) -and ((Get-Item -LiteralPath $goPath).Length -gt 0)) { break }',
  '    Start-Sleep -Milliseconds 100',
  '  }',
  '  if (-not (Test-Path -LiteralPath $goPath)) { exit 1 }',
  '  $got = ([System.IO.File]::ReadAllText($goPath, $utf8)).Trim()',
  '  $cwd2 = norm (Get-Location).Path',
  '  if ($got -ne $nonce -or $cwd2 -ine $want) { exit 1 }',
  '  $cmd = $utf8.GetString([Convert]::FromBase64String($b64))',
  '  Remove-Item Env:CB_DIR, Env:CB_NONCE, Env:CB_CMD, Env:CB_ROOT, Env:CB_CAP -ErrorAction SilentlyContinue',
  "  $runPath = Join-Path $d 'run.ps1'",
  "  $outPath = Join-Path $d 'out'",
  "  $header = \"try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new(`$false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(`$false) } catch {}; `$OutputEncoding = [System.Text.UTF8Encoding]::new(`$false); `$global:LASTEXITCODE = 0`r`n\"",
  "  $footer = \"`r`n`$__ok = `$?; if (`$null -ne `$LASTEXITCODE -and `$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }; if (-not `$__ok) { exit 1 }; exit 0`r`n\"",
  '  [System.IO.File]::WriteAllText($runPath, $header + $cmd + $footer, $utf8)',
  '  $psExe = (Get-Process -Id $PID).Path',
  '  $psi = [System.Diagnostics.ProcessStartInfo]::new($psExe)',
  '  $psi.EnvironmentVariables["CB_RUN_FILE"] = $runPath',
  '  $psi.Arguments = \'-NoProfile -NoLogo -NonInteractive -InputFormat None -Command "& ([scriptblock]::Create([System.IO.File]::ReadAllText($env:CB_RUN_FILE,[System.Text.UTF8Encoding]::new($false))))"\'',
  '  $psi.WorkingDirectory = (Get-Location).Path',
  '  $psi.UseShellExecute = $false',
  '  $psi.RedirectStandardInput = $true',
  '  $psi.RedirectStandardOutput = $true',
  '  $psi.RedirectStandardError = $true',
  '  $p = [System.Diagnostics.Process]::Start($psi)',
  '  $p.StandardInput.Close()',
  '  $outFs = [System.IO.FileStream]::new($outPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)',
  '  $written = 0',
  '  try {',
  '    $oBuf = [byte[]]::new(4096)',
  '    $eBuf = [byte[]]::new(4096)',
  '    $oTask = $p.StandardOutput.BaseStream.ReadAsync($oBuf, 0, $oBuf.Length)',
  '    $eTask = $p.StandardError.BaseStream.ReadAsync($eBuf, 0, $eBuf.Length)',
  '    while ($null -ne $oTask -or $null -ne $eTask) {',
  '      $active = [System.Collections.Generic.List[System.Threading.Tasks.Task]]::new()',
  '      if ($null -ne $oTask) { $active.Add($oTask) }',
  '      if ($null -ne $eTask) { $active.Add($eTask) }',
  '      $doneTask = [System.Threading.Tasks.Task]::WhenAny($active.ToArray()).GetAwaiter().GetResult()',
  '      if ($doneTask -eq $oTask) {',
  '        $n = $oTask.GetAwaiter().GetResult()',
  '        if ($n -le 0) { $oTask = $null } else {',
  '          if ($written -lt $cap) {',
  '            $take = [Math]::Min($n, $cap - $written)',
  '            $outFs.Write($oBuf, 0, $take); $outFs.Flush(); $written += $take',
  '          }',
  '          $oTask = $p.StandardOutput.BaseStream.ReadAsync($oBuf, 0, $oBuf.Length)',
  '        }',
  '      } else {',
  '        $n = $eTask.GetAwaiter().GetResult()',
  '        if ($n -le 0) { $eTask = $null } else {',
  '          if ($written -lt $cap) {',
  '            $take = [Math]::Min($n, $cap - $written)',
  '            $outFs.Write($eBuf, 0, $take); $outFs.Flush(); $written += $take',
  '          }',
  '          $eTask = $p.StandardError.BaseStream.ReadAsync($eBuf, 0, $eBuf.Length)',
  '        }',
  '      }',
  '    }',
  '    $p.WaitForExit()',
  '    $exitCode = $p.ExitCode',
  '  } finally {',
  '    $outFs.Dispose()',
  '    if ($p -and -not $p.HasExited) { try { $p.Kill() } catch {} }',
  '    if ($p) { $p.Dispose() }',
  '  }',
  "  $tmpPath = Join-Path $d 'tmp'",
  "  $statusPath = Join-Path $d 'status'",
  '  [System.IO.File]::WriteAllText($tmpPath, [string]$exitCode, $utf8)',
  '  [System.IO.File]::Move($tmpPath, $statusPath)',
  '  for ($i = 0; $i -lt 100; $i++) {',
  '    if (-not (Test-Path -LiteralPath $goPath)) { break }',
  '    Start-Sleep -Milliseconds 100',
  '  }',
  '} finally {',
  '  if ($d -and (Test-Path -LiteralPath $d)) {',
  '    Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue',
  '  }',
  '}',
].join('\n')

// Git Bash runner script for Windows targets.
const gitBashRunnerScript = [
  'set +e',
  'set +m',
  'set +H',
  'shopt -u expand_aliases',
  'unset HISTFILE',
  'd=$(cygpath -u "$CB_DIR" 2>/dev/null || printf %s "$CB_DIR")',
  'r=$(cygpath -u "$CB_ROOT" 2>/dev/null || printf %s "$CB_ROOT")',
  'oldmask=$(umask)',
  'umask 077',
  'mkdir -p -- "$d" || exit 1',
  'trap \'rm -rf -- "$d"\' EXIT',
  'trap "exit 1" HUP TERM',
  'if [[ . -ef "$r" ]]; then printf %s "$CB_NONCE" > "$d/ready"; else printf mismatch > "$d/ready"; fi',
  'for ((i=0;i<150;i++)); do [[ -s "$d/go" ]] && break; sleep 0.1; done',
  '[[ $(<"$d/go") == "$CB_NONCE" && . -ef "$r" ]] || exit 1',
  'cmd=$(printf %s "$CB_CMD" | base64 -d) || exit 1',
  'cap="$CB_CAP"',
  'unset CB_DIR CB_NONCE CB_CMD CB_ROOT CB_CAP',
  'if command -v stdbuf >/dev/null 2>&1; then',
  '  ( umask "$oldmask"; eval "$cmd" ) </dev/null 2>&1 | { stdbuf -o0 head -c "$cap"; cat >/dev/null; } > "$d/out"',
  'else',
  '  ( umask "$oldmask"; eval "$cmd" ) </dev/null 2>&1 | { head -c "$cap"; cat >/dev/null; } > "$d/out"',
  'fi',
  'echo "${PIPESTATUS[0]}" > "$d/tmp"',
  'mv "$d/tmp" "$d/status"',
  'for ((i=0;i<100;i++)); do [[ -e "$d/go" ]] || break; sleep 0.1; done',
].join('\n')

async function runTerminal({
  v,
  fs: vfs,
  base,
  command,
  id,
  progress,
  internal = false,
  host,
  task,
  root,
  jobs,
  shell = 'powershell',
  locality = 'local',
  gitBashPath = '',
}) {
  const cap = internal ? MAX_INTERNAL_BYTES : 48000
  const byteCap = internal ? MAX_INTERNAL_BYTES : 192000
  progress('terminal')
  const { uri: dir, winPath: dirWin } = await resolveWindowsTempDir(v, vfs, base)
  const file = (name) => v.Uri.joinPath(dir, name)
  const nonce = randomUUID()
  const rootWin = toWindowsFsPath(base)

  let shellPath, shellArgs, label
  if (shell === 'git-bash') {
    label = 'Git Bash'
    if (locality === 'local') {
      shellPath = findGitBash(gitBashPath)
      if (!shellPath) {
        throw Error(
          '未找到 Git Bash (bash.exe)，请安装 Git for Windows 或在设置中配置 remoteBridge.gitBashPath，或将 remoteBridge.windowsShell 切换为 powershell。',
        )
      }
    } else {
      shellPath = gitBashPath?.trim() || 'C:\\Program Files\\Git\\bin\\bash.exe'
    }
    shellArgs = ['-c', gitBashRunnerScript]
  } else {
    label = 'PowerShell'
    shellPath = locality === 'local' ? findPowerShell() : 'powershell.exe'
    shellArgs = [
      '-NoProfile',
      '-NoLogo',
      '-NonInteractive',
      '-InputFormat',
      'None',
      '-Command',
      psRunnerScript,
    ]
  }

  const terminal = v.window.createTerminal({
    name: 'Codex · ' + host(base) + ' · ' + (task?.id?.slice(0, 6) || uriBasename(base)),
    cwd: base,
    shellPath,
    shellArgs,
    env: {
      CB_DIR: dirWin,
      CB_ROOT: rootWin,
      CB_NONCE: nonce,
      CB_CMD: Buffer.from(command, 'utf8').toString('base64'),
      CB_CAP: String(byteCap),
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
            ' ' + label + ' 启动超过 15 秒，未放行命令。请检查终端环境与临时目录权限。',
          ),
        ),
      15000,
    )
    const close = v.window.onDidCloseTerminal((t) => {
      if (t === terminal)
        finish(Error(' ' + label + ' 提前关闭，请检查终端配置和临时目录权限'))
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
        vfs.delete(file('go')).catch(() => {})
        ok({ code, output, truncated: output.length >= cap })
      }
    }
    jobs.set(id, () => finish(Error('已停止')))
    async function read(name) {
      try {
        return Buffer.from(await vfs.readFile(file(name))).toString('utf8')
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
            EXEC_TIMEOUT_MS,
          )
          await vfs.writeFile(file('go'), Buffer.from(nonce))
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
          if (!/^-?\d+$/.test(status) || data === undefined)
            throw Error('命令结果不完整')
          return finish(null, Number(status))
        }
      }
      poll = setTimeout(() => check().catch(finish), started ? 250 : 100)
    }
    check().catch(finish)
  })
}

// Remote-SSH Windows snapshot invocation (streams snapshot.py over target terminal runner).
async function runSnapshotRemote({ run, source, payload, shell = 'powershell' }) {
  let cmd
  if (shell === 'git-bash') {
    const pyFind =
      'PY=""; for c in python3 python; do if "$c" --version 2>/dev/null | grep -q "Python 3\\."; then PY="$c"; break; fi; done; ' +
      'if [[ -z "$PY" ]] && py -3 --version 2>/dev/null | grep -q "Python 3\\."; then PY="py -3"; fi; ' +
      'if [[ -z "$PY" ]]; then echo \'{"error":"PYTHON_UNAVAILABLE"}\'; exit 0; fi; '
    cmd = pyFind + "$PY -I -S - '" + payload + "' <<'CB_SNAPSHOT'\n" + source + '\nCB_SNAPSHOT'
  } else {
    const srcB64 = Buffer.from(source, 'utf8').toString('base64')
    const payEsc = payload.replace(/'/g, "''")
    cmd = [
      '$py = $null; $pyArgs = @()',
      'foreach ($cand in @(@("python", @()), @("py", @("-3")), @("python3", @()))) {',
      '  try { $ver = & $cand[0] @($cand[1] + "--version") 2>&1 | Out-String; if ($LASTEXITCODE -eq 0 -and $ver -match "Python 3\\.") { $py = $cand[0]; $pyArgs = $cand[1]; break } } catch {}',
      '}',
      'if (-not $py) { Write-Output \'{"error":"PYTHON_UNAVAILABLE"}\'; exit 0 }',
      '$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cb-snap-" + [System.Guid]::NewGuid().ToString("N") + ".py")',
      'try {',
      `  [System.IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String('${srcB64}'))`,
      `  & $py @($pyArgs + @('-I', '-S', $tmp, '${payEsc}'))`,
      '} finally {',
      '  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue',
      '}',
    ].join('\n')
  }
  const { code, output, truncated } = await run(cmd, true)
  if (truncated) throw Error('检查点输出超过 16 MiB，无法读取。请缩小工作区或分段恢复。')
  const lastLine = output.trim().split(/\r?\n/).pop() || ''
  let parsed = null
  try {
    parsed = JSON.parse(lastLine)
  } catch {}
  if (code) {
    if (parsed?.error === 'PYTHON_UNAVAILABLE') throw pythonUnavailableError()
    if (parsed?.error) throw Error(parsed.error)
    throw Error(output.slice(-300) || '快照程序失败')
  }
  if (!parsed) throw Error('快照输出解析失败：' + output.slice(-300))
  if (parsed.error === 'PYTHON_UNAVAILABLE') throw pythonUnavailableError()
  if (parsed.error) throw Error(parsed.error)
  return parsed.result
}

// PowerShell quoting helper (single-quoted literal).
const psQuote = (x) => "'" + String(x).replaceAll("'", "''") + "'"

// PowerShell repo-root check matching POSIX rootCheck semantics.
const psRootCheck = [
  'Remove-Item Env:GIT_DIR, Env:GIT_WORK_TREE, Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue',
  '$__top = (git rev-parse --show-toplevel 2>$null)',
  'if ($LASTEXITCODE -ne 0 -or -not $__top -or ([System.IO.Path]::GetFullPath($__top.Trim()).TrimEnd("\\","/") -ine [System.IO.Path]::GetFullPath((Get-Location).Path).TrimEnd("\\","/"))) { Write-Output "请打开仓库根目录"; exit 1 }',
].join('; ') + '; '

module.exports = {
  psInspectCommands,
  gitBashInspectCommands,
  isInspectCommand,
  findPython,
  findPowerShell,
  findGitBash,
  pythonUnavailableError,
  cleanGitEnv,
  snapshotLocal,
  gitExecLocal,
  gitShellLocal,
  resolveWindowsTempDir,
  psRunnerScript,
  gitBashRunnerScript,
  runTerminal,
  runSnapshotRemote,
  psQuote,
  psRootCheck,
}
