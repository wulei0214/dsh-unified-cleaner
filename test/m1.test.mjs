// M1 与会话/记账逻辑的假 DSH_HOME 自测。不触碰真实数据。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-m1-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj-a'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages'), { recursive: true })

const m1 = await import(new URL('../lib/m1-session.js', import.meta.url).href)
const wi = await import(new URL('../lib/workspace-index.js', import.meta.url).href)

let fails = 0
function expect(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); fails++ } else console.log('ok:', msg)
}

const id = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`

// 建日志目录 + 投影缓存行
function mkSession(sid) {
  const dir = path.join(home, 'sessions', 'proj-a', sid)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x'.repeat(1000))
  fs.writeFileSync(
    path.join(home, 'storages', 'session_projcache', 'sessions', `${sid}.json`),
    '{}',
  )
  return dir
}

const ROOT = id(1)
const CHILD = id(2)
const GRAND = id(3)
const OTHER = id(9)
mkSession(ROOT)
mkSession(CHILD)
mkSession(GRAND)
mkSession(OTHER)

// 快照：root 有 child，child 有 grand
const snapshots = [
  { header: { id: ROOT, cwd: 'C:\\w', parentSession: undefined } },
  { header: { id: CHILD, cwd: 'C:\\w', origin: 'subagent', parentSession: ROOT } },
  { header: { id: GRAND, cwd: 'C:\\w', origin: 'subagent', parentSession: CHILD } },
  { header: { id: OTHER, cwd: 'C:\\w' } },
]

// —— computeCascade ——
const cas = m1.computeCascade(snapshots, ROOT, 8)
expect(cas.included.length === 3, 'cascade includes root+child+grand')
expect(!cas.truncated, 'cascade not truncated at depth 8')

const casTrunc = m1.computeCascade(snapshots, ROOT, 2)
expect(casTrunc.truncated === true, 'cascade truncated at depth 2')
expect(!casTrunc.included.includes(GRAND), 'depth-2 cascade excludes grandchild')

// —— workspace.json 准备 ——
const wsFile = path.join(home, 'storages', 'workspace.json')
fs.writeFileSync(
  wsFile,
  JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: [ROOT, OTHER], pinnedSessionIds: [CHILD] },
    tables: { workspaces: { 'ws-1': { path: 'C:\\w', title: 'w', sessionIds: [ROOT, CHILD, OTHER] } } },
  }),
)

const loc = wi.locateInWorkspaceJson(ROOT, wsFile)
expect(loc && loc.workspaceId === 'ws-1' && loc.archived === true, 'locate finds membership+archived')

// —— purgeSession dryRun ——
let activeSet = new Set()
const deps = {
  // 真实运行时 list() 来自持久化：已删会话不再出现。这里按磁盘存在性模拟。
  listSnapshots: async () =>
    snapshots.filter((s) =>
      fs.existsSync(path.join(home, 'sessions', 'proj-a', s.header.id)),
    ),
  isActive: (sid) => activeSet.has(sid),
  purgeProjCacheRow: (sid) => {
    const f = path.join(home, 'storages', 'session_projcache', 'sessions', `${sid}.json`)
    if (fs.existsSync(f)) { fs.rmSync(f); return { deleted: true } }
    return { deleted: false }
  },
  detachWorkspace: (sid) => wi.detachFromWorkspaceJson(sid, wsFile),
  sweepTempOutputs: () => ({ swept: [], errors: [] }),
  notifyRemoved: () => {},
  recordTombstone: () => {},
}
const opts = {
  cascadeSubagents: true,
  maxCascadeDepth: 8,
  purgeProjectionCache: true,
  purgeWorkspaceAccounting: true,
  sweepTempOutputs: true,
  tempSweepMaxFiles: 2000,
  tempSweepMaxBytes: 268435456,
  dryRun: true,
  deletion: 'permanent',
}

const dry = await m1.purgeSession(ROOT, deps, opts)
expect(dry.ok && dry.dryRun === true, 'dryRun ok')
expect(dry.plan.length === 3, 'dryRun plan has 3 dirs')
expect(fs.existsSync(path.join(home, 'sessions', 'proj-a', ROOT)), 'dryRun keeps dirs')

// —— 运行中拒绝：预检整棵级联 ——
activeSet = new Set([GRAND])
const activeRes = await m1.purgeSession(ROOT, deps, { ...opts, dryRun: false })
expect(activeRes.ok === false && activeRes.error === 'session-active', 'active grandchild blocks whole purge')
expect(fs.existsSync(path.join(home, 'sessions', 'proj-a', ROOT)), 'active blocks: root dir untouched')
expect(fs.existsSync(path.join(home, 'sessions', 'proj-a', CHILD)), 'active blocks: child dir untouched')
activeSet = new Set()

// —— 真正执行（permanent 仅用于测试）——
const real = await m1.purgeSession(ROOT, deps, { ...opts, dryRun: false })
expect(real.ok && real.dryRun === false, 'real purge ok')
expect(real.deleted.length === 3, `deleted 3 dirs (got ${real.deleted.length})`)
expect(!fs.existsSync(path.join(home, 'sessions', 'proj-a', ROOT)), 'root dir removed')
expect(!fs.existsSync(path.join(home, 'sessions', 'proj-a', CHILD)), 'child dir removed')
expect(!fs.existsSync(path.join(home, 'sessions', 'proj-a', GRAND)), 'grandchild dir removed')
expect(fs.existsSync(path.join(home, 'sessions', 'proj-a', OTHER)), 'unrelated session kept')
expect(real.projRows === 3, `purged 3 projcache rows (got ${real.projRows})`)
expect(fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', `${OTHER}.json`)), 'unrelated projcache kept')
expect(real.wsRefs >= 1, 'workspace refs changed')

// 记账应已清掉 root/child
const doc = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
const all = [
  ...doc.global.archivedSessionIds,
  ...doc.global.pinnedSessionIds,
  ...Object.values(doc.tables.workspaces).flatMap((w) => w.sessionIds),
].map((x) => x.toLowerCase())
expect(!all.includes(ROOT.toLowerCase()), 'workspace.json: root ref removed')
expect(!all.includes(CHILD.toLowerCase()), 'workspace.json: child ref removed')
expect(all.includes(OTHER.toLowerCase()), 'workspace.json: unrelated ref kept')

// —— 幂等：再删一次 ——
const again = await m1.purgeSession(ROOT, deps, { ...opts, dryRun: false })
expect(again.ok && again.existed === false, 'repeat purge idempotent (existed:false)')

// —— 非法 id ——
const bad = await m1.purgeSession('../../etc/passwd', deps, opts)
expect(bad.ok === false && bad.error === 'invalid-session-id', 'invalid id rejected')

// —— 符号链接拒绝 ——
const SYM = id(50)
const symDir = path.join(home, 'sessions', 'proj-a', SYM)
try {
  fs.symlinkSync(path.join(home, 'sessions', 'proj-a', OTHER), symDir, 'junction')
  const symSnap = [...snapshots, { header: { id: SYM } }]
  const symRes = await m1.purgeSession(SYM, { ...deps, listSnapshots: async () => symSnap }, { ...opts, dryRun: false })
  expect(symRes.ok === false && symRes.error === 'symlink-refused', 'symlink refused')
} catch (e) {
  console.log('skip symlink test (privilege):', e.message)
}

// —— P1-4 契约：只通知实际删除成功的 id（纯函数，可精确锁定部分失败语义）——
expect(
  JSON.stringify(m1.selectNotifiableIds(['a', 'b', 'c'], new Set(['a', 'c']))) === JSON.stringify(['a', 'c']),
  'P1-4: partial failure -> only successful ids notified',
)
expect(m1.selectNotifiableIds(['a', 'b'], new Set()).length === 0, 'P1-4: all failed -> notify nobody')
expect(m1.selectNotifiableIds(['a'], new Set(['a'])).length === 1, 'P1-4: all succeeded -> notify all')

// —— P1-4 端到端：成功路径下 notified 与实际删除集合一致 ——
const ROOT2 = id(60)
const CHILD2 = id(61)
mkSession(ROOT2)
mkSession(CHILD2)
const snap2 = [
  { header: { id: ROOT2 } },
  { header: { id: CHILD2, origin: 'subagent', parentSession: ROOT2 } },
]
const notifiedIds = []
const deps2 = {
  ...deps,
  listSnapshots: async () =>
    snap2.filter((s) => fs.existsSync(path.join(home, 'sessions', 'proj-a', s.header.id))),
  notifyRemoved: (sid) => notifiedIds.push(sid),
}
const okRun = await m1.purgeSession(ROOT2, deps2, { ...opts, dryRun: false })
expect(okRun.deleted.length === 2, `P1-4: both deleted (got ${okRun.deleted.length})`)
expect(
  notifiedIds.length === 2 && notifiedIds.every((sid) => [ROOT2, CHILD2].includes(sid)),
  `P1-4: notified exactly the 2 deleted ids (got ${notifiedIds.length})`,
)

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
