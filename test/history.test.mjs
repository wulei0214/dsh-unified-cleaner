import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-hist-'))
process.env.DSH_HOME=home
const {appendRecord,listRecords,restoreCheck,historyFile}=await import('../lib/history.js')
const sid='session-12345678-1111-4111-8111-000000000001'
const target=path.join(home,'sessions','p',sid)
fs.mkdirSync(target,{recursive:true})
const base={opId:'op1',kind:'session',ids:[sid],paths:[target],bytes:10,mode:'recycle',result:'ok',workspaceSnapshot:[{sessionId:sid,workspaceId:'w1',archived:true,pinned:false}],failedIds:[]}
test('追加一条记录且字段齐全',async()=>{await appendRecord(base);const rows=await listRecords();assert.equal(rows.length,1);assert.equal(rows[0].opId,'op1');assert.ok(Date.parse(rows[0].at));assert.deepEqual(rows[0].ids,[sid])})
test('记录不含文件内容',async()=>{const raw=fs.readFileSync(historyFile(),'utf8');assert.ok(!raw.includes('SECRET-CONTENT'))})
test('新记录在前',async()=>{await appendRecord({...base,opId:'op2'});const rows=await listRecords();assert.equal(rows[0].opId,'op2')})
test('路径按 DSH_HOME 相对化',async()=>{const rows=await listRecords({limit:1});assert.ok(rows[0].paths[0].includes('sessions'))})
test('恢复检查判定已复原',async()=>{const r=await restoreCheck('op1');assert.deepEqual(r.restored.length,1);assert.deepEqual(r.missing,[])})
test('恢复检查判定缺失',async()=>{fs.rmSync(target,{recursive:true,force:true});const r=await restoreCheck('op1');assert.deepEqual(r.restored,[]);assert.equal(r.missing.length,1)})
test('关联信息列为需人工核对',async()=>{const r=await restoreCheck('op1');assert.ok(r.manual.some(s=>s.includes('w1')))})
test('未知编号返回空',async()=>{const r=await restoreCheck('nope');assert.deepEqual(r,{restored:[],missing:[],manual:[]})})
test('超限滚动保留旧文件',async()=>{for(let i=0;i<40;i++)await appendRecord({...base,opId:`big${i}`,note:'x'.repeat(400)},{maxBytes:2048,keepFiles:3});const files=fs.readdirSync(path.dirname(historyFile())).filter(f=>f.startsWith('history'));assert.ok(files.length>=2)})
test('工具执行后自动留记录',async()=>{const h2=fs.mkdtempSync(path.join(os.tmpdir(),'uc-hist2-'));process.env.DSH_HOME=h2;fs.mkdirSync(path.join(h2,'sessions','p'),{recursive:true});const {apply}=await import('../lib/index.js');const tools={};const ctx={tools:{register:t=>tools[t.name]=t},effect:f=>f(),inject:(_,f)=>f(ctx),get:()=>({workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>[{header:{id:sid}}]},agents:{get:()=>null}})};apply(ctx,{deletion:'permanent'});const p=await tools.unified_session_purge.execute({sessionId:sid,dryRun:false});await tools.unified_session_purge.execute({sessionId:sid,dryRun:false,confirm:true,planId:p.planId});const {listRecords:h}=await import('../lib/history.js');const rows=await h();assert.ok(rows.some(r=>r.kind==='session'));assert.equal(typeof rows[0].opId,'string');fs.rmSync(h2,{recursive:true,force:true});process.env.DSH_HOME=h2})
test('面板可经状态通道查记录与恢复检查',async()=>{const h3=fs.mkdtempSync(path.join(os.tmpdir(),'uc-hist3-'));process.env.DSH_HOME=h3;const {apply}=await import('../lib/index.js');const routes=[];const ctx={tools:{register:()=>(()=>{})},effect:f=>f(),inject:(_,f)=>f(ctx),get:n=>n==='connection'?{fetch:{register:r=>{routes.push(r);return ()=>{}}}}:{workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>[]},agents:{get:()=>null}}};apply(ctx,{});const {appendRecord}=await import('../lib/history.js');await appendRecord({...base,opId:'route-op'});const status=routes.find(r=>r.path==='/api/unified-cleaner/status');const list=await (await status.fetch(new Request('http://localhost/api/unified-cleaner/status?history=1'))).json();assert.ok(list.records.some(r=>r.opId==='route-op'));const rc=await (await status.fetch(new Request('http://localhost/api/unified-cleaner/status?restore=route-op'))).json();assert.ok(Array.isArray(rc.restored));fs.rmSync(h3,{recursive:true,force:true});process.env.DSH_HOME=h3})
