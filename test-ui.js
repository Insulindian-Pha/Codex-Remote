const vm = require('node:vm'),
  assert = require('node:assert/strict')
const html = require('node:fs')
  .readFileSync('local/chat.html', 'utf8')
  .replace('/* TREE_VIEW */',()=>require('node:fs').readFileSync('local/tree-view.js','utf8'))
  .replace(
    '/* MARKED_BUNDLE */',
    () => require('node:fs').readFileSync('local/marked.js', 'utf8') + '\n;',
  )
class Element {
  constructor(tag) {
    this.style = {
      setProperty(k, v) {
        this[k] = v
      },
    }
    this.tag = tag
    this.children = []
    this.textContent = ''

  }
  get childNodes() { return this.children }
  get value() { return this.children.filter(n => n.nodeType === 3).map(n => n.textContent).join('') }
  set value(text) { this.children = [textNode(text)] }
  prepend(...children) {
    this.children.unshift(...children)
  }
  append(...children) {
    this.children.push(...children)
  }
  replaceChildren(...children) {
    this.children = children
  }
  querySelector() {
    return null
  }
  addEventListener(k, f) {
    this[k] = f
  }
  setSelectionRange(start, end) {
    this.selectionStart = start
    this.selectionEnd = end
  }
  focus() {}
  setAttribute() {}
}
const textNode = textContent => ({ nodeType: 3, textContent })
class Range {
  cloneRange() { return new Range() }
  selectNodeContents() {}
  collapse() {}
  setStartAfter() {}
  setStart(node, offset) { this.node = node; this.start = offset }
  setEnd(node, offset) { this.end = offset }
  deleteContents() {
    if (this.node) this.node.textContent = this.node.textContent.slice(0,this.start) + this.node.textContent.slice(this.end)
  }
  insertNode(node) {
    const children = q('#prompt').children
    children.push(node)
    node.remove = () => children.splice(children.indexOf(node), 1)
  }
}
const events = {},
  nodes = {},
  messages = []
