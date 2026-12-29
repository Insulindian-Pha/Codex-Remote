'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { spawn, execFileSync } = require('node:child_process')

const detect = require('./local/targets/detect')
const posix = require('./local/targets/posix')
const windows = require('./local/targets/windows')
const commandRule = require('./local/command-rule')
const { Operations, overlaps, observe, checkRead } = require('./local/operations')

let passed = 0
function ok(label) {
  passed++
  console.log('  [PASS]', label)
}

function makeFileUri(winFsPath) {
  const normalized = path.win32.resolve(winFsPath)
  const uriPath = '/' + normalized.replace(/\\/g, '/')
  const u = {
    scheme: 'file',
    authority: '',
    path: uriPath,
    fsPath: normalized,
    toString: () => 'file://' + uriPath,
    with: (changes) => {
      const nextPath = changes.path ?? uriPath
      return makeFileUri(detect.toWindowsFsPath(nextPath))
    },
  }
  return u
}

function makeRemoteUri(authority, remotePath) {
  const u = {
    scheme: 'vscode-remote',
    authority,
    path: remotePath,
    toString: () => 'vscode-remote://' + encodeURIComponent(authority) + remotePath,
    with: (changes) => makeRemoteUri(changes.authority ?? authority, changes.path ?? remotePath),
  }
  return u
}

function createVfsMock() {
  const toFs = (u) => (u.scheme === 'file' ? detect.toWindowsFsPath(u) : u.path)
  return {
    stat: async (u) => {
      const p = toFs(u)
      try {
        const st = fs.lstatSync(p)
        const type = st.isSymbolicLink() ? 64 : st.isDirectory() ? 2 : 1
        return { type, size: st.size, mtime: st.mtimeMs }
      } catch (e) {
        if (e.code === 'ENOENT') throw Object.assign(Error('FileNotFound'), { code: 'FileNotFound' })
        throw e
      }
    },
    readFile: async (u) => {
      const p = toFs(u)
      try {
        return fs.readFileSync(p)
      } catch (e) {
        if (e.code === 'ENOENT') throw Object.assign(Error('FileNotFound'), { code: 'FileNotFound' })
        throw e
      }
    },
    writeFile: async (u, buf) => {
      fs.writeFileSync(toFs(u), buf)
    },
    delete: async (u) => {
      try {
        fs.unlinkSync(toFs(u))
      } catch {}
    },
    readDirectory: async (u) => {
      const p = toFs(u)
      return fs.readdirSync(p, { withFileTypes: true }).map((d) => [
        d.name,
        d.isSymbolicLink() ? 64 : d.isDirectory() ? 2 : 1,
      ])
    },
  }
}

// Spawn a real child shell process to emulate VS Code's hidden terminal runner end-to-end.
function createLiveTerminalMock(closeListeners) {
  return (opts) => {
    const cwd = opts.cwd.scheme === 'file' ? detect.toWindowsFsPath(opts.cwd) : opts.cwd.path
    const child = spawn(opts.shellPath, opts.shellArgs, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...opts.env },
    })
    child.stdin.end()
    child.stdout.resume()
    child.stderr.resume()
    child.unref()
    const term = {
      name: opts.name,
      dispose() {
        try {
          child.kill()
        } catch {}
      },
    }
    child.on('close', () => {
      for (const fn of [...closeListeners]) fn(term)
    })
    return term
  }
}

