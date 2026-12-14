import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { apply } from '../../lib/index.js'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-bench-'))
process.env.DSH_HOME = home
const tools = new Map()
const snaps = Array.from({length:1000}, (_,i)=>({header:{id:`session-12345678-aaaa-4444-bbbb-${String(i).padStart(12,'0')}`}}))
for (const s of snaps) fs.mkdirSync(path.join(home,'sessions','p',s.header.id),{recursive:true})
fs.mkdirSync(path.join(home,'draft'))
for(let i=0;i<5000;i++) fs.writeFileSync(path.join(home,'draft',`${i}.tmp`),'x')
const services={agents:{get:()=>null},sessionPersistence:{list:async()=>snaps},workspaceRegistry:{list:()=>[{path:home}]}}
const ctx={get:n=>services[n],effect:f=>f(),inject:(_,f)=>f(ctx),tools:{register:t=>tools.set(t.name,t)}}
apply(ctx,{})
for(const [key,args] of [['session_list',{}],['workspace_hygiene',{dryRun:true}],['session_purge',{sessionIds:snaps.slice(0,50).map(s=>s.header.id),dryRun:true}]]){
 let maxLag=0,last=performance.now(),start=last
 const tick=setInterval(()=>{const now=performance.now();maxLag=Math.max(maxLag,now-last-10);last=now},10)
 const r=await tools.get('unified_'+key).execute(args)
 const elapsed=performance.now()-start
 await new Promise(resolve=>setTimeout(resolve,20));clearInterval(tick)
 console.log(JSON.stringify({key,elapsedMs:Math.round(elapsed),maxLagMs:Math.round(maxLag),count:r.summary?.count??r.summary?.deletable?.count??r.results?.length}))
}
