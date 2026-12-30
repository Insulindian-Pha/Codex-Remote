'use strict'
const path = require('node:path').posix
const { createHash } = require('node:crypto')
const {
  isWindowsDrivePath,
  normalizeComparePath,
  targetPlatform,
} = require('./targets/detect')

function overlaps(a, b) {
  if (!a || !b || a.scheme !== b.scheme || a.authority !== b.authority) return false
  const isWin =
    isWindowsDrivePath(a.path) ||
    isWindowsDrivePath(b.path) ||
    targetPlatform(a) === 'windows' ||
    targetPlatform(b) === 'windows'
  const osType = isWin ? 'windows' : 'posix'
  const pa = normalizeComparePath(a, osType)
  const pb = normalizeComparePath(b, osType)
  const contains = (x, y) => x === y || !/^\.\.(\/|$)/.test(path.relative(x, y))
  return contains(pa, pb) || contains(pb, pa)
}

function sameFile(aFile, bFile, uri) {
  const normA = String(aFile).replace(/\\/g, '/')
  const normB = String(bFile).replace(/\\/g, '/')
  const isWin = isWindowsDrivePath(uri?.path) || targetPlatform(uri) === 'windows'
  return isWin ? normA.toLowerCase() === normB.toLowerCase() : normA === normB
}

function conflicts(a, b) {
  return (
    overlaps(a.task.uri, b.task.uri) &&
    (!a.file || !b.file || sameFile(a.file, b.file, a.task.uri))
  )
}

// A pending shell operation is a barrier for later writes, but a wait on
// one file must not block an unrelated file or another project.
class Operations {
  constructor(manager) {
    this.manager = manager
    this.active = new Set()
    this.pending = new Set()
  }
  occupied(uri) {
    return [...this.active].some((row) => overlaps(uri, row.task.uri))
  }
  drain() {
    const earlier = []
    for (const row of this.pending) {
      const { task, valid, resolve, reject } = row
      if (this.manager.closed || task.removed || !valid()) {
        reject(Error('已取消等待写入'))
      } else if (
        this.manager.restoring ||
        [...this.active, ...earlier].some((other) => conflicts(row, other))
      ) {
        earlier.push(row)
        if (!task.writer) {
          task.writer = row
          task.emit(
            'loading',
            row.file ? '等待写入 · ' + row.file : '等待目录中的文件操作结束…',
          )
        }
        continue
      } else {
        this.active.add(row)
        resolve()
      }
      if (task.writer === row) task.writer = null
      this.pending.delete(row)
    }
  }
  async run(task, file, valid, work) {
    const row = { task, file, valid }
    await new Promise((resolve, reject) => {
      Object.assign(row, { resolve, reject })
      this.pending.add(row)
      this.drain()
    })
    try {
      if (task.removed || this.manager.closed || !valid())
        throw Error('操作已取消')
      return await work()
    } finally {
      this.active.delete(row)
      this.drain()
      this.manager.refresh()
    }
  }
}

const hash = (text) => createHash('sha256').update(text).digest('hex')
const fileKey = (file) => String(file).replace(/\\/g, '/')

function observe(session, file, text) {
  if (!session) return
  session.reads ??= new Map()
  session.reads.set(fileKey(file), hash(text))
}

function checkRead(session, file, text) {
  const seen = session?.reads?.get(fileKey(file))
  if (seen && seen !== hash(text))
    throw Error('读取后文件已变化，请重新读取再修改：' + file)
}

module.exports = { Operations, overlaps, observe, checkRead }
