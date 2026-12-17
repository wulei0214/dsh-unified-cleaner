// D3 / D4 回归测试。
//
// D3：「仅缓存」的会话（磁盘上已无目录，只剩投影缓存与记账）执行清理后，
//     必须记删除记录并通知前端，否则它会永远留在面板列表里，可以反复
//     「清理成功」却永不消失。
// D4：升级前留下的旧格式删除记录（{ids:[...]}，无时间戳）必须补上时间戳，
//     并按 tombstoneRetentionDays 正常过期，而不是被永久当作新鲜保留。
//
// 说明：D3 端到端走真实 plugin 装配（真实 tombstone 写入），不 mock recordTombstone，
// 否则测不到「清理后不再出现在列表里」这一关键效果。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-d34-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const plugin = await import(new URL('../lib/index.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const sid = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`

function makeCtx(snapshots) {
  const tools = new Map()
  const services = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => snapshots },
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

// —— D3：仅缓存会话 ——
const CACHE_ONLY = sid(101)
// 故意不建 sessions/ 目录，只在投影缓存里留一行
fs.writeFileSync(
  path.join(home, 'storages', 'session_projcache', 'sessions', `${CACHE_ONLY}.json`),
  JSON.stringify({ some: 'projection' }),
)

const ctx = makeCtx([{ header: { id: CACHE_ONLY } }])
plugin.apply(ctx, { session: { allowModelPurge: true } })

// 清理前：会话应在列表里
const beforeList = await ctx._tools.get('unified_session_list').execute({})
expect((beforeList.rows ?? []).some((x) => x.sessionId === CACHE_ONLY),
  'D3: cache-only session listed before cleanup')

// R-09：先预演拿计划编号，再带 planId 执行（执行只认计划内目录）
const preview = await ctx._tools.get('unified_session_purge').execute({
  sessionId: CACHE_ONLY,
  dryRun: false,
})
expect(typeof preview.planId === 'string', 'D3: preview issues a plan id')

// 执行清理（dryRun=false + confirm=true + planId，走真实 plugin 动作）
const purgeRes = await ctx._tools.get('unified_session_purge').execute({
  sessionId: CACHE_ONLY,
  dryRun: false,
  confirm: true,
  planId: preview.planId,
})
expect(purgeRes.ok === true, 'D3: cache-only purge ok')
expect(purgeRes.existed === false, 'D3: marked existed=false (no directory deleted)')
expect(!fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', `${CACHE_ONLY}.json`)),
  'D3: projection cache row removed')

const tombFile = path.join(home, 'storages', 'dsh-unified-cleaner', 'tombstones.json')
expect(fs.existsSync(tombFile), 'D3: tombstone file written by real plugin path')
const tombDoc = fs.existsSync(tombFile) ? JSON.parse(fs.readFileSync(tombFile, 'utf8')) : { entries: [] }
const tombIds = (tombDoc.entries ?? []).map((e) => e.id)
expect(tombIds.includes(CACHE_ONLY), `D3: tombstone recorded for cache-only session (got ${JSON.stringify(tombIds)})`)

// 清理后：同一 ctx 再扫描，该会话不应再出现
const afterList = await ctx._tools.get('unified_session_list').execute({})
const afterIds = (afterList.rows ?? []).map((x) => x.sessionId)
expect(!afterIds.includes(CACHE_ONLY), `D3: cache-only session no longer listed (rows=${JSON.stringify(afterIds)})`)
expect(afterList.summary.filteredByTombstone >= 1,
  `D3: filteredByTombstone reported (got ${afterList.summary.filteredByTombstone})`)

// —— D4：旧格式 {ids:[...]} 补时间戳并按保留期过期 ——
const OLD_A = sid(201)
fs.writeFileSync(tombFile, JSON.stringify({ ids: [OLD_A] }), 'utf8')
// 文件 mtime 设成 60 天前：旧格式条目没有时间戳时用它兜底
const sixtyDaysAgo = new Date(Date.now() - 60 * 86400000)
fs.utimesSync(tombFile, sixtyDaysAgo, sixtyDaysAgo)

const ctx4 = makeCtx([{ header: { id: OLD_A } }])
plugin.apply(ctx4, { tombstoneRetentionDays: 30 })
await ctx4._tools.get('unified_session_list').execute({})

const docAfter = JSON.parse(fs.readFileSync(tombFile, 'utf8'))
const entriesAfter = Array.isArray(docAfter.entries) ? docAfter.entries : []
expect(!Array.isArray(docAfter.ids), 'D4: legacy ids format rewritten to entries')
expect(entriesAfter.length === 0,
  `D4: entry older than retention expired (remaining=${JSON.stringify(entriesAfter.map((e) => e.id))})`)

// —— D4 第二例：文件新鲜时旧格式条目应补时间戳并保留 ——
const OLD_B = sid(202)
fs.writeFileSync(tombFile, JSON.stringify({ ids: [OLD_B] }), 'utf8')
const ctx5 = makeCtx([{ header: { id: OLD_B } }])
plugin.apply(ctx5, { tombstoneRetentionDays: 30 })
await ctx5._tools.get('unified_session_list').execute({})

const docNew = JSON.parse(fs.readFileSync(tombFile, 'utf8'))
const eB = (docNew.entries ?? []).find((x) => x.id === OLD_B)
expect(Boolean(eB), 'D4: fresh legacy entry kept')
expect(typeof eB?.deletedAt === 'string' && Number.isFinite(Date.parse(eB.deletedAt)),
  `D4: legacy entry got a timestamp (got ${eB?.deletedAt})`)

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