let receive
const q = (s) => {
  if (s.startsWith('#'))
    assert.ok(html.includes('id="' + s.slice(1).split(' ')[0] + '"'), s)
  return (nodes[s] ??= new Element(s))
}
q('#picker').hidden = true
q('#recentPanel').hidden = true
vm.runInNewContext(html.match(/<script[^>]*>([\s\S]+)<\/script>/)[1], {
  FileReader: class { readAsDataURL(file) { this.result = file.url; this.onload() } },
  document: {
    createTextNode: textNode, createRange: () => new Range(),
    addEventListener: (k, f) => (events[k] = f),
    querySelector: q,
    querySelectorAll: () => [],
    createElement: (t) => new Element(t),
    createElementNS: (_, t) => new Element(t),
  },
  window: {
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    addEventListener: (_, f) =>
      (receive = (type, text) => f({ data: { type, text } })),
  },
  acquireVsCodeApi: () => ({ postMessage: (m) => messages.push(m) }),
  ResizeObserver: class {
    constructor(fn) {
      this.fn = fn
    }
    observe(el) {
      el.resize = this.fn
    }
  },
  clearTimeout,
  setTimeout,
  setInterval,
  clearInterval,
})
assert.equal(messages.pop().type, 'ready')
receive('approvalRequest', {id:'one', name:'remote_run', detail:'pwd', location:'demo', reason:'查看目录'})
assert.equal(q('#approval').hidden, false)
assert.equal(q('#approvalCommand').textContent, 'pwd')
q('#approvalDetails').onclick()
assert.equal(q('#approvalInfo').hidden, false)
assert.match(q('#ruleLabel').title, /仅限本次对话/)
q('#approval').onkeydown({key:'Escape', preventDefault() {}})
assert.equal(q('#approvalInfo').hidden, true)
assert.equal(q('#approval').hidden, false)
q('#approvalDetails').onclick()
q('#menuOnce').onclick()
assert.equal(messages.pop().similar, false)
receive('approvalRequest', {id:'similar', name:'remote_run', detail:'pwd', location:'demo'})
q('#approvalDetails').onclick()
q('#allowSimilar').onclick()
assert.equal(messages.pop().similar, true)
receive('approvalRequest', {id:'reject', name:'remote_run', detail:'pwd', location:'demo'})
q('#approval').onkeydown({key:'Escape', preventDefault() {}})
assert.equal(messages.pop().allow, false)
assert.equal(q('#approval').hidden, true)
receive('approvalRequest', {id:'two', name:'remote_write', detail:'src/a.js', location:'demo'})
assert.equal(q('#approvalDetails').hidden, true)
receive('approvalClosed', 'two')
assert.equal(q('#approval').hidden, true)
receive('approvalRequest', {id:'back', name:'checkpoint', question:'是否回退？', detail:'修改 a.py'})
assert.equal(q('#allowLabel').textContent,'确认回退')
assert.equal(q('#directOption').hidden,false)
q('#rememberDirect').checked = true
q('#approval').onkeydown({key:'Escape',preventDefault(){}})
assert.equal(messages.pop().direct,false)
receive('approvalRequest', {id:'forward', name:'checkpoint', redo:true})
assert.equal(q('#allowLabel').textContent,'恢复到此轮')
assert.equal(q('#rememberDirect').checked,false)
q('#rememberDirect').checked = true
q('#allowOnce').onclick()
assert.equal(messages.pop().direct,true)
receive('directRestore',true)
q('#directRestore').onclick()
assert.equal(messages.pop().enabled,false)
receive('approvalRequest', {id:'three', name:'remote_run', detail:'pwd', location:'demo'})
assert.equal(q('#directOption').hidden,true)
assert.equal(q('#allowLabel').textContent,'允许一次')
q('#allowOnce').onclick()
assert.equal(messages.pop().allow, true)
receive('host', 'host · /home/fd/Documents/test')
assert.equal(q('#title').title, 'host · /home/fd/Documents/test')
q('#prompt').value = 'Read'
receive('file', 'src/main.py')
q('#prompt').oninput()
q('#action').onclick()
assert.match(messages.pop().text, /main.py/)
receive('user', 'Read')
q('#action').onclick()
assert.equal(messages.pop().type, 'stop')
receive('tool', 'remote_read src/main.py')
receive('delta', 'First')
receive('end', '**Example**\n\x60\x60\x60python\nprint(42)\n\x60\x60\x60')
assert.ok(
  q('#history')
    .children.at(-1)
    .children.some((c) => c.tag === 'section'),
)
receive('idle', '')
receive('reset', '')
assert.equal(q('#history').children.length, 0)
receive('user', 'question')
receive('checkpoint', 'turn-1')
const restore = q('#history').children.find(c => c.className === 'user').children.at(-1)
assert.equal(restore.title, 'Restore Checkpoint')
receive('idle', '')
restore.onclick()
assert.equal(messages.pop().id, 'turn-1')
receive('versions',{branches:[],turns:[{id:'turn-1',alternatives:{index:1,total:3,prev:'left',next:'right'}}]})
const variants = q('#history').children.find(c=>c.className==='user').variants
assert.equal(variants.children[1].textContent,'2/3')
for (const [i,id] of [[0,'left'],[2,'right']]) {
  variants.children[i].onclick()
  const message = messages.pop()
  assert.equal(message.type,'branch')
  assert.equal(message.id,id)
}
receive('versions',{branches:[],turns:[{id:'turn-1'}]})
assert.equal(variants.hidden,true)
receive('versions',{branches:[{id:'main',label:'原始',current:true,time:1},{id:'short',label:'检查点',time:2}],turns:[{id:'turn-1'}]})
assert.equal(q('#branchNav').hidden,false)
assert.equal(q('#branchPrev').disabled,true)
assert.equal(q('#branchNext').disabled,false)
assert.equal(variants.hidden,false)
assert.equal(variants.children[0].textContent,'分支')
assert.equal(variants.children[2].textContent,'1/2')
variants.children[3].onclick()
assert.equal(messages.pop().id,'short')
q('#branchNext').onclick()
assert.equal(messages.pop().id,'short')
receive('replay', [{type:'user', text:'old', checkpoint:'turn-0'}])
q('#history').children.at(-1).children.at(-1).onclick()
assert.equal(messages.pop().id, 'turn-0')
const timeline = ['turn-0','turn-1'].flatMap(turn => [
  {type:'user', text:turn, turn, checkpoint:turn, faded:true},
  {type:'end', text:'**bold**', turn, checkpoint:turn, faded:true},
])
receive('replay',timeline)
const faded = q('#history').children.slice()
assert.equal(faded[1].className,'markdown')
faded[1].turnAction.onclick()
assert.equal(messages.pop().id,'turn-0')
receive('timeline',timeline.map(m=>({...m, faded:m.turn==='turn-1'})))
assert.equal(q('#history').children[0],faded[0])
faded[0].turnAction.onclick()
assert.equal(messages.pop().type,'restore')
faded[2].turnAction.onclick()
const redoMessage = messages.pop()
assert.equal(redoMessage.type,'redo')
assert.equal(redoMessage.id,'turn-1')
const editNode = faded[0]
editNode.recoverButton.onclick()
assert.deepEqual({...messages.pop()},{type:'restoreFiles',id:'turn-0'})
editNode.tools.children[0].onclick()
assert.equal(q('#editText').value,'turn-0')
q('#editText').value='different'
q('#sendEdit').onclick()
assert.equal(messages.pop().text,'different')
q('#cancelEdit').onclick()
editNode.tools.children[1].onclick()
assert.equal(messages.pop().type,'retry')
editNode.tools.children.find(b=>b.textContent==='新建分支').onclick()
assert.deepEqual({...messages.pop()},{type:'forkAfter',id:'turn-0'})
receive('versions',{branches:[],turns:[{id:'turn-0'}]})
faded[1].forkButton.onclick()
assert.deepEqual({...messages.pop()},{type:'forkAfter',id:'turn-0'})
assert.equal(faded[3].forkButton,undefined)
const filesChanged = [
  {path:'src/a.py',kind:'M',added:4,removed:4},
  {path:'src/b.py',kind:'A',added:12,removed:0}
]
receive('changes',{id:'turn-0',rows:filesChanged,root:'/home/demo/'})
const fileLine = q('#reviewRows').children[0]
assert.equal(fileLine.children[0].title,'/home/demo/src/a.py')
fileLine.children[1].children[0].onclick()
assert.deepEqual({...messages.pop()},{type:'undoFile',id:'turn-0',path:'src/a.py'})
fileLine.children[1].children[1].onclick()
assert.deepEqual({...messages.pop()},{type:'keepFile',id:'turn-0',path:'src/a.py'})
assert.equal(q('#reviewDock').hidden,false)
q('#reviewRows').children[0].children[0].onclick()
assert.equal(messages.pop().index,0)
q('#reviewAll').onclick()
assert.equal(messages.pop().all,true)
q('#undoChanges').onclick()
assert.equal(messages.pop().type,'undoFiles')
q('#keepChanges').onclick()
assert.equal(q('#reviewDock').hidden,true)
receive('approvalRequest',{id:'choice',name:'checkpoint',selectable:true,changes:filesChanged})
q('#restoreRows').children[1].children[0].checked=false
q('#allowOnce').onclick()
assert.deepEqual(Array.from(messages.pop().selected),[0])
receive('versions',{branches:[{id:'main',label:'root',path:[0,1],time:1},{id:'alt',label:'alt',path:[0,2],parent:'main',fork:1,current:true,time:2}],turns:[]})
q('#branches').onclick()
const [graph,active,root,junction] = q('#branchList').children[0].children[0].children
assert.equal(junction.className,'branchRow junction')
assert.deepEqual(Array.from(graph.children,n=>n.tag),['path','path','circle','circle','circle','circle'])
assert.equal(active.children[0].textContent,'当前')
assert.equal(active.disabled,true)
for (const row of [active,root]) {
  assert.equal(row.onmouseenter,undefined)
  assert.equal(row.onfocus,undefined)
}
root.onclick()
assert.equal(messages.pop().id,'main')
receive('versions',{branches:[[0,1,2],[0,1,3],[0,1,4],[0,1,4,5]].map((path,i)=>({
  path,id:String(i),parent:String(i-1),time:i,label:'方案'+i,current:i===3
})),turns:[]})
const [rails,c2,c1,b1,a1,common] = q('#branchList').children[0].children[0].children
assert.equal(common.children[0].textContent,'第 2 轮后分叉')
assert.equal(c2.children[1].textContent,'方案3')
assert.equal(c1.children[0].textContent,'方案2')
assert.equal(rails.children.filter(n=>n.tag==='path').length,4)
assert.equal(rails.style.width,'60px')
console.log('Review dock, file selection, edit, retry and branch UI passed')
receive('approvalRequest',{id:'collide',name:'checkpoint',changes:[
  {path:'env.py',kind:'M',conflict:true,manual:true,added:1,removed:1},
  {path:'new.py',kind:'D',conflict:true,manual:false,added:0,removed:1},
]})
assert.ok(q('#allowOnce').disabled)
const mergePanel = q('#restoreRows').children[1]
mergePanel.children[1].children[2].onclick()
assert.equal(messages.pop().type,'openMerge')
receive('mergeState',{id:'collide',index:0,state:'open',message:'save'})
mergePanel.children[2].onclick()
assert.equal(messages.pop().type,'sealMerge')
receive('mergeState',{id:'collide',index:0,state:'sealed',message:'saved'})
assert.ok(q('#allowOnce').disabled)
q('#restoreRows').children[3].children[1].children[0].onclick()
assert.equal(q('#allowOnce').disabled,false)
q('#allowOnce').onclick()
assert.deepEqual(Array.from(messages.pop().resolutions),['manual','keep'])
receive('restoreNotice',{id:'undo1',count:1})
q('#undoRestore').onclick()
assert.equal(messages.pop().id,'undo1')
receive('restoreNotice',null)
assert.equal(q('#restoreNotice').hidden,true)
console.log('Conflict decisions and undo receipt UI passed')
receive('reset','')
console.log('UI message and checkpoint checks passed')
q('#recent').onclick()
assert.equal(messages.pop().type, 'recent')
q('#manageHistory').onclick()
assert.equal(messages.pop().type,'manageHistory')
assert.equal(q('#recentPanel').hidden,true)
q('#recent').onclick()
assert.equal(messages.pop().type,'recent')
assert.equal(q('#recentPanel').hidden, false)
receive('historyList', { rows: Array.from({length: 25}, (_, i) => ({
  id: String(i), title: 'Chat ' + i, time: Date.now() - 38 * 60000
})) })
const results = q('#recentResults'), searchInput = q('#recentSearch')
assert.equal(results.children.length, 20)
assert.equal(results.children[0].children[1].textContent, '38 分钟前')
q('#recentMore').onclick()
assert.equal(results.children.length, 25)
assert.equal(q('#recentMore').hidden, true)
searchInput.value = 'CHAT 2'
searchInput.oninput()
assert.equal(results.children.length, 6)
searchInput.onkeydown({key: 'ArrowDown', preventDefault() {}})
searchInput.onkeydown({key: 'Enter'})
assert.equal(messages.pop().id, '20')
assert.equal(q('#recentPanel').hidden, true)
receive('replay', [
  { type: 'user', text: 'First task' },
  { type: 'end', text: 'First answer' },
])
assert.equal(q('#title').textContent, 'First task')
assert.equal(q('#history').children.length, 2)
receive('idle', '')
assert.equal(q('#recent').disabled, false)
console.log('History picker and replay checks passed')
q('#model').onclick()
assert.equal(messages.pop().type, 'model')
assert.equal(q('#picker').hidden, false)
receive('loading', 'Loading')
receive('catalog', {
  items: [
    {
      id: 'astra',
      fastTier: 'priority',
      label: 'GPT-6.3-Astra',
      levels: ['low', 'medium', 'high'],
      default: 'medium',
      recommended: true,
    },
    {
      id: 'sol',
      label: 'GPT-6.1-Sol',
      levels: ['low', 'high'],
      default: 'high',
    },
  ],
  current: { model: 'astra', effort: 'medium' },
})
receive('idle', '')
assert.equal(q('#picker').hidden, false)
assert.equal(q('#level').textContent, '中等')
assert.equal(q('#position').style.width, '50%')
assert.equal(q('#fill').children.length, 12)
assert.equal(q('#modelBolt').hidden, true)
const beforeLightning = messages.length
q('#lightning').onclick()
assert.equal(messages.pop().fast, true)
assert.equal(q('#track').className, 'lit')
assert.equal(q('#modelBolt').hidden, false)
assert.equal(q('#level').textContent, '中等')
assert.equal(q('#position').style.width, '50%')
q('#lightning').onclick()
assert.equal(q('#modelBolt').hidden, true)
assert.equal(messages.pop().fast, false)
assert.equal(messages.length, beforeLightning)
console.log('Fast mode toggles without changing effort')
q('#effort').value = '0'
q('#effort').oninput()
assert.equal(messages.pop().effort, 'low')
assert.equal(q('#model span').textContent, 'GPT-6.3 Astra 轻度')
q('#choose').onclick()
assert.equal(q('#choices').hidden, false)
q('#choices').children.at(-1).onclick()
assert.equal(messages.pop().model, 'sol')
assert.equal(q('#lightning').disabled, true)
assert.equal(q('#level').textContent, '轻度')
q('#restore').onclick()
assert.equal(messages.pop().effort, 'high')
q('#choose').onclick()
events.keydown({ key: 'Escape' })
assert.equal(q('#levels').hidden, false)
events.keydown({ key: 'Escape' })
assert.equal(q('#picker').hidden, true)
console.log('Inline model list, effort slider, reset and Escape passed')
q('#prompt').value = '分析这两个文件'
const uri1 = 'vscode-remote://ssh-remote%2Btest/project/a/x.py'
const uri2 = 'vscode-remote://ssh-remote%2Btest/project/b/x.py'
const dt = {
  'application/vnd.code.uri-list': uri1 + '\r\n' + uri2,
  'text/uri-list': uri1,
}
const event = {
  dataTransfer: { types: Object.keys(dt), getData: (k) => dt[k] || '' },
  preventDefault() {},
  stopPropagation() {},
}
events.dragover(event)
assert.equal(q('#composer').className, 'dropping')
events.drop(event)
assert.equal(messages.pop().text, dt['application/vnd.code.uri-list'])
receive('file', 'a/x.py')
receive('file', 'a/x.py')
receive('file', 'b/x.py')
assert.equal(q('#prompt').value, '分析这两个文件')
assert.equal(q('#context').children.length, 2)
assert.equal(q('#context').children[0].textContent, 'a/x.py ×')
q('#context').children[0].onclick()
assert.equal(q('#context').children.length, 1)
q('#action').onclick()
assert.equal(messages.pop().text.split('\n')[0], '分析这两个文件「b/x.py」')
q('#prompt').children.at(-1).onclick()
assert.equal(q('#context').children.length, 0)
console.log('Multi-drop, draft preservation, deduplication and removal passed')
receive('user', '检查环境')
receive('trace', {
  id: 'one',
  name: 'remote_run',
  target: 'hostname',
  state: 'starting',
  ms: 0,
})
const group = q('#history').children.at(-1),
  row = group.children[1],
  card = row.children[1]
