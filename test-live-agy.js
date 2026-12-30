'use strict'
// Live end-to-end smoke test against this machine's real `agy acp --stdio`.
// Verifies Scoop .shim resolution -> antigravity-cli.exe, NO_PROXY loopback guard,
// AgyClient startup + HTTP MCP bridge connection, model/list, one minimal turn
// calling mocked `remote_list` (verifying permission gate + item/tool/call +
// streaming deltas + token usage + turn/completed), thread/read, and clean
// zero-orphan shutdown. Never prints auth tokens or secrets.

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')

const agyBin = require('./local/providers/agy-bin')
const { createMcpBridge } = require('./local/providers/mcp-bridge')
const AgyClient = require('./local/providers/agy-client')

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

function findOrphanDescendants(parentPid) {
  if (process.platform !== 'win32' || !parentPid) return []
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `@(Get-CimInstance Win32_Process -Filter "ProcessId = ${parentPid} OR ParentProcessId = ${parentPid}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId) -join ','`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 },
    ).trim()
    if (!out) return []
    return out
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
  } catch {
    return isPidAlive(parentPid) ? [parentPid] : []
  }
}

async function assertZeroOrphans(pid) {
  if (!pid) return
  for (let i = 0; i < 30; i++) {
    const alive = isPidAlive(pid)
    const remaining = findOrphanDescendants(pid)
    if (!alive && remaining.length === 0) return
    await new Promise((r) => setTimeout(r, 150))
  }
  const remaining = findOrphanDescendants(pid)
  assert.fail(`Orphan AGY process(es) still alive after shutdown for PID ${pid}: ${JSON.stringify(remaining)}`)
}

function probeTcpPort(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port })
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

async function getWinSystemProxy() {
  if (process.platform !== 'win32') return null
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    return null
  }
  try {
    const raw = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$r = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; if ($r -and $r.ProxyServer) { \"$($r.ProxyEnable)|$($r.ProxyServer)\" }",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    ).trim()
    if (!raw) return null
    const [enabled, serverRaw] = raw.split('|')
    const server = (serverRaw || '').trim()
    if (!server) return null
    const url = /^https?:\/\//i.test(server) ? server : 'http://' + server
    if (enabled === '1') return url
    // If ProxyEnable=0 but a local proxy (e.g. Clash) is actively listening on the configured loopback port, use it.
    const m = server.match(/^(?:https?:\/\/)?(127\.0\.0\.1|localhost):(\d+)$/i)
    if (m && (await probeTcpPort(m[1], Number(m[2])))) {
      return url
    }
    return null
  } catch {
    return null
  }
}

