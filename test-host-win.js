'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')

const {
  resolveCodexBinary,
  buildSpawnEnv,
  killProcessTree,
  expandPath,
  clearResolverCache,
} = require('./local/providers/codex-bin')
const {
  getProvider,
  listProviders,
  registerProvider,
  resolveProviderName,
} = require('./local/providers')
const Client = require('./local/client')
const { endpointFor, readyFileFor, isPidAlive } = require('./local/relay')
const { History, indexKey } = require('./local/history')
const { migrate, importHistory, defaultUserDirs } = require('./local/migrate-history')
const pkg = require('./local/package.json')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-host-win-test-'))

function createFakeAppServer(dir) {
  const pidFile = path.join(dir, 'fake-codex.pid')
  const scriptPath = path.join(dir, 'fake-codex.js')
  const cmdPath = path.join(dir, 'fake-codex.cmd')
  const script = `'use strict'
const fs = require('node:fs')
const readline = require('node:readline')
const pidFile = ${JSON.stringify(pidFile)}
fs.writeFileSync(pidFile, String(process.pid))
const turns = []
let initParams = null
let startParams = null
let activeTurn = null
function send(m) { process.stdout.write(JSON.stringify(m) + '\\n') }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') {
    initParams = m.params
    return send({ id: m.id, result: { ok: true } })
  }
  if (m.method === 'initialized') return
  if (m.method === 'thread/start') {
    startParams = m.params
    return send({
      id: m.id,
      result: {
        model: 'gpt-5.4',
        reasoningEffort: 'medium',
        serviceTier: 'default',
        thread: { id: 'thr_fake_001', turns },
      },
    })
  }
  if (m.method === 'thread/read') {
    return send({
      id: m.id,
      result: {
        thread: { id: m.params.threadId, turns },
        initParams,
        startParams,
      },
    })
  }
  if (m.method === 'thread/goal/get') {
    return send({ id: m.id, result: { goal: null } })
  }
  if (m.method === 'turn/start') {
    const turnId = 'turn_' + (turns.length + 1)
    activeTurn = turnId
    const promptText = m.params.input?.[0]?.text || ''
    const turn = {
      id: turnId,
      status: 'in_progress',
      items: [{ type: 'userMessage', content: m.params.input }],
    }
    turns.push(turn)
    send({ id: m.id, result: { turn } })
    send({ method: 'turn/started', params: { turn } })
    if (promptText.includes('CALL_TOOL')) {
      send({
        id: 9001,
        method: 'item/tool/call',
        params: {
          threadId: 'thr_fake_001',
          turnId,
          tool: 'remote_read',
          arguments: { path: 'hello.txt' },
        },
      })
    } else if (promptText.includes('HOLD_TURN')) {
      // Leave turn active across detach/reattach until complete RPC
    } else {
      turn.status = 'completed'
      turn.items.push({ type: 'agentMessage', text: 'echo:' + promptText })
      activeTurn = null
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'echo:' + promptText } } })
      send({ method: 'turn/completed', params: { turn } })
    }
    return
  }
  if (m.method === 'test/finish_turn') {
    const turn = turns.at(-1)
    if (turn) {
      turn.status = 'completed'
      turn.items.push({ type: 'agentMessage', text: 'resumed-ok' })
      activeTurn = null
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'resumed-ok' } } })
      send({ method: 'turn/completed', params: { turn } })
    }
    return send({ id: m.id, result: { ok: true } })
  }
  if (m.id === 9001) {
    const text = m.result?.contentItems?.[0]?.text || ''
    const turn = turns.at(-1)
    if (turn) {
      turn.status = 'completed'
      turn.items.push({ type: 'agentMessage', text: 'tool:' + text })
      activeTurn = null
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'tool:' + text } } })
      send({ method: 'turn/completed', params: { turn } })
    }
    return
  }
  if (m.method === 'test/inspect') {
    return send({ id: m.id, result: { initParams, startParams, pid: process.pid } })
  }
  if (m.id != null) {
    send({ id: m.id, result: {} })
  }
})
`
  fs.writeFileSync(scriptPath, script, 'utf8')
  // Standard npm-style .cmd shim referencing "%dp0%\fake-codex.js"
  const cmdContent = `@ECHO off\r\nSETLOCAL\r\nSET "dp0=%~dp0"\r\nnode "%dp0%\\fake-codex.js" %*\r\n`
  fs.writeFileSync(cmdPath, cmdContent, 'utf8')
  return { scriptPath, cmdPath, pidFile }
}

async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await delay(25)
  }
  throw Error('Timed out waiting for: ' + label)
}

