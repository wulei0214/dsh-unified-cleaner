import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {purgeSessions} from '../lib/m1-session.js'
function fixture(n=2){
 const root=process.env.DSH_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'uc-integrity-'))
 const ids=Array.from({length:n},()=>`session-${randomUUID()}`)
 const calls=[]
  const snapshots=ids.map((id,i)=>({header:{id,parentSession:i===1?ids[0]:null,...(i===1?{origin:'subagent'}:{})}}))
 const dir=id=>path.join(root,'sessions','p',id)
 for(const id of ids){fs.mkdirSync(dir(id),{recursive:true});fs.writeFileSync(path.join(dir(id),'log'),'xx')}
 const deps={listSnapshots:async()=>snapshots,isActive:()=>false,trashPaths:paths=>{for(const p of paths)fs.renameSync(p,path.join(root,path.basename(p)));return {deleted:paths,failed:[]}},notifyRemoved:id=>calls.push(id),recordTombstone:xs=>calls.push(...xs),detachWorkspace:id=>calls.push(id),purgeProjCacheRow:id=>calls.push(id),sweepTempOutputs:xs=>calls.push(...xs)}
 const opts={cascadeSubagents:true,maxCascadeDepth:8,dryRun:false,purgeProjectionCache:true,purgeWorkspaceAccounting:true,sweepTempOutputs:true}
 return {ids,dir,deps,opts,calls}
}
for(const mode of ['absent','outside','added-child'])test(mode+' 无关联副作用',async()=>{
 const {ids,dir,deps,opts,calls}=fixture()
 const target=mode==='absent'?randomUUID():ids[0]
 if(mode==='outside')opts.allowedPaths=new Set()
 if(mode==='added-child')opts.allowedCascadeIds=new Set([ids[0]])
 const r=await purgeSessions([target],deps,opts)
 assert.deepEqual(calls,[]);assert.ok(fs.existsSync(dir(ids[0])));assert.equal(r.skipped.length,1)
})
test('同一会话多个位置时不擅自处理第一处',async()=>{
 const {ids,deps,opts,calls}=fixture();fs.mkdirSync(path.join(process.env.DSH_HOME,'sessions','other',ids[0]),{recursive:true})
 const r=await purgeSessions([ids[0]],deps,opts);assert.equal(r.deletedSessions,0);assert.deepEqual(calls,[])
})
test('父子重叠不重复计数、通知和记账',async()=>{
 const {ids,deps,opts,calls}=fixture();const r=await purgeSessions(ids,deps,opts)
 assert.equal(r.freedBytes,4);assert.equal(r.movedBytes,4);assert.equal(r.humanBytes,'4 B');assert.equal(calls.length,10)
})
test('首批后停止，剩余不动',async()=>{
 const {ids,deps,opts,calls,dir}=fixture(55);const r=await purgeSessions(ids,deps,{...opts,cascadeSubagents:false,shouldCancel:()=>calls.length>0})
 assert.equal(r.cancelled,true);assert.equal(r.deletedSessions,50);assert.ok(fs.existsSync(dir(ids[54])));assert.equal(r.skipped.length,5)
})
