import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const src=fs.readFileSync(new URL('../client.js',import.meta.url),'utf8')
test('模式横幅常驻',()=>{assert.match(src,/function ModeBanner/);assert.match(src,/删除进系统回收站/);assert.match(src,/只读模式/)})
test('缓存清理措辞不再说释放',()=>{assert.match(src,/已移入回收站/);assert.ok(!/已清理 \$\{/.test(src))})
test('回收站清空需手输确认词',()=>{assert.match(src,/清空回收站/);assert.match(src,/confirmText\.trim\(\) !== '清空'|confirmText\.trim\(\) !== \"清空\"/)})
test('会话支持搜索与排序',()=>{assert.match(src,/搜索标题或会话 ID/);assert.match(src,/按最近使用/);assert.match(src,/只看未归属/);assert.match(src,/只看仅缓存/)})
test('全选范围可区分',()=>{assert.match(src,/当前视图 \$\{rows\.length\}/);assert.match(src,/视图外/)})
test('状态接口暴露模式',()=>{const idx=fs.readFileSync(new URL('../lib/index.js',import.meta.url),'utf8');assert.match(idx,/hygieneMode: resolved\.hygiene\.mode/);assert.match(idx,/trashCapability: await trashCapability\(\)/)})
test('批量执行走后台并显示进度',()=>{assert.match(src,/async: true/);assert.match(src,/正在处理：/);assert.match(src,/停止后续处理/);assert.match(src,/API\.cancelJob/)})
test('取消与进度走同一状态通道',()=>{const r=fs.readFileSync(new URL('../lib/routes.js',import.meta.url),'utf8');assert.match(r,/jobStatus/);assert.match(r,/jobCancel/);assert.match(r,/body\.cancel/);const v=fs.readFileSync(new URL('../lib/m3-hygiene.js',import.meta.url),'utf8');assert.match(v,/runHygieneAsync/);assert.match(v,/fs\.promises|node:fs\/promises/)})
test('清理记录可查可做恢复检查',()=>{assert.match(src,/function HistorySection/);assert.match(src,/清理记录/);assert.match(src,/恢复检查/);assert.match(src,/API\.restore/);assert.match(src,/工作区归属与归档\/置顶需按记录人工核对/)})
test('概览四卡可刷新',()=>{assert.match(src,/function Panel/);assert.match(src,/刷新概览/);assert.match(src,/清理概览/);assert.match(src,/API\.overview/);const idx=fs.readFileSync(new URL('../lib/index.js',import.meta.url),'utf8');assert.match(idx,/overview: \(\) => actions\.overview\(\)/)})
test('回收站提供只读打开入口',()=>{assert.match(src,/打开系统回收站/);assert.match(src,/open: true/);const t=fs.readFileSync(new URL('../lib/trash.js',import.meta.url),'utf8');assert.match(t,/export function openRecycleBin/);const r=fs.readFileSync(new URL('../lib/routes.js',import.meta.url),'utf8');assert.match(r,/openRecycleBin/)})
test('预演阻断项在面板可见',()=>{assert.match(src,/执行前检查未通过/);assert.match(src,/plan\.blockers/)})
test('三种全选语义分开',()=>{assert.match(src,/selectVisible/);assert.match(src,/selectFiltered/);assert.match(src,/全选当前显示/);assert.match(src,/全选筛选结果/)})