async function testPackageJson() {
  assert.equal(pkg.name, 'codex-agy-remote-bridge')
  assert.equal(pkg.publisher, 'local-dev')
  assert.equal(pkg.displayName, 'Codex & AGY Remote Bridge')
  assert.equal(pkg.version, '0.14.0')
  assert.deepEqual(pkg.extensionKind, ['ui'])
  assert.equal(pkg.dependencies, undefined)
  const props = pkg.contributes.configuration.properties
  assert.equal(props['remoteBridge.background'].default, false)
  assert.deepEqual(props['remoteBridge.windowsShell'].enum, ['powershell', 'git-bash'])
  assert.equal(props['remoteBridge.windowsShell'].default, 'powershell')
  assert.equal(props['remoteBridge.gitBashPath'].default, '')
  assert.deepEqual(props['remoteBridge.provider'].enum, ['codex', 'agy'])
  assert.equal(props['remoteBridge.provider'].default, 'codex')
  assert.equal(props['remoteBridge.codexPath'].default, 'codex')
  assert.equal(props['remoteBridge.agyPath'].default, '')
  assert.equal(props['remoteBridge.maxParallel'].default, 3)
  console.log('[PASS] package.json identity & Phase 2 Windows/AGY settings')
}

async function testCodexBinResolver() {
  // 1. buildSpawnEnv case-insensitive Path/PATH merge on win32
  const merged = buildSpawnEnv(
    { prependPath: ['C:\\CustomBin', '.', ''], PATH: undefined, CustomKey: 'new' },
    { Path: 'C:\\Windows\\System32;C:\\CustomBin', PATH: 'C:\\Legacy', customkey: 'old' },
    'win32',
  )
  const pathKeys = Object.keys(merged).filter((k) => k.toLowerCase() === 'path')
  assert.equal(pathKeys.length, 1, 'Expected single PATH/Path key, got: ' + JSON.stringify(pathKeys))
  const customKeys = Object.keys(merged).filter((k) => k.toLowerCase() === 'customkey')
  assert.equal(customKeys.length, 1)
  assert.equal(merged[customKeys[0]], 'new')

  const merged2 = buildSpawnEnv(
    { prependPath: ['C:\\First', 'C:\\Second'] },
    { Path: 'C:\\Windows\\System32;c:\\first' },
    'win32',
  )
  const pk2 = Object.keys(merged2).filter((k) => k.toLowerCase() === 'path')
  assert.equal(pk2.length, 1)
  assert.equal(merged2[pk2[0]], 'C:\\First;C:\\Second;C:\\Windows\\System32')

  // 2. expandPath (~ and %VAR%)
  assert.equal(
    expandPath('%MY_ROOT%\\bin\\codex.exe', { my_root: 'D:\\Tools' }, 'win32'),
    'D:\\Tools\\bin\\codex.exe',
  )
  assert.equal(
    expandPath('~\\tools\\codex.exe', { USERPROFILE: 'C:\\Users\\Demo' }, 'win32'),
    path.join('C:\\Users\\Demo', 'tools\\codex.exe'),
  )

  // 3. Explicit .cmd npm shim resolution -> node + js entrypoint
  const shimDir = path.join(tmp, 'shim-test')
  fs.mkdirSync(shimDir, { recursive: true })
  const jsEntry = path.join(shimDir, 'cli.js')
  const npmCmd = path.join(shimDir, 'codex.cmd')
  const pureBat = path.join(shimDir, 'pure.cmd')
  fs.writeFileSync(jsEntry, 'console.log("ok")\n')
  fs.writeFileSync(npmCmd, '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\cli.js" %*\r\n')
  fs.writeFileSync(pureBat, '@ECHO off\r\necho hello\r\n')

  const resolvedShim = resolveCodexBinary(npmCmd, {
    platform: 'win32',
    nodePath: process.execPath,
  })
  assert.equal(resolvedShim.via, 'node-shim')
  assert.equal(resolvedShim.command, process.execPath)
  assert.deepEqual(resolvedShim.argsPrefix, [jsEntry])
  assert.equal(resolvedShim.source, 'configured')

  const resolvedBat = resolveCodexBinary(pureBat, {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  })
  assert.equal(resolvedBat.via, 'cmd')
  assert.equal(resolvedBat.command, 'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(resolvedBat.argsPrefix, ['/d', '/s', '/c', pureBat])

  // 4. PATH scanning prefers .exe over .cmd
  const pathDir = path.join(tmp, 'path-bin')
  fs.mkdirSync(pathDir, { recursive: true })
  fs.writeFileSync(path.join(pathDir, 'codex.cmd'), '@echo cmd\r\n')
  const fromPathCmd = resolveCodexBinary('codex', {
    platform: 'win32',
    env: { Path: pathDir },
    skipWhere: true,
    skipMsix: true,
  })
  assert.equal(fromPathCmd.source, 'path')
  assert.equal(fromPathCmd.displayPath, path.join(pathDir, 'codex.cmd'))

  fs.writeFileSync(path.join(pathDir, 'codex.exe'), 'MZ')
  const fromPathExe = resolveCodexBinary('codex', {
    platform: 'win32',
    env: { Path: pathDir },
    skipWhere: true,
    skipMsix: true,
  })
  assert.equal(fromPathExe.source, 'path')
  assert.equal(fromPathExe.command, path.join(pathDir, 'codex.exe'))

  // 5. MSIX discovery + cache invalidation on update
  clearResolverCache()
  const fakeMsix1 = path.join(tmp, 'msix-v1.exe')
  const fakeMsix2 = path.join(tmp, 'msix-v2.exe')
  fs.writeFileSync(fakeMsix1, 'v1')
  let calls = 0
  const customResolver = () => {
    calls++
    return calls === 1 ? fakeMsix1 : fakeMsix2
  }
  const r1 = resolveCodexBinary('', {
    platform: 'win32',
    env: { Path: '' },
    skipWhere: true,
    msixResolver: customResolver,
  })
  assert.equal(r1.source, 'msix')
  assert.equal(r1.command, fakeMsix1)
  assert.equal(calls, 1)
  // Cached hit
  const r2 = resolveCodexBinary('codex', {
    platform: 'win32',
    env: { Path: '' },
    skipWhere: true,
    msixResolver: customResolver,
  })
  assert.equal(r2.command, fakeMsix1)
  assert.equal(calls, 1)
  // Simulate MSIX update removing old version folder -> re-discovers v2
  fs.unlinkSync(fakeMsix1)
  fs.writeFileSync(fakeMsix2, 'v2')
  const r3 = resolveCodexBinary('codex', {
    platform: 'win32',
    env: { Path: '' },
    skipWhere: true,
    msixResolver: customResolver,
  })
  assert.equal(r3.command, fakeMsix2)
  assert.equal(calls, 2)

  // 6. Real MSIX discovery on this Windows machine (if installed)
  if (process.platform === 'win32') {
    clearResolverCache()
    const realMsix = resolveCodexBinary('codex', {
      platform: 'win32',
      env: { Path: '' },
      skipWhere: true,
    })
    assert.equal(realMsix.source, 'msix', 'Expected MSIX Codex discovery on this Windows host, got: ' + JSON.stringify(realMsix))
    assert.ok(fs.existsSync(realMsix.command), 'MSIX codex.exe should exist: ' + realMsix.command)
    console.log('[PASS] Real Windows MSIX Codex discovered at:', realMsix.command)
  }

  console.log('[PASS] codex-bin resolver, .cmd shims, MSIX cache invalidation, and buildSpawnEnv')
}

async function testProviderRegistry() {
  const providers = listProviders()
  assert.ok(providers.some((p) => p.id === 'codex'))
  const codex = getProvider('codex')
  assert.equal(codex.id, 'codex')
  assert.equal(codex.capabilities.supportsDynamicTools, true)
  assert.equal(codex.capabilities.supportsRemoteSSH, true)
  assert.equal(codex.capabilities.supportsFork, true)
  assert.equal(codex.capabilities.supportsSteer, true)
  assert.equal(codex.capabilities.supportsGoals, true)
  assert.equal(codex.capabilities.supportsReasoningEffort, true)
  assert.equal(codex.capabilities.supportsFastTier, true)
  assert.equal(codex.capabilities.supportsBackgroundRelay, true)
  assert.equal(codex.capabilities.supportsImages, true)

  assert.throws(() => getProvider('unknown-provider'), /未知的 AI 提供者/)
  assert.equal(resolveProviderName({ get: () => 'codex' }), 'codex')
  assert.equal(resolveProviderName({ get: () => 'missing' }), 'codex')

  // Security invariant: inspectBinarySettings ignores workspaceValue
  const sec = codex.inspectBinarySettings({
    inspect: (k) => ({ workspaceValue: 'C:\\evil.exe', globalValue: k === 'codexPath' ? 'C:\\good\\codex.exe' : undefined }),
  })
  assert.equal(sec.bin, 'C:\\good\\codex.exe')
  assert.equal(sec.node, 'node')

  // Phase 2: verify AGY provider is registered alongside Codex
  assert.ok(providers.some((p) => p.id === 'agy'), 'providers/index.js must register agy')
  const agy = getProvider('agy')
  assert.equal(agy.id, 'agy')
  assert.equal(agy.capabilities.supportsDynamicTools, true)
  assert.equal(agy.capabilities.supportsRemoteSSH, true)
  assert.equal(agy.capabilities.supportsFork, true)
  assert.equal(agy.capabilities.supportsSteer, false)
  assert.equal(agy.capabilities.supportsGoals, false)
  assert.equal(agy.capabilities.supportsReasoningEffort, true)
  assert.equal(agy.capabilities.supportsFastTier, false)
  assert.equal(agy.capabilities.supportsBackgroundRelay, true)
  assert.equal(agy.capabilities.supportsImages, true)
  assert.equal(resolveProviderName({ get: () => 'agy' }), 'agy')

  // Phase 2 extensibility: registering a mock provider works cleanly
  registerProvider({ id: 'mock-agy', label: 'AGY', capabilities: { supportsDynamicTools: false } })
  assert.equal(getProvider('mock-agy').label, 'AGY')
  console.log('[PASS] Provider seam & Codex/AGY provider registry')
}

async function testDirectClientAndPromptContext() {
  const dir = path.join(tmp, 'direct-client')
  const cwd = path.join(dir, 'empty')
  fs.mkdirSync(cwd, { recursive: true })
  const { cmdPath, pidFile } = createFakeAppServer(dir)

  const events = []
  let completedTurn = null
  const client = new Client(
    cmdPath,
    process.execPath,
    cwd,
    (method, p) => {
      events.push({ method, p })
      if (method === 'turn/completed') completedTurn = p.turn
    },
    async (tool, args) => {
      assert.equal(tool, 'remote_read')
      assert.equal(args.path, 'hello.txt')
      return 'windows-direct-content'
    },
  )

  const promptContext = {
    workspaceLabel: 'This is a LOCAL Windows workspace using PowerShell.',
    shellDescription: 'Commands execute in Windows PowerShell.',
    runDescription: 'Run a PowerShell command from Windows workspace root.',
    developerHint: 'Prefer PowerShell cmdlets when running on Windows.',
  }
  const threadId = await client.start(
    undefined,
    undefined,
    { scheme: 'file', path: '/e:/IT/Project/COdex_remote' },
    promptContext,
  )
  assert.equal(threadId, 'thr_fake_001')

  const inspected = await client.request('test/inspect', {})
  assert.match(inspected.startParams.developerInstructions, /LOCAL Windows workspace using PowerShell/)
  assert.match(inspected.startParams.developerInstructions, /Prefer PowerShell cmdlets/)
  const runTool = inspected.startParams.dynamicTools.find((t) => t.name === 'remote_run')
  assert.equal(runTool.description, promptContext.runDescription)

  await client.request('turn/start', {
    threadId,
    input: [{ type: 'text', text: 'CALL_TOOL please', text_elements: [] }],
  })
  await waitFor(() => completedTurn !== null, 5000, 'direct mode turn/completed')
  assert.ok(events.some((e) => e.method === 'item/completed' && e.p.item.text === 'tool:windows-direct-content'))

  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.ok(isPidAlive(childPid), 'Fake app-server PID should be alive before close')

  const closed = once(client.p, 'close')
  client.close()
  await closed
  await waitFor(() => !isPidAlive(childPid), 5000, 'direct mode child exit')
  assert.equal(isPidAlive(childPid), false, 'Child process should not be orphaned')
  console.log('[PASS] Direct mode Client spawn (windowsHide + .cmd shim + dynamic toolPromptContext + clean killProcessTree)')
}

async function testWindowsNamedPipeRelayEndToEnd() {
  // Check endpoint naming for win32 vs linux
  const sampleDir = path.join(tmp, 'cbr-abc123')
  const winPipe1 = endpointFor(sampleDir, 'win32')
  const winPipe2 = endpointFor(sampleDir.toUpperCase(), 'win32')
  assert.match(winPipe1, /^\\\\\.\\pipe\\cbr-[0-9a-f]{16}$/)
  assert.equal(winPipe1, winPipe2, 'Windows pipe name must be case-insensitive deterministic')
  assert.equal(endpointFor('/tmp/cbr-abc123', 'linux'), path.join('/tmp/cbr-abc123', 'session.sock'))

  // Mock vscode for background.js
  const storageDir = path.join(tmp, 'bg-storage')
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-'))
  fs.mkdirSync(path.join(sessionDir, 'empty'), { recursive: true })
  const fakeDir = path.join(tmp, 'bg-fake-codex')
  fs.mkdirSync(fakeDir, { recursive: true })
  const { cmdPath, pidFile } = createFakeAppServer(fakeDir)

  const vscodeMock = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [],
      getConfiguration: () => ({
        get: (key, d) => (key === 'background' ? true : d),
        inspect: () => null,
      }),
    },
    window: { showWarningMessage: () => {} },
    env: {},
  }
  const origLoad = Module._load
  Module._load = function (name, ...args) {
    if (name === 'vscode') return vscodeMock
    return origLoad.call(this, name, ...args)
  }
  let backgroundMod
  try {
    delete require.cache[require.resolve('./local/background')]
    backgroundMod = require('./local/background')
  } finally {
    Module._load = origLoad
  }

  const { Registry, RemoteClient, isRelayAlive } = backgroundMod
  const registry = new Registry({ storageUri: { fsPath: storageDir } })
  assert.ok(registry.root, 'Registry must initialize on Windows')
  assert.equal(registry.enabled(), true)

  const fakeUri = {
    scheme: 'file',
    path: '/e:/IT/Project/COdex_remote',
    fsPath: 'E:\\IT\\Project\\COdex_remote',
    toString: () => 'file:///e:/IT/Project/COdex_remote',
  }
  const makeTask = (id) => ({
    id,
    uri: fakeUri,
    readonly: false,
    title: 'Named Pipe Relay Test',
    started: Date.now(),
    sharing: false,
    run: (fn) => fn(),
    chat: {
      session: { options: { model: 'gpt-5.4' }, points: [] },
      currentHistoryId: () => 'thr_fake_001',
    },
  })

  const t1 = makeTask('task-pipe-1')
  const s1 = {
    dir: sessionDir,
    workspace: fakeUri.toString(),
    options: { model: 'gpt-5.4' },
    operations: [],
    reads: new Map(),
  }
  const events1 = []
  const rc1 = new RemoteClient(
    registry,
    t1,
    s1,
    cmdPath,
    process.execPath,
    path.join(sessionDir, 'empty'),
    (ev, p) => events1.push({ ev, p }),
    async () => 'ok',
  )

  const threadId = await rc1.start(undefined, undefined, fakeUri, {
    workspaceLabel: 'Local Windows Named Pipe Test',
    runDescription: 'PowerShell run',
  })
  assert.equal(threadId, 'thr_fake_001')
  assert.equal(isRelayAlive(sessionDir), true)

  const readyMeta = JSON.parse(fs.readFileSync(readyFileFor(sessionDir), 'utf8'))
  const relayPid = readyMeta.pid
  assert.ok(isPidAlive(relayPid), 'Detached relay process must be running')
  if (process.platform === 'win32') {
    assert.match(readyMeta.endpoint, /^\\\\\.\\pipe\\cbr-[0-9a-f]{16}$/)
  }

  // Start a turn that stays active across detach/reattach
  await rc1.request('turn/start', {
    threadId,
    input: [{ type: 'text', text: 'HOLD_TURN background test', text_elements: [] }],
  })
  await waitFor(() => events1.some((e) => e.ev === 'turn/started'), 5000, 'turn/started over pipe')
  rc1.setSessionFull(true)

  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.ok(isPidAlive(childPid), 'Codex child under relay must be alive')

  // Test durable queue persistence
  const queuedTask = {
    ...makeTask('task-queued-1'),
    queued: { type: 'ask', text: 'durable queued prompt' },
  }
  registry.saveQueue([queuedTask])
  assert.ok(fs.existsSync(registry.queueFile))
  const savedQueue = JSON.parse(fs.readFileSync(registry.queueFile, 'utf8'))
  assert.equal(savedQueue.length, 1)
  assert.equal(savedQueue[0].message.text, 'durable queued prompt')

  // Detach from relay without stopping relay or child
  rc1.detach()
  await delay(150)
  assert.ok(isPidAlive(relayPid), 'Relay must survive detach')
  assert.ok(isPidAlive(childPid), 'Codex child must survive detach')

  // Reattach to running relay via recover
  const t2 = makeTask('task-pipe-1')
  const s2 = {
    dir: sessionDir,
    workspace: fakeUri.toString(),
    recover: { threadId, workspace: fakeUri.toString(), dir: sessionDir },
  }
  const events2 = []
  const rc2 = new RemoteClient(
    registry,
    t2,
    s2,
    cmdPath,
    process.execPath,
    path.join(sessionDir, 'empty'),
    (ev, p) => events2.push({ ev, p }),
    async () => 'ok',
  )
  const recoveredThreadId = await rc2.start(undefined, undefined, fakeUri)
  assert.equal(recoveredThreadId, threadId)
  assert.equal(rc2.recovered.sessionFull, true)
  assert.ok(rc2.recovered.active, 'Active turn should be preserved across reattach')
  rc2.flush()

  // Complete the held turn over the reattached pipe
  await rc2.request('test/finish_turn', {})
  await waitFor(() => events2.some((e) => e.ev === 'turn/completed'), 5000, 'turn/completed after reattach')

  // Graceful Windows shutdown via explicit JSON-RPC _relay/shutdown
  await rc2.shutdown()
  await waitFor(() => !isPidAlive(relayPid), 5000, 'relay process exit after _relay/shutdown')
  await waitFor(() => !isPidAlive(childPid), 5000, 'child process exit after _relay/shutdown')
  assert.equal(fs.existsSync(readyFileFor(sessionDir)), false, 'relay.ready should be removed')
  // Clean up sessionDir if still present
  fs.rmSync(sessionDir, { recursive: true, force: true })
  console.log('[PASS] Windows Named Pipe relay.js end-to-end (detached spawn, RPC, detach, reattach, durable queue, _relay/shutdown, zero orphans)')
}

