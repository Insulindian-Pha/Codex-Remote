'use strict'
const http = require('node:http')
const crypto = require('node:crypto')
const { buildOrchestrationTools } = require('../orchestrator-tools')

const MAX_BODY_BYTES = 16 * 1024 * 1024 // 16 MiB
const DEFAULT_PROTOCOL_VERSION = '2025-11-25'
const SERVER_VERSION = '0.15.0'

function defaultRunDescription(project) {
  if (project?.scheme === 'file' && process.platform === 'win32') {
    return 'Run a single-line or multiline PowerShell command (up to 48 KiB) from workspace root under the selected approval mode. Limit 120s.'
  }
  return 'Run a single-line or multiline Bash command (up to 48 KiB, heredocs supported) from workspace root under the selected approval mode. Limit 120s.'
}

function buildRemoteTools(toolPromptContext, project) {
  const runDescription =
    toolPromptContext?.runDescription || defaultRunDescription(project)
  const specs = [
    ['list', 'List a workspace directory; use . for project root', ['path']],
    ['read', 'Read a workspace UTF-8 text file (max 512 KiB)', ['path']],
    ['search', 'Search literal text in workspace files', ['query']],
    [
      'write',
      'Write a complete UTF-8 file under the selected approval mode. Read existing files first.',
      ['path', 'content'],
    ],
    ['run', runDescription, ['command']],
  ]
  const tools = specs.map(([name, description, required]) => ({
    name: 'remote_' + name,
    description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries([
        ...required.map((k) => [k, { type: 'string' }]),
        ...(['run', 'write'].includes(name)
          ? [
              [
                'reason',
                {
                  type: 'string',
                  description:
                    'Briefly explain the purpose of this action in the user language for approval.',
                },
              ],
            ]
          : []),
      ]),
      required,
      additionalProperties: false,
    },
  }))
  if (toolPromptContext?.orchestration) {
    for (const tool of buildOrchestrationTools()) {
      tools.push(tool)
    }
  }
  return tools
}

function safeTokenMatch(headerValue, expectedHeader) {
  if (typeof headerValue !== 'string') return false
  const a = Buffer.from(headerValue, 'utf8')
  const b = Buffer.from(expectedHeader, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    ...extraHeaders,
  })
  res.end(body)
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    const finish = (err, buf) => {
      if (done) return
      done = true
      if (err) reject(err)
      else resolve(buf)
    }

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        const err = new Error('Request body too large')
        err.code = 'PAYLOAD_TOO_LARGE'
        finish(err)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks)))
    req.on('error', (err) => finish(err))
  })
}

function normalizeToolCallResult(raw) {
  if (raw === null || raw === undefined) {
    return { content: [{ type: 'text', text: '' }], isError: false }
  }
  if (typeof raw === 'string') {
    return { content: [{ type: 'text', text: raw }], isError: false }
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.content)) {
      return { content: raw.content, isError: Boolean(raw.isError) }
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'text')) {
      return {
        content: [
          {
            type: 'text',
            text: raw.text === null || raw.text === undefined ? '' : String(raw.text),
          },
        ],
        isError: Boolean(raw.isError),
      }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(raw) }],
      isError: Boolean(raw.isError),
    }
  }
  return { content: [{ type: 'text', text: String(raw) }], isError: false }
}

