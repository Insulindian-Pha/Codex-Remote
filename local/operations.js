'use strict'
const path = require('node:path').posix
const {createHash} = require('node:crypto')

function overlaps(a,b) {
  if (!a || !b || a.scheme !== b.scheme || a.authority !== b.authority) return false
  const contains = (x,y) => !/^\.\.(\/|$)/.test(path.relative(x.path,y.path))
  return contains(a,b) || contains(b,a)
}
function conflicts(a,b) {
  return overlaps(a.task.uri,b.task.uri) && (!a.file || !b.file || a.file===b.file)
}

// A pending shell operation is a barrier for later writes, but a wait on
// one file must not block an unrelated file or another project.
class Operations {
  constructor(manager) {
    this.manager=manager
    this.active=new Set()
    this.pending=new Set()
  }
  occupied(uri) {
    return [...this.active].some(row=>overlaps(uri,row.task.uri))
  }
  drain() {
    const earlier=[]
    for (const row of this.pending) {
      const {task,valid,resolve,reject}=row
      if (this.manager.closed || task.removed || !valid()) {
        reject(Error('已取消等待写入'))
      } else if (this.manager.restoring || [...this.active,...earlier].some(other=>conflicts(row,other))) {
        earlier.push(row)
        if (!task.writer) {
          task.writer=row
          task.emit('loading',row.file?'等待写入 · '+row.file:'等待目录中的文件操作结束…')
        }
        continue
      } else {
        this.active.add(row)
        resolve()
      }
      if (task.writer===row) task.writer=null
      this.pending.delete(row)
    }
  }
  async run(task,file,valid,work) {
    const row={task,file,valid}
    await new Promise((resolve,reject)=>{
      Object.assign(row,{resolve,reject})
      this.pending.add(row)
      this.drain()
    })
    try {
      if (task.removed || this.manager.closed || !valid()) throw Error('操作已取消')
      return await work()
    } finally {
      this.active.delete(row)
      this.drain()
      this.manager.refresh()
    }
  }
}
const hash = text=>createHash('sha256').update(text).digest('hex')
function observe(session,file,text) {
  if (!session) return
  session.reads ??= new Map()
  session.reads.set(file,hash(text))
}
function checkRead(session,file,text) {
  const seen=session?.reads?.get(file)
  if (seen && seen!==hash(text)) throw Error('读取后文件已变化，请重新读取再修改：'+file)
}
module.exports={Operations,overlaps,observe,checkRead}
