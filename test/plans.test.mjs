import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {apply} from '../lib/index.js'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-plan-'))
process.env.DSH_HOME=home
const ws=path.join(home,'ws')
fs.mkdirSync(path.join(ws,'draft'),{recursive:true})
for(const n of ['a.tmp','b.tmp'])fs.writeFileSync(path.join(ws,'draft',n),'x')
const tools={}
const ctx={tools:{register:t=>tools[t.name]=t},effect:f=>f(),inject:(_,f)=>f(ctx),get:n=>({workspaceRegistry:{list:()=>[{path:ws}]},sessionPersistence:{list:async()=>[]},agents:{get:()=>null}})[n]}
apply(ctx,{deletion:'permanent',hygiene:{mode:'trash'}},{allowPermanent:true})
const run=args=>tools.unified_workspace_hygiene.execute(args)
test('预演返回计划编号与到期时间',async()=>{const r=await run({dryRun:false});assert.match(r.planId,/^ucp_/);assert.ok(Date.parse(r.planExpiresAt)>Date.now());assert.equal(r.candidates.length,2)})
test('无计划编号拒绝执行',async()=>{const r=await run({dryRun:false,confirm:true});assert.equal(r.ok,false);assert.equal(r.error,'plan-required');assert.ok(fs.existsSync(path.join(ws,'draft/a.tmp')))})
test('伪造编号被拒',async()=>{const r=await run({dryRun:false,confirm:true,planId:'ucp_fake'});assert.equal(r.error,'plan-mismatch');assert.ok(fs.existsSync(path.join(ws,'draft/a.tmp')))})
test('只删计划内条目',async()=>{const p=await run({dryRun:false});fs.writeFileSync(path.join(ws,'draft/late.tmp'),'x');const r=await run({dryRun:false,confirm:true,planId:p.planId});assert.deepEqual(r.deleted.map(f=>path.basename(f)).sort(),['a.tmp','b.tmp']);assert.ok(fs.existsSync(path.join(ws,'draft/late.tmp')))})
test('计划过期被拒',async()=>{const {putPlan}=await import('../lib/plans.js');const p=await putPlan('hygiene',[],{ttlMs:-1});const r=await run({dryRun:false,confirm:true,planId:p.planId});assert.equal(r.error,'plan-expired')})
