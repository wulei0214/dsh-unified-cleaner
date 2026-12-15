import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {probeLayout} from '../lib/compat.js'
import {createActions} from '../lib/actions.js'
import {normalizeConfig} from '../lib/config.js'
const home=process.env.DSH_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'uc-gate2-'))
fs.mkdirSync(path.join(home,'storages'))
const write=doc=>fs.writeFileSync(path.join(home,'storages','workspace.json'),JSON.stringify(doc))
for(const doc of [[],{tables_renamed:{}},{tables:{renamed:{}}},{tables:{workspaces:[]}},{tables:{workspaces:{a:{sessionIds:'bad'}}}},{tables:{},global:{archivedSessionIds:'bad'}}])test(JSON.stringify(doc),()=>{write(doc);assert.equal(probeLayout().readOnly,true)})
test('审批后布局改变时重新拦截',async()=>{
 write({tables:{workspaces:{}}});const a=createActions(normalizeConfig({deletion:'permanent'}),{},()=>[])
 const p=await a.cache({include:[]});write({tables_renamed:{}})
 const r=await a.cache({dryRun:false,confirm:true,planId:p.planId,include:[]});assert.equal(r.error,'layout-unverified')
})
test('执行前重新探测回收站，不依赖预演结果',async()=>{
 write({tables:{workspaces:{}}});let available=true
 const a=createActions(normalizeConfig({}),{},()=>[],{probeTrash:async()=>({mode:available?'recycle':'unavailable'})})
 const p=await a.cache({include:[]});available=false
 const r=await a.cache({dryRun:false,confirm:true,planId:p.planId,include:[]});assert.equal(r.error,'trash-unavailable')
})
