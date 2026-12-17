import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-planid-'))
process.env.DSH_HOME=home
const sid='session-12345678-1111-4111-8111-000000000001'
fs.mkdirSync(path.join(home,'sessions','p',sid),{recursive:true})
const ws=path.join(home,'ws')
fs.mkdirSync(path.join(ws,'draft'),{recursive:true})
fs.writeFileSync(path.join(ws,'draft','a.tmp'),'x')
const {apply}=await import('../lib/index.js')
const tools={}
const services={workspaceRegistry:{list:()=>[{path:ws}]},sessionPersistence:{list:async()=>[{header:{id:sid}}]},agents:{get:()=>null}}
const ctx={tools:{register:(t)=>{tools[t.name]=t;return ()=>{}}},effect:(f)=>f(),inject:(_,f)=>f(ctx),get:(n)=>services[n]}
apply(ctx,{session:{allowModelPurge:true},hygiene:{mode:'trash'}})
const textOf=(tool,args)=>tool.output.render(args,args.result).map((p)=>p.text).join('\n')

test('会话预演渲染出 planId',async()=>{
  const r=await tools.unified_session_purge.execute({sessionId:sid,dryRun:false})
  assert.match(r.planId,/^ucp_/)
  const text=textOf(tools.unified_session_purge,{sessionId:sid,dryRun:true,result:r})
  assert.match(text,new RegExp(`planId=${r.planId}`),`render 应含 planId，实际：${text}`)
})

test('批量预演渲染出 planId',async()=>{
  const r=await tools.unified_session_purge.execute({sessionIds:[sid],dryRun:false})
  assert.match(r.planId,/^ucp_/)
  const text=textOf(tools.unified_session_purge,{sessionIds:[sid],dryRun:true,result:r})
  assert.match(text,new RegExp(`planId=${r.planId}`))
})

test('缓存预演渲染出 planId',async()=>{
  const r=await tools.unified_cache_clean.execute({dryRun:false})
  assert.match(r.planId,/^ucp_/)
  const text=textOf(tools.unified_cache_clean,{dryRun:true,result:r})
  assert.match(text,new RegExp(`planId=${r.planId}`))
})

test('工作区预演渲染出 planId',async()=>{
  const r=await tools.unified_workspace_hygiene.execute({dryRun:false})
  assert.match(r.planId,/^ucp_/)
  const text=textOf(tools.unified_workspace_hygiene,{dryRun:true,result:r})
  assert.match(text,new RegExp(`planId=${r.planId}`))
})

test('后台任务渲染出 jobId，而不是伪装成「没有可删目录」',async()=>{
  const p=await tools.unified_session_purge.execute({sessionIds:[sid],dryRun:false})
  const started=await tools.unified_session_purge.execute({sessionIds:[sid],dryRun:false,confirm:true,planId:p.planId,async:true})
  assert.match(started.jobId,/^ucj_/)
  const text=textOf(tools.unified_session_purge,{sessionIds:[sid],dryRun:false,result:started})
  assert.match(text,new RegExp(`jobId=${started.jobId}`))
  assert.ok(!/NOTHING/u.test(text),`后台任务不应渲染成 NOTHING，实际：${text}`)
})

test('P0-b：仅缓存清理成功渲染 CLEANED，文案按三类拆分',async()=>{
  const base={ok:true,dryRun:false,sessionId:sid,humanBytes:'0 B',freedBytes:0,deleted:[],failed:[],cascade:[]}
  const t=(v)=>textOf(tools.unified_session_purge,{result:{...base,...v}})
  // 仅缓存、清理了投影缓存/记账 → CLEANED
  const cleaned=t({existed:false,projRows:1,wsRefs:2})
  assert.match(cleaned,/CLEANED/); assert.ok(!/NOTHING/u.test(cleaned)); assert.match(cleaned,/projRows=1/); assert.match(cleaned,/wsRefs=2/)
  // 目标确实不存在 → 保持 NOTHING
  const absent=t({absent:true,existed:false,projRows:0,wsRefs:0})
  assert.match(absent,/NOTHING/)
  // 仅缓存、真无事可做 → 保持 NOTHING
  const noop=t({existed:false,projRows:0,wsRefs:0})
  assert.match(noop,/NOTHING/)
})
