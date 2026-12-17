// 配置项真实生效测试（P1-1 / P1-2 / P1-3 / P1-5 / P2-2）。
// 全部在临时 DSH_HOME 上跑，不碰真实数据。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-config-'))
process.env.DSH_HOME = home
// P0-a：测试必须隔离真实 %TEMP%，避免 purgeCache(permanent) 扫描/删除用户临时目录。
const isolatedTemp = path.join(home, 'tmp')
fs.mkdirSync(isolatedTemp, { recursive: true })
process.env.TEMP = process.env.TMP = isolatedTemp
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const { normalizeConfig } = await import(new URL('../lib/index.js', import.meta.url).href)
const m1 = await import(new URL('../lib/m1-session.js', import.meta.url).href)
const { runHygiene } = await import(new URL('../lib/m3-hygiene.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const sid = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`

// —— P2-2：级联深度语义（含 root 计层）——
const R = sid(1), C = sid(2), G = sid(3)
const snaps = [
  { header: { id: R } },
  { header: { id: C, origin: 'subagent', parentSession: R } },
  { header: { id: G, origin: 'subagent', parentSession: C } },
]
const d1 = m1.computeCascade(snaps, R, 1)
expect(d1.included.length === 1 && d1.included[0] === R, 'P2-2: maxDepth=1 = root only')
expect(d1.truncated === true, 'P2-2: maxDepth=1 truncates descendants')
const d2 = m1.computeCascade(snaps, R, 2)
expect(d2.included.length === 2 && d2.included.includes(C), 'P2-2: maxDepth=2 = root + direct child')
expect(d2.truncated === true, 'P2-2: maxDepth=2 truncates grandchild')
const d3 = m1.computeCascade(snaps, R, 3)
expect(d3.included.length === 3, 'P2-2: maxDepth=3 = root + child + grandchild')
expect(d3.truncated === false, 'P2-2: maxDepth=3 not truncated')
const d8 = m1.computeCascade(snaps, R, 8)
expect(d8.included.length === 3 && d8.truncated === false, 'P2-2: maxDepth=8 covers whole tree')

// —— P1-1：三个 enabled 开关被解析（执行层门禁在 index.js 的 assertEnabled）——
const offCfg = normalizeConfig({
  session: { enabled: false },
  cache: { enabled: false },
  hygiene: { enabled: false },
})
expect(offCfg.session.enabled === false, 'P1-1: session.enabled parsed false')
expect(offCfg.cache.enabled === false, 'P1-1: cache.enabled parsed false')
expect(offCfg.hygiene.enabled === false, 'P1-1: hygiene.enabled parsed false')
const onCfg = normalizeConfig({})
expect(onCfg.session.enabled === true && onCfg.cache.enabled === true && onCfg.hygiene.enabled === true,
  'P1-1: defaults are enabled')

// —— P1-1 门禁行为：禁用时返回 module-disabled 且不执行 ——
const { assertEnabled, wantsExecute } = await import(new URL('../lib/index.js', import.meta.url).href)
const disabled = assertEnabled(offCfg, 'session')
expect(disabled?.ok === false && disabled?.error === 'module-disabled' && disabled?.module === 'session',
  'P1-1: assertEnabled blocks disabled module')
expect(assertEnabled(onCfg, 'session') === null, 'P1-1: assertEnabled passes enabled module')
expect(assertEnabled(offCfg, 'cache')?.module === 'cache', 'P1-1: cache gate')
expect(assertEnabled(offCfg, 'hygiene')?.module === 'hygiene', 'P1-1: hygiene gate')

// —— P1-2：requireExplicitConfirm 真正影响执行判断 ——
expect(normalizeConfig({}).session.requireExplicitConfirm === true, 'P1-2: default requires explicit confirm')
const strict = normalizeConfig({})
const loose = normalizeConfig({ session: { requireExplicitConfirm: false } })
expect(wantsExecute(strict, { dryRun: false, confirm: true }) === true, 'P1-2: strict + confirm=true executes')
expect(wantsExecute(strict, { dryRun: false }) === false, 'P1-2: strict without confirm does NOT execute')
expect(wantsExecute(loose, { dryRun: false }) === true, 'P1-2: loose executes on dryRun=false alone')
// 关键安全线：不传 dryRun 时（默认扫描）任何配置都不删除
expect(wantsExecute(loose, {}) === false, 'P1-2: dryRunByDefault still protects (no dryRun -> no delete)')
expect(wantsExecute(loose, { confirm: true }) === false, 'P1-2: confirm alone never executes')

// —— P1-3：tombstoneRetentionDays 解析 ——
expect(normalizeConfig({}).tombstoneRetentionDays === 30, 'P1-3: default retention 30 days')
expect(normalizeConfig({ tombstoneRetentionDays: 7 }).tombstoneRetentionDays === 7, 'P1-3: retention configurable')

// —— P1-3：墓碑过滤掉「磁盘已无、宿主仍报告」的幽灵行 ——
const GHOST = sid(90)
const dirIndex = m1.buildSessionDirIndex?.() // 若未导出则跳过该断言
const scanDeps = {
  listSnapshots: async () => [{ header: { id: GHOST } }],
  isActive: () => false,
  isArchived: () => false,
  locate: () => null,
  purgeProjCacheRow: () => ({ deleted: false }),
  detachWorkspace: () => ({ changed: false }),
  sweepTempOutputs: () => ({ swept: [], errors: [] }),
  notifyRemoved: () => {},
  recordTombstone: () => {},
  get projectKeyMap() { return new Map() },
  get tombstoneIds() { return new Set([GHOST]) },
}
const withTomb = await m1.scanSessions(scanDeps)
expect(withTomb.rows.length === 0, 'P1-3: tombstoned ghost row filtered out')
expect(withTomb.summary.filteredByTombstone === 1, 'P1-3: reports how many filtered')
const scanNoTomb = await m1.scanSessions({ ...scanDeps, get tombstoneIds() { return new Set() } })
expect(scanNoTomb.rows.length === 1, 'P1-3: without tombstone the row is visible')

// 磁盘上仍有目录时不按墓碑隐藏（真面目需用户处理）
const REAL = sid(91)
fs.mkdirSync(path.join(home, 'sessions', 'proj', REAL), { recursive: true })
const realScan = await m1.scanSessions({
  ...scanDeps,
  listSnapshots: async () => [{ header: { id: REAL } }],
  get tombstoneIds() { return new Set([REAL]) },
})
expect(realScan.rows.length === 1, 'P1-3: row with existing dir is NOT hidden by tombstone')

// —— P1-5：sweepTempOutputs 前缀由配置驱动 + 保护前缀 ——
// 通过 index.js 内部函数不可直接调用，改由 m1 注入路径验证签名透传：
// 这里验证 m1Session 把 prefixes/protectedPrefixes 透传给 deps.sweepTempOutputs。
const REAL2 = sid(92)
fs.mkdirSync(path.join(home, 'sessions', 'proj', REAL2), { recursive: true })
let capturedLimits = null
await m1.purgeSession(REAL2, {
  listSnapshots: async () => [{ header: { id: REAL2 } }],
  isActive: () => false,
  isArchived: () => false,
  locate: () => null,
  purgeProjCacheRow: () => ({ deleted: false }),
  detachWorkspace: () => ({ changed: false }),
  sweepTempOutputs: (_ids, limits) => { capturedLimits = limits; return { swept: [], errors: [] } },
  notifyRemoved: () => {},
  recordTombstone: () => {},
  get projectKeyMap() { return new Map() },
}, {
  cascadeSubagents: false,
  purgeProjectionCache: false,
  purgeWorkspaceAccounting: false,
  sweepTempOutputs: true,
  tempSweepMaxFiles: 10,
  tempSweepMaxBytes: 1000,
  tempDirs: undefined,
  tempDirPrefixes: ['dsh-custom-'],
  protectedTempPrefixes: ['dsh-acl-locks'],
  deletion: 'permanent',
  dryRun: false,
})
expect(capturedLimits !== null, 'P1-5: sweepTempOutputs called')
expect(
  JSON.stringify(capturedLimits?.prefixes) === JSON.stringify(['dsh-custom-']),
  'P1-5: prefixes passed from config',
)
expect(
  JSON.stringify(capturedLimits?.protectedPrefixes) === JSON.stringify(['dsh-acl-locks']),
  'P1-5: protected prefixes passed from config',
)

// —— P2-4：purgeCache 返回 freedBytes（按实际删除累加）——
const { purgeCache } = await import(new URL('../lib/m2-cache.js', import.meta.url).href)
const imgRoot = path.join(home, 'storages/session_projcache/sessions')
fs.mkdirSync(imgRoot, { recursive: true })
const oldFile = path.join(imgRoot, '33333333-3333-4333-8333-333333333333.json')
fs.writeFileSync(oldFile, Buffer.alloc(500))
const t = new Date(Date.now() - 30 * 86400000)
fs.utimesSync(oldFile, t, t)
const cfgPerm = normalizeConfig({ deletion: 'permanent' })
const cacheRes = await purgeCache(cfgPerm, { existingIds: new Set(), dryRun: false })
expect(cacheRes.freedBytes === 500, `P2-4: freedBytes from actually deleted items (got ${cacheRes.freedBytes})`)
expect(cacheRes.humanFreedBytes === '500 B', `P2-4: humanFreedBytes (got ${cacheRes.humanFreedBytes})`)

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
