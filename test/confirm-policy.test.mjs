import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-confirm-'))
process.env.DSH_HOME=home
const sid='session-12345678-1111-4111-8111-000000000001'
fs.mkdirSync(path.join(home,'sessions','p',sid),{recursive:true})
const {apply,normalizeConfig}=await import('../lib/index.js')

function make(servicesConfig, pluginConfig) {
  const tools={}
  const ctx={tools:{register:(t)=>{tools[t.name]=t;return ()=>{}}},effect:(f)=>f(),inject:(_,f)=>f(ctx),get:(n)=>servicesConfig[n]}
  apply(ctx,pluginConfig??{},{allowPermanent:true})
  return tools
}
const services={workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>[{header:{id:sid}}]},agents:{get:()=>null}}

test('默认配置要求 confirm',async()=>{
  const tools=make(services,{deletion:'permanent'})
  const r=await tools.unified_session_purge.execute({sessionId:sid,dryRun:false})
  assert.equal(r.dryRun,true,`缺 confirm 必须预演，实际 ${JSON.stringify(r).slice(0,120)}`)
  assert.ok(fs.existsSync(path.join(home,'sessions','p',sid)))
})

test('把 requireExplicitConfirm 设为 false 仍然要求 confirm',async()=>{
  // 文档已对齐：该配置项当前不生效，主路径恒要求 confirm（比关闭更严格）
  const tools=make(services,{deletion:'permanent',session:{requireExplicitConfirm:false}})
  const r=await tools.unified_session_purge.execute({sessionId:sid,dryRun:false})
  assert.equal(r.dryRun,true)
  assert.ok(fs.existsSync(path.join(home,'sessions','p',sid)),'不生效意味着这条路径不会删')
})

test('缓存与工作区同样恒要求 confirm',async()=>{
  const tools=make(services,{deletion:'permanent',session:{requireExplicitConfirm:false},hygiene:{mode:'trash'}})
  const c=await tools.unified_cache_clean.execute({dryRun:false})
  assert.equal(c.dryRun,true)
  const h=await tools.unified_workspace_hygiene.execute({dryRun:false})
  assert.equal(h.dryRun,true)
})

test('配置仍被解析并原样回显',()=>{
  const cfg=normalizeConfig({session:{requireExplicitConfirm:false}})
  assert.equal(cfg.session.requireExplicitConfirm,false,'字段保留，便于将来恢复语义')
})
