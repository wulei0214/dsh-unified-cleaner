// 批量删除自测：批内去重、运行中跳过、非法 id 跳过、非事务逐条结果。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-batch-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const { purgeSessions } = await import(new URL('../lib/m1-session.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => {
  if (!c) {
    console.error('FAIL:', m)
    fails++
  } else console.log('ok:', m)
}

const sid = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`
const A = sid(1)
const B = sid(2)
const C = sid(3)
const ACTIVE = sid(4)

for (const id of [A, B, C, ACTIVE]) {
  const d = path.join(home, 'sessions', 'proj', id)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'session.v4.jsonl.zstd'), 'x'.repeat(100))
}

const deps = {
  // 真实运行时 list() 来自持久化：已删会话不再出现。按磁盘存在性模拟。
  listSnapshots: async () =>
    [A, B, C, ACTIVE]
      .filter((id) => fs.existsSync(path.join(home, 'sessions', 'proj', id)))
      .map((id) => ({ header: { id } })),
  isActive: (id) => id.toLowerCase() === ACTIVE.toLowerCase(),
  purgeProjCacheRow: () => ({ deleted: false }),
  detachWorkspace: () => ({ changed: false }),
  sweepTempOutputs: () => ({ swept: [], errors: [] }),
  notifyRemoved: () => {},
  recordTombstone: () => {},
}
const opts = {
  cascadeSubagents: true,
  maxCascadeDepth: 8,
  purgeProjectionCache: true,
  purgeWorkspaceAccounting: false,
  sweepTempOutputs: false,
  deletion: 'permanent',
}

// 1) dry-run
const plan = await purgeSessions([A, B, C, ACTIVE], deps, { ...opts, dryRun: true })
expect(plan.ok === true, 'dryRun ok')
expect(plan.dryRun === true, 'dryRun flag')
expect(plan.results.length === 3, `3 plannable (got ${plan.results.length})`)
expect(plan.skipped.some((s) => s.reason === 'session-active'), 'active skipped')
expect(fs.existsSync(path.join(home, 'sessions', 'proj', A)), 'dryRun keeps files')

// 2) 非法 id + 重复
const mixed = await purgeSessions([A, '../../etc', A, B, C, ACTIVE], deps, { ...opts, dryRun: true })
expect(mixed.skipped.some((s) => s.reason === 'invalid-session-id'), 'invalid id skipped')
expect(mixed.skipped.some((s) => s.reason === 'duplicate'), 'duplicate deduped')

// 3) 真执行
const real = await purgeSessions([A, B, C, ACTIVE], deps, { ...opts, dryRun: false })
expect(real.ok === true, 'batch ok')
expect(real.deletedSessions === 3, `deleted 3 sessions (got ${real.deletedSessions})`)
expect(real.failedSessions === 0, 'no failures')
expect(!fs.existsSync(path.join(home, 'sessions', 'proj', A)), 'A removed')
expect(!fs.existsSync(path.join(home, 'sessions', 'proj', B)), 'B removed')
expect(!fs.existsSync(path.join(home, 'sessions', 'proj', C)), 'C removed')
expect(fs.existsSync(path.join(home, 'sessions', 'proj', ACTIVE)), 'ACTIVE kept')
expect(real.freedBytes > 0, 'freedBytes counted')

// 4) 幂等：再删一次
const again = await purgeSessions([A, B], deps, { ...opts, dryRun: false })
expect(again.deletedSessions === 0, 'repeat batch deletes nothing new')

fs.rmSync(home, { recursive: true, force: true })

// —— P-1 回归：批量删除只调用一次删除函数，且各会话统计与逐个删除一致 ——
// 原先 purgeSession 对每个会话各调用一次 trashPaths，每次同步启动一个 PowerShell
// 子进程（实测 415–432 ms），批量 50 个会话仅启动就约 21 秒、界面全程冻结。
const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-batch-p1-'))
process.env.DSH_HOME = home2
fs.mkdirSync(path.join(home2, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home2, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const m1b = await import(new URL('../lib/m1-session.js', import.meta.url).href)
const { trashPaths: realTrash } = await import(new URL('../lib/trash.js', import.meta.url).href)

const ids2 = [sid(11), sid(12), sid(13), sid(14)]
for (const id of ids2) {
  const d = path.join(home2, 'sessions', 'proj', id)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'session.v4.jsonl.zstd'), 'x'.repeat(200))
}

let trashCallCount = 0
let trashBatchSizes = []
const deps2 = {
  listSnapshots: async () =>
    ids2
      .filter((id) => fs.existsSync(path.join(home2, 'sessions', 'proj', id)))
      .map((id) => ({ header: { id } })),
  isActive: () => false,
  purgeProjCacheRow: () => ({ deleted: false }),
  detachWorkspace: () => ({ changed: false }),
  sweepTempOutputs: () => ({ swept: [], errors: [] }),
  notifyRemoved: () => {},
  recordTombstone: () => {},
  // 计数器包装真实删除：验证整批只调用一次，且一次拿到全部目录
  trashPaths: (paths, opts) => {
    trashCallCount += 1
    trashBatchSizes.push(paths.length)
    return realTrash(paths, opts)
  },
}
const opts2 = {
  cascadeSubagents: true,
  maxCascadeDepth: 8,
  purgeProjectionCache: false,
  purgeWorkspaceAccounting: false,
  sweepTempOutputs: false,
  deletion: 'permanent',
}

const batchRun = await m1b.purgeSessions(ids2, deps2, { ...opts2, dryRun: false })
expect(trashCallCount === 1, `P-1: trashPaths called exactly once for batch (got ${trashCallCount})`)
expect(trashBatchSizes[0] === ids2.length, `P-1: single call carried all ${ids2.length} dirs (got ${trashBatchSizes[0]})`)
expect(batchRun.trashCalls === 1, 'P-1: report.trashCalls === 1')
expect(batchRun.deletedSessions === ids2.length, `P-1: deletedSessions=${ids2.length} (got ${batchRun.deletedSessions})`)
expect(batchRun.failedSessions === 0, 'P-1: no failed sessions')
expect(batchRun.freedBytes > 0, 'P-1: freedBytes aggregated')
for (const id of ids2) {
  expect(!fs.existsSync(path.join(home2, 'sessions', 'proj', id)), `P-1: ${id.slice(0, 16)} removed`)
}

// 预演模式不调用删除
trashCallCount = 0
const dry2 = await m1b.purgeSessions([sid(21), sid(22)], deps2, { ...opts2, dryRun: true })
expect(trashCallCount === 0, 'P-1: dry run makes no trash call')
expect(dry2.dryRun === true, 'P-1: dry run flag preserved')
expect(dry2.results.every((r) => (r.plan ?? []).length === 0), 'P-1: dry run plans nothing for missing dirs')

fs.rmSync(home2, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)