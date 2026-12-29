'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const {
  resolveAgyBinary,
  resolveScoopShim,
  buildAgyEnv,
  killProcessTree,
} = require('./local/providers/agy-bin')
const {
  buildRemoteTools,
  createMcpBridge,
} = require('./local/providers/mcp-bridge')
const Client = require('./local/client')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-agy-mcp-test-'))

function httpRequest(urlStr, { method = 'POST', headers = {}, body = null, agent = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
        agent,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          if (text) {
            try {
              json = JSON.parse(text)
            } catch {}
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
          })
        })
      },
    )
    req.on('error', reject)
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }
    req.end()
  })
}

async function runTests() {
  let passed = 0
  const test = async (name, fn) => {
    await fn()
    passed++
    console.log(`  ok - ${name}`)
  }

  console.log('Running agy-bin & mcp-bridge tests...')

  // --- 1. agy-bin tests ---
  await test('exports killProcessTree', async () => {
    assert.equal(typeof killProcessTree, 'function')
  })

  await test('resolveAgyBinary resolves local Scoop agy.exe -> antigravity-cli.exe via .shim on this machine', async () => {
    if (process.platform !== 'win32') return
    const scoopShim = 'D:\\scoop\\shims\\agy.exe'
    if (!fs.existsSync(scoopShim)) {
      console.log('    (skipped machine-specific D:\\scoop check: not installed)')
      return
    }
    const resolved = resolveAgyBinary('')
    assert.equal(resolved.found, true)
    assert.ok(fs.existsSync(resolved.command), `expected existing binary: ${resolved.command}`)
    assert.ok(
      resolved.command.toLowerCase().endsWith('antigravity-cli.exe'),
      `expected antigravity-cli.exe, got ${resolved.command}`,
    )
    assert.equal(resolved.via, 'scoop-shim')
    assert.deepEqual(resolved.argsPrefix, [])
    assert.equal(resolved.displayPath, resolved.command)
  })

  await test('resolveScoopShim & resolveAgyBinary handle custom quoted/unquoted .shim + args + fallback on broken target', async () => {
    const dir = path.join(tmp, 'shim-cases')
    fs.mkdirSync(dir, { recursive: true })
    const targetExe = path.join(dir, 'real-antigravity.exe')
    const shimExe1 = path.join(dir, 'agy1.exe')
    const shimFile1 = path.join(dir, 'agy1.shim')
    const shimExe2 = path.join(dir, 'agy2.exe')
    const shimFile2 = path.join(dir, 'agy2.shim')
    const brokenExe = path.join(dir, 'broken.exe')
    const brokenShim = path.join(dir, 'broken.shim')

    fs.writeFileSync(targetExe, 'fake-exe')
    fs.writeFileSync(shimExe1, 'fake-shim')
    fs.writeFileSync(shimFile1, `path = "${targetExe}"\r\nargs = --flag "two words"\r\n`)

    fs.writeFileSync(shimExe2, 'fake-shim')
    fs.writeFileSync(shimFile2, `\uFEFFpath = ${targetExe}\n`)

    fs.writeFileSync(brokenExe, 'fake-shim')
    fs.writeFileSync(brokenShim, `path = "${path.join(dir, 'missing-target.exe')}"\n`)

    const r1 = resolveAgyBinary(shimExe1, { platform: 'win32', env: {} })
    assert.equal(r1.command, targetExe)
    assert.deepEqual(r1.argsPrefix, ['--flag', 'two words'])
    assert.equal(r1.via, 'scoop-shim')
    assert.equal(r1.source, 'configured')
    assert.equal(r1.displayPath, targetExe)

    const r2 = resolveScoopShim(shimExe2, { platform: 'win32', env: {} })
    assert.ok(r2)
    assert.equal(r2.targetPath, targetExe)
    assert.deepEqual(r2.argsPrefix, [])

    const rBroken = resolveAgyBinary(brokenExe, { platform: 'win32', env: {} })
    assert.equal(rBroken.command, brokenExe)
    assert.equal(rBroken.via, 'direct')
  })

  await test('resolveAgyBinary expands %ENV% and ~ on Windows and resolves Scoop fallbacks when PATH is empty', async () => {
    const fakeHome = path.join(tmp, 'fake-home')
    const scoopShims = path.join(fakeHome, 'scoop', 'shims')
    const scoopApp = path.join(fakeHome, 'scoop', 'apps', 'Antigravity-cli', 'current')
    fs.mkdirSync(scoopShims, { recursive: true })
    fs.mkdirSync(scoopApp, { recursive: true })

    const realExe = path.join(scoopApp, 'antigravity-cli.exe')
    const shimExe = path.join(scoopShims, 'agy.exe')
    const shimFile = path.join(scoopShims, 'agy.shim')
    fs.writeFileSync(realExe, 'exe')
    fs.writeFileSync(shimExe, 'shim')
    fs.writeFileSync(shimFile, `path = "${realExe}"\n`)

    const env = { USERPROFILE: fakeHome, CUSTOM_AGY_DIR: scoopShims, Path: '' }

    const fromEnvVar = resolveAgyBinary('%CUSTOM_AGY_DIR%\\agy.exe', { platform: 'win32', env })
    assert.equal(fromEnvVar.command, realExe)
    assert.equal(fromEnvVar.source, 'configured')
    assert.equal(fromEnvVar.via, 'scoop-shim')

    const fromTilde = resolveAgyBinary('~\\scoop\\shims\\agy.exe', { platform: 'win32', env })
    assert.equal(fromTilde.command, realExe)
    assert.equal(fromTilde.source, 'configured')

    const fromScoopFallback = resolveAgyBinary('', {
      platform: 'win32',
      env,
      skipWhere: true,
    })
    assert.equal(fromScoopFallback.command, realExe)
    assert.equal(fromScoopFallback.source, 'scoop')
    assert.equal(fromScoopFallback.via, 'scoop-shim')
  })

  await test('resolveAgyBinary handles .cmd wrapper and POSIX PATH lookup', async () => {
    const dir = path.join(tmp, 'cmd-and-posix')
    fs.mkdirSync(dir, { recursive: true })

    const jsEntry = path.join(dir, 'cli.js')
    const cmdShim = path.join(dir, 'agy.cmd')
    const plainBat = path.join(dir, 'plain.bat')
    fs.writeFileSync(jsEntry, 'console.log(1)\n')
    fs.writeFileSync(cmdShim, '@echo off\r\nnode "%~dp0\\cli.js" %*\r\n')
    fs.writeFileSync(plainBat, '@echo off\r\necho hi\r\n')

    const rJs = resolveAgyBinary(cmdShim, {
      platform: 'win32',
      env: { ComSpec: 'cmd.exe' },
      nodePath: process.execPath,
    })
    assert.equal(rJs.via, 'node-shim')
    assert.equal(rJs.command, process.execPath)
    assert.deepEqual(rJs.argsPrefix, [jsEntry])

    const rBat = resolveAgyBinary(plainBat, {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    })
    assert.equal(rBat.via, 'cmd')
    assert.equal(rBat.command, 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(rBat.argsPrefix, ['/d', '/s', '/c', plainBat])

    const rPosix = resolveAgyBinary('', {
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/opt/agy/bin' },
      fileExists: (p) => p === '/opt/agy/bin/antigravity-cli',
    })
    assert.equal(rPosix.source, 'path')
    assert.equal(rPosix.command, '/opt/agy/bin/antigravity-cli')
    assert.equal(rPosix.found, true)
  })

  await test('buildAgyEnv merges Path/PATH case-insensitively and guarantees NO_PROXY & no_proxy loopback entries', async () => {
    const e1 = buildAgyEnv(
      { prependPath: ['C:\\First'], PATH: 'C:\\Second;C:\\Third' },
      { Path: 'C:\\Base', HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      'win32',
    )
    const pathKeys = Object.keys(e1).filter((k) => k.toLowerCase() === 'path')
    assert.equal(pathKeys.length, 1)
    assert.equal(e1[pathKeys[0]], 'C:\\First;C:\\Second;C:\\Third')
    assert.equal(e1.HTTP_PROXY, 'http://127.0.0.1:7890')
    assert.equal(e1.NO_PROXY, '127.0.0.1,localhost')
    assert.equal(e1.no_proxy, '127.0.0.1,localhost')

    // Preserves existing entries without duplicating
    const e2 = buildAgyEnv(
      { no_proxy: 'internal.dev, LOCALHOST, 10.0.0.0/8' },
      { Path: 'C:\\Base', NO_PROXY: 'corp.local, 127.0.0.1, internal.dev' },
      'win32',
    )
    assert.equal(e2.NO_PROXY, e2.no_proxy)
    const parts = e2.NO_PROXY.split(',')
    assert.deepEqual(parts, ['corp.local', '127.0.0.1', 'internal.dev', 'LOCALHOST', '10.0.0.0/8'])
    assert.equal(
      Object.keys(e2).filter((k) => k.toLowerCase() === 'no_proxy').sort().join(','),
      'NO_PROXY,no_proxy',
    )
  })

  // --- 2. buildRemoteTools schema parity ---
  await test('buildRemoteTools matches local/client.js dynamicTools schemas 100% and uses dynamic runDescription', async () => {
    const ctx = { runDescription: 'Custom PowerShell runner description for test.' }
    const mcpTools = buildRemoteTools(ctx)
    const codexTools = Client.buildTools(ctx)

    assert.equal(mcpTools.length, 5)
    const expectedNames = ['remote_list', 'remote_read', 'remote_search', 'remote_write', 'remote_run']
    assert.deepEqual(
      mcpTools.map((t) => t.name).sort(),
      [...expectedNames].sort(),
    )

    const codexByName = new Map(codexTools.map((t) => [t.name, t]))
    for (const tool of mcpTools) {
      const ref = codexByName.get(tool.name)
      assert.ok(ref, `missing reference tool ${tool.name}`)
      assert.equal(tool.description, ref.description)
      assert.deepEqual(tool.inputSchema, ref.inputSchema)
      assert.equal('type' in tool, false, 'MCP tool should not include Codex-only type field')
    }
    assert.equal(
      mcpTools.find((t) => t.name === 'remote_run').description,
      ctx.runDescription,
    )
  })

  // --- 3. createMcpBridge HTTP loopback tests ---
  await test('createMcpBridge full Streamable HTTP MCP lifecycle', async () => {
    const calls = []
    const logs = []
    const bridge = createMcpBridge({
      serverName: 'remote_bridge',
      toolPromptContext: { runDescription: 'Initial run desc' },
      onLog: (level, msg) => logs.push({ level, msg }),
      onToolCall: async (name, args, meta) => {
        calls.push({ name, args, meta })
        if (name === 'remote_list') {
          return { text: JSON.stringify(['README.md', 'src/']), isError: false }
        }
        if (name === 'remote_write') {
          return { text: `wrote ${args.content.length} bytes to ${args.path}`, isError: false }
        }
        if (name === 'remote_run') {
          return { text: 'Command denied by user', isError: true }
        }
        if (name === 'remote_read') {
          throw new Error('ENOENT: file not found')
        }
        return 'ok'
      },
    })

    const info = await bridge.start()
    const keepAliveAgent = new http.Agent({ keepAlive: true })

    try {
      assert.ok(info.port > 0)
      assert.equal(info.url, `http://127.0.0.1:${info.port}/mcp`)
      assert.match(info.token, /^[0-9a-f]{64}$/)
      assert.equal(info.serverName, 'remote_bridge')
      assert.deepEqual(info.mcpServerConfig, {
        type: 'http',
        name: 'remote_bridge',
        url: info.url,
        headers: [{ name: 'Authorization', value: 'Bearer ' + info.token }],
      })

      const authHeaders = {
        Authorization: 'Bearer ' + info.token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }

      // 404 on wrong path
      const notFound = await httpRequest(`http://127.0.0.1:${info.port}/wrong`, {
        method: 'POST',
        headers: authHeaders,
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
        agent: keepAliveAgent,
      })
      assert.equal(notFound.status, 404)

      // 401 unauthorized (missing & wrong token)
      const unauth1 = await httpRequest(info.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
        agent: keepAliveAgent,
      })
      assert.equal(unauth1.status, 401)
      assert.equal(unauth1.json.error.code, -32001)

      const unauth2 = await httpRequest(info.url, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
        agent: keepAliveAgent,
      })
      assert.equal(unauth2.status, 401)

      // GET /mcp -> 405
      const getRes = await httpRequest(info.url, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + info.token },
        agent: keepAliveAgent,
      })
      assert.equal(getRes.status, 405)

      // Malformed JSON -> 400 -32700
      const badJson = await httpRequest(info.url, {
        method: 'POST',
        headers: authHeaders,
        body: '{not-valid-json',
        agent: keepAliveAgent,
      })
      assert.equal(badJson.status, 400)
      assert.equal(badJson.json.error.code, -32700)

      // server/discover -> 200 JSON-RPC -32601 (Method not found)
      const discover = await httpRequest(info.url, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'mcp-method': 'server/discover',
          'mcp-protocol-version': '2026-07-28',
        },
        body: { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} },
        agent: keepAliveAgent,
      })
      assert.equal(discover.status, 200)
      assert.deepEqual(discover.json, {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' },
      })

      // initialize -> 200 + Mcp-Session-Id
      const init = await httpRequest(info.url, {
        method: 'POST',
        headers: authHeaders,
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client' } },
        },
        agent: keepAliveAgent,
      })
      assert.equal(init.status, 200)
      const sid = init.headers['mcp-session-id']
      assert.ok(sid && sid.length >= 16, 'expected Mcp-Session-Id header')
      assert.deepEqual(init.json, {
        jsonrpc: '2.0',
        id: 2,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'remote_bridge', version: '0.14.0' },
        },
      })

      // Notifications -> 202 empty body
      for (const notifMethod of [
        'notifications/initialized',
        'notifications/roots/list_changed',
        'notifications/cancelled',
      ]) {
        const notif = await httpRequest(info.url, {
          method: 'POST',
          headers: { ...authHeaders, 'mcp-session-id': sid },
          body: { jsonrpc: '2.0', method: notifMethod, params: {} },
          agent: keepAliveAgent,
        })
        assert.equal(notif.status, 202, `expected 202 for ${notifMethod}`)
        assert.equal(notif.text, '')
      }

      // ping -> 200 {}
      const ping = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: { jsonrpc: '2.0', id: 'ping-1', method: 'ping' },
        agent: keepAliveAgent,
      })
      assert.equal(ping.status, 200)
      assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 'ping-1', result: {} })

      // tools/list initial + after updateToolPromptContext
      const list1 = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
        agent: keepAliveAgent,
      })
      assert.equal(list1.status, 200)
      assert.equal(list1.json.result.tools.length, 5)
      assert.equal(
        list1.json.result.tools.find((t) => t.name === 'remote_run').description,
        'Initial run desc',
      )

      bridge.updateToolPromptContext({ runDescription: 'Updated SSH Bash run desc' })
      const list2 = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
        agent: keepAliveAgent,
      })
      assert.equal(list2.status, 200)
      assert.equal(
        list2.json.result.tools.find((t) => t.name === 'remote_run').description,
        'Updated SSH Bash run desc',
      )

      // tools/call success + _meta forwarding
      const callOk = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'remote_list',
            arguments: { path: '.' },
            _meta: { 'antigravity.google/conversation_id': 'conv-123' },
          },
        },
        agent: keepAliveAgent,
      })
      assert.equal(callOk.status, 200)
      assert.deepEqual(callOk.json, {
        jsonrpc: '2.0',
        id: 5,
        result: {
          content: [{ type: 'text', text: '["README.md","src/"]' }],
          isError: false,
        },
      })
      assert.deepEqual(calls[0], {
        name: 'remote_list',
        args: { path: '.' },
        meta: { 'antigravity.google/conversation_id': 'conv-123' },
      })

      // tools/call returning isError: true
      const callDenied = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'remote_run', arguments: { command: 'rm -rf /' } },
        },
        agent: keepAliveAgent,
      })
      assert.equal(callDenied.status, 200)
      assert.deepEqual(callDenied.json, {
        jsonrpc: '2.0',
        id: 6,
        result: {
          content: [{ type: 'text', text: 'Command denied by user' }],
          isError: true,
        },
      })

      // tools/call throwing exception -> caught cleanly into isError: true
      const callThrow = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'remote_read', arguments: { path: 'missing.txt' } },
        },
        agent: keepAliveAgent,
      })
      assert.equal(callThrow.status, 200)
      assert.deepEqual(callThrow.json, {
        jsonrpc: '2.0',
        id: 7,
        result: {
          content: [{ type: 'text', text: 'ENOENT: file not found' }],
          isError: true,
        },
      })

      // Large payload (~2 MiB)
      const bigContent = 'A'.repeat(2 * 1024 * 1024)
      const callLarge = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'remote_write',
            arguments: { path: 'large.txt', content: bigContent },
          },
        },
        agent: keepAliveAgent,
      })
      assert.equal(callLarge.status, 200)
      assert.equal(callLarge.json.result.isError, false)
      assert.equal(
        callLarge.json.result.content[0].text,
        `wrote ${bigContent.length} bytes to large.txt`,
      )

      // Unknown method -> -32601
      const unknownMethod = await httpRequest(info.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid },
        body: { jsonrpc: '2.0', id: 9, method: 'resources/list', params: {} },
        agent: keepAliveAgent,
      })
      assert.equal(unknownMethod.status, 200)
      assert.equal(unknownMethod.json.error.code, -32601)

      // DELETE /mcp -> 204
      const del = await httpRequest(info.url, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + info.token, 'mcp-session-id': sid },
        agent: keepAliveAgent,
      })
      assert.equal(del.status, 204)
      assert.equal(del.text, '')

      // Ensure logs never leaked the secret token
      assert.equal(
        JSON.stringify(logs).includes(info.token),
        false,
        'secret token must never appear in logs',
      )
    } finally {
      await bridge.close()
      await bridge.close() // idempotent
      keepAliveAgent.destroy()
    }

    // Verify server is actually closed after close()
    await assert.rejects(
      () =>
        httpRequest(info.url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + info.token },
          body: { jsonrpc: '2.0', id: 1, method: 'ping' },
        }),
      (err) => err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET'),
    )
  })

  await test('createMcpBridge enforces maxBodyBytes limit with 413', async () => {
    const bridge = createMcpBridge({ maxBodyBytes: 1024 })
    const info = await bridge.start()
    try {
      const res = await httpRequest(info.url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + info.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'remote_write', arguments: { path: 'x', content: 'X'.repeat(4096) } },
        }),
      })
      assert.equal(res.status, 413)
      assert.equal(res.json.error.code, -32600)
    } finally {
      await bridge.close()
    }
  })

  console.log(`\nALL ${passed} TESTS PASSED`)
}

runTests()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {}
  })
