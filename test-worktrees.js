'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const {execFileSync} = require('node:child_process')
const Module = require('node:module')
const tmp = fs.mkdtempSync('/tmp/cbr-git-')
const root = tmp+"/repo with ' quotes"
fs.mkdirSync(root)
const uri = path=>({scheme:'file',authority:'',path,toString:()=>path,with:o=>uri(o.path)})
const base=uri(root)
const project=require('./local/workspace')
let action='new',preview,drift=false,tree
const v={env:{},workspace:{isTrusted:true,workspaceFolders:[{uri:base}],textDocuments:[],
  openTextDocument:async spec=>spec},
  window:{showQuickPick:async items=>items.find(item=>action==='compare'?item.target:item.action===action),
    showWarningMessage:async (msg,options,answer)=>{
      if(drift) fs.writeFileSync(root+'/sample.txt','concurrent edit')
      return answer
    },showTextDocument:async spec=>{preview=spec.content},showInformationMessage:async()=>{}}}
const load=Module._load
Module._load=function(name,...args){return name==='vscode'?v:load.call(this,name,...args)}
const remote=require('./local/remote')
remote.gitCommand=async cmd=>execFileSync('/bin/bash',['-c',cmd],{cwd:project(v).path,encoding:'utf8',stdio:'pipe'})
const trees=require('./local/worktrees')
Module._load=load
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'})
const state=new Map()
const original={uri:base,base,chat:{},title:'original'}
const manager={
  tasks:new Map([['a',original]]),
  ctx:{globalState:{get:(k,d)=>state.get(k)??d,update:async(k,v)=>state.set(k,v)}},
  create:(base,options)=>({base,...options,chat:{}}),select:t=>{tree=t;manager.tasks.set('b',t)},
  refresh(){},conflict(){return false},
}
async function main(){
  git('init','-q')
  fs.writeFileSync(root+'/sample.txt','original\n')
  fs.writeFileSync(root+'/other.txt','other\n')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base')
  fs.writeFileSync(root+'/other.txt','staged\n')
  git('add','other.txt')
  const index=git('diff','--cached')
  await trees.action(manager,original)
  const work=tree.uri.path
  assert.equal(trees.list(manager.ctx)[0].uri.path,work)
  assert.equal(fs.readFileSync(work+'/other.txt','utf8'),'other\n')
  fs.writeFileSync(work+'/sample.txt','revised\n')
  fs.writeFileSync(work+'/added.txt','added\n')
  action='compare'
  await trees.action(manager,tree)
  assert.match(preview,/revised/)
  assert.equal(fs.readFileSync(root+'/sample.txt','utf8'),'original\n')
  action='apply'
  drift=true
  await assert.rejects(trees.action(manager,tree),/文件已变化/)
  drift=false
  await assert.rejects(trees.action(manager,tree),/patch|apply/)
  assert.equal(fs.readFileSync(root+'/sample.txt','utf8'),'concurrent edit')
  assert.ok(!fs.existsSync(root+'/added.txt'))
  fs.writeFileSync(root+'/sample.txt','original\n')
  await trees.action(manager,tree)
  assert.equal(fs.readFileSync(root+'/sample.txt','utf8'),'revised\n')
  assert.equal(fs.readFileSync(root+'/added.txt','utf8'),'added\n')
  assert.equal(git('diff','--cached'),index)
  assert.equal(fs.readFileSync(root+'/other.txt','utf8'),'staged\n')
  console.log('Git worktree isolation, comparison, disk drift, conflict, merge and index preservation passed')
}
main().finally(()=>fs.rmSync(tmp,{recursive:true,force:true}))
