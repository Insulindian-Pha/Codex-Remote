'use strict'

// Only vary one plain filename in a fixed directory. Never match shell prefixes.
function commandRule(command) {
  const exact = { key: 'exact:' + command, label: '仅限与上方完全相同的命令' }
  if (typeof command !== 'string' || !command) return exact

  if (/^ls(?: (?:-l|-a|-la))?$/.test(command))
    return { key: 'list', label: '仅限 ls、ls -l、ls -a、ls -la' }

  if (/^(?:Get-ChildItem(?: (?:-Force|-Name))?|dir)$/i.test(command))
    return {
      key: 'ps-list',
      label: '仅限 dir、Get-ChildItem、Get-ChildItem -Force、Get-ChildItem -Name',
    }

  const singlePosix = /^(git status(?: --short)? -- |git diff(?: HEAD)?(?: --stat)? -- |ls(?: (?:-l|-a|-la))? |cat )([a-zA-Z0-9_.\/-]+)$/.exec(command)
  const singleWin = /^(git status(?: --short)? -- |git diff(?: HEAD)?(?: --stat)? -- |(?:Get-Content(?: (?:-Raw|-LiteralPath))?|Get-ChildItem(?: (?:-Force|-Name|-LiteralPath))?|dir|type) )([a-zA-Z0-9_.\/\\-]+)$/i.exec(command)
  const pair = /^(for file in (?:[\w.\/-]+ )+[\w.\/-]+; do if test -f "\$file"; then cat "\$file"; fi; done; )?git status --short -- ([\w.\/-]+); git diff HEAD --stat -- \2$/.exec(command)

  const match = singlePosix || pair || singleWin
  if (!match) return exact
  const [, rawPrefix, file] = match
  const normalizedFile = file.replace(/\\/g, '/')
  if (
    file.startsWith('-') ||
    normalizedFile.startsWith('/') ||
    normalizedFile.split('/').some((p) => !p || p === '..' || p === '.')
  )
    return exact

  const isWinOnly = !singlePosix && !pair && Boolean(singleWin)
  const prefix = isWinOnly ? rawPrefix.toLowerCase() : rawPrefix
  const sep = file.includes('\\') && !file.includes('/') ? '\\' : '/'
  const lastSep = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  const dir = lastSep >= 0 ? file.slice(0, lastSep + 1) : ''
  const normDir = isWinOnly ? dir.replace(/\\/g, '/') : dir
  const displayDir = lastSep >= 0 ? dir.slice(0, -1) + sep : ''

  const template = pair
    ? (prefix || '') + 'git status --short -- ' + dir + '*; git diff HEAD --stat -- ' + dir + '*'
    : prefix + (isWinOnly ? normDir : dir) + '*'
  const displayTemplate = pair
    ? template
    : rawPrefix + displayDir + '*'

  return {
    key: 'template:' + template,
    label: '仅可替换同目录下的文件名，其他内容不变。' + displayTemplate,
  }
}

module.exports = commandRule
