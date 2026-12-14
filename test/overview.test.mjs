import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-ov-'))
process.env.DSH_HOME=home
const sid='session-12345678-1111-4111-8111-000000000001'
fs.mkdirSync(path.join(home,'sessions','p',sid),{recursive:true})
fs.writeFileSync(path.join(home,'sessions','p',sid,'x'),'xxx')
const ws=path.join(home,'ws')
fs.mkdirSync(path.join(ws,'draft'),{recursive:true})
fs.writeFileSync(path.join(ws,'draft','a.tmp'),'x')
const {apply}=await import('../lib/index.js')
const routes=[]
const services={
  workspaceRegistry:{list:()=>[{path:ws}]},
  sessionPersistence:{list:async()=>[{header:{id:sid}}]},
  agents:{get:()=>null},
  connection:{fetch:{register:(r)=>{routes.push(r);return ()=>{}}}},
}
const ctx={tools:{register:()=>(()=>{})},effect:(f)=>f(),inject:(_,f)=>f(ctx),get:(n)=>services[n]}
apply(ctx,{})
const status=routes.find((r)=>r.path==='/api/unified-cleaner/status')
test('概览汇总三类数据',async()=>{
  const r=await (await status.fetch(new Request('http://localhost/api/unified-cleaner/status?overview=1'))).json()
  assert.equal(r.ok,true)
  assert.equal(r.sessions.count,1)
  assert.equal(r.drafts.count,1)
  assert.ok(typeof r.cache.count==='number')
  assert.ok(Date.parse(r.scannedAt))
})
test('概览不删除任何文件',async()=>{assert.ok(fs.existsSync(path.join(ws,'draft','a.tmp')))})
