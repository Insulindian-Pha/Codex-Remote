'use strict'
// Read-only live smoke test against the local Windows MSIX / PATH Codex binary.
// Verifies binary discovery, app-server JSON-RPC handshake, model/list,
// dynamicTools compatibility via ephemeral thread/start, Client integration,
// and clean shutdown with zero orphan processes. Never consumes paid model turns
// and never reads or prints user auth secrets.

const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')

const pkg = require('./local/package.json')
const codexBin = require('./local/providers/codex-bin')
const Client = require('./local/client')

const REMOTE_TOOLS = [
  ['list', 'List a workspace directory; use . for project root', ['path']],
  ['read', 'Read a workspace UTF-8 text file (max 512 KiB)', ['path']],
  ['write', 'Write a complete UTF-8 file under the selected approval mode.', ['path', 'content']],
  ['search', 'Search literal text in workspace files', ['query']],
  ['run', 'Run a workspace command under the selected approval mode.', ['command']],
].map(([name, description, required]) => ({
  type: 'function',
  deferLoading: false,
  name: 'remote_' + name,
  description,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(required.map((k) => [k, { type: 'string' }])),
    required,
    additionalProperties: false,
  },
}))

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

async function waitForExit(child, timeoutMs = 8000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Process ${child.pid} did not exit within ${timeoutMs}ms`)), timeoutMs)
    child.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function assertZeroOrphans(pid) {
  for (let i = 0; i < 20; i++) {
    const alive = isPidAlive(pid)
    const remaining = findOrphanDescendants(pid)
    if (!alive && remaining.length === 0) return
    await new Promise((r) => setTimeout(r, 150))
  }
  const remaining = findOrphanDescendants(pid)
  assert.fail(`Orphan process(es) still alive after shutdown for root PID ${pid}: ${JSON.stringify(remaining)}`)
}

async function testRawAppServerHandshake(resolved, isolatedHome) {
  const args = [
    ...(resolved.argsPrefix || []),
    'app-server',
    '-c', 'features.shell_tool=false',
    '-c', 'features.unified_exec=false',
    '-c', 'features.multi_agent=false',
    '-c', 'features.default_mode_request_user_input=true',
  ]
  const env = typeof codexBin.buildSpawnEnv === 'function'
    ? codexBin.buildSpawnEnv({
        prependPath: [path.dirname(resolved.command), path.dirname(process.execPath)],
        CODEX_HOME: isolatedHome,
      })
    : { ...process.env, CODEX_HOME: isolatedHome }

  // Ensure buildSpawnEnv did not accidentally keep an un-overridden CODEX_HOME
  env.CODEX_HOME = isolatedHome

  const child = spawn(resolved.command, args, {
    cwd: isolatedHome,
    stdio: 'pipe',
    windowsHide: true,
    env,
  })
  const pid = child.pid
  assert.ok(pid && pid > 0, 'Expected spawned codex app-server to have a valid PID')

  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000)
  })
  child.stdin.on('error', () => {})

  let seq = 0
  const pending = new Map()
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id != null && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else entry.resolve(msg.result)
    }
  })

  child.on('exit', (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`codex app-server exited early (code=${code}, signal=${signal}): ${stderr}`))
    }
    pending.clear()
  })

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`JSON-RPC ${method} timed out`))
      }, 20000)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ method, id, params }) + '\n')
    })

  try {
    const init = await request('initialize', {
      clientInfo: { name: 'codex_agy_live_smoke', version: pkg.version },
      capabilities: { experimentalApi: true },
    })
    assert.ok(init && typeof init === 'object', 'initialize must return an object')
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n')

    const models = await request('model/list', { limit: 100 })
    assert.ok(models && Array.isArray(models.data) && models.data.length > 0, 'model/list must return at least 1 model')

    const thread = await request('thread/start', {
      cwd: isolatedHome,
      dynamicTools: REMOTE_TOOLS,
      ephemeral: true,
      environments: [],
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      developerInstructions: 'Read-only smoke test; no turn will be started.',
    })
    assert.ok(thread && thread.thread && typeof thread.thread.id === 'string' && thread.thread.id.length > 0,
      'thread/start with dynamicTools must return a valid thread id')

    console.log(
      `[live-codex] raw app-server OK: source=${resolved.source || 'unknown'}, models=${models.data.length}, defaultModel=${thread.model || 'n/a'}`,
    )
  } finally {
    rl.close()
    try { child.stdin.end() } catch {}
    if (typeof codexBin.killProcessTree === 'function') {
      await Promise.resolve(codexBin.killProcessTree(child)).catch(() => {})
    } else {
      try { child.kill() } catch {}
    }
    await waitForExit(child)
    await assertZeroOrphans(pid)
  }
}

async function testClientIntegration(isolatedHome) {
  const prevCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = isolatedHome
  let toolCalls = 0
  const replies = []
  const errors = []

  const client = new Client(
    '',
    process.execPath,
    isolatedHome,
    (event, params) => {
      if (event === 'bridge/error') errors.push(params && params.message)
    },
    async (name, args) => {
      toolCalls++
      return { tool: name, args, ok: true }
    },
  )
  const pid = client.p && client.p.pid
  assert.ok(pid && pid > 0, 'Expected Client to spawn codex app-server with a valid PID')

  try {
    const threadId = await client.start(undefined, undefined, {
      scheme: 'file',
      path: isolatedHome,
      fsPath: isolatedHome,
    })
    assert.ok(typeof threadId === 'string' && threadId.length > 0, 'Client.start() must return threadId')

    const models = await client.request('model/list', { limit: 100 })
    assert.ok(models && Array.isArray(models.data) && models.data.length > 0, 'Client model/list must return models')

    // Simulate incoming server-initiated tool calls and unauthorized approval requests (no paid turn!)
    client.send = (msg) => replies.push(msg)
    await client.respond({
      id: 101,
      method: 'item/tool/call',
      params: { threadId, turnId: 'smoke-turn', tool: 'remote_list', arguments: { path: '.' } },
    })
    assert.equal(toolCalls, 1)
    assert.equal(replies[0].result.success, true)
    assert.match(replies[0].result.contentItems[0].text, /remote_list/)

    await client.respond({
      id: 102,
      method: 'item/tool/call',
      params: { threadId: 'wrong-thread', turnId: 'smoke-turn', tool: 'remote_run', arguments: { command: 'whoami' } },
    })
    assert.equal(toolCalls, 1)
    assert.equal(replies[1].result.success, false)

    await client.respond({
      id: 103,
      method: 'item/commandExecution/requestApproval',
      params: {},
    })
    assert.equal(replies[2].result.decision, 'decline')
    assert.equal(errors.length, 2)

    console.log(`[live-codex] Client integration OK: models=${models.data.length}, toolCalls=${toolCalls}, declinedApprovals=1`)
  } finally {
    client.close()
    await waitForExit(client.p)
    await assertZeroOrphans(pid)
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodexHome
  }
}

async function main() {
  assert.equal(typeof codexBin.resolveCodexBinary, 'function', 'codex-bin.js must export resolveCodexBinary')
  const resolved = codexBin.resolveCodexBinary('')
  assert.ok(resolved && resolved.command, 'resolveCodexBinary("") must locate local Codex binary')
  assert.ok(fs.existsSync(resolved.command), `Resolved Codex binary does not exist: ${resolved.command}`)
  console.log(`[live-codex] resolved binary: ${resolved.displayPath || resolved.command} (source=${resolved.source || 'unknown'})`)

  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-live-codex-'))
  try {
    await testRawAppServerHandshake(resolved, isolatedHome)
    await testClientIntegration(isolatedHome)
    console.log('Live MSIX Codex app-server handshake, dynamicTools, Client integration, and zero-orphan shutdown passed')
  } finally {
    fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5 })
  }
}

main().catch((err) => {
  console.error('[live-codex] FAILED:', err && err.stack ? err.stack : err)
  process.exitCode = 1
})
