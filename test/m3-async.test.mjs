import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {runHygiene,runHygieneAsync,scanWorkspace,scanWorkspaceAsync} from '../lib/m3-hygiene.js'
import {normalizeConfig} from '../lib/index.js'
const ws=fs.mkdtempSync(path.join(os.tmpdir(),'uc-async-'))
const mk=(rel)=>{const p=path.join(ws,rel);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,'x')}
mk('draft/a.tmp');mk('draft/b.bak');mk('draft/sub/notes.txt');mk('draft/node_modules/dep.js');mk('temp/c.tmp')
fs.mkdirSync(path.join(ws,'draft','deep','1','2','3'),{recursive:true})
const cfg=normalizeConfig({})
const strip=(o)=>JSON.parse(JSON.stringify(o))
test('异步与同步扫描结果一致',async()=>{assert.deepEqual(strip(await scanWorkspaceAsync(ws,cfg.hygiene)),strip(scanWorkspace(ws,cfg.hygiene)))})
test('异步与同步汇总一致',async()=>{assert.deepEqual(strip(await runHygieneAsync([ws],cfg,{})),strip(runHygiene([ws],cfg,{})))})
test('异步同样遵守保护规则',async()=>{const r=await runHygieneAsync([ws],cfg,{});assert.ok(!r.workspaces[0].deletable.some(f=>f.rel.includes('node_modules')));assert.ok(r.workspaces[0].protected>0)})
test('异步同样按计划过滤',async()=>{const all=(await runHygieneAsync([ws],cfg,{collectPaths:true})).allDeletable;const only=[all[0]];const r=await runHygieneAsync([ws],cfg,{allowedPaths:new Set(only)});assert.equal(r.plannedOutside,all.length-1);assert.deepEqual(r.missingFromScan,[])})
test('异步报告已消失的计划项',async()=>{const r=await runHygieneAsync([ws],cfg,{allowedPaths:new Set([path.join(ws,'draft','gone.tmp')])});assert.deepEqual(r.missingFromScan,[path.join(ws,'draft','gone.tmp')])})
