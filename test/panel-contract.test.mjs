import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {registerRoutes} from '../lib/routes.js'
import {createActions} from '../lib/actions.js'
import {normalizeConfig} from '../lib/config.js'
import {appendRecord} from '../lib/history.js'
import os from 'node:os'
import path from 'node:path'
test('失败项重新预演只授权失败路径，并区分永久删除模式',async()=>{
 const home=process.env.DSH_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'uc-retry-'))
 const folder=path.join(home,'draft');fs.mkdirSync(folder)
 const [a,b]=['a.tmp','b.tmp'].map(n=>path.join(folder,n))
 for(const p of [a,b])fs.writeFileSync(p,'data')
 await appendRecord({opId:'retry',kind:'hygiene',failedPaths:[a]})
 const api=createActions(normalizeConfig({deletion:'permanent',hygiene:{mode:'trash'}}),{},()=>[home])
 const preview=await api.hygiene({retryOpId:'retry'})
 assert.deepEqual(preview.candidates,[a]);assert.equal(preview.deletion,'permanent')
 const out=await api.hygiene(helper('confirmPayload')(preview,{}));assert.deepEqual(out.deleted,[a]);assert.ok(fs.existsSync(b))
 assert.equal(out.deletion,'permanent');assert.equal((await api.hygiene({retryOpId:'missing'})).ok,false)
})
const src=fs.readFileSync(new URL('../client.js',import.meta.url),'utf8')
function helper(name){
 const start=src.indexOf('    function '+name+'(')
 assert.notEqual(start,-1,name)
 const end=src.indexOf('\n    }',start)
 return vm.runInNewContext('('+src.slice(start,end+6)+')')
}
test('回收站打开请求走正确的路由，不执行缓存动作',async()=>{
 const routes={};let opened=0
 registerRoutes({get:()=>({fetch:{register:r=>routes[r.path.split('/').pop()]=r}})},{openBin:()=>{opened++;return {ok:true}}})
 const req=new Request('http://localhost/',{method:'POST',body:'{"open":true}'})
 await routes['recycle-bin'].fetch(req);assert.equal(opened,1)
})
test('四种确认操作使用预演编号，拒绝缺号、阻断和过期计划',()=>{
 const confirm=helper('confirmPayload')
 for(const input of [{sessionId:'a'},{sessionIds:['a','b']},{}, {workspacePath:'w'}]){
 const p=confirm({planId:'u',dryRun:true},input);assert.equal(p.planId,'u');assert.equal(p.confirm,true);assert.equal(p.dryRun,false)
 }
 for(const p of [{},{planId:'u',blockers:[{}]},{planId:'u',ok:false},{planId:'u',planExpiresAt:'2020-01-01'}])assert.throws(()=>confirm(p,{}))
})
test('请求被拒不能渲染成成功，永久模式不能承诺可还原',()=>{
 const describe=helper('describeResult');assert.match(describe({ok:false,error:'plan-required'}),/plan-required/)
 assert.doesNotMatch(describe({deletion:'permanent',deleted:['a']}),/回收站|可还原/)
 assert.match(describe({deletion:'recycle',deleted:['a']}),/移入回收站/)
})
test('工作区、最小大小与时间条件组合，并按归档时间排序',()=>{
 const filter=helper('filterSessions');const rows=[1,2,3,4].map(i=>({workspaceId:i===4?'b':'a',sessionId:String(i),bytes:i*1048576,archivedAt:`2025-01-0${i}`,updatedAt:Date.now()-i*86400000}))
 const result=filter(rows,{workspace:'a',minMiB:2,days:4,sortBy:'archive'});assert.equal(result.map(r=>r.sessionId).join(','),'3,2')
 assert.equal(filter(rows,{days:1.5}).length,1)
})