async function main() {
  // 1. Verify binary resolution via Scoop .shim -> antigravity-cli.exe
  assert.equal(typeof agyBin.resolveAgyBinary, 'function', 'agy-bin.js must export resolveAgyBinary')
  assert.equal(typeof agyBin.buildAgyEnv, 'function', 'agy-bin.js must export buildAgyEnv')
  assert.equal(typeof createMcpBridge, 'function', 'mcp-bridge.js must export createMcpBridge')

  const resolved = agyBin.resolveAgyBinary('')
  assert.ok(resolved && resolved.command, 'resolveAgyBinary("") must locate local agy executable')
  assert.ok(fs.existsSync(resolved.command), `Resolved AGY binary does not exist: ${resolved.command}`)
  if (process.platform === 'win32') {
    assert.ok(
      !/\\shims\\agy\.exe$/i.test(resolved.command),
      `Expected Scoop .shim resolution to target real executable, got shim: ${resolved.command}`,
    )
  }
  console.log(`[live-agy] resolved binary: ${resolved.command} (source=${resolved.source || 'unknown'})`)

  // 2. Verify buildAgyEnv guarantees NO_PROXY / no_proxy loopback exclusions
  const envCheck = agyBin.buildAgyEnv({ HTTP_PROXY: 'http://127.0.0.1:7897' })
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const val = String(envCheck[key] || '')
    assert.ok(val.includes('127.0.0.1'), `${key} must include 127.0.0.1, got: ${val}`)
    assert.ok(val.includes('localhost'), `${key} must include localhost, got: ${val}`)
  }

  // If a local proxy is active on Windows and env vars aren't set, propagate for OAuth token refresh
  const sysProxy = await getWinSystemProxy()
  const prevProxy = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
  }
  if (sysProxy) {
    process.env.HTTP_PROXY = sysProxy
    process.env.HTTPS_PROXY = sysProxy
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-live-agy-'))
  const events = []
  const toolCalls = []
  let deltas = ''
  let completedMessage = null
  let usageSeen = false
  let turnDoneResolve
  const turnDone = new Promise((resolve) => {
    turnDoneResolve = resolve
  })

  const client = new AgyClient(
    '',
    process.execPath,
    workDir,
    (method, params) => {
      events.push({ method, params })
      if (method === 'item/agentMessage/delta' && params && typeof params.delta === 'string') {
        deltas += params.delta
      }
      if (method === 'item/completed' && params && params.item && params.item.type === 'agentMessage') {
        completedMessage = params.item.text || ''
      }
      if (method === 'thread/tokenUsage/updated') {
        usageSeen = true
      }
      if (method === 'turn/completed') {
        turnDoneResolve(params && params.turn)
      }
    },
    async (name, args) => {
      toolCalls.push({ name, args })
      if (name === 'remote_list') {
        return ['hello.txt']
      }
      throw new Error('Unexpected tool in live AGY smoke test: ' + name)
    },
    {
      promptContext: {
        workspaceLabel: 'LOCAL Windows workspace (PowerShell)',
        shellDescription: 'Windows PowerShell',
        runDescription: 'Run a PowerShell command in workspace root.',
        developerHint: 'Use remote_list on path "." via the remote_bridge MCP server.',
      },
    },
  )

  let pid = null
  let timer = null
  try {
    // 3. Start AgyClient (initialize + HTTP MCP bridge + session/new)
    const threadId = await client.start(undefined, undefined, {
      scheme: 'file',
      path: workDir,
      fsPath: workDir,
    })
    pid = client.p && client.p.pid
    assert.ok(pid && pid > 0, 'Expected AgyClient to spawn agy acp with valid PID')
    assert.ok(typeof threadId === 'string' && threadId.length > 0, 'AgyClient.start() must return sessionId/threadId')

    // 4. Verify model/list returns real AGY models
    const models = await client.request('model/list', { limit: 100 })
    assert.ok(models && Array.isArray(models.data) && models.data.length > 0, 'model/list must return at least 1 AGY model')
    console.log(`[live-agy] session started & model/list OK: models=${models.data.length}, default=${client.selection?.model || 'n/a'}`)

    // 5. Send ONE minimal turn asking AGY to call remote_list with "."
    const started = await client.request('turn/start', {
      threadId,
      input: [
        {
          type: 'text',
          text: 'Call the remote_list tool with path "." and then reply ONLY with the word DONE.',
          text_elements: [],
        },
      ],
    })
    assert.ok(started && started.turn && started.turn.id, 'turn/start must return a turn object with id')

    const turn = await Promise.race([
      turnDone,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Live AGY turn timed out after 90s')), 90000)
      }),
    ])
    clearTimeout(timer)
    timer = null

    assert.ok(turn && turn.status === 'completed', `Expected turn status completed, got: ${JSON.stringify(turn)}`)
    assert.ok(
      toolCalls.some((c) => c.name === 'remote_list' && c.args && c.args.path === '.'),
      `Expected mocked remote_list({path:"."}) tool call via MCP bridge, saw: ${JSON.stringify(toolCalls)}`,
    )
    assert.ok(deltas.length > 0 || (completedMessage && completedMessage.length > 0), 'Expected non-empty agent message output')
    assert.ok(usageSeen, 'Expected thread/tokenUsage/updated event during or at end of turn')

    // 6. Verify thread/read returns normalized turn history including userMessage, dynamicToolCall, agentMessage
    const read = await client.request('thread/read', { threadId, includeTurns: true })
    assert.ok(read && read.thread && Array.isArray(read.thread.turns) && read.thread.turns.length >= 1,
      'thread/read must return at least 1 turn')
    const items = read.thread.turns[0].items || []
    assert.ok(items.some((i) => i.type === 'dynamicToolCall' && i.tool === 'remote_list'),
      `Expected dynamicToolCall(remote_list) in thread/read items, got: ${JSON.stringify(items.map((i) => i.type))}`)
    assert.ok(items.some((i) => i.type === 'agentMessage'),
      `Expected agentMessage in thread/read items, got: ${JSON.stringify(items.map((i) => i.type))}`)

    console.log(
      `[live-agy] turn & thread/read OK: toolCalls=${toolCalls.length}, deltaChars=${deltas.length}, usage=${usageSeen}, turns=${read.thread.turns.length}`,
    )
  } finally {
    if (timer) clearTimeout(timer)
    const proc = client.p
    await Promise.resolve(client.close()).catch(() => {})
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([
        new Promise((r) => proc.once('close', r)),
        new Promise((r) => setTimeout(r, 8000)),
      ])
    }
    await assertZeroOrphans(pid)
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5 })
    if (prevProxy.HTTP_PROXY === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = prevProxy.HTTP_PROXY
    if (prevProxy.HTTPS_PROXY === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = prevProxy.HTTPS_PROXY
  }

  console.log('Live AGY ACP + HTTP MCP bridge smoke test, permission gate, streaming turn, thread/read, and zero-orphan shutdown passed')
}

main().catch((err) => {
  console.error('[live-agy] FAILED:', err && err.stack ? err.stack : err)
  process.exitCode = 1
})
