"""Render the actual bundled Webview in a headless Chromium with VS Code messaging stubbed."""
import os
from html import escape
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from uuid import uuid4

page = Path('local/chat.html').read_text().replace('/* TREE_VIEW */',Path('local/tree-view.js').read_text())
page = page.replace('/* KATEX_STYLE */',Path('local/katex.css').read_text())
page = page.replace('/* KATEX_BUNDLE */',Path('local/katex.js').read_text() + '\n;')
page = page.replace('/* MARKED_BUNDLE */', """
window.outbox = []; window.onerror = (msg,src,line)=>document.body.dataset.error=msg+' at '+line;
window.acquireVsCodeApi = () => ({postMessage:m=>outbox.push(m)});
""" + Path('local/marked.js').read_text() + '\n;')
page = page.replace('</body>', r"""<script nonce="NONCE">
(() => {
  const send = (type,text) => dispatchEvent(new MessageEvent('message',{data:{type,text}}))
  const el = id => document.getElementById(id)
  const check = (ok,label) => { if (!ok) throw Error(label) }
  try {
    check(outbox.some(m=>m.type==='ready'),'boot')
    check(el('usage').hidden,'initially closed')
    el('usageToggle').click()
    send('usage',{last:{totalTokens:250,inputTokens:200,cachedInputTokens:150,outputTokens:50},modelContextWindow:1000,
      total:{inputTokens:2000,cachedInputTokens:1500,outputTokens:500,totalTokens:2500}})
    check(!el('usage').hidden && el('usageWindow').textContent.includes('25%') &&
      el('usageCache').textContent.includes('75%') && el('usageTotal').textContent.includes('2,500'),'usage')
    document.body.click()
    el('prompt').click()
    check(!el('usage').hidden && el('usageToggle').style.getPropertyValue('--fill')==='25%' &&
      el('usageFresh').textContent==='50' && el('usageBar').firstElementChild.style.width==='15%','pinned usage')
    check(el('usage').getBoundingClientRect().bottom <= el('composer').getBoundingClientRect().top,'floating usage')
    send('usage',{last:{totalTokens:136485,inputTokens:135780,cachedInputTokens:129413,outputTokens:705},modelContextWindow:258400})
    const track = el('usageBar').getBoundingClientRect()
    const parts = [...el('usageBar').children].map(part=>part.getBoundingClientRect())
    check(el('usageWindow').textContent.includes('52.8%') && track.width>0,'usage ratio')
    let edge = track.left
    for (const [index,tokens] of [129413,6367,705].entries()) {
      const part = parts[index]
      check(part.height===5 && part.width>0 && Math.abs(part.left-edge)<0.1,'visible contiguous segment '+index)
      check(Math.abs(part.width-track.width*tokens/258400)<0.1,'segment width '+index)
      edge = part.right
    }
    check(Math.abs(edge-track.left-track.width*136485/258400)<0.1,'usage fill')
    send('usage',{total:{inputTokens:0,cachedInputTokens:0}})
    check([...el('usageBar').children].every(part=>part.getBoundingClientRect().width===0),'empty usage')
    check(el('usageCache').textContent.includes('—') && el('usageWindow').textContent.includes('—'),'unknown usage')
    send('usage',null)
    check(!el('usage').hidden && el('usageTotal').textContent.includes('—'),'clear without closing')
    el('usageToggle').click()
    check(el('usage').hidden,'toggle closed')
    send('host','demo · /project')
    send('scanStats',{files:104,reused:100,skipped:2,ms:50})
    check(el('mark').title.includes('104'),'stats')
    el('prompt').textContent='未发草稿'
    send('question',{id:'one',question:'是否影响独立任务？',options:[{label:'只改 MGDP'},{label:'两者都改'}],custom:true})
    check(el('questionPanel').offsetHeight>0,'visible question')
    el('questionPanel').querySelector('.answerOption').click()
    check(outbox.at(-1).type==='answerQuestion' && outbox.at(-1).index===0,'choice')
    send('question',null)
    send('choiceSent','只改 MGDP')
    check(el('questionPanel').hidden && el('prompt').textContent==='未发草稿','preserve draft')
    send('user','演示')
    send('end','**hello**\n\n~~~cpp\nconst scalar_t tauPd = 1;\n~~~\n\n|特性|当前|\n|---|---|\n|速度|有|')
    send('idle','')
    check(document.querySelector('#history strong')?.textContent==='hello','markdown')
    for (const selector of ['.markdown p','.markdown pre','.markdown td','.user','#prompt']) {
      const style = getComputedStyle(document.querySelector(selector))
      check(style.fontSize==='14px' && style.lineHeight==='21px','font '+selector+' '+style.fontSize+' '+style.lineHeight)
    }
    send('user','公式')
    send('end','对应的惩罚形式为：\n\\[\nr_{HFE}=-2\\sum \\max(|\\Delta q_{HFE}|-0.06,0)^2\n\\]\n\\[\n\\boxed{r_{KFE}=0}\n\\]\n行内 \\(x_i\\) 和 $y^2$，代码 \x60$x$\x60\n\n$$z^2$$')
    send('idle','')
    check(document.querySelectorAll('#history .formula-block .katex').length===3,'block math')
    check(document.querySelectorAll('#history .formula-inline .katex').length===2,'inline math')
    check(document.querySelector('#history code').textContent==='$x$','code')
    check(document.querySelector('#history annotation').textContent.includes('r_{HFE}=-2\\sum'),'HFE')
    send('approvalRequest',{name:'checkpoint',id:'one',question:'恢复文件？',action:'确认回退',
      location:'demo',detail:'核对更改',selectable:true,changes:[{path:'demo.py',kind:'M',added:1,removed:2}]})
    check(el('allowOnce').getBoundingClientRect().width>0,'approval')
    check(document.documentElement.scrollWidth<=innerWidth,'overflow')
    el('allowOnce').click()
    check(outbox.some(m=>m.type==='approvalDecision' && m.allow && m.selected[0]===0),'decision')
    const prompt = el('prompt')
    prompt.focus()
    const pasted = 'a = 1\nb = 2\n'
    prompt.onpaste({clipboardData:{getData:()=>pasted},preventDefault(){}})
    const req = outbox.at(-1)
    check(req.type==='pasteSource','paste request')
    send('pasteSource',{id:req.id,source:{path:'src/__init__.py',start:80,end:81}})
    check(prompt.textContent==='__init__.py (80-81)','paste label '+prompt.textContent)
    const chip = prompt.querySelector('.snippet')
    chip.dispatchEvent(new PointerEvent('pointerenter'))
    chip.dispatchEvent(new PointerEvent('pointermove'))
    check(!chip.title,'stationary pointer must not preview')
    chip.dispatchEvent(new PointerEvent('pointermove',{movementX:3,pointerType:'mouse'}))
    check(chip.title.includes(pasted),'intentional hover preview')
    chip.dispatchEvent(new PointerEvent('pointerleave'))
    check(!chip.title,'clear preview on leave')
    el('action').click()
    check(outbox.at(-1).text===pasted,'original paste')
    prompt.querySelector('.snippet').click()
    check(prompt.textContent===pasted,'expand paste')
    const sent = outbox.at(-1)
    send('taggedUser',sent)
    const last = () => [...document.querySelectorAll('#history .user')].at(-1)
    check(last().querySelector('.ref')?.textContent==='__init__.py (80-81)','sent snippet')
    send('idle','')
    const question = '「JEPLO-main/」有多少次扫描\n\n引用项目路径（以 / 结尾的是文件夹，请按需列目录和读取）：["JEPLO-main/"]'
    send('user',question)
    check(last().textContent==='JEPLO-main有多少次扫描' && last().querySelector('.ref svg'),'folder label')
    send('idle','')
    send('replay',[{type:'user',text:question}])
    check(last().textContent==='JEPLO-main有多少次扫描' && last().prompt===question,'history label')
    const items = [{id:'b:1',name:'#1 主分支',branch:'1',count:1,time:1,current:true,editable:true,available:true},
      {id:'p:2',name:'★ 基准',source:'1',count:1,time:2,editable:true,available:true}]
    const history = [{branch:'b:1',turn:'old',title:'',added:3,removed:1,from:'pre:1:0',to:'post:1:0',index:1,files:['src/test.py']}]
    const click = (parent,label) => [...el(parent).querySelectorAll('button')].find(x=>x.textContent===label).click()
    send('versions',{branches:[{id:'1',current:true,label:'主分支',path:[0],time:1}],turns:[]})
    el('branches').click()
    click('branchActions','管理方案')
    check(outbox.at(-1).action==='list','open version management')
    send('treeData',{items,history})
    check(el('versionPanel').getBoundingClientRect().height>200,'version panel')
    check(el('branchActions').textContent==='管理方案比较版本','two tree actions')
    check(el('versionTabs').textContent==='方案比较','two version tabs')
    click('versionBody','历史')
    const historyReq = outbox.at(-1)
    check(historyReq.action==='history' && historyReq.id==='b:1','load local history')
    const historyBody = el('versionBody')
    check(historyBody.textContent.includes('修改 src/test.py'),'fallback')
    send('treeHistory',{id:historyReq.id,token:historyReq.token,rows:[{turn:'old',title:'新增测试',answer:'验证通过'}]})
    check(historyBody.querySelector('details').open && historyBody.textContent.includes('新增测试') &&
      historyBody.textContent.includes('+3 −1'),'history stats')
    const searchHistory = historyBody.querySelector('input')
    searchHistory.value='验证通过'
    searchHistory.oninput()
    check(historyBody.querySelector('.answerClip').textContent.includes('验证通过'),'answer search')
    check(el('versionBody').querySelector('select').value==='b:1','history of selected branch')
    check(el('versionTabs').firstElementChild.getAttribute('aria-pressed')==='true','history under plans')
    click('versionBody','‹ 返回方案')
    click('versionBody','历史')
    click('versionBody','src/test.py')
    click('versionBody','反向比较')
    check(outbox.at(-1).left==='post:1:0' && outbox.at(-1).right==='pre:1:0','reverse')
    click('versionTabs','方案')
    click('versionBody','与当前比较')
    check(outbox.at(-1).left==='b:1' && outbox.at(-1).right==='p:2','branch pin compare')
    send('treeComparison',{...outbox.at(-1),request:'r',omitted:[],rows:[{path:'src/test.py',kind:'M',added:2,removed:2}]})
    click('versionBody','选择代码块')
    check(outbox.at(-1).action==='blocks','request blocks')
    const edit = {start:1,target:1,added:1,removed:1,before:['a'],after:['b']}
    send('treeBlocks',{request:'r',index:0,blocks:[edit,edit]})
    document.querySelector('.versionBlocks input').click()
    check(el('versionBody').scrollWidth<=el('versionBody').clientWidth,'panel overflow')
    click('versionBody','预览合入 (1)')
    check(JSON.stringify(outbox.at(-1).selection)==='[[0,[0]]]' && el('versionPanel').hidden,'selected one hunk')
    send('conversation',{id:'A',events:[{type:'user',text:'First question'},{type:'delta',text:'partial answer'}],busy:true})
    send('tasks',[{id:'A',title:'First question',project:'project',active:true,running:true,state:'运行中',started:Date.now()},
      {id:'B',title:'Second question',project:'other',unread:true,state:'等待审批'}])
    check(!el('fresh').disabled && !el('recent').disabled,'switch during generation')
    check(el('taskRows').querySelector('.unread').textContent.includes('Second question'),'unread')
    el('prompt').textContent='draft one'
    el('taskRows').querySelectorAll('.openTask')[1].click()
    check(outbox.at(-1).id==='B' && outbox.at(-1).sessionId==='A','scoped selection')
    send('conversation',{id:'B',events:[{type:'user',text:'Second question'},{type:'end',text:'reply B'},{type:'idle'}],busy:false})
    check(!el('history').textContent.includes('First question') && !el('prompt').textContent,'isolated UI')
    el('prompt').textContent='draft two'
    send('conversation',{id:'A',events:[{type:'user',text:'First question'},{type:'end',text:'reply A'},{type:'idle'}],busy:false})
    check(el('prompt').textContent==='draft one' && el('history').textContent.includes('reply A'),'restore draft and answer')
    check(el('taskbar').scrollWidth<=el('taskbar').clientWidth+1,'task row overflow')
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
    send('generatedImage',png)
    const picture = document.querySelector('.generated img')
    check(picture.src===png,'live generated image')
    picture.click()
    check(el('preview').open && el('preview').querySelector('img').src===png,'preview')
    el('preview').click()
    check(!el('preview').open,'close preview')
    send('replay',[{type:'generatedImage',text:png},{type:'generatedImage',text:png}])
    check(document.querySelectorAll('.generated img').length===2,'replay images')
    document.body.dataset.width=innerWidth
    document.body.dataset.result='passed'
  } catch(e) { document.body.dataset.result='failed '+e.message }
})()
</script></body>""").replace('NONCE',uuid4().hex)
with TemporaryDirectory() as tmp:
    file = Path(tmp)/'webview.html'
    for width in (320, 340, 617, 632, 720):
        # Chromium enforces a minimum outer window size. Constrain the iframe itself.
        file.write_text(f'<body><iframe width="{width}" height="780" srcdoc="{escape(page,quote=True)}" '
                        'onload="Object.assign(document.body.dataset,this.contentDocument.body.dataset)"></iframe>')
        ret = subprocess.run([os.environ.get('CHROME_BIN','google-chrome'),'--headless','--disable-gpu',
          '--disable-background-networking','--no-proxy-server','--no-first-run','--user-data-dir='+tmp+'/data',
          '--window-size=900,850','--dump-dom',file.as_uri()],
          capture_output=True,text=True,timeout=25)
        if ret.returncode:
            raise SystemExit(ret.stderr[-1200:])
        assert 'data-result="passed"' in ret.stdout, (ret.stdout.split('<body')[1][:180],ret.stderr[-400:])
        assert 'data-error=' not in ret.stdout.split('<body')[1].split('>')[0]
        assert f'data-width="{width}"' in ret.stdout
        print('Chromium Webview passed at width',width)
