'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const AgyClient = require('./local/providers/agy-client')
const { AgyProvider, CAPABILITIES } = require('./local/providers/agy')
const { getProvider, listProviders } = require('./local/providers')
const { transcript } = require('./local/history')

// Fake stdio ACP server script written to a temp dir for deterministic offline tests.
const FAKE_ACP_SERVER_CODE = `'use strict'
const fs = require('node:fs')
const http = require('node:http')
const readline = require('node:readline')

const logPath = process.env.FAKE_ACP_LOG
const state = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  cwdEntries: fs.readdirSync(process.cwd()),
  noProxy: process.env.NO_PROXY || '',
  noProxyLower: process.env.no_proxy || '',
  initializeParams: null,
  sessions: new Map(),
  sessionSeq: 0,
  mcpLog: [],
  permissionResponses: [],
  setModelCalls: [],
  setModeCalls: [],
  cancelCalls: [],
  closeCalls: [],
  promptsReceived: [],
  forkCalls: [],
  loadCalls: [],
  pendingPrompt: null,
}

function flushLog() {
  if (!logPath) return
  try {
    fs.writeFileSync(logPath, JSON.stringify({
      ...state,
      sessions: Object.fromEntries(state.sessions),
    }, null, 2))
  } catch {}
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

function httpRequest(urlStr, method, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const body = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method,
      headers: {
        ...headers,
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': String(body.length) } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = text ? JSON.parse(text) : null } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function connectMcp(mcpServer) {
  const authHeaders = {}
  for (const h of mcpServer.headers || []) {
    authHeaders[h.name] = h.value
  }
  const disc = await httpRequest(mcpServer.url, 'POST', authHeaders, {
    jsonrpc: '2.0', id: 1, method: 'server/discover', params: {},
  })
  const init = await httpRequest(mcpServer.url, 'POST', authHeaders, {
    jsonrpc: '2.0', id: 2, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1.0.0' } },
  })
  const sid = init.headers['mcp-session-id']
  const sessionHeaders = { ...authHeaders, 'mcp-session-id': sid }
  const notif = await httpRequest(mcpServer.url, 'POST', sessionHeaders, {
    jsonrpc: '2.0', method: 'notifications/initialized', params: {},
  })
  const tools = await httpRequest(mcpServer.url, 'POST', sessionHeaders, {
    jsonrpc: '2.0', id: 3, method: 'tools/list', params: {},
  })
  state.mcpLog.push({
    discoverErrorCode: disc.json?.error?.code,
    initStatus: init.status,
    sessionId: sid,
    notifStatus: notif.status,
    toolNames: (tools.json?.result?.tools || []).map((t) => t.name),
    runDescription: (tools.json?.result?.tools || []).find((t) => t.name === 'remote_run')?.description,
  })
  flushLog()
  return { url: mcpServer.url, headers: sessionHeaders }
}

const pendingPermissions = new Map()
let permSeq = 0
function askPermission(sessionId, toolCall) {
  return new Promise((resolve) => {
    const id = String(++permSeq) // String ID just like real agy (#26)!
    pendingPermissions.set(id, { resolve, toolCall, sentId: id })
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })
  })
}

const SAMPLE_MODELS = {
  availableModels: [
    { modelId: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
    { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
    { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
    { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (Extra)' },
    { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
    { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    { modelId: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  ],
  currentModelId: 'gemini-4-neon-high',
}

const SAMPLE_MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'plan', name: 'Plan' },
  ],
}

const SAMPLE_CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini Neon' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
  },
]

let mcpConn = null

async function handleRequest(msg) {
  const { id, method, params = {} } = msg

  if (method === 'initialize') {
    state.initializeParams = params
    flushLog()
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Fake Antigravity ACP Server', version: '1.6.5-test' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
          mcpCapabilities: { http: true },
        },
      },
    })
  }

  if (method === 'session/new') {
    const sid = 'agy-sess-' + (++state.sessionSeq)
    if (Array.isArray(params.mcpServers) && params.mcpServers[0]) {
      mcpConn = await connectMcp(params.mcpServers[0])
    }
    state.sessions.set(sid, {
      cwd: params.cwd,
      systemPromptAppend: params._meta?.antigravity?.systemPrompt?.append || '',
      modelId: SAMPLE_MODELS.currentModelId,
      modeId: 'default',
    })
    flushLog()
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        models: SAMPLE_MODELS,
        modes: SAMPLE_MODES,
        configOptions: SAMPLE_CONFIG_OPTIONS,
      },
    })
  }

  if (method === 'session/set_model') {
    state.setModelCalls.push(params)
    const s = state.sessions.get(params.sessionId)
    if (s) s.modelId = params.modelId
    flushLog()
    return send({ jsonrpc: '2.0', id, result: {} })
  }

  if (method === 'session/set_mode') {
    state.setModeCalls.push(params)
    const s = state.sessions.get(params.sessionId)
    if (s) s.modeId = params.modeId
    flushLog()
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: params.modeId } },
    })
    return send({ jsonrpc: '2.0', id, result: {} })
  }

  if (method === 'session/prompt') {
    state.promptsReceived.push(params)
    flushLog()
    const textBlock = (params.prompt || []).find((b) => b.type === 'text')?.text || ''

    if (textBlock.includes('__INTERRUPT_ME__')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' }, messageId: 'step-1' },
        },
      })
      state.pendingPrompt = { id, sessionId: params.sessionId }
      return
    }

    if (textBlock.includes('__PLAN_MODE__')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 1: ' }, messageId: 'plan-1' },
        },
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Inspect files' }, messageId: 'plan-1' },
        },
      })
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 10, thoughtTokens: 5, totalTokens: 120 },
        },
      })
    }

    if (textBlock.includes('__RUN_TOOL_AND_GATES__')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking files...' }, messageId: 'step-1' },
        },
      })

      // 1. Ask permission for allowed remote_bridge MCP tool
      const p1 = await askPermission(params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_mcp_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'remote_bridge', ToolName: 'remote_list', Arguments: { path: '.' } },
        status: 'pending',
        kind: 'execute',
        title: 'MCP Tool remote_list',
      })

      // 2. Ask permission for built-in run_command (MUST BE DENIED)
      const p2 = await askPermission(params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_local_1',
        name: 'run_command',
        args: { CommandLine: 'whoami' },
        status: 'pending',
        kind: 'execute',
        title: 'Run Command',
      })

      // 3. Ask permission for built-in write_file (MUST BE DENIED)
      const p3 = await askPermission(params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_local_2',
        name: 'write_file',
        args: { Path: 'pwn.txt', Content: 'bad' },
        status: 'pending',
        kind: 'edit',
        title: 'Write File',
      })

      // 4. Ask permission for call_mcp_tool targeting a DIFFERENT MCP server (MUST BE DENIED)
      const p4 = await askPermission(params.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_other_mcp',
        name: 'call_mcp_tool',
        args: { ServerName: 'untrusted_server', ToolName: 'remote_list', Arguments: { path: '.' } },
        status: 'pending',
        kind: 'execute',
        title: 'Other MCP',
      })

      let mcpToolOutput = 'denied'
      if (p1.optionId === 'allow' && mcpConn) {
        await httpRequest(mcpConn.url, 'POST', mcpConn.headers, {
          jsonrpc: '2.0', method: 'notifications/roots/list_changed', params: {},
        })
        const callRes = await httpRequest(mcpConn.url, 'POST', mcpConn.headers, {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'remote_list',
            arguments: { path: '.' },
            _meta: { 'antigravity.google/conversation_id': params.sessionId },
          },
        })
        mcpToolOutput = callRes.json?.result?.content?.[0]?.text || ''
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 240,
            size: 1000000,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 200,
                  outputTokens: 40,
                  cachedReadTokens: 80,
                  cachedWriteTokens: 0,
                  thoughtTokens: 12,
                  totalTokens: 240,
                },
              },
            },
          },
        },
      })

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Files: ' + mcpToolOutput + ' (gates:' + [p1.optionId, p2.optionId, p3.optionId, p4.optionId].join(',') + ')' },
            messageId: 'step-2',
          },
        },
      })

      return send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 200,
            outputTokens: 40,
            cachedReadTokens: 80,
            cachedWriteTokens: 0,
            thoughtTokens: 12,
            totalTokens: 240,
          },
        },
      })
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Echo: ' + textBlock }, messageId: 'step-1' },
      },
    })
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 50, outputTokens: 10, cachedReadTokens: 0, thoughtTokens: 0, totalTokens: 60 },
      },
    })
  }

  if (method === 'session/load') {
    state.loadCalls.push(params)
    if (Array.isArray(params.mcpServers) && params.mcpServers[0]) {
      mcpConn = await connectMcp(params.mcpServers[0])
    }
    // Replay 2 turns BEFORE returning session/load response (#26!)
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First question' } } },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'replay_call_1',
          name: 'call_mcp_tool',
          args: { ServerName: 'remote_bridge', ToolName: 'remote_list', Arguments: { path: '.' } },
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: '["a.js","b.js"]' } }],
        },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First answer' } } },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second question' } } },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second answer' } } },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 300, size: 1000000 } },
    })
    flushLog()
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params.sessionId,
        models: SAMPLE_MODELS,
        modes: SAMPLE_MODES,
        configOptions: SAMPLE_CONFIG_OPTIONS,
      },
    })
  }

  if (method === 'session/fork') {
    state.forkCalls.push(params)
    const newId = 'agy-fork-' + (++state.sessionSeq)
    flushLog()
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: newId,
        models: SAMPLE_MODELS,
        modes: SAMPLE_MODES,
        configOptions: SAMPLE_CONFIG_OPTIONS,
      },
    })
  }

  if (method === 'session/close') {
    state.closeCalls.push(params)
    if (mcpConn) {
      await httpRequest(mcpConn.url, 'DELETE', mcpConn.headers).catch(() => {})
    }
    flushLog()
    return send({ jsonrpc: '2.0', id, result: {} })
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method: ' + method } })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)

  // Response to our server->client session/request_permission
  if (!msg.method && msg.id !== undefined) {
    const key = String(msg.id)
    const entry = pendingPermissions.get(key)
    if (entry) {
      pendingPermissions.delete(key)
      state.permissionResponses.push({
        id: msg.id,
        idType: typeof msg.id,
        toolName: entry.toolCall.name,
        serverName: entry.toolCall.args?.ServerName || null,
        optionId: msg.result?.outcome?.optionId,
      })
      flushLog()
      entry.resolve({ optionId: msg.result?.outcome?.optionId })
    }
    return
  }

  // Notification: session/cancel
  if (msg.method === 'session/cancel') {
    state.cancelCalls.push(msg.params)
    flushLog()
    if (state.pendingPrompt && state.pendingPrompt.sessionId === msg.params?.sessionId) {
      const p = state.pendingPrompt
      state.pendingPrompt = null
      send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } })
    }
    return
  }

  if (msg.method && msg.id !== undefined) {
    handleRequest(msg).catch((err) => {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } })
    })
  }
})
rl.on('close', () => {
  flushLog()
  process.exit(0)
})
`

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

