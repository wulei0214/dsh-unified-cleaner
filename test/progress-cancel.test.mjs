import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {purgeSessions} from '../lib/m1-session.js'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-prog-'))
process.env.DSH_HOME=home
const ids=[1,2,3].map(n=>`session-12345678-1111-4111-8111-00000000000${n}`)
const dir=id=>path.join(home,'sessions','p',id)
for(const id of ids){fs.mkdirSync(dir(id),{recursive:true});fs.writeFileSync(path.join(dir(id),'x'),'xx')}
const deps={listSnapshots:async()=>ids.map(id=>({header:{id}})),isActive:()=>false,recordTombstone:()=>{},notifyRemoved:()=>{},detachWorkspace:()=>{},purgeProjCacheRow:()=>({deleted:false}),sweepTempOutputs:()=>({swept:[]})}
const opts={cascadeSubagents:false,maxCascadeDepth:1,purgeProjectionCache:false,purgeWorkspaceAccounting:false,sweepTempOutputs:false,deletion:'permanent',dryRun:true}
test('规划阶段回报进度',async()=>{const seen=[];await purgeSessions(ids,deps,{...opts,onProgress:p=>seen.push(p)});assert.ok(seen.length>=3);assert.equal(seen.at(-1).total,3);assert.ok(seen.some(p=>p.phase==='plan'))})
test('执行阶段回报进度',async()=>{const seen=[];const r=await purgeSessions(ids,deps,{...opts,dryRun:false,onProgress:p=>seen.push(p)});assert.ok(seen.some(p=>p.phase==='execute'));assert.equal(r.ok,true)})
test('取消后不删剩余会话',async()=>{for(const id of ids){fs.mkdirSync(dir(id),{recursive:true});fs.writeFileSync(path.join(dir(id),'x'),'xx')}let n=0;const r=await purgeSessions(ids,deps,{...opts,dryRun:false,shouldCancel:()=>++n>1});assert.equal(r.cancelled,true);assert.ok(r.skipped.every(s=>s.reason==='cancelled'));assert.ok(ids.every(id=>fs.existsSync(dir(id))))})
test('取消发生在删除前',async()=>{for(const id of ids){fs.mkdirSync(dir(id),{recursive:true})}const r=await purgeSessions(ids,deps,{...opts,dryRun:false,shouldCancel:()=>true});assert.equal(r.movedBytes,0);assert.ok(ids.every(id=>fs.existsSync(dir(id))))})
