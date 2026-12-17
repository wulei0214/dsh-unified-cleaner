import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {scanCache,purgeCache} from '../lib/m2-cache.js'
import {normalizeConfig} from '../lib/index.js'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-cache-b-'))
process.env.DSH_HOME=home
process.env.TEMP=process.env.TMP=path.join(home,'tmp')
fs.mkdirSync(process.env.TEMP,{recursive:true})
const old=(p)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'x');const t=new Date(Date.now()-40*86400000);fs.utimesSync(p,t,t)}
old(path.join(home,'storages','session_projcache','sessions','22222222-2222-4222-8222-222222222222.json'))
old(path.join(home,'cache','attachments','request-images','zz','x.png'))
const ids=new Set();ids.errors=[{path:'sessions',error:'EACCES'}]
test('读不到会话时孤儿投影不清理',()=>assert.equal(scanCache(normalizeConfig({}),{existingIds:ids}).groups.find(g=>g.key==='projCache').items.length,0))
test('读不到会话时请求图片不清理',()=>assert.equal(scanCache(normalizeConfig({}),{existingIds:ids}).groups.find(g=>g.key==='requestImages').items.length,0))
test('分组标记未验证',()=>assert.equal(scanCache(normalizeConfig({}),{existingIds:ids}).groups.find(g=>g.key==='projCache').unverified,true))
test('能枚举时正常识别孤儿',()=>{const ok=new Set();ok.errors=[];assert.equal(scanCache(normalizeConfig({}),{existingIds:ok}).groups.find(g=>g.key==='projCache').items.length,1)})
test('未验证时执行删除零动作',async()=>{const r=await purgeCache(normalizeConfig({deletion:'permanent'}),{existingIds:ids,dryRun:false});assert.equal(r.deleted.length,0);assert.ok(fs.existsSync(path.join(home,'cache','attachments','request-images','zz','x.png')))})