assert.equal(group.open, false)
assert.equal(row.open, false)
receive('trace', { id: 'one', state: 'approval', ms: 1 })
assert.match(card.children.at(-1).textContent, /等待审批/)
receive('trace', { id: 'one', state: 'running', output: 'partial', ms: 500 })
assert.equal(card.children[2].textContent, 'partial')
assert.equal(group.open, false)
assert.equal(row.open, false)
group.open = true
row.open = true
receive('trace', {
  id: 'one',
  state: 'ok',
  output: 'gpu',
  code: 0,
  ms: 1010,
  done: true,
})
assert.match(card.children.at(-1).textContent, /退出码 0 · ✓ 成功/)
receive('trace', {
  id: 'two',
  name: 'remote_run',
  target: 'false',
  state: 'failed',
  code: 1,
  ms: 60,
  done: true,
})
assert.equal(group.open, true)
assert.equal(row.open, true)
assert.equal(group.children[2].open, false)
assert.equal(group.children.length, 3)
assert.equal(group.children[2].className, 'step failed')
receive('idle', '')
receive('replay', [
  { type: 'user', text: '检查环境' },
  {
    type: 'trace',
    text: {
      id: 'one',
      name: 'remote_run',
      target: 'hostname',
      state: 'ok',
      output: 'gpu',
      code: 0,
      ms: 1000,
      done: true,
    },
  },
])
assert.equal(q('#history').children.at(-1).open, false)
console.log(
  'Trace grouping, approval, streaming output, exit code and replay passed',
)
const tableText = [
  '| 依赖 | 仓库要求 | wheel_train | him_origin（当前） |',
  '|---|---|:---:|---:|',
  '| Python | 3.8 | **✅ 3.8.20** | 3.8.20 |',
  '| warp-lang | 1.4.2 | ❌ 未安装 | 1.10.1 |',
  '',
  '### 推荐运行方式',
  '',
  '- **运行 `train.py`**',
  '',
  '> 注意事项',
  '',
  '<img src=x onerror=alert(1)>',
].join('\n')
function tags(node) {
  return node.children ? [node.tag, ...node.children.flatMap(tags)] : []
}
for (const type of ['end', 'replay', 'idle']) {
  if (type === 'idle') receive('delta', tableText)
  receive(
    type,
    type === 'replay'
      ? [{ type: 'end', text: tableText }]
      : type === 'end'
        ? tableText
        : '',
  )
  const tree = tags(q('#history').children.at(-1))
  assert.equal(tree.filter((x) => x === 'th').length, 4)
  assert.equal(tree.filter((x) => x === 'td').length, 8)
  for (const t of ['h3', 'li', 'strong', 'code', 'blockquote'])
    assert.ok(tree.includes(t), t)
  assert.ok(!tree.includes('img'))
}
const generated = {type:'generatedImage', text:'data:image/png;base64,iVBORw0KGgo='}
receive('delta','图示')
receive(generated.type,generated.text)
assert.equal(q('#history').children.at(-1).children[0].children[0].src,generated.text)
receive('replay',[generated,generated,{type:'end',text:'完成'}])
assert.equal(tags(q('#history')).filter(tag=>tag==='img').length,2)
console.log('Live and replayed generated images passed')
const view = q('main')
Object.assign(view, { scrollHeight: 1500, scrollTop: 1100, clientHeight: 400 })
view.scroll()
view.clientHeight = 280
view.resize()
assert.equal(view.scrollTop, 1500)
view.scrollTop = 40
view.scroll()
view.resize()
assert.equal(view.scrollTop, 40)
assert.equal(q('#jump').hidden, false)
q('#jump').onclick()
assert.equal(view.scrollTop, 1500)
console.log('Markdown tables, safe rendering, scroll retention and jump passed')
receive('reset', '')
receive('recents', {
  total: 8,
  rows: [1, 2, 3].map((id) => ({
    id: String(id),
    title: 'Chat ' + id,
    time: Date.now(),
  })),
})
assert.equal(q('#recents').children.length, 4)
q('#recents').children[1].onclick()
assert.equal(messages.pop().id, '2')
q('#recents').children[3].onclick()
assert.equal(messages.pop().type, 'recent')
events.keydown({key: 'Escape'})
assert.equal(q('#recentPanel').hidden, true)
q('#permission').onclick()
assert.equal(q('#permissions').hidden, false)
q('#allow-full').onclick()
assert.equal(messages.pop().mode, 'full')
assert.equal(q('#permission').textContent, '请求批准')
receive('mode', 'full')
assert.equal(q('#permission').textContent, '完全访问权限')
q('#permission').onclick()
events.keydown({ key: 'Escape' })
assert.equal(q('#permissions').hidden, true)
receive('mode', 'auto')
assert.equal(q('#permission').textContent, '帮我批准')
console.log('Recent chat shortcuts and approval menu passed')
;(async () => {
  const panel = q('#addPanel'),
    box = q('#prompt')
  receive('openAddPanel')
  assert.equal(panel.hidden, false)
  const firstRow = panel.children[1]
  receive('openAddPanel')
  assert.equal(panel.children[1], firstRow)
  q('#attach').onclick()
  assert.equal(panel.hidden, true)
  q('#attach').onclick()
  assert.equal(panel.hidden, false)
  panel.children[2].onclick()
  assert.equal(messages.pop().kind, 'folder')
  function typeInput(value) {
    box.value = value
    box.setSelectionRange(value.length, value.length)
    box.oninput()
  }
  typeInput('保留草稿')
  q('#attach').onclick()
  assert.ok(!panel.children.some(row => row.title === '绘图'))
  panel.children.find(row => row.title === '计划模式').onclick()
  assert.equal(q('#taskMode').children[0].tag, 'svg')
  assert.equal(box.value, '保留草稿')
  q('#action').onclick()
  assert.equal(messages.pop().taskMode, 'plan')
  q('#attach').onclick()
  panel.children.find(row => row.title === '目标').onclick()
  assert.equal(q('#taskMode').children[0].tag, 'svg')
  q('#action').onclick()
  assert.equal(messages.pop().taskMode, 'goal')
  receive('taskMode', 'goal')
  q('#action').onclick()
  assert.equal(messages.pop().taskMode, '')
  q('#taskMode').onclick()
  assert.equal(messages.pop().type, 'pauseGoal')
  receive('taskMode', '')
  assert.equal(q('#taskMode').hidden, true)
  typeInput('test@example.com')
  assert.equal(panel.hidden, true)
  typeInput('分析@')
  assert.equal(panel.hidden, false)
  assert.equal(panel.children[2].title, '文件夹')
  const key = (key) => box.onkeydown({ key, preventDefault() {} })
  key('Escape')
  assert.equal(panel.hidden, true)
  typeInput('分析@sr')
  await new Promise((r) => setTimeout(r, 150))
  const search = messages.pop()
  assert.equal(search.query, 'sr')
  receive('suggestions', { id: search.id, items: ['src/'] })
  key('ArrowRight')
  assert.equal(box.value, '分析@src/')
  receive('suggestions', { id: search.id, items: ['ignored.py'] })
  assert.equal(panel.children.length, 1)
  await new Promise((r) => setTimeout(r, 150))
  const next = messages.pop()
  receive('suggestions', { id: next.id, items: ['src/utils/'] })
  key('Enter')
  assert.equal(messages.pop().path, 'src/utils/')
  assert.equal(box.value, '分析')
  for (const folder of ['src/utils/', 'lib/utils/', 'src/utils/'])
    receive('file', folder)
  assert.equal(q('#context').children.length, 2)
  assert.equal(q('#context').children[0].textContent, 'src/utils/ ×')
  q('#action').onclick()
  assert.match(messages.pop().text, /src\/utils\//)
  console.log(
    'Add panel, @ completion, folder navigation, stale results and chips passed',
  )


  {
    receive('reset')
    receive('idle')
    const paste = files => {
      let handled = false
      q('#prompt').onpaste({ clipboardData: { files }, preventDefault() { handled = true } })
      return handled
    }
    assert.equal(paste([]), false)
    const file = { type: 'image/png', size: 3, url: 'data:image/png;base64,YWJj' }
    paste([{ ...file, size: 13 * 1024 ** 2 }])
    assert.match(q('#pictureError').textContent, /12 MB/)
    assert.equal(paste([file]), true)
    assert.equal(q('#pictures').children.length, 1)
    assert.equal(q('#action').disabled, false)
    q('#action').onclick()
    const sent = messages.pop()
    assert.equal(sent.text, '')
    assert.equal(sent.images[0], file.url)
    receive('user', '请分析这张图片')
    assert.equal(q('#pictures').children.length, 0)
    receive('idle')
    console.log('Clipboard image checks passed')
  }
})()