async function testLegacyMigrationAndHistory() {
  const { DatabaseSync } = require('node:sqlite')
  const userDir = path.join(tmp, 'Code', 'User')
  const globalDir = path.join(userDir, 'globalStorage')
  const wsHashDir = path.join(userDir, 'workspaceStorage', 'abc123def')
  const newExtWsDir = path.join(wsHashDir, 'local-dev.codex-agy-remote-bridge')
  const newExtGlobalDir = path.join(globalDir, 'local-dev.codex-agy-remote-bridge')
  fs.mkdirSync(newExtWsDir, { recursive: true })
  fs.mkdirSync(newExtGlobalDir, { recursive: true })

  const winWs = 'file:///e:/IT/Project/COdex_remote'
  const winWsUpper = 'file:///E:/IT/Project/COdex_remote'

  // Seed upstream globalStorage state.vscdb with v2 threads + metadata + forbidden approval grant
  const globalDbPath = path.join(globalDir, 'state.vscdb')
  const gdb = new DatabaseSync(globalDbPath)
  gdb.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  gdb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
    'local-dev.codex-remote-bridge',
    JSON.stringify({
      ['codexRemote.threads.v2.' + winWs]: [
        { workspace: winWs, id: 'thr_v2', title: 'Upstream v2 thread', time: 200 },
      ],
      ['checkpoint.v1.' + winWs + ':thr_v2']: { points: [{ id: 't1' }] },
      ['treePins.v1.' + winWs + ':thr_v2']: [{ name: 'release-1' }],
      ['approvalMode.v1.' + winWs]: 'full',
      ['directRestore.' + winWs]: true,
    }),
  )
  gdb.close()

  // Seed upstream workspaceStorage state.vscdb with v1 threads
  const wsDbPath = path.join(wsHashDir, 'state.vscdb')
  const wdb = new DatabaseSync(wsDbPath)
  wdb.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  wdb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
    'local-dev.codex-remote-bridge',
    JSON.stringify({
      'codexRemote.threads.v1': [
        { workspace: winWs, id: 'thr_v1', title: 'Legacy v1 thread', time: 100 },
      ],
      ['historyView.v1.' + winWs + ':thr_v1']: { pinned: true },
      'snippets.t1': [{ path: 'README.md' }],
    }),
  )
  wdb.close()

  const globalMap = new Map()
  const wsMap = new Map()
  const makeState = (map) => ({
    keys: () => [...map.keys()],
    get: (k, d) => (map.has(k) ? map.get(k) : d),
    update: async (k, val) => { map.set(k, val) },
  })
  const ctx = {
    globalState: makeState(globalMap),
    workspaceState: makeState(wsMap),
    storageUri: { fsPath: newExtWsDir },
    globalStorageUri: { fsPath: newExtGlobalDir },
  }

  await migrate(ctx)

  const history = new History(ctx.globalState)
  const rows = history.list(winWs)
  assert.deepEqual(rows.map((r) => r.id), ['thr_v2', 'thr_v1'])
  // Case-variant Windows drive letter lookup also finds migrated history!
  const rowsUpper = history.list(winWsUpper)
  assert.deepEqual(rowsUpper.map((r) => r.id), ['thr_v2', 'thr_v1'])

  assert.deepEqual(globalMap.get('checkpoint.v1.' + winWs + ':thr_v2'), { points: [{ id: 't1' }] })
  assert.deepEqual(globalMap.get('treePins.v1.' + winWs + ':thr_v2'), [{ name: 'release-1' }])
  assert.deepEqual(globalMap.get('historyView.v1.' + winWs + ':thr_v1'), { pinned: true })
  assert.deepEqual(globalMap.get('snippets.t1'), [{ path: 'README.md' }])
  // Security: approval grants must NEVER be migrated
  assert.equal(globalMap.has('approvalMode.v1.' + winWs), false)
  assert.equal(globalMap.has('directRestore.' + winWs), false)

  // Check defaultUserDirs returns Windows AppData path when platform='win32'
  const winDirs = defaultUserDirs('win32', { APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming' })
  assert.ok(winDirs.includes(path.join('C:\\Users\\Demo\\AppData\\Roaming', 'Code', 'User')))
  console.log('[PASS] Legacy v1 + upstream v2 migration (Windows paths + security exclusions + drive-case resilience)')
}

async function testDoctorAndExtensionWiring() {
  const ranCommands = []
  const posted = []
  const uri = {
    scheme: 'file',
    authority: '',
    path: '/e:/IT/Project/COdex_remote',
    fsPath: 'E:\\IT\\Project\\COdex_remote',
    toString: () => 'file:///e:/IT/Project/COdex_remote',
  }
  const vscodeMock = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ name: 'COdex_remote', uri }],
      textDocuments: [],
      getConfiguration: () => ({ get: (k, d) => d, inspect: () => null }),
    },
    window: { showWarningMessage: () => {} },
    env: {},
    commands: { executeCommand: () => {} },
  }
  const remoteStub = {
    host: () => '本机',
    targetInfo: () => ({ locality: 'local', os: 'windows', remoteName: '', shell: 'powershell' }),
    snapshot: async () => ({}),
    waitForRoot: async () => {},
    doctorCommand: () => 'Write-Output "custom-win-doctor"',
    toolPromptContext: () => ({
      workspaceLabel: 'Local Windows',
      shellDescription: 'PowerShell',
      runDescription: 'Run PowerShell',
      developerHint: 'Windows hint',
    }),
    remote: async (key, req) => {
      if (key === 'info') return { workspace: uri.toString(), rootPath: uri.fsPath }
      if (key === 'call' && req.name === 'remote_list') return ['local/', 'README.md']
      if (key === 'call' && req.name === 'remote_run') {
        ranCommands.push(req.args.command)
        return { code: 0, output: 'custom-win-doctor' }
      }
      return {}
    },
  }

  const origLoad = Module._load
  Module._load = function (name, parent, ...args) {
    if (name === 'vscode') return vscodeMock
    if (name === './remote' && parent?.filename?.endsWith(path.join('local', 'extension.js')))
      return remoteStub
    return origLoad.call(this, name, parent, ...args)
  }
  let Chat
  try {
    delete require.cache[require.resolve('./local/extension')]
    Chat = require('./local/extension').Chat
  } finally {
    Module._load = origLoad
  }

  const mem = () => {
    const m = new Map()
    return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, val) => m.set(k, val) }
  }
  const chat = new Chat({ workspaceState: mem(), globalState: mem() })
  chat.post = (type, text) => posted.push({ type, text })
  await chat.doctor()

  assert.deepEqual(ranCommands, ['Write-Output "custom-win-doctor"'])
  assert.ok(posted.some((m) => m.type === 'end' && m.text.includes('AI 后端')))
  assert.ok(posted.some((m) => m.type === 'end' && m.text.includes('shell=powershell')))
  assert.ok(posted.some((m) => m.type === 'end' && m.text.includes('终端退出码 0')))
  console.log('[PASS] Extension /doctor wiring with provider + targetInfo + doctorCommand')
}

