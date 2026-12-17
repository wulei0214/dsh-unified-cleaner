// P1-3：单条清理只起一次删除子进程（合并 trashBatch），并保留失败隔离。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { purgeSession } from '../lib/m1-session.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-onetrash-'))
process.env.DSH_HOME = home
const sid = (n) => `session-00000000-1111-4111-8111-${String(n).padStart(12, '0')}`
const root = sid(1)
const c1 = sid(2)
const c2 = sid(3)
const dir = (id) => path.join(home, 'sessions', 'proj', id)
for (const id of [root, c1, c2]) {
  fs.mkdirSync(dir(id), { recursive: true })
  fs.writeFileSync(path.join(dir(id), 'x'), 'x')
}

const opts = {
  cascadeSubagents: true, maxCascadeDepth: 8, dryRun: false,
  purgeProjectionCache: false, purgeWorkspaceAccounting: false, sweepTempOutputs: false,
  deletion: 'permanent',
}

test('单条清理只起一次 trashPaths 调用，且一次传入全部计划目录', async () => {
  const calls = []
  const deps = {
    listSnapshots: async () => [
      { header: { id: root } },
      { header: { id: c1, origin: 'subagent', parentSession: root } },
      { header: { id: c2, origin: 'subagent', parentSession: c1 } },
    ],
    isActive: () => false,
    trashPaths: async (paths) => {
      calls.push([...paths])
      // 模拟移入回收站：目录确实离开原位
      for (const p of paths) fs.rmSync(p, { recursive: true, force: true })
      return { deleted: [...paths], failed: [] }
    },
    purgeProjCacheRow: () => ({ deleted: false }),
    detachWorkspace: () => ({ changed: false }),
    sweepTempOutputs: () => ({ swept: [], errors: [] }),
    notifyRemoved: () => {},
    recordTombstone: () => {},
    get projectKeyMap() { return new Map() },
  }
  const r = await purgeSession(root, deps, opts)
  assert.equal(r.ok, true)
  assert.equal(calls.length, 1, `单条清理应只调用一次删除（实际 ${calls.length} 次）`)
  assert.equal(calls[0].length, 3)
  assert.equal(r.deleted.length, 3)
})

test('合并调用失败时按目录归因，失败项不清理关联数据（R-05）', async () => {
  // 重新建目录用于失败场景
  for (const id of [root, c1, c2]) {
    fs.mkdirSync(dir(id), { recursive: true })
    fs.writeFileSync(path.join(dir(id), 'x'), 'x')
  }
  const calls = []
  const deps = {
    listSnapshots: async () => [
      { header: { id: root } },
      { header: { id: c1, origin: 'subagent', parentSession: root } },
      { header: { id: c2, origin: 'subagent', parentSession: c1 } },
    ],
    isActive: () => false,
    trashPaths: async (paths) => {
      calls.push([...paths])
      fs.renameSync(dir(c1), path.join(home, 'moved-c1'))
      return { deleted: [dir(c1)], failed: [{ path: dir(root), error: 'locked' }, { path: dir(c2), error: 'locked' }] }
    },
    purgeProjCacheRow: () => ({ deleted: false }),
    detachWorkspace: () => ({ changed: false }),
    sweepTempOutputs: () => ({ swept: [], errors: [] }),
    notifyRemoved: () => {},
    recordTombstone: () => {},
    get projectKeyMap() { return new Map() },
  }
  const r = await purgeSession(root, deps, opts)
  assert.equal(calls.length, 1)
  assert.equal(r.deleted.length, 1)
  assert.ok(r.deleted.includes(dir(c1)))
  assert.equal(r.failed.length, 2)
  assert.ok(r.failed.some((f) => f.path === dir(root) && f.error === 'locked'))
  assert.ok(r.failed.some((f) => f.path === dir(c2) && f.error === 'locked'))
  assert.ok(fs.existsSync(dir(root)), '失败目录必须保留')
  assert.ok(fs.existsSync(dir(c2)), '失败目录必须保留')
})
