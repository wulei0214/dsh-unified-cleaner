import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const src=fs.readFileSync(new URL('../client.js',import.meta.url),'utf8')
test('模式横幅常驻',()=>{assert.match(src,/function ModeBanner/);assert.match(src,/删除进系统回收站/);assert.match(src,/只读模式/)})
test('缓存清理措辞不再说释放',()=>{assert.match(src,/已移入回收站/);assert.ok(!/已清理 \$\{/.test(src))})
test('回收站清空需手输确认词',()=>{assert.match(src,/高风险操作/);assert.match(src,/confirmText\.trim\(\) !== '清空'|confirmText\.trim\(\) !== \"清空\"/)})
test('会话支持搜索与排序',()=>{assert.match(src,/搜索标题或会话 ID/);assert.match(src,/按最近使用/);assert.match(src,/只看未归属/);assert.match(src,/只看仅缓存/)})
test('全选范围可区分',()=>{assert.match(src,/当前视图 \$\{rows\.length\}/);assert.match(src,/视图外/)})
test('状态接口暴露模式',()=>{const idx=fs.readFileSync(new URL('../lib/index.js',import.meta.url),'utf8');assert.match(idx,/hygieneMode: resolved\.hygiene\.mode/);assert.match(idx,/trashCapability: trashCapability\(\)/)})