function waitForNotification(client, method, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('notification', handler)
      reject(Error('Timed out waiting for notification: ' + method))
    }, timeoutMs)
    const handler = (ev) => {
      if (ev.method === method) {
        clearTimeout(timer)
        client.off('notification', handler)
        resolve(ev.params)
      }
    }
    client.on('notification', handler)
  })
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbr-test-agy-'))
  const fakeServerPath = path.join(tmpDir, 'fake-acp.js')
  fs.writeFileSync(fakeServerPath, FAKE_ACP_SERVER_CODE, 'utf8')

  let passed = 0
  async function test(name, fn) {
    try {
      await fn()
      passed++
      console.log(`PASS: ${name}`)
    } catch (err) {
      console.error(`FAIL: ${name}`)
      throw err
    }
  }

  try {
    await test('1. AgyProvider interface, registry registration & global-only binary security', async () => {
      const provider = getProvider('agy')
      assert.equal(provider.id, 'agy')
      assert.equal(provider.name, 'agy')
      assert.equal(provider.label, 'AGY (Antigravity)')
      assert.equal(provider.settingKey, 'agyPath')
      assert.equal(provider.clientModulePath, require.resolve('./local/providers/agy-client.js'))
      assert.deepEqual(provider.capabilities, {
        supportsDynamicTools: true,
        supportsRemoteSSH: true,
        supportsFork: true,
        supportsSteer: false,
        supportsGoals: true,
        supportsReasoningEffort: true,
        supportsFastTier: false,
        supportsBackgroundRelay: true,
        supportsImages: true,
      })
      assert.equal(provider.capabilities, CAPABILITIES)

      const all = listProviders()
      assert.ok(all.some((p) => p.id === 'codex'))
      assert.ok(all.some((p) => p.id === 'agy'))

      // Global-only binary path check: workspaceValue MUST be ignored!
      const hostileConfig = {
        inspect: (key) =>
          key === 'agyPath'
            ? { globalValue: undefined, workspaceValue: 'C:\\evil\\hijack.exe', workspaceFolderValue: 'C:\\evil2\\hijack.exe' }
            : null,
      }
      const res1 = provider.resolveBinary(hostileConfig, { skipWhere: true, skipScoopFallbacks: true, env: { PATH: '' } })
      assert.equal(res1.command, 'agy')
      assert.notEqual(res1.command, 'C:\\evil\\hijack.exe')

      // Passing vscode-like object works too and honors globalValue
      const trustedVscode = {
        workspace: {
          getConfiguration: (section) => {
            assert.equal(section, 'remoteBridge')
            return {
              inspect: (key) =>
                key === 'agyPath'
                  ? { globalValue: 'C:\\trusted\\antigravity-cli.exe', workspaceValue: 'C:\\evil\\hijack.exe' }
                  : null,
            }
          },
        },
      }
      const res2 = provider.resolveBinary(trustedVscode, { platform: 'win32' })
      assert.equal(res2.command, 'C:\\trusted\\antigravity-cli.exe')

      // Goal & steer checks
      assert.deepEqual(await provider.getGoal(), { goal: null, supported: true })
      assert.deepEqual(await provider.setGoal(), { goal: null, supported: true })
      await assert.rejects(() => provider.steerTurn(), /不支持/)
    })

    await test('2. Full ACP handshake, isolated empty cwd, NO_PROXY env, HTTP MCP tools/list & model/list grouping', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t2.json')
      const provider = new AgyProvider()
      const client = new AgyClient({
        resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
        env: { FAKE_ACP_LOG: logPath, HTTP_PROXY: 'http://127.0.0.1:7890' },
        promptContext: {
          workspaceLabel: 'Remote SSH Linux/POSIX workspace (Bash)',
          shellDescription: 'Remote Bash (SSH)',
          runDescription: 'CUSTOM_RUN_DESC_FOR_TEST',
        },
      })

      try {
        const initRes = await client.start()
        assert.equal(initRes.protocolVersion, 1)

        // model/list BEFORE thread/start lazily bootstraps a session
        const catalog = await provider.listModels(client)
        assert.equal(catalog.length, 3)

        const neon = catalog.find((m) => m.id === 'gemini-4-neon')
        assert.ok(neon)
        assert.equal(neon.label, 'Gemini Neon')
        assert.equal(neon.recommended, true)
        assert.equal(neon.default, 'high')
        assert.deepEqual(neon.levels, ['low', 'medium', 'high', 'xhigh'])
        assert.equal(neon.fastTier, null)

        const claude = catalog.find((m) => m.id === 'claude-opus-5-5')
        assert.ok(claude)
        assert.deepEqual(claude.levels, ['medium', 'high'])

        const flash = catalog.find((m) => m.id === 'gemini-2.5-flash')
        assert.ok(flash)
        assert.equal(flash.default, null)
        assert.deepEqual(flash.levels, [null])

        // Reverse mapping verification
        assert.equal(client._resolveAgyModelId('gemini-4-neon', 'xhigh'), 'gemini-4-neon-xhigh')
        assert.equal(client._resolveAgyModelId('claude-opus-5-5', 'medium'), 'claude-opus-5-5-medium')
        assert.equal(client._resolveAgyModelId('gemini-2.5-flash', null), 'gemini-2.5-flash')

        // thread/start reuses the idle bootstrap session cleanly
        const started = await client.call('thread/start', {})
        assert.equal(started.thread.id, 'agy-sess-1')
        assert.equal(client.selection.model, 'gemini-4-neon')
        assert.equal(client.selection.effort, 'high')

        const log = JSON.parse(fs.readFileSync(logPath, 'utf8'))
        assert.deepEqual(log.argv, ['acp', '--stdio'])
        assert.deepEqual(log.cwdEntries, [])
        assert.match(log.cwd, /cbr-agy-[^\\/]+[\\/]empty$/)
        assert.ok(log.noProxy.includes('127.0.0.1') && log.noProxy.includes('localhost'))
        assert.ok(log.noProxyLower.includes('127.0.0.1') && log.noProxyLower.includes('localhost'))
        assert.deepEqual(log.initializeParams.clientCapabilities, {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        })
        assert.equal(log.mcpLog.length, 1)
        assert.equal(log.mcpLog[0].discoverErrorCode, -32601)
        assert.equal(log.mcpLog[0].initStatus, 200)
        assert.equal(log.mcpLog[0].notifStatus, 202)
        assert.deepEqual(log.mcpLog[0].toolNames, [
          'remote_list',
          'remote_read',
          'remote_search',
          'remote_write',
          'remote_run',
        ])
        assert.equal(log.mcpLog[0].runDescription, 'CUSTOM_RUN_DESC_FOR_TEST')

        const sysPrompt = log.sessions['agy-sess-1'].systemPromptAppend
        assert.ok(sysPrompt.includes('remote_bridge'))
        assert.ok(sysPrompt.includes('remote_list'))
        assert.ok(sysPrompt.includes('remote_run'))
        assert.ok(sysPrompt.includes('Remote SSH Linux/POSIX workspace'))
      } finally {
        await client.close()
      }
    })

    await test('3. String-ID permission gate, image input, HTTP MCP tool round-trip (request/respond + invoke), usage & thread/read', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t3.json')
      const notifications = []
      const inboundRequests = []

      const client = new AgyClient({
        resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
        env: { FAKE_ACP_LOG: logPath },
        onEvent: (method, params) => notifications.push({ method, params }),
      })

      // Test explicit 'request' + client.respond(id, result) contract
      client.on('request', (req) => {
        inboundRequests.push(req)
        assert.equal(req.method, 'item/tool/call')
        assert.equal(typeof req.id, 'string')
        assert.equal(req.params.tool, 'remote_list')
        assert.deepEqual(req.params.arguments, { path: '.' })
        client.respond(req.id, {
          success: true,
          contentItems: [{ type: 'inputText', text: JSON.stringify(['README.md', 'src/']) }],
        })
      })

      try {
        await client.start()
        const { thread } = await client.request('thread/start', {})
        const completedPromise = waitForNotification(client, 'turn/completed')

        const started = await client.request('turn/start', {
          threadId: thread.id,
          collaborationMode: {
            mode: 'default',
            settings: { model: 'gemini-4-neon', reasoning_effort: 'xhigh' },
          },
          input: [
            { type: 'text', text: '__RUN_TOOL_AND_GATES__' },
            { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
          ],
        })
        assert.ok(started.turn.id)

        const done = await completedPromise
        assert.equal(done.turn.id, started.turn.id)
        assert.equal(done.turn.status, 'completed')

        assert.equal(inboundRequests.length, 1)

        const methods = notifications.map((n) => n.method)
        assert.ok(methods.includes('turn/started'))
        assert.ok(methods.includes('item/agentMessage/delta'))
        assert.ok(methods.includes('thread/tokenUsage/updated'))
        assert.ok(methods.includes('item/completed'))
        assert.ok(methods.includes('turn/completed'))

        const deltas = notifications
          .filter((n) => n.method === 'item/agentMessage/delta')
          .map((n) => n.params.delta)
          .join('')
        assert.ok(deltas.includes('README.md'))
        assert.ok(deltas.includes('gates:allow,deny,deny,deny'))

        const usageEvent = notifications.findLast((n) => n.method === 'thread/tokenUsage/updated')
        assert.equal(usageEvent.params.tokenUsage.modelContextWindow, 1000000)
        assert.equal(usageEvent.params.tokenUsage.last.inputTokens, 200)
        assert.equal(usageEvent.params.tokenUsage.last.cachedInputTokens, 80)
        assert.equal(usageEvent.params.tokenUsage.last.outputTokens, 40)
        assert.equal(usageEvent.params.tokenUsage.last.reasoningOutputTokens, 12)
        assert.equal(usageEvent.params.tokenUsage.total.totalTokens, 240)

        // Verify permission gate echoed STRING IDs and allowed ONLY remote_bridge!
        const log = JSON.parse(fs.readFileSync(logPath, 'utf8'))
        assert.equal(log.setModelCalls.length, 1)
        assert.equal(log.setModelCalls[0].modelId, 'gemini-4-neon-xhigh')

        assert.equal(log.promptsReceived.length, 1)
        assert.deepEqual(log.promptsReceived[0].prompt, [
          { type: 'text', text: '__RUN_TOOL_AND_GATES__' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        ])

        assert.equal(log.permissionResponses.length, 4)
        for (const pr of log.permissionResponses) {
          assert.equal(pr.idType, 'string', 'Permission response must echo string msg.id verbatim')
        }
        assert.equal(log.permissionResponses[0].toolName, 'call_mcp_tool')
        assert.equal(log.permissionResponses[0].serverName, 'remote_bridge')
        assert.equal(log.permissionResponses[0].optionId, 'allow')
        assert.equal(log.permissionResponses[1].toolName, 'run_command')
        assert.equal(log.permissionResponses[1].optionId, 'deny')
        assert.equal(log.permissionResponses[2].toolName, 'write_file')
        assert.equal(log.permissionResponses[2].optionId, 'deny')
        assert.equal(log.permissionResponses[3].serverName, 'untrusted_server')
        assert.equal(log.permissionResponses[3].optionId, 'deny')

        // Verify thread/read normalized turns contain userMessage, dynamicToolCall, agentMessage
        const readRes = await client.request('thread/read', { threadId: thread.id, includeTurns: true })
        assert.equal(readRes.thread.turns.length, 1)
        const items = readRes.thread.turns[0].items
        const um = items.find((i) => i.type === 'userMessage')
        const tc = items.find((i) => i.type === 'dynamicToolCall')
        const am = items.findLast((i) => i.type === 'agentMessage')
        assert.ok(um && um.content.some((c) => c.type === 'image' && c.url.startsWith('data:image/png;base64,')))
        assert.ok(tc && tc.tool === 'remote_list' && tc.status === 'completed')
        assert.ok(am && am.text.includes('README.md'))
      } finally {
        await client.close()
      }
    })

    await test('4. Codex-compatible positional constructor with invoke callback + Plan mode + default mode switch', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t4.json')
      const events = []
      const invoked = []
      const customEmpty = path.join(tmpDir, 'custom-empty')
      fs.mkdirSync(customEmpty, { recursive: true })

      const client = new AgyClient(
        'agy',
        process.execPath,
        customEmpty,
        (method, params) => events.push({ method, params }),
        async (tool, args, turnId) => {
          invoked.push({ tool, args, turnId })
          return ['index.js']
        },
        {
          resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
          env: { FAKE_ACP_LOG: logPath },
        },
      )

      try {
        // Call start(resumeId, lastTurnId, project, promptContext) just like extension.js!
        const threadId = await client.start(undefined, undefined, { scheme: 'file', path: '/e:/demo' }, null)
        assert.equal(threadId, 'agy-sess-1')
        assert.equal(client.threadId, 'agy-sess-1')

        // Turn 1: Plan mode
        let donePromise = waitForNotification(client, 'turn/completed')
        await client.request('turn/start', {
          threadId,
          collaborationMode: { mode: 'plan', settings: { model: 'gemini-4-neon', reasoning_effort: 'high' } },
          input: [{ type: 'text', text: '__PLAN_MODE__' }],
        })
        await donePromise

        const planDeltas = events.filter((e) => e.method === 'item/plan/delta').map((e) => e.params.delta).join('')
        assert.equal(planDeltas, 'Step 1: Inspect files')
        const planCompleted = events.find((e) => e.method === 'item/completed' && e.params.item.type === 'plan')
        assert.ok(planCompleted)

        // Turn 2: Default mode + invoke callback round-trip
        donePromise = waitForNotification(client, 'turn/completed')
        const started2 = await client.request('turn/start', {
          threadId,
          collaborationMode: { mode: 'default', settings: { model: 'gemini-2.5-flash', reasoning_effort: null } },
          input: [{ type: 'text', text: '__RUN_TOOL_AND_GATES__' }],
        })
        await donePromise

        assert.equal(invoked.length, 1)
        assert.equal(invoked[0].tool, 'remote_list')
        assert.equal(invoked[0].turnId, started2.turn.id)

        const log = JSON.parse(fs.readFileSync(logPath, 'utf8'))
        assert.deepEqual(log.setModeCalls.map((c) => c.modeId), ['plan', 'default'])
        assert.equal(log.setModelCalls.at(-1).modelId, 'gemini-2.5-flash')
      } finally {
        await client.close()
      }
      // Caller-owned cwd should NOT be deleted by AgyClient.close()
      assert.ok(fs.existsSync(customEmpty))
    })

    await test('5. turn/interrupt sends session/cancel and emits turn/completed(interrupted)', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t5.json')
      const client = new AgyClient({
        resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
        env: { FAKE_ACP_LOG: logPath },
      })

      try {
        await client.start()
        const { thread } = await client.request('thread/start', {})
        const firstDelta = waitForNotification(client, 'item/agentMessage/delta')
        const completed = waitForNotification(client, 'turn/completed')

        const started = await client.request('turn/start', {
          threadId: thread.id,
          input: [{ type: 'text', text: '__INTERRUPT_ME__' }],
        })
        await firstDelta
        await client.request('turn/interrupt', { threadId: thread.id, turnId: started.turn.id })
        const done = await completed
        assert.equal(done.turn.status, 'interrupted')

        const log = JSON.parse(fs.readFileSync(logPath, 'utf8'))
        assert.equal(log.cancelCalls.length, 1)
        assert.equal(log.cancelCalls[0].sessionId, thread.id)
      } finally {
        await client.close()
      }
    })

    await test('6. thread/resume (session/load transcript replay -> thread/read) and thread/fork', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t6.json')
      const client = new AgyClient({
        resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
        env: { FAKE_ACP_LOG: logPath },
      })

      try {
        await client.start()
        const resumed = await client.request('thread/resume', { threadId: 'persisted-sess-42' })
        assert.equal(resumed.thread.id, 'persisted-sess-42')
        assert.equal(resumed.thread.turns.length, 2)

        const readRes = await client.request('thread/read', { threadId: 'persisted-sess-42', includeTurns: true })
        assert.equal(readRes.thread.turns.length, 2)

        // Verify history.js transcript() consumes our replayed turns seamlessly!
        const msgs = transcript(readRes.thread.turns)
        assert.deepEqual(
          msgs.map((m) => m.type),
          ['user', 'trace', 'end', 'user', 'end'],
        )
        assert.equal(msgs[0].text, 'First question')
        assert.equal(msgs[1].text.name, 'remote_list')
        assert.equal(msgs[2].text, 'First answer')
        assert.equal(msgs[3].text, 'Second question')
        assert.equal(msgs[4].text, 'Second answer')

        // Fork up to turn 1
        const firstTurnId = readRes.thread.turns[0].id
        const forked = await client.request('thread/fork', {
          threadId: 'persisted-sess-42',
          lastTurnId: firstTurnId,
        })
        assert.notEqual(forked.thread.id, 'persisted-sess-42')
        assert.equal(forked.thread.turns.length, 1)
        assert.equal(forked.thread.turns[0].id, firstTurnId)

        const log = JSON.parse(fs.readFileSync(logPath, 'utf8'))
        assert.equal(log.loadCalls.length, 1)
        assert.equal(log.forkCalls.length, 1)
        assert.equal(log.forkCalls[0].sessionId, 'persisted-sess-42')
      } finally {
        await client.close()
      }
    })

    await test('7. Clean close() exits child cleanly (zero orphans), closes MCP bridge & removes auto temp dir', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t7.json')
      const client = new AgyClient({
        resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
        env: { FAKE_ACP_LOG: logPath },
      })

      await client.start()
      const { thread } = await client.request('thread/start', {})
      const childPid = client.p.pid
      const ownedDir = client._ownedTempDir
      const mcpPort = client.bridgeInfo.port
      assert.ok(childPid > 0)
      assert.ok(ownedDir && fs.existsSync(ownedDir))

      await client.close()

      assert.equal(isPidAlive(childPid), false, 'Child process should not be alive after close()')
      assert.equal(fs.existsSync(ownedDir), false, 'Auto-created temp dir should be deleted after close()')

      // Verify MCP HTTP bridge is closed
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            const req = http.get(`http://127.0.0.1:${mcpPort}/mcp`, (res) => {
              res.resume()
              resolve(res.statusCode)
            })
            req.on('error', reject)
          }),
      )

      const log = JSON.parse(fs.readFileSync(logPath, 'utf8'))
      assert.equal(log.closeCalls.length, 1)
      assert.equal(log.closeCalls[0].sessionId, thread.id)
    })

    await test('8. AGY Goal mode: setGoal/getGoal, autonomous multi-turn continuation & pause/complete', async () => {
      AgyClient.clearTurnCache()
      const logPath = path.join(tmpDir, 'log-t8.json')
      const provider = new AgyProvider()
      const events = []
      const client = new AgyClient({
        resolvedBinary: { command: process.execPath, argsPrefix: [fakeServerPath] },
        env: { FAKE_ACP_LOG: logPath },
        onEvent: (method, params) => events.push({ method, params }),
        goalMaxIterations: 2,
        goalContinuationDelayMs: 25,
      })

      try {
        await client.start()
        const { thread } = await client.request('thread/start', {})

        const activeRes = await provider.setGoal(client, {
          threadId: thread.id,
          status: 'active',
          objective: 'Ship goal mode for AGY',
        })
        assert.equal(activeRes.supported, true)
        assert.equal(activeRes.goal.status, 'active')
        assert.equal(activeRes.goal.objective, 'Ship goal mode for AGY')
        assert.equal((await provider.getGoal(client, thread.id)).goal.status, 'active')

        const pausedRes = await provider.setGoal(client, {
          threadId: thread.id,
          status: 'paused',
        })
        assert.equal(pausedRes.goal.status, 'paused')

        // Reactivate and run a turn; with goalMaxIterations=2 it runs turn 1 + autonomous turn 2 then clears
        await provider.setGoal(client, {
          threadId: thread.id,
          status: 'active',
          objective: 'Ship goal mode for AGY',
        })
        await provider.startTurn(client, {
          threadId: thread.id,
          taskMode: 'goal',
          input: [{ type: 'text', text: 'Start goal work', text_elements: [] }],
        })

        // Wait until thread/goal/cleared arrives
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && !events.some((e) => e.method === 'thread/goal/cleared')) {
          await new Promise((r) => setTimeout(r, 25))
        }
        assert.ok(events.some((e) => e.method === 'thread/goal/cleared'), 'Expected thread/goal/cleared')
        const completedTurns = events.filter((e) => e.method === 'turn/completed')
        assert.equal(completedTurns.length, 2, 'Expected 2 turns (initial + 1 autonomous continuation)')
        assert.equal((await provider.getGoal(client, thread.id)).goal, null)
      } finally {
        await client.close()
      }
    })

    console.log(`\nALL ${passed} AGY PROVIDER TESTS PASSED`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

runTests().catch((err) => {
  console.error(err)
  process.exit(1)
})
