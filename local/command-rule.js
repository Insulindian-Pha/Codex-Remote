'use strict'

// Only vary one plain filename in a fixed directory. Never match shell prefixes.
function commandRule(command) {
  const exact = { key: 'exact:' + command, label: '仅限与上方完全相同的命令' }
  if (/^ls(?: -l|-a|-la)?$/.test(command))
    return { key: 'list', label: '仅限 ls、ls -l、ls -a、ls -la' }

  const single = /^(git status(?: --short)? -- |git diff(?: HEAD)?(?: --stat)? -- |ls(?: -l|-a|-la)? |cat )([a-zA-Z0-9_.\/-]+)$/.exec(command)
  const pair = /^(for file in (?:[\w.\/-]+ )+[\w.\/-]+; do if test -f "\$file"; then cat "\$file"; fi; done; )?git status --short -- ([\w.\/-]+); git diff HEAD --stat -- \2$/.exec(command)
  if (!single && !pair) return exact
  const [, prefix, file] = single || pair
  if (file.startsWith('-') || file.split('/').some(p => !p || p === '..' || p === '.')) return exact
  const dir = file.slice(0, file.lastIndexOf('/') + 1)
  const template = single ? prefix + dir + '*' :
    (prefix || '') + 'git status --short -- ' + dir + '*; git diff HEAD --stat -- ' + dir + '*'
  return { key: 'template:' + template, label: '仅可替换同目录下的文件名，其他内容不变。' + template }
}
module.exports = commandRule
