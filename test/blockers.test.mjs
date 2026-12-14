import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home=fs.mkdtempSync(path.join(os.tmpdir(),'uc-block-'))
process.env.DSH_HOME=home
const {buildBlockers}=await import('../lib/safety.js')
test('运行中会话阻断',()=>{const b=buildBlockers({activeIds:['session-1']});assert.ok(b.some(x=>x.code==='session-active'))})
test('活跃状态未知阻断',()=>{const b=buildBlockers({unknownActive:['session-2']});assert.ok(b.some(x=>x.code==='unknown-existence'))})
test('回收站不可用阻断',()=>{const b=buildBlockers({trash:{mode:'unavailable'},deletion:'recycle'});assert.ok(b.some(x=>x.code==='trash-unavailable'))})
test('永久删除不因回收站不可用而阻断',()=>{const b=buildBlockers({trash:{mode:'unavailable'},deletion:'permanent'});assert.equal(b.some(x=>x.code==='trash-unavailable'),false)})
test('布局未知阻断',()=>{const b=buildBlockers({layout:{ok:false}});assert.ok(b.some(x=>x.code==='layout-unverified'))})
test('无问题返回空',()=>{assert.deepEqual(buildBlockers({trash:{mode:'recycle'},deletion:'recycle',layout:{ok:true}}),[])})
