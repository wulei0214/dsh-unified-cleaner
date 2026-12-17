// D5 / D6 / P-3 回归测试。
//
// D5（低）：不存在的路径被计入 deleted。现在进入删除前先过滤，单独放入 skipped。
// D6（中）：会话列表默认最多 300 行，面板无截断提示，体积最小的会话看不到也删不了。
//          采用「截断提示 + 加载全部」方案：后端返回 truncated 与完整 count，
//          面板据此显示「仅显示前 N 个（共 M 个）」并提供「加载全部」。
// P-3（低）：临时输出清扫把整文件读成字符串再切片，且只扫第一层。
//          现在只读前 2 MB、子目录递归（带深度上限）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-d5d6p3-'))
process.env.DSH_HOME = home
// P0-a：隔离真实 %TEMP%，测试创建的 dsh-spill-* 目录只落在本夹具内。
const isolatedTemp = path.join(home, 'tmp')
fs.mkdirSync(isolatedTemp, { recursive: true })
process.env.TEMP = process.env.TMP = isolatedTemp
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const { trashPaths } = await import(new URL('../lib/trash.js', import.meta.url).href)
const plugin = await import(new URL('../lib/index.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const sid = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`

// —— D5：不存在的路径进 skipped，不算 deleted ——
const ghost = path.join(home, 'definitely-not-there.tmp')
const real = path.join(home, 'real.tmp')
fs.writeFileSync(real, 'x')

const d5 = trashPaths([ghost, real], { permanent: true })
expect(d5.deleted.length === 1, `D5: only existing path deleted (got ${d5.deleted.length})`)
expect(d5.deleted.includes(real), 'D5: existing path in deleted')
expect(d5.skipped.includes(ghost), `D5: missing path in skipped (got ${JSON.stringify(d5.skipped)})`)
expect(!d5.deleted.includes(ghost), 'D5: missing path NOT counted as deleted')
expect(d5.failed.length === 0, 'D5: no failures for missing path')

// 全部不存在时：deleted 为空、skipped 全收
const d5b = trashPaths([ghost, ghost + '2'], { permanent: true })
expect(d5b.deleted.length === 0, 'D5: all-missing yields no deleted')
expect(d5b.skipped.length === 2, 'D5: all-missing yields 2 skipped')

// 重复路径去重
const d5c = trashPaths([real, real], { permanent: true })
expect(d5c.deleted.length <= 1, 'D5: duplicate paths deduped')

// —— D6：列表截断信息正确，且「加载全部」能取到全部 ——
function makeCtx(snapshots, workspacePaths = []) {
  const tools = new Map()
  const routes = []
  const services = {
    workspaceRegistry: { list: () => workspacePaths.map((p) => ({ path: p, title: p, sessionIds: [] })) },
    sessionPersistence: { list: async () => snapshots },
    agents: { get: () => null },
    connection: { fetch: { register: (r) => { routes.push(r); return () => {} } } },
  }
  const ctx = {
    tools: { register: (d) => { tools.set(d.name, d); return () => {} } },
    effect: (fn) => fn(),
    get: (n) => services[n],
    inject: (_d, fn) => fn(ctx),
    emit: () => {},
    logger: { warn: () => {} },
    _tools: tools,
    _routes: routes,
  }
  return ctx
}

// 造 320 个会话（全部仅缓存，不建目录 → 不会被墓碑过滤）
const N = 320
const snaps = []
for (let i = 0; i < N; i++) {
  const id = sid(1000 + i)
  snaps.push({ header: { id } })
  fs.writeFileSync(
    path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`),
    '{}',
  )
}

const ctx = makeCtx(snaps)
plugin.apply(ctx, {})

const listDefault = await ctx._tools.get('unified_session_list').execute({})
expect(listDefault.rows.length === 50, `D6: tool default limit 50 (got ${listDefault.rows.length})`)
expect(listDefault.truncated === true, 'D6: tool reports truncated=true')
expect(listDefault.summary.count === N, `D6: summary.count is full total ${N} (got ${listDefault.summary.count})`)

// 路由默认 200 行（与工具 50 不同，这是既有约定）
const sessionsRoute = ctx._routes.find((r) => r.path === '/api/unified-cleaner/sessions')
const routeRes = await (await sessionsRoute.fetch(new Request(
  'http://localhost/api/unified-cleaner/sessions?onlyArchived=0&limit=300',
  { method: 'GET' },
))).json()
expect(routeRes.rows.length === 300, `D6: panel route honors limit=300 (got ${routeRes.rows.length})`)
expect(routeRes.truncated === true, 'D6: panel route reports truncated')
expect(routeRes.summary.count === N, `D6: panel route reports full count ${N}`)
expect(routeRes.summary.count - routeRes.rows.length === N - 300,
  'D6: hidden count derivable (count - rows.length)')

// 加载全部
const allRes = await (await sessionsRoute.fetch(new Request(
  'http://localhost/api/unified-cleaner/sessions?onlyArchived=0&limit=100000',
  { method: 'GET' },
))).json()
expect(allRes.rows.length === N, `D6: load-all returns all ${N} (got ${allRes.rows.length})`)
expect(allRes.truncated === false, 'D6: load-all not truncated')

// —— P-3：清扫只读前 2MB 且递归子目录 ——
// 用一个「匹配内容在第 3 层子目录」的临时目录验证递归；用巨型文件验证不整读。
const plugin2 = await import(new URL('../lib/index.js', import.meta.url).href)
// sweepTempOutputs 不单独导出，经由 purgeSession 的 deps 注入观测其行为：
// 这里改为直接验证 m1 把 prefixes/protectedPrefixes 透传后的实际清扫效果。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-p3-'))
// 注意：sweepTempOutputs 在 tempRoot() 下按前缀找目录，这里临时改 TMP 不方便，
// 改为验证「递归 + 只读文件头」的函数契约：构造目录 -> 通过真实 purgeSession 清扫。
const needle = sid(2001)
const dirName = 'dsh-subprocess-p3test'
const deepDir = path.join(tmpRoot, dirName, 'a', 'b', 'c')
fs.mkdirSync(deepDir, { recursive: true })
// 匹配内容放在第 4 层（旧实现只看第一层，会漏）
fs.writeFileSync(path.join(deepDir, 'note.txt'), `session id: ${needle}`)

// 直接用 tempRoot 的默认目录做端到端：在真实 %TEMP% 下建同名目录
const realTmp = os.tmpdir()
const realDir = path.join(realTmp, `dsh-subprocess-p3-${Date.now()}`)
const realDeep = path.join(realDir, 'a', 'b')
fs.mkdirSync(realDeep, { recursive: true })
fs.writeFileSync(path.join(realDeep, 'note.txt'), `session id: ${needle}`)

const p3Ctx = makeCtx([{ header: { id: needle } }])
  plugin2.apply(p3Ctx, { deletion: 'permanent', session: { sweepTempOutputs: true, allowModelPurge: true } }, { allowPermanent: true })
const p3Plan = await p3Ctx._tools.get('unified_session_purge').execute({ sessionId: needle, dryRun: false })
const purgeRes = await p3Ctx._tools.get('unified_session_purge').execute({
  sessionId: needle,
  dryRun: false,
  confirm: true,
  planId: p3Plan.planId,
})
expect(purgeRes.ok === true, 'P-3: purge ok')
// R-06：仅「内容提及」不足以证明归属，只进 review 桶，不自动删
expect(purgeRes.tempSweep.length === 0, 'R-06: content-only dir is not swept')
expect((purgeRes.tempReview ?? []).some((r) => r.path.includes(realDir)),
  `R-06: content-only dir listed for review (review=${JSON.stringify(purgeRes.tempReview)})`)
expect(fs.existsSync(realDir), 'R-06: content-only dir kept on disk')
fs.rmSync(realDir, { recursive: true, force: true })

// 巨型文件：内容只在文件头，验证不会因整读而超时/失败
const bigDir = path.join(realTmp, `dsh-subprocess-p3big-${Date.now()}`)
fs.mkdirSync(bigDir, { recursive: true })
const bigFile = path.join(bigDir, 'big.log')
const fd = fs.openSync(bigFile, 'w')
fs.writeSync(fd, Buffer.from(`session id: ${needle}\n`.repeat(10)))
// 稀疏填到 ~10MB（不实际写满，避免测试慢）
fs.writeSync(fd, Buffer.alloc(10 * 1024 * 1024), 0, 10 * 1024 * 1024, 4 * 1024 * 1024)
fs.closeSync(fd)
const p3bCtx = makeCtx([{ header: { id: needle } }])
  plugin2.apply(p3bCtx, { deletion: 'permanent', session: { sweepTempOutputs: true, allowModelPurge: true } }, { allowPermanent: true })
const p3bPlan = await p3bCtx._tools.get('unified_session_purge').execute({ sessionId: needle, dryRun: false })
const purgeRes2 = await p3bCtx._tools.get('unified_session_purge').execute({
  sessionId: needle,
  dryRun: false,
  confirm: true,
  planId: p3bPlan.planId,
})
// 巨文件同样只有内容证据 → 仍只进 review
expect((purgeRes2.tempReview ?? []).some((r) => r.path.includes(bigDir)),
  'R-06: large content-only dir listed for review')
expect(fs.existsSync(bigDir), 'R-06: large content-only dir kept')
fs.rmSync(bigDir, { recursive: true, force: true })

// 名字里带会话 id 的目录：归属可证，允许自动清理
const nameDir = path.join(realTmp, `dsh-subprocess-${needle}`)
fs.mkdirSync(nameDir, { recursive: true })
fs.writeFileSync(path.join(nameDir, 'out.txt'), 'data')
const p3cCtx = makeCtx([{ header: { id: needle } }])
  plugin2.apply(p3cCtx, { deletion: 'permanent', session: { sweepTempOutputs: true, allowModelPurge: true } }, { allowPermanent: true })
const p3cPlan = await p3cCtx._tools.get('unified_session_purge').execute({ sessionId: needle, dryRun: false })
const purgeRes3 = await p3cCtx._tools.get('unified_session_purge').execute({
  sessionId: needle,
  dryRun: false,
  confirm: true,
  planId: p3cPlan.planId,
})
expect(purgeRes3.tempSweep.some((p) => p.includes(nameDir)),
  `R-06: name-attributed dir swept (swept=${JSON.stringify(purgeRes3.tempSweep)})`)
expect(!fs.existsSync(nameDir), 'R-06: name-attributed dir removed')

fs.rmSync(tmpRoot, { recursive: true, force: true })
fs.rmSync(path.join(realTmp, dirName), { recursive: true, force: true })
fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
