import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {apply,normalizeConfig} from '../lib/index.js'
import {scanWorkspace} from '../lib/m3-hygiene.js'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-safe-'))
process.env.DSH_HOME=home
const ws=path.join(home,'ws')
fs.mkdirSync(path.join(ws,'draft'),{recursive:true})
fs.writeFileSync(path.join(ws,'draft','a.bak'),'1')
const routes={},tools={}
const ctx={tools:{register:t=>tools[t.name]=t},effect:f=>f(),inject:(_,f)=>f(ctx),get:n=>({workspaceRegistry:{list:()=>[]},connection:{fetch:{register:r=>routes[r.path.split('/').pop()]=r}}})[n]}
apply(ctx,{hygiene:{mode:'trash'}})
for(const name of ['cache_clean','workspace_hygiene','session_purge'])test(name,()=>assert.equal(tools['unified_'+name].parameters.properties.confirm?.type,'boolean'))
for(const args of [{},{dryRun:false},{dryRun:'false'},{confirm:true}])test(JSON.stringify(args),async()=>assert.equal((await tools.unified_workspace_hygiene.execute(args)).dryRun,true))
test('GET',async()=>assert.equal((await (await routes.hygiene.fetch(new Request('http://localhost/'))).json()).dryRun,true))
test('坏 JSON',async()=>assert.equal((await routes.hygiene.fetch(new Request('http://localhost/',{method:'POST',body:'{'}))).status,400))
for(const bad of ['../other','C:foo','a/b','CON','..','~','\\\\share','draft.'])test('无效目录 '+bad,()=>assert.deepEqual(normalizeConfig({hygiene:{draftDirs:[bad]}}).hygiene.draftDirs,[]))
test('默认保护备份',()=>assert.equal(scanWorkspace(ws,normalizeConfig({}).hygiene).review.length,1))
for(const rule of ['*.bak','draft/*.bak','draft/**','*.BAK'])test(rule,()=>assert.equal(scanWorkspace(ws,{draftDirs:['draft'],patterns:['*.bak'],protectedGlobs:[rule]}).protected.length,1))
test('大小写不同的同一路径仍判为安全',async()=>{const {safeChild}=await import('../lib/safety.js');const target=path.join(ws,'draft','a.bak');assert.equal(safeChild(ws,target),true);assert.equal(safeChild(ws.toUpperCase(),target),process.platform==='win32')})
test('越界路径判为不安全',async()=>{const {safeChild}=await import('../lib/safety.js');assert.equal(safeChild(ws,path.join(ws,'..','escape.txt')),false)})
