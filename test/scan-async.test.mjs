import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-scan-'))
process.env.DSH_HOME=home
const {buildSessionDirIndex,buildSessionDirIndexAsync,sizeOf,sizeOfAsync}=await import('../lib/paths.js')
const {scanSessions}=await import('../lib/m1-session.js')
const ids=[1,2,3].map(n=>`session-12345678-1111-4111-8111-00000000000${n}`)
for(const [i,id] of ids.entries()){
  const dir=path.join(home,'sessions',`p${i%2}`,id)
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'log'),'x'.repeat(10*(i+1)))
}
test('异步索引与同步索引一致',async()=>{
  const a=[...buildSessionDirIndex().entries()].sort()
  const b=[...(await buildSessionDirIndexAsync()).entries()].sort()
  assert.deepEqual(b,a)
})
test('异步体积与同步一致',async()=>{
  for(const id of ids){
    const dir=path.join(home,'sessions','p0',id)
    const target=fs.existsSync(dir)?dir:path.join(home,'sessions','p1',id)
    assert.equal(await sizeOfAsync(target),sizeOf(target))
  }
})
test('列表体积正确且按大小排序',async()=>{
  const r=await scanSessions({listSnapshots:async()=>ids.map(id=>({header:{id}})),isActive:()=>false,projectKeyMap:new Map(),tombstoneIds:new Set()})
  assert.equal(r.rows.length,3)
  assert.deepEqual(r.rows.map(x=>x.bytes),[30,20,10])
  assert.equal(r.summary.bytes,60)
})
test('符号链接不计入体积',async()=>{
  const dir=path.join(home,'sessions','p0',ids[0])
  const link=path.join(dir,'link')
  try{fs.symlinkSync(home,link,'junction')}catch{return}
  assert.equal(await sizeOfAsync(dir),sizeOf(dir))
})
