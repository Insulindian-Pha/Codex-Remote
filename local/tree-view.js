// Bundled into the chat Webview. Keep snapshot hashes in the extension host.
function versionPanel() {
  const panel = q('#versionPanel')
  const tabs = q('#versionTabs'), body = q('#versionBody'), status = q('#versionStatus')
  let serial = 0, historyToken = 0, refreshHistory
  const loaded = new Set()
  const expanded = new Map()
  let data, page, query, branch, comparison, from, to, historyFilter
  const request = (action,fields={}) => api.postMessage({type:'versionAction',action,...fields})
  const action = (parent,title,run,style='') => {
    const b = make('button',title,parent)
    b.className = style
    b.onclick = run
    return b
  }
  const line = (parent,cls='versionLine') => {
    const row = make('div','',parent)
    row.className = cls
    return row
  }
  const hint = (text,parent=body) => make('div',text,parent).className='versionHint'
  function close() {
    serial++
    refreshHistory=null
    panel.hidden = true
    comparison = null
  }
  panel.onkeydown = e => { if (e.key==='Escape') { e.stopPropagation(); close(); branches.focus() } }
  q('#closeVersions').onclick = close
  function open(tab='方案',search='') {
    if (busy) return
    closeBranches()
    closeHistory()
    page = tab
    panel.hidden = false
    data = comparison = null
    historyFilter = branch = from = to = ''
    query = search
    tabs.replaceChildren()
    body.replaceChildren()
    status.textContent = '正在读取版本记录…'
    request('list')
    q('#closeVersions').focus()
  }
  const current = () => data.items.find(item=>item.current)
  const describe = item => item.name + (item.current ? ' · 当前' : '')
  function select(parent,items,value,label,change) {
    const el = make('select','',parent)
    el.setAttribute('aria-label',label)
    for (const item of items) make('option',describe(item),el).value = item.id
    el.value = value
    el.onchange = () => change(el.value)
    return el
  }
  function filter(placeholder,value,change) {
    const input = make('input','',body)
    input.type = 'search'
    input.placeholder = placeholder
    input.value = value
    input.setAttribute('aria-label',placeholder)
    input.oninput = () => change(input.value)
    return input
  }
  function compare(a,b) {
    page = '比较'
    from = a
    to = b
    render()
    runCompare()
  }
  function runCompare() {
    if (!from || !to || from===to) return
    status.textContent = [from,to].includes('disk')?'正在扫描已保存的磁盘文件…':'正在比较快照…'
    comparison = null
    q('#versionDiff').replaceChildren()
    request('compare',{left:from,right:to,serial:++serial})
  }
  function catalog() {
    const bar = line(body)
    const save = action(bar,'＋ 保存当前磁盘',()=>request('save',{id:'disk'}),'primary')
    save.disabled = !current()?.available
    hint('先保存编辑器中的修改',bar)
    const search = filter('搜索分支、节点、备注或验证结果',query,value=>{query=value;draw()})
    const list = line(body,'versionList')
    function draw() {
      list.replaceChildren()
      const match = query.trim().toLowerCase()
      const items = data.items.filter(x=>[x.name,x.note,x.result].join(' ').toLowerCase().includes(match))
        .sort((a,b)=>Number(!!b.star)-Number(!!a.star) || b.time-a.time)
      if (!items.length) hint('没有匹配的版本',list)
      for (const item of items) {
        const {id} = item
        const node = line(list,'versionItem'+(item.current?' selected':''))
        const title = line(node)
        make('strong',describe(item),title)
        if (item.editable) {
          const star = action(title,item.star?'★':'☆',()=>request('star',{id}),'star')
          star.title = item.star?'取消收藏':'收藏并置顶'
          star.setAttribute('aria-label',star.title)
        }
        const kind = item.source ? (item.live?'磁盘节点':'轮末节点') : '分支'
        const source = data.items.find(x=>x.branch===item.source && item.source)
        hint(kind+' · '+item.count+' 轮 · '+new Date(item.time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})+
          (source?' · 来自 '+source.name:'')+(item.available?'':' · 无结束快照'),node)
        if (item.note) make('div',item.note,node).className='versionNote'
        const ops = line(node)
        if (item.editable) {
          for (const [key,label] of [['rename','命名'],['note','备注'],['result',item.result||'未验证']])
            action(ops,label,()=>request(key,{id}),item.result==='已通过' && key==='result'?'passed':'')
        }
        if (item.branch) {
          action(ops,'历史',()=>{branch=id;historyFilter='';render('历史')})
          if (!item.current) action(ops,'切换',()=>{close();api.postMessage({type:'branch',id:item.branch})})
        } else {
          action(ops,'从此分叉',()=>{close();request('fork',{id})},'primary')
          action(ops,'移除',()=>request('remove',{id}))
        }
        if (item.available) action(ops,'与磁盘比较',()=>compare('disk',id))
        if (!item.current && item.available && current()?.available)
          action(ops,'与当前比较',()=>compare(current().id,id))
        if (item.available && item.base && current()?.available) {
          const pick = action(ops,'仅看分叉后改动',()=>compare(item.base.id,id))
          pick.title='从共同起点计算改动，避免反向引入当前分支独有的修改'
        }
      }
    }
    draw()
    search.focus()
  }
  function history() {
    const nav = line(body)
    action(nav,'‹ 返回方案',()=>render('方案'))
    make('strong','历史',nav)
    const choices = [{id:'*',name:'全部分支'},...data.items.filter(x=>x.branch)]
    if (!choices.some(x=>x.id===branch)) branch = current().id
    select(body,choices,branch,'查看分支历史',value=>{branch=value;render()})
    filter('搜索提问、回答摘录、节点或文件路径',historyFilter,value=>{historyFilter=value;draw()})
    const list = line(body,'versionList')
    const token = ++historyToken
    const pending = choices.slice(1).filter(x=>(branch==='*' || x.id===branch) &&
      !loaded.has(x.id) && data.history.some(r=>r.branch===x.id && r.turn))
    function next() {
      if (pending.length) request('history',{id:pending.shift().id,token})
    }
    refreshHistory = result=>{
      if (token!==result.token) return
      loaded.add(result.id)
      const turns = new Map(result.rows.map(r=>[r.turn,r]))
      for (const row of data.history) {
        if (row.branch!==result.id || !row.to.startsWith('post:')) continue
        const turn = turns.get(row.turn)
        if (!turn) continue
        row.title = turn.title || row.title
        row.answer = turn.answer
        row.state = turn.state
        row.time ||= turn.time
      }
      draw()
      next()
    }
    next()
    function draw() {
      list.replaceChildren()
      const term = historyFilter.trim().toLowerCase()
      const rows = data.history.filter(x=>(branch==='*' || x.branch===branch) &&
        [x.title,x.answer,...(x.pins||[]),...x.files].join(' ').toLowerCase().includes(term)).reverse()
      if (branch==='*') rows.sort((a,b)=>(b.time||0)-(a.time||0))
      if (!rows.length) hint(choices.slice(1).some(x=>(branch==='*'||branch===x.id) && !loaded.has(x.id) &&
        data.history.some(r=>r.branch===x.id && r.turn)) ? '正在读取本地对话…' : '没有匹配的完整快照记录',list)
      for (const row of rows) {
        const card = make('details','',list)
        card.className='versionItem'
        card.open = expanded.get(row.to) ?? (row===rows[0])
        card.ontoggle = ()=>{if (card.isConnected) expanded.set(row.to,card.open)}
        const heading = make('summary','',card)
        const fallback = row.files.length ? '修改 '+row.files[0]+(row.files.length>1?' 等文件':'') : '未记录提问'
        make('strong',row.title || fallback,heading)
        const meta = [branch==='*' && choices.find(x=>x.id===row.branch).name,'第 '+row.index+' 轮',
          row.time && new Date(row.time).toLocaleString(),row.state,row.fork && '分支起点',
          ...(row.pins||[]).map(name=>'★ '+name),row.files.length+' 个文件',
          row.added!=null && (row.added || row.removed) ? '+'+row.added+' −'+row.removed : '',
          row.omitted && row.omitted+' 个文件未纳入快照']
        hint(meta.filter(Boolean).join(' · '),heading)
        if (row.answer) make('div','回答摘录 · '+row.answer,heading).className='answerClip'
        for (const file of row.files) {
          const button = action(card,file,()=>{historyFilter=file;render()},'fileLink')
          button.title = '只看此路径的修改记录'
        }
        const ops = line(card)
        action(ops,'查看改动',()=>compare(row.from,row.to))
        action(ops,'反向比较',()=>compare(row.to,row.from))
        if (row.to.startsWith('post:')) {
          action(ops,'保存节点',()=>{query='';request('save',{id:row.to})})
          if (row.branch===current().id && row.turn)
            action(ops,'定位提问',()=>{
              const node = Array.from(log.children).find(n=>n.turnId===row.turn && n.className==='user' && n.dataset.faded!=='true')
              if (!node) {status.textContent='当前消息未加载，请重新打开对话';return}
              close()
              node.scrollIntoView({block:'center'})
              node.classList.add('traceTarget')
              setTimeout(()=>node.classList.remove('traceTarget'),1800)
            })
        }
      }
    }
    draw()
  }
  function comparePage() {
    const partial = from?.startsWith('extra:') || to?.startsWith('extra:')
    const items = partial ? [] : data.items.filter(x=>x.available)
    if (!partial) {
      items.push({id:'disk',name:'当前磁盘 · 比较时扫描'})
      for (const x of data.items) if (x.base) items.push(x.base)
    }
    for (const row of data.history) {
      if (partial ? ![row.from,row.to].includes(from) : row.from.startsWith('extra:')) continue
      const label = data.items.find(x=>x.id===row.branch).name.split(' ')[0]+' 第 '+row.index+' 轮'
      for (const [id,suffix] of [[row.from,'前'],[row.to,'后']])
        items.push({id,name:label+suffix+(row.title?' · '+row.title:'')})
    }
    if (items.length<2) return hint('需要至少两个可用的快照。')
    if (!items.some(x=>x.id===from)) from = (current().available ? current() : items[0]).id
    if (!items.some(x=>x.id===to)) to = items.find(x=>x.id!==from).id
    for (const side of ['A','B']) {
      const row = line(body)
      make('strong',side,row).className='sideLabel'
      select(row,items,side==='A'?from:to,'版本 '+side,value=>{
        if (side==='A') from=value
        else to=value
        serial++
        comparison = null
        q('#versionDiff').replaceChildren()
        status.textContent = ''
        run.disabled = from===to
      })
    }
    const ops = line(body)
    const run = action(ops,'比较 A → B',runCompare,'primary')
    run.disabled = from===to
    action(ops,'交换方向',()=>compare(to,from))
    if (partial) action(ops,'全部版本',()=>{from=to='';render()})
    hint(partial?'局部操作只比较本次涉及的文件。':
      '按 A → B 计算差异，包括 A 独有内容的删除。跨分支合入建议从共同起点比较。')
    line(body,'versionList').id='versionDiff'
  }
  function showComparison(c) {
    const list = q('#versionDiff')
    list.replaceChildren()
    comparison = c
    c.controls = []
    if (c.omitted.length) hint('快照不完整，已跳过 '+c.omitted.length+' 项：'+c.omitted.slice(0,4).join('、'),list)
    if (!c.rows.length) return hint('快照范围内没有可比较的差异',list)
    const total = key=>c.rows.reduce((n,row)=>n+(row[key]||0),0)
    if (from==='disk' && c.rows.some(row=>row.kind==='D'))
      hint('注意：磁盘独有文件会列为删除。请仅勾选确实要移除的文件。',list)
    const excerpt = action(list,'将差异摘录插入输入框',()=>request('excerpt',{request:c.request}))
    excerpt.title='最多 12 个文件，每个 20 行。只插入草稿，检查后再发送。'
    const bar = line(list,'versionLine summary')
    make('strong',c.rows.length+' 个文件',bar)
    stats(bar,{added:total('added'),removed:total('removed')})
    const all = action(bar,'全选',()=>{
      const toggle = !c.controls.every(x=>x.box.checked)
      for (const x of c.controls) {x.box.checked=toggle;x.box.onchange()}
    })
    const selection = ()=>c.controls.flatMap((x,i)=>x.box.checked ? [[i,[]]] :
      x.box.indeterminate ? [[i,x.parts.flatMap((p,j)=>p.checked?[j]:[])]] : [])
    const apply = action(bar,'预览合入',()=>{
      const selected = selection()
      if (!selected.length) return
      close()
      request('apply',{request:c.request,selection:selected})
    },'primary')
    function update() {
      const count = selection().length
      all.textContent = c.controls.every(x=>x.box.checked)?'清空':'全选'
      apply.textContent = count?'预览合入 ('+count+')':'预览合入'
      apply.disabled = !count
    }
    c.rows.forEach((row,index)=>{
      const card = line(list,'versionItem')
      const main = line(card)
      const box = make('input','',main)
      box.type='checkbox'
      box.setAttribute('aria-label','合入 '+row.path)
      const x = {box,parts:[],card,update}
      c.controls.push(x)
      box.onchange = ()=>{
        box.indeterminate=false
        for (const p of x.parts) p.checked=box.checked
        update()
      }
      const file = action(main,row.path,()=>request('diff',{request:c.request,index}),'fileLink')
      file.disabled = !!row.binary
      file.title='在编辑器中比较 A 与 B'
      const meta = line(card)
      hint(({A:'新增',D:'删除',M:'修改'})[row.kind],meta)
      stats(meta,row)
      if (row.modeChanged) hint('权限变化',meta)
      if (row.kind==='M' && !row.modeChanged && !row.binary && !row.large) {
        const b = action(meta,'选择代码块',()=>{
          if (x.area) { x.area.hidden=!x.area.hidden; return }
          status.textContent='正在读取代码块…'
          request('blocks',{request:c.request,index})
        })
        b.title='展开可单独合入的连续修改'
      }
    })
    update()
  }
  function showBlocks({index,blocks}) {
    const x = comparison.controls[index]
    if (x.area) return
    x.area = line(x.card,'versionBlocks')
    if (!blocks.length) return hint('没有可选的文本改动',x.area)
    for (const block of blocks) {
      const label = make('label','',x.area)
      const p = make('input','',label)
      p.type='checkbox'
      p.checked=x.box.checked
      x.parts.push(p)
      p.onchange=()=>{
        x.box.checked=x.parts.every(el=>el.checked)
        x.box.indeterminate=!x.box.checked && x.parts.some(el=>el.checked)
        x.update()
      }
      make('span','A 行 '+block.start+' → B 行 '+block.target+'   −'+block.removed+'  +'+block.added,label)
      for (const [lines,prefix,total] of [[block.before,'−',block.removed],[block.after,'+',block.added]]) {
        if (lines.length) make('pre',lines.map(s=>prefix+' '+s).join('\n')+(lines.length<total?'\n…':''),label)
          .className=prefix==='+'?'plus':'minus'
      }
    }
    hint('每侧预览最多 8 行，每行 200 字。点击文件名查看完整差异。',x.area)
  }
  function render(tab=page) {
    refreshHistory=null
    page=tab
    comparison=null
    body.replaceChildren()
    status.textContent=''
    tabs.replaceChildren()
    for (const name of ['方案','比较']) {
      const button = action(tabs,name,()=>render(name))
      button.setAttribute('aria-pressed',String(name===(page==='历史'?'方案':page)))
    }
    if (page==='方案') catalog()
    else if (page==='历史') history()
    else comparePage()
    body.scrollTop=0
  }
  function receive(type,text) {
    if (panel.hidden) return
    if (type==='treeHistory') return refreshHistory?.(text)
    status.textContent=''
    if (type==='treeError') status.textContent=text
    if (type==='treeData') {
      if (data && text.items.length>data.items.length) { page='方案';query='' }
      loaded.clear()
      expanded.clear()
      data=text
      render()
    }
    if (type==='treeComparison' && page==='比较' && text.serial===serial &&
        text.left===from && text.right===to) showComparison(text)
    if (type==='treeExcerpt' && comparison?.request===text.request) {
      close()
      insertNode(document.createTextNode('\n'+text.text+'\n'))
    }
    if (type==='treeBlocks' && comparison?.request===text.request) showBlocks(text)
  }
  return {open,close,receive}
}
