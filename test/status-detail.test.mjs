import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-status-'))
process.env.DSH_HOME=home
fs.mkdirSync(path.join(home,'storages'),{recursive:true})
fs.writeFileSync(path.join(home,'storages','workspace.json'),JSON.stringify({tables:{workspaces:{}}}))
const {apply}=await import('../lib/index.js')
const tools={}
const routes=[]
const services={workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>[]},agents:{get:()=>null},connection:{fetch:{register:(r)=>{routes.push(r);return ()=>{}}}}}
const ctx={tools:{register:(t)=>{tools[t.name]=t;return ()=>{}}},effect:(f)=>f(),inject:(_,f)=>f(ctx),get:(n)=>services[n]}
apply(ctx,{})

test('布局检查成功时不带误导性 detail',async()=>{
  const s=await tools.unified_cleaner_status.execute({})
  const ws=s.layout.checks.find((c)=>c.name==='workspace-json')
  assert.equal(ws.ok,true)
  assert.ok(!ws.detail,`成功项不应带 detail，实际 ${JSON.stringify(ws)}`)
})

test('路由注册成功时 reason 为空',async()=>{
  const s=await tools.unified_cleaner_status.execute({})
  assert.equal(s.routes.registered,true)
  assert.equal(s.routes.reason,null,`实际 ${JSON.stringify(s.routes)}`)
})
