import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {appendRecord,listRecords,restoreCheck,historyFile} from '../lib/history.js'
const home=process.env.DSH_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'uc-roll-'))
const file=path.join(home,'restored')
fs.writeFileSync(file,'ok')
test('超过保留数仍可跨归档查询和恢复检查',async()=>{
 for(let i=0;i<6;i++)await appendRecord({opId:'case'+i,kind:'session',paths:[file],note:'secret-data'},{maxBytes:1,keepFiles:1})
 assert.equal((await listRecords()).length,6)
 assert.deepEqual((await restoreCheck('case0')).restored,[file])
 assert.deepEqual((await listRecords({limit:2})).map(r=>r.opId),['case5','case4'])
})
test('不保存任意备注',()=>assert.ok(!fs.readFileSync(historyFile(),'utf8').includes('secret-data')))
test('并发追加与滚动不吞记录',async()=>{
 await Promise.all(Array.from({length:12},(_,i)=>appendRecord({opId:'batch'+i},{maxBytes:1,keepFiles:1})))
 assert.equal(new Set((await listRecords()).map(r=>r.opId)).size,18)
})
