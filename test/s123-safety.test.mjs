// S1 / S2 / S3 回归测试。
//
// S1（高）：工作区卫生接受任意路径 —— deletion=permanent + hygiene.mode=trash 时，
//          模型传任意路径就能永久删除该路径下 temp/tmp/draft 的文件。现在只接受
//          已注册工作区，其它路径返回 unknown-workspace 且不动任何文件。
// S2（中）：缓存清理只需 dryRun:false 就执行（面板点一次即删），与其余破坏性入口
//          不一致。现在统一走 wantsExecute：执行需要 dryRun:false + confirm:true。
// S3（中）：模型能独立清空整个系统回收站。新增 recycleBin.allowModelEmpty（默认 false），
//          为 false 时模型工具只回报条目数，不调用清空。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-s123-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const plugin = await import(new URL('../lib/index.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const WS = path.join(home, 'ws-registered')
const OUTSIDE = path.join(home, 'ws-outside')

function seedDrafts(base) {
  const draft = path.join(base, 'draft')
  fs.mkdirSync(draft, { recursive: true })
  fs.writeFileSync(path.join(draft, 'a.tmp'), 'x')
  fs.writeFileSync(path.join(draft, 'b.tmp'), 'x')
}
seedDrafts(WS)
seedDrafts(OUTSIDE)

function makeCtx(workspacePaths) {
  const tools = new Map()
  const services = {
    workspaceRegistry: {
      list: () => workspacePaths.map((p, i) => ({ path: p, title: `ws${i}`, sessionIds: [] })),
    },
    sessionPersistence: { list: async () => [] },
    agents: { get: () => null },
    connection: { fetch: { register: () => () => {}, registered: [] } },
  }
  const ctx = {
    tools: { register: (d) => { tools.set(d.name, d); return () => {} } },
    effect: (fn) => fn(),
    get: (n) => services[n],
    inject: (_d, fn) => fn(ctx),
    emit: () => {},
    logger: { warn: () => {} },
    _tools: tools,
  }
  return ctx
}

// —— S1：未注册路径被拒绝，且文件保持不变 ——
const ctx = makeCtx([WS])
plugin.apply(ctx, { deletion: 'permanent', hygiene: { mode: 'trash' } }, { allowPermanent: true })
const hygieneTool = ctx._tools.get('unified_workspace_hygiene')

const outsideRes = await hygieneTool.execute({ workspacePath: OUTSIDE, dryRun: false })
expect(outsideRes.ok === false && outsideRes.error === 'unknown-workspace',
  `S1: unregistered path refused (got ${JSON.stringify(outsideRes).slice(0, 120)})`)
expect(fs.existsSync(path.join(OUTSIDE, 'draft', 'a.tmp')),
  'S1: files under unregistered path untouched')

// 注册路径正常执行
const preview = await hygieneTool.execute({ workspacePath: WS, dryRun: false })
expect(preview.dryRun && fs.existsSync(path.join(WS,'draft/a.tmp')), 'missing confirm: preview only')
const insideRes = await hygieneTool.execute({ workspacePath: WS, dryRun: false, confirm:true, planId:preview.planId })
expect(insideRes.ok !== false, 'S1: registered path allowed')
expect(!fs.existsSync(path.join(WS, 'draft', 'a.tmp')),
  'S1: files under registered path actually deleted')

// 路径大小写/分隔符规范化后仍能匹配
const wsAlt = WS.replace(/\\/g, '/').toUpperCase()
fs.writeFileSync(path.join(WS, 'draft', 'c.tmp'), 'x')
const altRes = await hygieneTool.execute({ workspacePath: wsAlt, dryRun: true })
expect(altRes.ok !== false, 'S1: normalized path variant resolves to registered workspace')

// —— S2：缓存清理需要 confirm:true 才执行 ——
const ctx2 = makeCtx([WS])
plugin.apply(ctx2, { deletion: 'permanent' }, { allowPermanent: true })
const cacheTool = ctx2._tools.get('unified_cache_clean')

// 造一个可清理的过期孤儿投影缓存（请求图片缓存现在因归属未验证而只报告）
const imgRoot = path.join(home, 'storages', 'session_projcache', 'sessions')
fs.mkdirSync(imgRoot, { recursive: true })
const imgFile = path.join(imgRoot, '33333333-3333-4333-8333-333333333333.json')
fs.writeFileSync(imgFile, Buffer.alloc(300))
const oldT = new Date(Date.now() - 30 * 86400000)
fs.utimesSync(imgFile, oldT, oldT)

const noConfirm = await cacheTool.execute({ dryRun: false })
expect(noConfirm.dryRun === true, 'S2: cache without confirm stays dry-run')
expect(fs.existsSync(imgFile), 'S2: cache file kept without confirm')

const withConfirm = await cacheTool.execute({ dryRun: false, confirm: true, planId:noConfirm.planId })
expect(withConfirm.dryRun === false, 'S2: cache with confirm executes')
expect(!fs.existsSync(imgFile), 'S2: cache file removed with confirm')

// —— S3：默认不允许模型清空回收站 ——
const ctx3 = makeCtx([WS])
plugin.apply(ctx3, {})
const binTool = ctx3._tools.get('unified_empty_recycle_bin')

const blocked = await binTool.execute({ confirm: true })
expect(blocked.ok === true && blocked.blocked === true,
  `S3: model empty blocked by default (got ${JSON.stringify(blocked).slice(0, 120)})`)
expect(blocked.dryRun === true, 'S3: blocked result is dry-run (nothing emptied)')
expect(typeof blocked.items === 'number' || blocked.items === null,
  'S3: blocked result still reports item count')
const renderText = binTool.output.render({}, blocked).map((p) => p.text).join('\n')
expect(/disabled for the model/.test(renderText), 'S3: render explains emptying is disabled')
expect(/plugin panel/.test(renderText), 'S3: render points user to the panel')

// 配置开启后允许（用 confirm 走真实清空风险太大，这里只验证不再被 blocked）
const ctx4 = makeCtx([WS])
plugin.apply(ctx4, { recycleBin: { allowModelEmpty: true } })
const binTool2 = ctx4._tools.get('unified_empty_recycle_bin')
const notBlocked = await binTool2.execute({})  // 不带 confirm → 只探测
expect(notBlocked.blocked !== true, 'S3: allowModelEmpty=true lifts the block')
expect(notBlocked.dryRun === true, 'S3: still dry-run without confirm')

// 默认配置值断言
const cfg = plugin.normalizeConfig({})
expect(cfg.recycleBin.allowModelEmpty === false, 'S3: default allowModelEmpty=false')
expect(plugin.normalizeConfig({ recycleBin: { allowModelEmpty: true } }).recycleBin.allowModelEmpty === true,
  'S3: allowModelEmpty configurable')

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