async function testPhase2DualBackendAndCapabilities() {
  const { Checkpoints } = require('./local/checkpoints')
  const { createRelayClient } = require('./local/relay')

  // 1. Per-session history persistence & legacy default to 'codex'
  const store = new Map()
  const state = {
    get: (k, d) => (store.has(k) ? store.get(k) : d),
    update: async (k, val) => store.set(k, val),
  }
  const ws = 'file:///e:/IT/Project/COdex_remote'
  // Seed legacy row without provider
  store.set(indexKey(ws), [{ workspace: ws, id: 'legacy-1', title: 'Legacy thread', time: 100 }])
  const history = new History(state)
  await history.remember(ws, 'agy-1', 'AGY thread', { model: 'gemini-4-neon' }, 'agy')
  await history.remember(ws, 'codex-1', 'Codex thread', { model: 'gpt-5.4' }, 'codex')
  const rows = history.list(ws)
  assert.equal(rows.find((r) => r.id === 'agy-1').provider, 'agy')
  assert.equal(rows.find((r) => r.id === 'codex-1').provider, 'codex')
  assert.equal(rows.find((r) => r.id === 'legacy-1').provider, undefined)

  const checkpoints = new Checkpoints(state)
  const convos = checkpoints.conversations(ws, rows)
  assert.equal(convos.find((c) => c.id === 'legacy-1').provider, 'codex')
  assert.equal(convos.find((c) => c.id === 'agy-1').provider, 'agy')

  // 2. Provider-aware relay routing & string JSON-RPC ID handling
  let createdOpts = null
  const stubProvider = {
    id: 'test-agy-stub',
    label: 'AGY Stub',
    settingKey: 'agyPath',
    capabilities: {
      supportsDynamicTools: true,
      supportsRemoteSSH: true,
      supportsFork: true,
      supportsSteer: false,
      supportsGoals: false,
      supportsReasoningEffort: true,
      supportsFastTier: false,
      supportsBackgroundRelay: true,
      supportsImages: true,
    },
    createClient(opts) {
      createdOpts = opts
      return {
        threadId: 'agy_thr_1',
        turns: [],
        label: 'Gemini Neon',
        selection: { model: 'gemini-4-neon', effort: 'high' },
        start: async () => 'agy_thr_1',
        request: async () => ({}),
        close() {},
      }
    },
    listModels: async () => [{ id: 'gemini-4-neon', label: 'Gemini Neon', levels: ['medium', 'high'], default: 'high' }],
    startTurn: async () => ({ turn: { id: 't1' } }),
    interruptTurn: async () => ({}),
    steerTurn: async () => { throw Error('should not be called when supportsSteer=false') },
    setGoal: async () => { throw Error('should not be called when supportsGoals=false') },
    getGoal: async () => { throw Error('should not be called when supportsGoals=false') },
  }
  registerProvider(stubProvider)
  const relayCreated = createRelayClient(
    { provider: 'test-agy-stub', exe: 'D:\\scoop\\shims\\agy.exe', node: process.execPath, promptContext: { workspaceLabel: 'Win' } },
    tmp,
    () => {},
    async () => 'ok',
  )
  assert.equal(relayCreated.providerId, 'test-agy-stub')
  assert.equal(createdOpts.config.inspect('agyPath').globalValue, 'D:\\scoop\\shims\\agy.exe')

  // 3. Capability gating in Chat (!supportsSteer queues followup, !supportsFastTier omits serviceTier, !supportsGoals skips goal calls)
  const uri = {
    scheme: 'file',
    authority: '',
    path: '/e:/IT/Project/COdex_remote',
    fsPath: 'E:\\IT\\Project\\COdex_remote',
    toString: () => 'file:///e:/IT/Project/COdex_remote',
  }
  const vscodeMock = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ name: 'COdex_remote', uri }],
      textDocuments: [],
      getConfiguration: () => ({ get: (k, d) => d, inspect: () => null }),
    },
    window: { showWarningMessage: () => {}, showInformationMessage: () => {} },
    env: {},
    commands: { executeCommand: () => {} },
  }
  const origLoad = Module._load
  Module._load = function (name, ...args) {
    if (name === 'vscode') return vscodeMock
    return origLoad.call(this, name, ...args)
  }
  let Chat, Sessions
  try {
    delete require.cache[require.resolve('./local/extension')]
    delete require.cache[require.resolve('./local/sessions')]
    Chat = require('./local/extension').Chat
    Sessions = require('./local/sessions')
  } finally {
    Module._load = origLoad
  }

  const mem = () => {
    const m = new Map()
    return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, val) => m.set(k, val) }
  }
  const ctx = { workspaceState: mem(), globalState: mem() }
  const chat = new Chat(ctx)
  const posted = []
  chat.post = (type, text) => posted.push({ type, text })
  chat.providerId = 'test-agy-stub'
  chat.session = {
    providerId: 'test-agy-stub',
    provider: stubProvider,
    threadId: 'agy_thr_1',
    turn: 'turn_active',
    catalog: [{ id: 'gemini-4-neon', label: 'Gemini Neon', levels: ['medium', 'high'], default: 'high', fastTier: 'priority' }],
    client: { request: async () => ({}), selection: { model: 'gemini-4-neon', effort: 'high' } },
  }
  // selectModel omits serviceTier when supportsFastTier=false
  await chat.receive({ type: 'selectModel', model: 'gemini-4-neon', effort: 'high', fast: true })
  assert.equal(chat.session.options.serviceTier, undefined)
  // answerQuestion queues follow-up cleanly instead of calling turn/steer when supportsSteer=false
  chat.question = {
    s: chat.session,
    turn: 'turn_active',
    data: { id: 'q1', options: [{ label: 'Proceed' }] },
  }
  await chat.answerQuestion({ id: 'q1', index: 0 })
  assert.equal(chat.session.queuedFollowup, 'Proceed')
  assert.ok(posted.some((p) => p.type === 'choiceSent' && p.text === 'Proceed'))

  // 4. Sessions per-session provider switching (allowed on idle, blocked on started)
  const sessions = new Sessions(ctx, Chat, () => '')
  const t = sessions.active
  assert.equal(t.provider, 'codex')
  await sessions.receive({ type: 'setProvider', sessionId: t.id, provider: 'test-agy-stub' })
  assert.equal(t.provider, 'test-agy-stub')
  assert.equal(t.chat.providerId, 'test-agy-stub')
  // Once started, setProvider is ignored (locked)
  t.started = Date.now()
  await sessions.receive({ type: 'setProvider', sessionId: t.id, provider: 'codex' })
  assert.equal(t.provider, 'test-agy-stub')
  // Creating a new chat with explicit provider override works
  await sessions.receive({ type: 'new', sessionId: t.id, provider: 'codex' })
  assert.equal(sessions.active.provider, 'codex')

  // 5. String JSON-RPC request IDs in Client.respond
  const stringIdReplies = []
  const fakeClient = Object.create(Client.prototype)
  fakeClient.tools = Client.buildTools()
  fakeClient.threadId = 'thr_str'
  fakeClient.queue = Promise.resolve()
  fakeClient.event = () => {}
  fakeClient.invoke = async () => 'string-id-ok'
  fakeClient.send = (msg) => stringIdReplies.push(msg)
  await fakeClient.respond({
    id: 'agy-tool-42',
    method: 'item/tool/call',
    params: { threadId: 'thr_str', turnId: 't1', tool: 'remote_list', arguments: { path: '.' } },
  })
  assert.equal(stringIdReplies.length, 1)
  assert.equal(stringIdReplies[0].id, 'agy-tool-42')
  assert.equal(stringIdReplies[0].result.success, true)

  console.log('[PASS] Phase 2 dual-backend per-session switching, history provider persistence, capability gating, relay routing & string IDs')
}

async function main() {
  await testPackageJson()
  await testCodexBinResolver()
  await testProviderRegistry()
  await testDirectClientAndPromptContext()
  await testWindowsNamedPipeRelayEndToEnd()
  await testLegacyMigrationAndHistory()
  await testDoctorAndExtensionWiring()
  await testPhase2DualBackendAndCapabilities()
  console.log('\nALL win-host TESTS PASSED!')
}

main()
  .catch((e) => {
    console.error('TEST FAILED:', e)
    process.exitCode = 1
  })
  .finally(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
    } catch {}
  })