async function runTests() {
  console.log('=== 1. Target Detection, Host Labels, Doctor & Tool Prompt Context ===')
  {
    const winLocal = makeFileUri('E:\\IT\\Project\\COdex_remote')
    const linuxLocal = { scheme: 'file', authority: '', path: '/home/dev/repo', toString: () => 'file:///home/dev/repo' }
    const wslUri = makeRemoteUri('wsl+Ubuntu-24.04', '/home/dev/repo')
    const sshLinux = makeRemoteUri('ssh-remote+gpu-box', '/home/dev/repo')
    const sshHexHost = makeRemoteUri('ssh-remote+' + Buffer.from(JSON.stringify({ hostName: 'lab-server' })).toString('hex'), '/home/dev/repo')
    const sshWin = makeRemoteUri('ssh-remote+win-server', '/C:/Users/Alice/repo')

    assert.deepEqual(detect.detectTarget(winLocal, { platform: 'win32' }), {
      locality: 'local', os: 'windows', remoteName: '', shell: 'powershell',
    })
    assert.deepEqual(
      detect.detectTarget(winLocal, { platform: 'win32', config: { get: (k, d) => (k === 'windowsShell' ? 'git-bash' : d) } }),
      { locality: 'local', os: 'windows', remoteName: '', shell: 'git-bash' },
    )
    assert.deepEqual(detect.detectTarget(linuxLocal, { platform: 'linux' }), {
      locality: 'local', os: 'posix', remoteName: '', shell: 'bash',
    })
    assert.deepEqual(detect.detectTarget(linuxLocal, { platform: 'darwin' }), {
      locality: 'local', os: 'posix', remoteName: '', shell: 'bash',
    })
    assert.deepEqual(detect.detectTarget(wslUri, { platform: 'win32', env: { remoteName: 'wsl' } }), {
      locality: 'remote', os: 'posix', remoteName: 'wsl', shell: 'bash',
    })
    assert.deepEqual(detect.detectTarget(sshLinux, { platform: 'win32', env: { remoteName: 'ssh-remote' } }), {
      locality: 'remote', os: 'posix', remoteName: 'ssh-remote', shell: 'bash',
    })
    assert.deepEqual(detect.detectTarget(sshWin, { platform: 'win32', env: { remoteName: 'ssh-remote' } }), {
      locality: 'remote', os: 'windows', remoteName: 'ssh-remote', shell: 'powershell',
    })
    assert.deepEqual(
      detect.detectTarget(sshWin, { platform: 'win32', env: { remoteName: 'ssh-remote' }, windowsShell: 'git-bash' }),
      { locality: 'remote', os: 'windows', remoteName: 'ssh-remote', shell: 'git-bash' },
    )

    // Fallback cached SSH OS detection
    detect.setRemoteOs('ssh-remote+custom-win', 'windows')
    const customWin = makeRemoteUri('ssh-remote+custom-win', '/work/repo')
    assert.equal(detect.detectTarget(customWin, { platform: 'win32' }).os, 'windows')
    detect.clearRemoteOsCache()
    assert.equal(detect.detectTarget(customWin, { platform: 'win32' }).os, 'posix')

    // Host labels
    assert.equal(detect.hostLabel(winLocal), '本机')
    assert.equal(detect.hostLabel(wslUri), 'WSL · Ubuntu-24.04')
    assert.equal(detect.hostLabel(sshLinux), 'gpu-box')
    assert.equal(detect.hostLabel(sshHexHost), 'lab-server')
    ok('Target OS/locality/shell detection & host labels for all 4 target types')

    // Doctor commands
    const psDoc = detect.doctorCommand(winLocal, { platform: 'win32' })
    assert.match(psDoc, /PSVersionTable/)
    assert.match(psDoc, /Get-Location/)
    const gbDoc = detect.doctorCommand(winLocal, { platform: 'win32', windowsShell: 'git-bash' })
    assert.match(gbDoc, /hostname && whoami && pwd/)
    const sshWinDoc = detect.doctorCommand(sshWin, { platform: 'win32' })
    assert.match(sshWinDoc, /PSVersionTable/)
    const wslDoc = detect.doctorCommand(wslUri, { platform: 'win32' })
    assert.match(wslDoc, /hostname && whoami && pwd/)
    ok('doctorCommand adapts cleanly for PowerShell, Git Bash, WSL, and POSIX')

    // toolPromptContext
    const ctxWinPs = detect.toolPromptContext(winLocal, { platform: 'win32' })
    assert.ok(ctxWinPs.workspaceLabel && ctxWinPs.shellDescription && ctxWinPs.runDescription && ctxWinPs.developerHint)
    assert.match(ctxWinPs.workspaceLabel, /LOCAL Windows.*PowerShell/)
    assert.match(ctxWinPs.runDescription, /PowerShell/)
    assert.doesNotMatch(ctxWinPs.developerHint, /Linux/)

    const ctxWinGb = detect.toolPromptContext(winLocal, { platform: 'win32', windowsShell: 'git-bash' })
    assert.match(ctxWinGb.workspaceLabel, /LOCAL Windows.*Git Bash/)
    assert.match(ctxWinGb.runDescription, /Git Bash/)

    const ctxSshWin = detect.toolPromptContext(sshWin, { platform: 'win32' })
    assert.match(ctxSshWin.workspaceLabel, /Remote SSH Windows.*PowerShell/)

    const ctxWsl = detect.toolPromptContext(wslUri, { platform: 'win32' })
    assert.match(ctxWsl.workspaceLabel, /WSL Linux/)

    const ctxLocalPosix = detect.toolPromptContext(linuxLocal, { platform: 'linux' })
    assert.match(ctxLocalPosix.workspaceLabel, /LOCAL POSIX/)

    const ctxSshLinux = detect.toolPromptContext(sshLinux, { platform: 'win32' })
    assert.match(ctxSshLinux.workspaceLabel, /Remote SSH Linux/)
    ok('toolPromptContext accurate for all workspace target + shell combinations')
  }

  console.log('=== 2. URI Normalization, workspace.js, operations.js & drop.js ===')
  {
    assert.equal(detect.normalizeUriKey('file:///C:/Proj'), 'file:///c:/Proj')
    assert.equal(detect.normalizeUriKey('file:///c%3A/Proj/'), 'file:///c:/Proj')
    assert.equal(detect.normalizeUriKey('file:///C:/Proj'), detect.normalizeUriKey('file:///c%3A/Proj/'))
    assert.equal(detect.normalizeUriKey('file:///C:/'), 'file:///c:/')
    assert.equal(
      detect.normalizeUriKey('vscode-remote://ssh-remote%2Bwin/C%3A/Users/A/repo/'),
      'vscode-remote://ssh-remote%2Bwin/c:/Users/A/repo',
    )
    assert.equal(detect.normalizeUriKey('/E:/Proj/'), '/e:/Proj')
    assert.equal(detect.normalizeUriKey('demo'), 'demo')
    assert.equal(detect.toWindowsFsPath('/e:/IT/Project/repo'), 'E:\\IT\\Project\\repo')
    assert.equal(detect.toUriPathFromWindows('C:\\Users\\Alice\\repo'), '/C:/Users/Alice/repo')
    ok('normalizeUriKey, toWindowsFsPath & toUriPathFromWindows')

    // operations.js overlaps on Windows drive letters & case-insensitivity
    const w1 = { scheme: 'file', authority: '', path: '/E:/Proj' }
    const w2 = { scheme: 'file', authority: '', path: '/e:/Proj/sub' }
    const w3 = { scheme: 'file', authority: '', path: '/e:/proj' }
    const w4 = { scheme: 'file', authority: '', path: '/e:/Proj2' }
    const w5 = { scheme: 'file', authority: '', path: '/D:/Proj' }
    assert.equal(overlaps(w1, w2), true)
    assert.equal(overlaps(w2, w1), true)
    assert.equal(overlaps(w1, w3), true)
    assert.equal(overlaps(w1, w4), false)
    assert.equal(overlaps(w1, w5), false)
    // POSIX remote stays case-sensitive
    const p1 = makeRemoteUri('ssh-remote+box', '/home/Proj')
    const p2 = makeRemoteUri('ssh-remote+box', '/home/proj')
    const p3 = makeRemoteUri('ssh-remote+box', '/home/Proj/sub')
    assert.equal(overlaps(p1, p2), false)
    assert.equal(overlaps(p1, p3), true)
    // Operations serialization for Windows case/slash file conflicts
    const ops = new Operations({ closed: false, restoring: false, refresh() {} })
    const tA = { uri: w1, removed: false, emit() {} }
    const tB = { uri: w3, removed: false, emit() {} }
    let releaseA
    const gateA = new Promise((r) => (releaseA = r))
    const order = []
    const pA = ops.run(tA, 'src/App.js', () => true, async () => {
      order.push('A-start')
      await gateA
      order.push('A-end')
    })
    const pB = ops.run(tB, 'src\\app.js', () => true, async () => {
      order.push('B-start')
    })
    assert.equal(ops.occupied(w3), true)
    releaseA()
    await Promise.all([pA, pB])
    assert.deepEqual(order, ['A-start', 'A-end', 'B-start'])
    const sess = {}
    observe(sess, 'src\\a.js', 'hello')
    checkRead(sess, 'src/a.js', 'hello')
    assert.throws(() => checkRead(sess, 'src/a.js', 'changed'), /重新读取/)
    ok('operations.js overlaps, file conflict serialization & read staleness on Windows')

    // workspace.js multi-target folder support
    const workspace = require('./local/workspace')
    const winFolder = makeFileUri('E:\\Proj\\App')
    const winFolderUpper = { ...winFolder, path: '/E:/Proj/App', toString: () => 'file:///E:/Proj/App' }
    const winFolderLower = { ...winFolder, path: '/e:/Proj/App', toString: () => 'file:///e%3A/Proj/App' }
    const mockVLocal = { env: {}, workspace: { isTrusted: true, workspaceFolders: [{ uri: winFolderUpper }] }, window: {} }
    assert.equal(workspace.folders(mockVLocal).length, 1)
    assert.equal(workspace.isLocal(winFolderUpper), true)
    assert.equal(workspace.select(mockVLocal, winFolderLower.toString()), true)
    assert.equal(workspace(mockVLocal), winFolderUpper)

    const wslFolder = makeRemoteUri('wsl+Ubuntu', '/home/u/app')
    const mockVWsl = { env: { remoteName: 'wsl' }, workspace: { isTrusted: true, workspaceFolders: [{ uri: wslFolder }] }, window: {} }
    assert.equal(workspace.folders(mockVWsl).length, 1)
    assert.equal(workspace.isLocal(wslFolder), false)
    assert.equal(workspace.targetPlatform(wslFolder, mockVWsl.env), 'posix')
    ok('workspace.js supports local-windows, local-posix, wsl, ssh-remote & drive-letter select')

    // drop.js Windows drive-letter casing normalization
    const drop = require('./local/drop')
    const rootWin = { scheme: 'file', authority: '', path: '/e:/Proj', toString: () => 'file:///e:/Proj' }
    const childWin = { scheme: 'file', authority: '', path: '/E:/Proj/src/Main.js', toString: () => 'file:///E%3A/Proj/src/Main.js' }
    const outsideDrive = { scheme: 'file', authority: '', path: '/D:/Proj/src/Main.js', toString: () => 'file:///D:/Proj/src/Main.js' }
    const dropV = {
      env: {},
      FileType: { File: 1, Directory: 2 },
      Uri: { joinPath: (b, part) => ({ ...b, path: b.path.replace(/\/$/, '') + '/' + part }) },
      workspace: {
        isTrusted: true,
        workspaceFolders: [{ uri: rootWin }],
        fs: {
          stat: async (u) => ({ type: u.path.endsWith('.js') ? 1 : 2 }),
        },
      },
      window: {},
    }
    assert.deepEqual(await drop.references(dropV, [childWin]), ['src/Main.js'])
    await assert.rejects(drop.references(dropV, [outsideDrive]), /当前项目内/)
    ok('drop.js handles Windows drive-letter casing and rejects cross-drive paths')
  }

  console.log('=== 3. command-rule.js & inspectCommands ===')
  {
    // POSIX inspect commands
    assert.equal(posix.isInspectCommand('pwd'), true)
    assert.equal(posix.isInspectCommand('ls -la'), true)
    assert.equal(posix.isInspectCommand('ls -la; id'), false)
    assert.equal(posix.isInspectCommand('cat README.md'), false)

    // Windows PowerShell inspect commands
    for (const c of ['Get-Location', 'get-location', 'pwd', 'whoami', 'hostname', 'Get-ChildItem', 'Get-ChildItem -Force', 'Get-ChildItem -Name', 'dir', 'ls']) {
      assert.equal(windows.isInspectCommand(c, 'powershell'), true, 'should allow: ' + c)
    }
    for (const c of ['Get-Content a.txt', 'dir | Out-String', 'Get-Location; whoami', 'Get-ChildItem C:\\', 'rm -rf .']) {
      assert.equal(windows.isInspectCommand(c, 'powershell'), false, 'should reject: ' + c)
    }
    // Windows Git Bash inspect commands
    assert.equal(windows.isInspectCommand('ls -la', 'git-bash'), true)
    assert.equal(windows.isInspectCommand('Get-Location', 'git-bash'), false)

    // command-rule.js PowerShell + POSIX templates
    assert.equal(commandRule('dir').key, 'ps-list')
    assert.equal(commandRule('Get-ChildItem -Force').key, 'ps-list')
    assert.equal(commandRule('ls -la').key, 'list')
    const r1 = commandRule('Get-Content src\\a.py')
    const r2 = commandRule('Get-Content src\\b.py')
    const r3 = commandRule('Get-Content other\\b.py')
    assert.equal(r1.key, r2.key)
    assert.notEqual(r1.key, r3.key)
    assert.match(r1.label, /同目录/)
    // Dangerous commands must stay exact
    for (const bad of [
      'Get-Content src\\..\\secret.py',
      'Get-Content C:\\Windows\\win.ini',
      'Get-Content src\\a.py; whoami',
      'Get-Content $(whoami)',
      'Get-Content -Raw -Path foo',
      'cat ../secret',
    ]) {
      assert.ok(commandRule(bad).key.startsWith('exact:'), 'must be exact: ' + bad)
    }
    ok('command-rule.js & inspectCommands for both PowerShell and POSIX')
  }

  console.log('=== 4. conflicts.js draftUri for Windows & POSIX ===')
  {
    const load = Module._load
    const fakeV = {
      Uri: {
        file: (p) => ({ scheme: 'file', fsPath: p, path: detect.toUriPathFromWindows(p), fromFileApi: true }),
      },
      workspace: { fs: {} },
    }
    Module._load = function (name, ...args) {
      return name === 'vscode' ? fakeV : load.call(this, name, ...args)
    }
    delete require.cache[require.resolve('./local/conflicts')]
    delete require.cache[require.resolve('./local/remote')]
    const conflicts = require('./local/conflicts')
    Module._load = load

    const localRoot = makeFileUri('E:\\IT\\Project\\COdex_remote')
    const winDraftPath = 'C:\\Users\\Felix\\.codex-remote-checkpoints\\abc\\merge-123\\result.js'
    const uLocal = conflicts.draftUri(localRoot, winDraftPath, fakeV)
    assert.equal(uLocal.fromFileApi, true)
    assert.equal(uLocal.fsPath, winDraftPath)
    assert.equal(uLocal.path, '/C:/Users/Felix/.codex-remote-checkpoints/abc/merge-123/result.js')

    const sshWinRoot = makeRemoteUri('ssh-remote+winbox', '/C:/Users/Alice/repo')
    const uSshWin = conflicts.draftUri(sshWinRoot, winDraftPath, fakeV)
    assert.equal(uSshWin.scheme, 'vscode-remote')
    assert.equal(uSshWin.path, '/C:/Users/Felix/.codex-remote-checkpoints/abc/merge-123/result.js')

    const sshLinuxRoot = makeRemoteUri('ssh-remote+linux', '/home/u/repo')
    const uSshLinux = conflicts.draftUri(sshLinuxRoot, '/home/u/.codex-remote-checkpoints/abc/merge-123/result.js', fakeV)
    assert.equal(uSshLinux.path, '/home/u/.codex-remote-checkpoints/abc/merge-123/result.js')
    ok('conflicts.draftUri handles local Windows, Windows SSH, and Linux SSH paths')
  }

  console.log('=== 5. Toolchain Discovery on This Windows Machine ===')
  {
    const gitBash = windows.findGitBash()
    assert.ok(gitBash && fs.existsSync(gitBash), 'expected Git Bash to be discovered, got: ' + gitBash)
    assert.doesNotMatch(gitBash.toLowerCase(), /\\windows\\system32\\bash\.exe$/)
    console.log('    discovered Git Bash:', gitBash)

    const ps = windows.findPowerShell()
    assert.ok(ps, 'expected PowerShell to be discovered')
    console.log('    discovered PowerShell:', ps)

    const py = windows.findPython()
    assert.ok(py, 'expected Python 3 to be discovered')
    console.log('    discovered Python:', py.command, py.argsPrefix.join(' '))
    ok('Git Bash, PowerShell, and Python 3 auto-discovery succeeded')
  }

  console.log('=== 6. Live Terminal Runner Tests (PowerShell + Git Bash) & Remote Temp Dir ===')
  {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-term-'))
    try {
      const baseUri = makeFileUri(tmpRepo)
      const vfs = createVfsMock()
      const closeListeners = new Set()
      const mockV = {
        Uri: {
          file: (p) => makeFileUri(p),
          joinPath: (base, ...parts) => makeFileUri(path.win32.join(detect.toWindowsFsPath(base), ...parts)),
        },
        window: {
          createTerminal: createLiveTerminalMock(closeListeners),
          onDidCloseTerminal: (fn) => {
            closeListeners.add(fn)
            return { dispose: () => closeListeners.delete(fn) }
          },
        },
      }
      const jobs = new Map()

      // 6a. PowerShell runner (auto-discovered pwsh.exe / powershell.exe): UTF-8 Chinese, stdout+stderr, exit code
      const stages = []
      const resPs = await windows.runTerminal({
        v: mockV,
        fs: vfs,
        base: baseUri,
        command: 'Write-Output "你好 PowerShell"; [Console]::Error.WriteLine("err-line"); exit 7',
        id: 'ps-1',
        progress: (s) => stages.push(s),
        host: detect.hostLabel,
        root: () => baseUri,
        jobs,
        shell: 'powershell',
        locality: 'local',
      })
      assert.equal(resPs.code, 7)
      assert.match(resPs.output, /你好 PowerShell/)
      assert.match(resPs.output, /err-line/)
      assert.ok(stages.includes('terminal') && stages.includes('running'))
      ok('PowerShell terminal runner (pwsh/default): nonce handshake, UTF-8 Chinese, stderr & exit code')

      // 6a-2. Verify Remote-SSH Windows PowerShell target selects powershell.exe + clean -Command args
      let capturedRemoteOpts = null
      const sshWinTermBase = makeRemoteUri('ssh-remote+winbox', '/C:/Users/Alice/Projects/app')
      const mockSshV = {
        Uri: {
          joinPath: (b, part) => makeRemoteUri(b.authority, path.posix.join(b.path, part)),
        },
        window: {
          createTerminal: (opts) => {
            capturedRemoteOpts = opts
            throw Error('remote-ps-captured')
          },
          onDidCloseTerminal: () => ({ dispose() {} }),
        },
      }
      const mockSshFs = {
        stat: async (u) => {
          if (u.path === '/C:/Users/Alice/AppData/Local/Temp') return { type: 2 }
          throw Object.assign(Error('FileNotFound'), { code: 'FileNotFound' })
        },
      }
      await assert.rejects(
        windows.runTerminal({
          v: mockSshV,
          fs: mockSshFs,
          base: sshWinTermBase,
          command: 'Get-Location',
          id: 'ps-remote-check',
          progress: () => {},
          host: detect.hostLabel,
          root: () => sshWinTermBase,
          jobs,
          shell: 'powershell',
          locality: 'remote',
        }),
        /remote-ps-captured/,
      )
      assert.equal(capturedRemoteOpts.shellPath, 'powershell.exe')
      assert.ok(capturedRemoteOpts.shellArgs.includes('-NoProfile'))
      assert.ok(capturedRemoteOpts.shellArgs.includes('-Command'))
      assert.equal(capturedRemoteOpts.env.CB_ROOT, 'C:\\Users\\Alice\\Projects\\app')
      assert.match(capturedRemoteOpts.env.CB_DIR, /^C:\\Users\\Alice\\AppData\\Local\\Temp\\codex-bridge-/i)
      assert.equal(Buffer.from(capturedRemoteOpts.env.CB_CMD, 'base64').toString('utf8'), 'Get-Location')
      ok('Remote-SSH Windows PowerShell runner selects powershell.exe, %TEMP% CB_DIR, Windows CB_ROOT & Base64 CB_CMD')

      // 6b. PowerShell runner: real doctorCommand exits 0
      const docCmd = detect.doctorCommand(baseUri, { platform: 'win32' })
      const resDoc = await windows.runTerminal({
        v: mockV,
        fs: vfs,
        base: baseUri,
        command: docCmd,
        id: 'ps-doc',
        progress: () => {},
        host: detect.hostLabel,
        root: () => baseUri,
        jobs,
        shell: 'powershell',
        locality: 'local',
      })
      assert.equal(resDoc.code, 0, 'doctorCommand failed: ' + resDoc.output)
      assert.match(resDoc.output, /PowerShell \d+\./)
      assert.ok(resDoc.output.toLowerCase().includes(path.basename(tmpRepo).toLowerCase()))
      ok('PowerShell doctorCommand executes cleanly with exit code 0')

      // 6c. Git Bash runner: UTF-8, exit code, Windows path conversion
      const resGb = await windows.runTerminal({
        v: mockV,
        fs: vfs,
        base: baseUri,
        command: 'printf "你好 GitBash\\n"; pwd; exit 3',
        id: 'gb-1',
        progress: () => {},
        host: detect.hostLabel,
        root: () => baseUri,
        jobs,
        shell: 'git-bash',
        locality: 'local',
      })
      assert.equal(resGb.code, 3)
      assert.match(resGb.output, /你好 GitBash/)
      assert.ok(resGb.output.toLowerCase().includes(path.basename(tmpRepo).toLowerCase()))
      ok('Git Bash terminal runner: auto-discovered bash.exe, nonce handshake, UTF-8 & exit code')

      // 6d. Remote-SSH Windows temp dir resolution
      const sshWinBase = makeRemoteUri('ssh-remote+winbox', '/C:/Users/Alice/Projects/app')
      const mockRemoteV = {
        Uri: {
          joinPath: (b, part) => makeRemoteUri(b.authority, path.posix.join(b.path, part)),
        },
      }
      const mockRemoteFs = {
        stat: async (u) => {
          if (u.path === '/C:/Users/Alice/AppData/Local/Temp') return { type: 2 }
          throw Object.assign(Error('FileNotFound'), { code: 'FileNotFound' })
        },
      }
      const resolvedTmp = await windows.resolveWindowsTempDir(mockRemoteV, mockRemoteFs, sshWinBase)
      assert.match(resolvedTmp.winPath, /^C:\\Users\\Alice\\AppData\\Local\\Temp\\codex-bridge-/i)
      ok('resolveWindowsTempDir locates %TEMP% on Remote-SSH Windows')
    } finally {
      try {
        fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      } catch {}
    }
  }

  console.log('=== 7. Real Local Windows Fast-Path: snapshot() & PYTHON_UNAVAILABLE ===')
  {
    const tmpSnap = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-snap-win-'))
    const prevHome = process.env.USERPROFILE
    try {
      const repoDir = path.join(tmpSnap, 'project')
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
      fs.writeFileSync(path.join(repoDir, 'src', 'hello.py'), 'print("你好世界")\n', 'utf8')
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# 测试\n', 'utf8')

      const baseUri = makeFileUri(repoDir)
      let terminalCalled = false
      const mockV = {
        env: {},
        FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
        Uri: {
          file: (p) => makeFileUri(p),
          joinPath: (b, ...parts) => makeFileUri(path.win32.join(detect.toWindowsFsPath(b), ...parts)),
        },
        workspace: {
          isTrusted: true,
          workspaceFolders: [{ uri: baseUri }],
          getConfiguration: () => ({ get: (k, d) => d }),
          fs: createVfsMock(),
        },
        window: {
          createTerminal: () => {
            terminalCalled = true
            throw Error('createTerminal must NOT be called on Local Windows fast-path!')
          },
        },
      }
      const load = Module._load
      Module._load = function (name, ...args) {
        return name === 'vscode' ? mockV : load.call(this, name, ...args)
      }
      for (const mod of ['./local/workspace', './local/remote', './local/worktrees']) {
        delete require.cache[require.resolve(mod)]
      }
      const remote = require('./local/remote')
      Module._load = load

      const t0 = Date.now()
      const snap1 = await remote.snapshot(baseUri.toString(), 'capture', [0, 0])
      const dt = Date.now() - t0
      assert.match(snap1, /^[0-9a-f]{64}$/)
      assert.equal(terminalCalled, false)
      console.log(`    fast-path snapshot capture completed in ${dt}ms (no terminal)`)

      fs.writeFileSync(path.join(repoDir, 'src', 'hello.py'), 'print("更新后")\n', 'utf8')
      const snap2 = await remote.snapshot(baseUri.toString(), 'capture', [0, 0])
      const stats = await remote.snapshot(baseUri.toString(), 'stats', [snap1, snap2])
      assert.equal(stats.length, 1)
      assert.equal(stats[0].path, 'src/hello.py')
      assert.equal(stats[0].kind, 'M')

      // Test remote.js exported helpers directly
      assert.deepEqual(remote.targetInfo(baseUri), {
        locality: 'local', os: 'windows', remoteName: '', shell: 'powershell',
      })
      assert.match(remote.doctorCommand(baseUri), /PSVersionTable/)
      assert.match(remote.toolPromptContext(baseUri).workspaceLabel, /LOCAL Windows/)

      // Test PYTHON_UNAVAILABLE structured error
      await assert.rejects(
        windows.snapshotLocal({
          cwd: repoDir,
          snapshotPath: path.join(__dirname, 'local', 'snapshot.py'),
          payload: '["capture",[0,0]]',
          pythonOverride: null,
        }),
        (err) => err.code === 'PYTHON_UNAVAILABLE' && /Python 3/.test(err.message),
      )
      ok('Local Windows fast-path snapshot() (~ms, zero terminal) & PYTHON_UNAVAILABLE error')
    } finally {
      if (prevHome !== undefined) process.env.USERPROFILE = prevHome
      fs.rmSync(tmpSnap, { recursive: true, force: true, maxRetries: 5 })
    }
  }

  console.log('=== 8. Real Local Windows Fast-Path: Git Worktrees End-to-End ===')
  {
    const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-wt-win-'))
    const repoDir = path.join(tmpGit, "repo with ' quotes")
    fs.mkdirSync(repoDir, { recursive: true })
    try {
      const git = (...args) =>
        execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true })
      git('init', '-q')
      git('config', 'core.autocrlf', 'false')
      fs.writeFileSync(path.join(repoDir, 'sample.txt'), 'original\n', 'utf8')
      fs.writeFileSync(path.join(repoDir, 'other.txt'), 'other\n', 'utf8')
      git('add', '.')
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base')
      // Stage a modification in main repo index to verify worktree snapshot preserves real index
      fs.writeFileSync(path.join(repoDir, 'other.txt'), 'staged\n', 'utf8')
      git('add', 'other.txt')
      const cachedDiff = git('diff', '--cached')

      const baseUri = makeFileUri(repoDir)
      let action = 'new', preview = '', drift = false, treeTask, terminalCalled = false
      const mockV = {
        env: {},
        FileType: { File: 1, Directory: 2 },
        Uri: {
          file: (p) => makeFileUri(p),
          joinPath: (b, ...parts) => makeFileUri(path.win32.join(detect.toWindowsFsPath(b), ...parts)),
        },
        workspace: {
          isTrusted: true,
          workspaceFolders: [{ uri: baseUri }],
          textDocuments: [],
          getConfiguration: () => ({ get: (k, d) => d }),
          openTextDocument: async (spec) => spec,
          fs: createVfsMock(),
        },
        window: {
          createTerminal: () => {
            terminalCalled = true
            throw Error('createTerminal must NOT be called on Local Windows git fast-path!')
          },
          showQuickPick: async (items) =>
            items.find((item) => (action === 'compare' ? item.target : item.action === action)),
          showWarningMessage: async (_msg, _opts, answer) => {
            if (drift) fs.writeFileSync(path.join(repoDir, 'sample.txt'), 'concurrent edit\n', 'utf8')
            return answer
          },
          showTextDocument: async (spec) => {
            preview = spec.content
          },
          showInformationMessage: async () => {},
        },
      }
      const load = Module._load
      Module._load = function (name, ...args) {
        return name === 'vscode' ? mockV : load.call(this, name, ...args)
      }
      for (const mod of ['./local/workspace', './local/remote', './local/worktrees']) {
        delete require.cache[require.resolve(mod)]
      }
      const trees = require('./local/worktrees')
      Module._load = load

      const state = new Map()
      const original = { uri: baseUri, base: baseUri, chat: {}, title: 'original' }
      const manager = {
        tasks: new Map([['a', original]]),
        ctx: {
          globalState: {
            get: (k, d) => state.get(k) ?? d,
            update: async (k, val) => state.set(k, val),
          },
        },
        create: (base, opts) => ({ base, ...opts, chat: {} }),
        select: (t) => {
          treeTask = t
          manager.tasks.set('b', t)
        },
        refresh() {},
        conflict() {
          return false
        },
      }

      // Create worktree
      await trees.action(manager, original)
      assert.ok(treeTask, 'worktree task should be created')
      const workFs = detect.toWindowsFsPath(treeTask.uri)
      assert.equal(trees.list(manager.ctx).length, 1)
      assert.equal(fs.readFileSync(path.join(workFs, 'other.txt'), 'utf8'), 'other\n')

      // Edit + add file in worktree
      fs.writeFileSync(path.join(workFs, 'sample.txt'), 'revised\n', 'utf8')
      fs.writeFileSync(path.join(workFs, 'added.txt'), 'added 中文\n', 'utf8')

      // Compare
      action = 'compare'
      await trees.action(manager, treeTask)
      assert.match(preview, /revised/)
      assert.equal(fs.readFileSync(path.join(repoDir, 'sample.txt'), 'utf8'), 'original\n')

      // Apply with disk drift -> must reject
      action = 'apply'
      drift = true
      await assert.rejects(trees.action(manager, treeTask), /文件已变化/)

      // Apply with conflict -> must reject and not partially apply
      drift = false
      await assert.rejects(trees.action(manager, treeTask), /patch|apply/)
      assert.equal(fs.readFileSync(path.join(repoDir, 'sample.txt'), 'utf8'), 'concurrent edit\n')
      assert.equal(fs.existsSync(path.join(repoDir, 'added.txt')), false)

      // Restore base and cleanly apply
      fs.writeFileSync(path.join(repoDir, 'sample.txt'), 'original\n', 'utf8')
      await trees.action(manager, treeTask)
      assert.equal(fs.readFileSync(path.join(repoDir, 'sample.txt'), 'utf8'), 'revised\n')
      assert.equal(fs.readFileSync(path.join(repoDir, 'added.txt'), 'utf8'), 'added 中文\n')
      assert.equal(git('diff', '--cached'), cachedDiff)
      assert.equal(fs.readFileSync(path.join(repoDir, 'other.txt'), 'utf8'), 'staged\n')
      assert.equal(terminalCalled, false)
      ok('Local Windows fast-path Git worktree create/compare/drift/conflict/apply & index preservation')
    } finally {
      fs.rmSync(tmpGit, { recursive: true, force: true, maxRetries: 5 })
    }
  }

  console.log(`\nALL ${passed} TARGET TEST GROUPS PASSED!`)
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err)
  process.exitCode = 1
})
