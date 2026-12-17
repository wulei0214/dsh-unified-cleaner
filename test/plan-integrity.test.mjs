import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {apply} from '../lib/index.js'
import {listRecords} from '../lib/history.js'
const root = fs.mkdtempSync(path.join(os.tmpdir(),'uc-bound-'))
function setup() {
 const home=process.env.DSH_HOME=fs.mkdtempSync(path.join(root,'case-'))
 const temp=process.env.TMPDIR=process.env.TEMP=process.env.TMP=path.join(home,'tmp')
 const id='session-'+randomUUID(), dir=path.join(home,'sessions','p',id), ws=path.join(home,'ws')
 const tmp=path.join(temp,'dsh-spill-'+id)
 for(const p of [dir,temp,path.join(home,'storages'),path.join(ws,'draft')])fs.mkdirSync(p,{recursive:true})
 const workspace={tables:{workspaces:{one:{path:ws,sessionIds:[id]}}},global:{archivedSessionIds:[id],pinnedSessionIds:[id]}}
 fs.writeFileSync(path.join(home,'storages','workspace.json'),JSON.stringify(workspace))
 const tools={},services={sessionPersistence:{list:async()=>[{header:{id}}]},agents:{get:()=>null},workspaceRegistry:{list:()=>[{path:ws}]}}
 const ctx={get:k=>services[k],effect:f=>f(),inject:(_,f)=>f(ctx),tools:{register:t=>tools[t.name]=t}}
apply(ctx,{deletion:'permanent',session:{allowModelPurge:true},hygiene:{mode:'trash'}},{allowPermanent:true})
 const run=planId=>tools.unified_session_purge.execute({sessionId:id,dryRun:!planId,confirm:!!planId,planId})
 return {home,id,tmp,ws,dir,run,tools}
}
test('过期临时目录仍关联现有会话时不列入清理',async()=>{
 const f=setup();fs.mkdirSync(f.tmp);const old=new Date(0);fs.utimesSync(f.tmp,old,old)
 const p=await f.tools.unified_cache_clean.execute({include:['tempDirs']});assert.equal(p.candidateCount,0)
})
test('清理前保存归属、归档、置顶',async()=>{const f=setup();await f.run((await f.run()).planId);const [r]=await listRecords();assert.deepEqual(r.workspaceSnapshot,[{sessionId:f.id,workspaceId:'one',archived:true,pinned:true}])})
test('确认后新增的临时输出不动',async()=>{const f=setup();const p=await f.run();fs.mkdirSync(f.tmp);await f.run(p.planId);assert.ok(fs.existsSync(f.tmp))})
test('名称只包含 ID 不能证明独占',async()=>{const f=setup();const target=f.tmp+'-mixed-report';fs.mkdirSync(target);await f.run((await f.run()).planId);assert.ok(fs.existsSync(target))})
test('超出扫描预算不能证明独占',async()=>{const f=setup();fs.mkdirSync(f.tmp);fs.writeFileSync(path.join(f.tmp,'big'),'x'.repeat(3*1024*1024));await f.run((await f.run()).planId);assert.ok(fs.existsSync(f.tmp))})
test('扫描后改变日志内容不得删除',async()=>{const f=setup();const p=await f.run();fs.writeFileSync(path.join(f.dir,'late'),'x');await f.run(p.planId);assert.ok(fs.existsSync(f.dir))})
test('同名草稿被替换时拒删',async()=>{const f=setup();const target=path.join(f.ws,'draft','a.tmp');fs.writeFileSync(target,'x');const t=f.tools.unified_workspace_hygiene;const p=await t.execute({});fs.writeFileSync(target,'replacement');await t.execute({dryRun:false,confirm:true,planId:p.planId});assert.ok(fs.existsSync(target))})