function createMcpBridge({
  serverName = 'remote_bridge',
  toolPromptContext = null,
  onToolCall = null,
  onLog = null,
  maxBodyBytes = MAX_BODY_BYTES,
} = {}) {
  let currentCtx = toolPromptContext
  let server = null
  let activeInfo = null
  let closed = false
  const sockets = new Set()

  const log = (level, message, extra) => {
    if (typeof onLog !== 'function') return
    try {
      onLog(level, message, extra)
    } catch {}
  }

  function updateToolPromptContext(ctx) {
    currentCtx = ctx
  }

  function close() {
    if (closed && !server) return Promise.resolve()
    closed = true
    const srv = server
    server = null
    activeInfo = null
    if (!srv) return Promise.resolve()
    return new Promise((resolve) => {
      try {
        srv.closeIdleConnections?.()
      } catch {}
      try {
        srv.closeAllConnections?.()
      } catch {}
      for (const sock of sockets) {
        try {
          sock.destroy()
        } catch {}
      }
      sockets.clear()
      try {
        srv.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  function start() {
    if (activeInfo) return Promise.resolve(activeInfo)
    closed = false

    const token = crypto.randomBytes(32).toString('hex')
    const expectedAuth = 'Bearer ' + token
    const sessionId = crypto.randomUUID()

    const handleRequest = async (req, res) => {
      let pathname = '/'
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      } catch {
        pathname = req.url || '/'
      }

      if (pathname !== '/mcp') {
        writeJson(res, 404, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32004, message: 'Not found' },
        })
        return
      }

      if (!safeTokenMatch(req.headers.authorization, expectedAuth)) {
        writeJson(res, 401, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized' },
        })
        return
      }

      const method = (req.method || 'GET').toUpperCase()
      if (method === 'DELETE') {
        log('debug', 'MCP session closed via DELETE /mcp')
        res.writeHead(204)
        res.end()
        return
      }

      if (method === 'GET') {
        res.writeHead(405, { Allow: 'POST, DELETE' })
        res.end()
        return
      }

      if (method !== 'POST') {
        res.writeHead(405, { Allow: 'POST, DELETE' })
        res.end()
        return
      }

      let rawBuf
      try {
        rawBuf = await readRequestBody(req, maxBodyBytes)
      } catch (err) {
        if (err && err.code === 'PAYLOAD_TOO_LARGE') {
          writeJson(
            res,
            413,
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Request body too large' },
            },
            { Connection: 'close' },
          )
          return
        }
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Failed to read request body' },
        })
        return
      }

      let msg
      try {
        msg = JSON.parse(rawBuf.toString('utf8'))
      } catch {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })
        return
      }

      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        })
        return
      }

      const hasId =
        Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
      if (!hasId) {
        log('debug', 'MCP notification received', { method: msg.method })
        res.writeHead(202)
        res.end()
        return
      }

      const rpcMethod = msg.method
      if (typeof rpcMethod !== 'string' || !rpcMethod) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32600, message: 'Invalid Request: missing method' },
        })
        return
      }

      const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

      if (rpcMethod === 'server/discover') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found' },
        })
        return
      }

      if (rpcMethod === 'initialize') {
        const protocolVersion =
          typeof params.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION
        log('info', 'MCP initialize', { protocolVersion, serverName })
        writeJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: serverName, version: SERVER_VERSION },
            },
          },
          { 'Mcp-Session-Id': sessionId },
        )
        return
      }

      if (rpcMethod === 'ping') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        })
        return
      }

      if (rpcMethod === 'tools/list') {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: buildRemoteTools(currentCtx),
          },
        })
        return
      }

      if (rpcMethod === 'tools/call') {
        const toolName = params.name
        if (typeof toolName !== 'string' || !toolName) {
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Invalid params: missing tool name' },
          })
          return
        }
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? params.arguments
            : {}
        const meta = params._meta

        if (typeof onToolCall !== 'function') {
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: 'Tool handler is not configured' }],
              isError: true,
            },
          })
          return
        }

        let normalized
        try {
          const rawResult = await onToolCall(toolName, toolArgs, meta)
          normalized = normalizeToolCallResult(rawResult)
        } catch (err) {
          const errMsg = err && err.message ? String(err.message) : String(err)
          log('warn', 'MCP tool call failed', { toolName, message: errMsg })
          normalized = {
            content: [{ type: 'text', text: errMsg }],
            isError: true,
          }
        }

        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: normalized,
        })
        return
      }

      writeJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not found: ' + rpcMethod },
      })
    }

    const srv = http.createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        log('error', 'MCP bridge unhandled error', {
          message: err?.message || String(err),
        })
        if (!res.headersSent) {
          writeJson(res, 500, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: 'Internal error' },
          })
        } else {
          try {
            res.end()
          } catch {}
        }
      })
    })

    srv.on('connection', (sock) => {
      sockets.add(sock)
      sock.on('close', () => sockets.delete(sock))
    })

    server = srv

    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server = null
        reject(err)
      }
      srv.once('error', onError)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', onError)
        const addr = srv.address()
        const port = addr.port
        const url = `http://127.0.0.1:${port}/mcp`
        const mcpServerConfig = {
          type: 'http',
          name: serverName,
          url,
          headers: [{ name: 'Authorization', value: 'Bearer ' + token }],
        }
        activeInfo = {
          url,
          port,
          token,
          sessionId,
          serverName,
          mcpServerConfig,
          close,
        }
        resolve(activeInfo)
      })
    })
  }

  return {
    start,
    updateToolPromptContext,
    close,
  }
}

module.exports = {
  buildRemoteTools,
  createMcpBridge,
  MAX_BODY_BYTES,
}
