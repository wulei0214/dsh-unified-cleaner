import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-r20-'))
process.env.DSH_HOME=home
const sid='session-12345678-1111-4111-8111-000000000001'
fs.mkdirSync(path.join(home,'sessions','p',sid),{recursive:true})
const {apply}=await import('../lib/index.js')

function ctxWith(services) {
  const tools={}
  const ctx={tools:{register:(t)=>{tools[t.name]=t;return ()=>{}}},effect:(f)=>f(),inject:(_,f)=>f(ctx),get:(n)=>services[n]}
  return {ctx,tools}
}

test('宿主服务全部缺失时列表标记不可用',async()=>{
  const {ctx,tools}=ctxWith({workspaceRegistry:{list:()=>[]},agents:{get:()=>null}})
  apply(ctx,{})
  const r=await tools.unified_session_list.execute({})
  assert.equal(r.rows.length,0)
  assert.equal(r.summary.snapshotsUnavailable,true)
})

test('服务缺失时删除被拒绝',async()=>{
  const {ctx,tools}=ctxWith({workspaceRegistry:{list:()=>[]},agents:{get:()=>null}})
  apply(ctx,{})
  const p=await tools.unified_session_purge.execute({sessionId:sid,dryRun:false})
  assert.equal(p.ok,false)
  assert.equal(p.error,'unknown-existence')
  assert.ok(fs.existsSync(path.join(home,'sessions','p',sid)))
})

test('服务可用时正常列出',async()=>{
  const {ctx,tools}=ctxWith({workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>[{header:{id:sid}}]},agents:{get:()=>null}})
  apply(ctx,{})
  const r=await tools.unified_session_list.execute({})
  assert.equal(r.rows.length,1)
  assert.equal(r.summary.snapshotsUnavailable,false)
})

test('持久化抛错时同样标记不可用',async()=>{
  const {ctx,tools}=ctxWith({workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>{throw new Error('boom')}},agents:{get:()=>null}})
  apply(ctx,{})
  const r=await tools.unified_session_list.execute({})
  assert.equal(r.summary.snapshotsUnavailable,true)
})

test('批量清理在服务不可用时整批拒绝',async()=>{
  const {ctx,tools}=ctxWith({workspaceRegistry:{list:()=>[]},agents:{get:()=>null}})
  apply(ctx,{})
  const p=await tools.unified_session_purge.execute({sessionIds:[sid],dryRun:false})
  assert.equal(p.ok,false)
  assert.equal(p.error,'unknown-existence')
  assert.equal(p.dryRun,true)
  assert.ok(fs.existsSync(path.join(home,'sessions','p',sid)))
})
