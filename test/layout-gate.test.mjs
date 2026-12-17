import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-gate-'))
process.env.DSH_HOME=home
// 造一个「结构坏掉」的布局：sessions 是文件而不是目录
fs.writeFileSync(path.join(home,'sessions'),'x')
const {apply}=await import('../lib/index.js')
const tools={}
const ctx={tools:{register:t=>tools[t.name]=t},effect:f=>f(),inject:(_,f)=>f(ctx),get:n=>({workspaceRegistry:{list:()=>[]},sessionPersistence:{list:async()=>[]},agents:{get:()=>null}})[n]}
apply(ctx,{deletion:'permanent'},{allowPermanent:true})
test('状态暴露只读原因',async()=>{const s=await tools.unified_cleaner_status.execute({});assert.equal(s.layout.readOnly,true);assert.match(s.layout.detail,/只读/)})
test('布局未验证时缓存清理拒绝执行',async()=>{const p=await tools.unified_cache_clean.execute({dryRun:false});const r=await tools.unified_cache_clean.execute({dryRun:false,confirm:true,planId:p.planId});assert.equal(r.error,'layout-unverified');assert.equal(r.dryRun,true)})
test('布局未验证时仍可扫描',async()=>{const p=await tools.unified_cache_clean.execute({dryRun:true});assert.equal(p.ok !== false,true);assert.ok(p.groups)})
