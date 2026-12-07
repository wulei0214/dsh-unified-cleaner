// 批量删除自测：批内去重、运行中跳过、非法 id 跳过、非事务逐条结果。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-batch-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const { purgeSessions } = await import('file:///F:/DSH/plugins/dsh-unified-cleaner/lib/m1-session.js')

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
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)