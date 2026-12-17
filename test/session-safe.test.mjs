import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {purgeSession,purgeSessions} from '../lib/m1-session.js'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-session-b-'))
process.env.DSH_HOME=home
const [a,b,c]=[1,2,3].map(n=>`session-12345678-1111-4111-8111-00000000000${n}`)
const dir=id=>path.join(home,'sessions','proj',id)
for(const id of [a,b]){fs.mkdirSync(dir(id),{recursive:true});fs.writeFileSync(path.join(dir(id),'a'),id===a?'aaa':'bb')}
const calls=[]
const deps={listSnapshots:async()=>[{header:{id:a}},{header:{id:b,origin:'subagent',parentSession:a}}],isActive:()=>false,recordTombstone:ids=>calls.push(...ids),notifyRemoved:id=>calls.push(id),detachWorkspace:id=>calls.push(id),purgeProjCacheRow:id=>calls.push(id),sweepTempOutputs:ids=>calls.push(...ids),trashPaths:paths=>({deleted:[],failed:paths.map(path=>({path,error:'locked'}))})}
const opts={cascadeSubagents:true,maxCascadeDepth:8,dryRun:false,purgeProjectionCache:true,purgeWorkspaceAccounting:true,sweepTempOutputs:true}
test('无目标不触发关联处理',async()=>{calls.length=0;await purgeSession(c,deps,opts);assert.deepEqual(calls,[])})
test('失败不清理临时目录',async()=>{calls.length=0;await purgeSession(a,deps,opts);assert.deepEqual(calls,[])})
test('父子重叠计划只计一次',async()=>{const p=await purgeSessions([a,b],deps,{...opts,dryRun:true});assert.equal(p.plannedBytes,5);assert.equal(p.uniqueDirs,2)})
test('快照异常拒绝',async()=>{const p=await purgeSession(a,{...deps,listSnapshots:async()=>{throw Error('unavailable')}},opts);assert.equal(p.error,'unknown-existence')})
test('活跃状态不可用拒绝',async()=>{const p=await purgeSession(a,{...deps,isActive:()=> 'unknown'},opts);assert.equal(p.ok,false)})
test('成功与失败严格隔离',async()=>{calls.length=0;const r=await purgeSessions([a,b],{...deps,trashPaths:()=>{fs.renameSync(dir(a),path.join(home,'moved'));return {deleted:[dir(a)],failed:[{path:dir(b),error:'locked'}]}}},opts);assert.equal(r.movedBytes,3);assert.deepEqual(calls,[a,a,a,a,a])})
test('计划外目录不删',async()=>{fs.mkdirSync(dir(c),{recursive:true});fs.writeFileSync(path.join(dir(c),'x'),'x');const r=await purgeSession(c,{...deps,trashPaths:()=>({deleted:[],failed:[]})},{...opts,allowedPaths:new Set()});assert.equal(r.nothingToDo,true);assert.ok(fs.existsSync(dir(c)))})
