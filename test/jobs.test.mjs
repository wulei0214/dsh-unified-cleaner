import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-jobs-'))
process.env.DSH_HOME=home
const ids=[1,2,3].map(n=>`session-12345678-1111-4111-8111-00000000000${n}`)
for(const id of ids)fs.mkdirSync(path.join(home,'sessions','p',id),{recursive:true})
const {apply}=await import('../lib/index.js')
const jobs=await import('../lib/jobs.js')
const tools={}
const services={
  workspaceRegistry:{list:()=>[]},
  sessionPersistence:{list:async()=>ids.map(id=>({header:{id}}))},
  agents:{get:()=>null},
}
const ctx={tools:{register:t=>tools[t.name]=t},effect:f=>f(),inject:(_,f)=>f(ctx),get:n=>services[n]}
apply(ctx,{deletion:'permanent',session:{allowModelPurge:true}},{allowPermanent:true})
const purge=tools.unified_session_purge
async function wait(jobId){for(let i=0;i<300;i+=1){const st=jobs.getJob(jobId);if(st&&st.done)return st;await new Promise(r=>setTimeout(r,10))}throw new Error('job timeout')}
test('批量执行可转后台并拿到结果',async()=>{const p=await purge.execute({sessionIds:ids,dryRun:false});const r=await purge.execute({sessionIds:ids,dryRun:false,confirm:true,planId:p.planId,async:true});assert.match(r.jobId,/^ucj_/);const st=await wait(r.jobId);assert.equal(st.state,'done');assert.equal(st.result.ok,true);assert.equal(st.result.deletedSessions,3)})
test('后台任务可请求停止',async()=>{const id=jobs.createJob('test');assert.equal(jobs.requestCancel(id).ok,true);assert.equal(jobs.isCancelRequested(id),true);assert.equal(jobs.requestCancel('nope').ok,false)})
test('未知任务返回空',async()=>{assert.equal(jobs.getJob('ucj_missing'),null)})
test('运行中任务超过 TTL 不被清理，完成后按结束时间过期',async()=>{
  const realNow=Date.now
  let now=1_800_000_000_000
  Date.now=()=>now
  try{
    const id=jobs.createJob('ttl-test')
    now+=31*60*1000
    assert.equal(jobs.getJob(id)?.state,'running')
    assert.equal(jobs.requestCancel(id).ok,true)
    jobs.updateJob(id,{state:'done',result:{ok:true}})
    assert.equal(jobs.getJob(id)?.state,'done')
    now+=31*60*1000
    assert.equal(jobs.getJob(id),null)
  }finally{Date.now=realNow}
})
