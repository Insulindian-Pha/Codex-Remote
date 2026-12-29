'use strict'
const projectUri = require('./workspace')
const path = require('node:path').posix
const { relativeInside } = require('./targets/detect')

function parse(v, text) {
  if (typeof text !== 'string' || text.length > 256000)
    throw Error('文件列表无效')
  return text
    .split(/\r?\n/)
    .filter((s) => s && !s.startsWith('#'))
    .map((s) => v.Uri.parse(s, true))
}
function project(v) {
  const uri = projectUri(v)
  if (!uri) throw Error('请打开一个受信任的本机、WSL 或 Remote SSH 项目文件夹')
  return uri
}
async function inspect(v, root, file) {
  if (
    path.isAbsolute(file) ||
    /[\\\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file) ||
    file.split('/').includes('..')
  )
    throw Error('只支持项目内相对路径')
  let target = root,
    type = v.FileType.Directory
  for (const part of file.split('/').filter((x) => x && x !== '.')) {
    target = v.Uri.joinPath(target, part)
    type = (await v.workspace.fs.stat(target)).type
    if (type !== v.FileType.File && type !== v.FileType.Directory)
      throw Error('不支持符号链接或特殊文件：' + file)
  }
  return { target, type }
}
async function choices(v, query) {
  const root = project(v)
  if (
    typeof query !== 'string' ||
    query.length > 1024 ||
    query.startsWith('/') ||
    query.split('/').includes('..')
  )
    throw Error('请输入项目内的相对路径')
  const cut = query.lastIndexOf('/') + 1
  const dir = query.slice(0, cut)
  const term = query.slice(cut).toLowerCase()
  const { target, type } = await inspect(v, root, dir)
  if (type !== v.FileType.Directory) throw Error('请选择文件夹')
  const entries = await v.workspace.fs.readDirectory(target)
  if (projectUri.normalizeUriKey(project(v)) !== projectUri.normalizeUriKey(root))
    throw Error('工作区已改变')
  return entries
    .filter(
      ([name, t]) =>
        (t === v.FileType.Directory || t === v.FileType.File) &&
        name.toLowerCase().includes(term),
    )
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, 60)
    .map(([name, t]) => dir + name + (t === v.FileType.Directory ? '/' : ''))
}
async function references(v, uris) {
  const root = project(v)
  const files = new Set()
  for (const u of uris) {
    if (u.scheme !== root.scheme || u.authority !== root.authority)
      throw Error('只能引用当前项目文件')
    const rawPath = String(u.path || '')
    if (
      (!rawPath.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(rawPath)) ||
      rawPath.replace(/\\/g, '/').split('/').includes('..')
    )
      throw Error('请拖入当前项目内的文件或文件夹')
    const file = relativeInside(root, u, { env: v.env })
    if (
      file === null ||
      file === '..' ||
      file.startsWith('../') ||
      /[\\\x00-\x1f]/.test(file)
    )
      throw Error('请拖入当前项目内的文件或文件夹')
    const { type } = await inspect(v, root, file)
    files.add(type === v.FileType.Directory ? (file || '.') + '/' : file)
  }
  if (!files.size) throw Error('没有可引用的文件')
  if (
    !v.workspace.isTrusted ||
    projectUri.normalizeUriKey(projectUri(v)) !== projectUri.normalizeUriKey(root)
  )
    throw Error('工作区已改变')
  return [...files]
}
function install(v, ctx, chat) {
  const controller = {
    dragMimeTypes: [],
    dropMimeTypes: ['text/uri-list'],
    async handleDrop(_, data, token) {
      try {
        const text = await data.get('text/uri-list')?.asString()
        if (!token.isCancellationRequested) await chat.addFiles(parse(v, text))
      } catch (e) {
        v.window.showWarningMessage(e.message)
      }
    },
  }
  const item = new v.TreeItem('拖入文件或文件夹，添加到对话')
  item.iconPath = new v.ThemeIcon('attach')
  item.tooltip = '点击打开聊天输入框的添加菜单，或直接拖入文件和文件夹。'
  item.command = { command: 'remoteBridge.attachFiles', title: '引用文件' }
  ctx.subscriptions.push(
    v.commands.registerCommand('remoteBridge.attachFiles', () =>
      chat.openAddPanel().catch((e) => v.window.showWarningMessage(e.message)),
    ),
    v.window.createTreeView('remoteBridge.drop', {
      treeDataProvider: {
        getTreeItem: (x) => x,
        getChildren: (x) => (x ? [] : [item]),
      },
      dragAndDropController: controller,
    }),
  )
}
module.exports = { install, parse, references, choices }
