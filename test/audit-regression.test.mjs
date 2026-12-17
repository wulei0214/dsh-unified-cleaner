import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { purgeSessions } from '../lib/m1-session.js'
import { normalizeConfig, apply } from '../lib/index.js'
import { createActions } from '../lib/actions.js'
import { fingerprint, fingerprintSync } from '../lib/plans.js'
import { computeCascade } from '../lib/m1-session.js'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-audit-'))
let seq = 0
function setup() {
  const home = path.join(base, String(++seq))
  process.env.DSH_HOME = home
  process.env.TEMP = process.env.TMP = path.join(home, 'tmp')
  fs.mkdirSync(process.env.TEMP, { recursive: true })
  const parent = 'session-aaaaaaaa-1111-4111-8111-111111111111'
  const child = 'bbbbbbbb-2222-4222-8222-222222222222'
  const dirs = [parent, child].map(id => path.join(home, 'sessions', 'proj', id))
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'log'), 'fixture')
  }
  return { home, parent, child, dirs }
}
after(() => fs.rmSync(base, { recursive: true, force: true }))

for (const state of [true, 'unknown']) test(`批量执行前子代理变为 ${state} 时整棵级联保留`, async () => {
  const { parent, child, dirs } = setup()
  let childChecks = 0
  let trashCalls = 0
  const result = await purgeSessions([parent], {
    listSnapshots: async () => [
      { header: { id: parent } },
      { header: { id: child, origin: 'subagent', parentSession: parent } },
    ],
    isActive: id => id === child && ++childChecks > 1 ? state : false,
    trashPaths: async paths => {
      trashCalls++
      for (const target of paths) fs.rmSync(target, { recursive: true, force: true })
      return { deleted: paths, failed: [] }
    },
  }, {
    ...normalizeConfig({}).session, dryRun: false, deletion: 'permanent',
    purgeProjectionCache: false, purgeWorkspaceAccounting: false, sweepTempOutputs: false,
  })
  assert.equal(trashCalls, 0)
  assert.equal(result.deletedSessions, 0)
  for (const dir of dirs) assert.equal(fs.existsSync(dir), true)
  assert.ok(result.skipped.some(item => item.sessionId === parent))
})

test('清理等待删除完成期间拒绝切换删除方式', async () => {
  const { parent } = setup()
  let entered
  const started = new Promise(resolve => { entered = resolve })
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const config = normalizeConfig({ deletion: 'permanent', session: {
    purgeProjectionCache: false, purgeWorkspaceAccounting: false, sweepTempOutputs: false,
  } })
  const actions = createActions(config, {
    listSnapshots: async () => [{ header: { id: parent } }], isActive: () => false,
    trashPaths: async () => { entered(); await pending; return { deleted: [], failed: [] } },
  }, () => [], { probeLayout: () => ({ ok: true }) })
  const preview = await actions.purgeSession({ sessionId: parent })
  const running = actions.purgeSession({ sessionId: parent, dryRun: false, confirm: true, planId: preview.planId })
  await started
  try {
    const changed = await actions.setMode({ deletion: 'recycle' })
    assert.equal(changed.error, 'busy')
    assert.equal(config.deletion, 'permanent')
  } finally { finish(); await running }
})

test('工作区落盘内容损坏必须报告失败且不通知移除', async () => {
  const { home, parent } = setup()
  const file = path.join(home, 'storages', 'workspace.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { archivedSessionIds: [parent] },
    tables: { workspaces: { one: { path: path.join(home, 'workspace'), sessionIds: [parent] } } },
  }))
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true })
  const tools = new Map()
  const removed = []
  const services = {
    agents: { get: () => null },
    sessionPersistence: { list: async () => [{ header: { id: parent } }] },
    workspaceRegistry: { list: () => [{ sessionIds: [parent], detachSession: async () => fs.writeFileSync(file, '{invalid') }] },
  }
  const ctx = {
    get: name => services[name], effect: fn => fn(), inject: (_deps, fn) => fn(ctx),
    tools: { register: tool => { tools.set(tool.name, tool); return () => {} } },
    emit: (name, id) => removed.push({ name, id }),
  }
  apply(ctx, { deletion: 'permanent', session: { allowModelPurge: true, sweepTempOutputs: false } })
  const tool = tools.get('unified_session_purge')
  const preview = await tool.execute({ sessionId: parent })
  const result = await tool.execute({ sessionId: parent, dryRun: false, confirm: true, planId: preview.planId })
  assert.ok(result.failed?.length > 0, JSON.stringify(result))
  assert.deepEqual(result.notified, [])
  assert.deepEqual(removed, [])
})

test('同步指纹与异步指纹一致且非空', async () => {
  const { dirs } = setup()
  const sync = fingerprintSync(dirs[0])
  assert.match(sync ?? '', /^[a-f0-9]{64}$/)
  assert.equal(sync, await fingerprint(dirs[0]))
})

test('级联父子引用的裸 UUID 与带前缀 UUID 仍能关联', () => {
  const parent = 'aaaaaaaa-1111-4111-8111-111111111111'
  const child = 'bbbbbbbb-2222-4222-8222-222222222222'
  const result = computeCascade([
    { header: { id: parent } },
    { header: { id: child, origin: 'subagent', parentSession: `session-${parent}` } },
  ], parent, 8)
  assert.deepEqual(result.included, [parent, child])
})

test('计划指纹在异步能力探测期间变化时仍拒绝执行', async () => {
  const { home } = setup()
  const target = path.join(home, 'storages', 'session_projcache', 'sessions', 'cccccccc-3333-4333-8333-333333333333.json')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'old')
  fs.utimesSync(target, new Date(0), new Date(0))
  let entered
  const started = new Promise(resolve => { entered = resolve })
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  let pause = false
  const config = normalizeConfig({ deletion: 'recycle' })
  const actions = createActions(config, {}, () => [], {
    probeLayout: () => ({ ok: true }),
    probeTrash: async () => {
      if (pause) { entered(); await pending }
      return { mode: 'recycle' }
    },
  })
  const preview = await actions.cache({ include: ['projCache'] })
  pause = true
  const running = actions.cache({ include: ['projCache'], dryRun: false, confirm: true, planId: preview.planId })
  await started
  fs.writeFileSync(target, 'changed-after-plan')
  finish()
  const result = await running
  assert.equal(result.error, 'plan-changed')
  assert.equal(fs.existsSync(target), true)
})

test('交叉级联中任一活跃根会阻断共享子代理', async () => {
  const { parent, child, dirs } = setup()
  let trashCalls = 0
  let parentChecks = 0
  const result = await purgeSessions([parent, child], {
    listSnapshots: async () => [
      { header: { id: parent } },
      { header: { id: child, origin: 'subagent', parentSession: parent } },
    ],
    isActive: id => id === parent && ++parentChecks > 2,
    trashPaths: async paths => {
      trashCalls++
      for (const target of paths) fs.rmSync(target, { recursive: true, force: true })
      return { deleted: paths, failed: [] }
    },
  }, {
    ...normalizeConfig({}).session, dryRun: false, deletion: 'permanent',
    purgeProjectionCache: false, purgeWorkspaceAccounting: false, sweepTempOutputs: false,
  })
  assert.equal(trashCalls, 0)
  assert.equal(result.deletedSessions, 0)
  for (const dir of dirs) assert.equal(fs.existsSync(dir), true)
})
