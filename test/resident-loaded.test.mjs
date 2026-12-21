// 回归：宿主内存里仍持有（已加载未运行）的会话要单独成一态。
// 2026-12-21 线上表现：已归档会话在面板显示「状态未知」，勾选框与删除按钮全部禁用，
// 只能重启 DSH 才能清掉；根因是「已加载未运行」被并进了 unknown。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-resident-'))
process.env.DSH_HOME = home

const sid = (n) => `session-${String(n).padStart(8, '0')}-2222-4222-8222-${String(n).padStart(12, '0')}`
const ARCHIVED = sid(1)      // 已归档 + 宿主仍加载：应可删
const OPEN = sid(2)          // 未归档 + 宿主仍加载：应保持禁用
const RUNNING = sid(3)       // 正在跑回合：应拒绝
const UNKNOWN = sid(4)       // 宿主状态读不到：应保持拒绝
const ALL = [ARCHIVED, OPEN, RUNNING, UNKNOWN]

for (const id of ALL) {
  fs.mkdirSync(path.join(home, 'sessions', '--F-DSH-blender-demo--', id), { recursive: true })
}
fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { archivedSessionIds: [ARCHIVED, RUNNING, UNKNOWN] },
  tables: { workspaces: {
    'ws-blender': { title: 'blender-demo', path: 'F:\\DSH\\blender-demo', sessionIds: ALL },
  } },
}))

const { apply } = await import('../lib/index.js')

const tools = {}
const resident = new Set([ARCHIVED, OPEN])
const services = {
  workspaceRegistry: { list: () => [] },
  sessionPersistence: { list: async () => ALL.map((id) => ({ header: { id } })) },
  // 模拟宿主 AgentRegistry：只有 RUNNING 在跑；UNKNOWN 读状态就抛错。
  agents: {
    get: (id) => {
      if (id === UNKNOWN) throw new Error('host agents unavailable')
      return { status: id === RUNNING ? 'running' : 'idle' }
    },
  },
  // 宿主会话仓库：已加载的会话对象仍在内存里（归档不会卸载）。
  sessions: { get: (id) => (resident.has(id) ? { id } : undefined) },
}
const ctx = {
  tools: { register: (t) => { tools[t.name] = t; return () => {} } },
  effect: (f) => f(),
  inject: (_deps, f) => f(ctx),
  get: (n) => services[n],
  emit: () => {},
  logger: { warn: () => {} },
}
apply(ctx, { deletion: 'recycle' })

test('扫描：宿主仍加载的单列 resident，不再并进状态未知', async () => {
  const r = await tools.unified_session_list.execute({ onlyArchived: false, limit: 50 })
  const row = Object.fromEntries(r.rows.map((x) => [x.sessionId, x]))
  assert.equal(row[ARCHIVED].resident, true)
  assert.equal(row[ARCHIVED].activeUnknown, false)
  assert.equal(row[ARCHIVED].active, false)
  assert.equal(row[ARCHIVED].archived, true)
  assert.equal(row[OPEN].resident, true)
  assert.equal(row[OPEN].archived, false)
  assert.equal(row[RUNNING].active, true)
  assert.equal(row[RUNNING].resident, false)
  assert.equal(row[UNKNOWN].activeUnknown, true)
  assert.equal(row[UNKNOWN].resident, false)
})

test('已归档且仅宿主加载：可以预演并执行删除', async () => {
  const preview = await tools.unified_session_purge.execute({ sessionId: ARCHIVED, dryRun: false })
  assert.notEqual(preview.ok, false)
  assert.match(preview.planId ?? '', /^ucp_/)
  assert.equal(preview.blockers?.length ?? 0, 0)
})

test('未归档但宿主仍加载：拒绝删除并给出 session-loaded', async () => {
  const r = await tools.unified_session_purge.execute({ sessionId: OPEN, dryRun: false })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'session-loaded')
})

test('运行中与状态未知仍然拒绝', async () => {
  const running = await tools.unified_session_purge.execute({ sessionId: RUNNING, dryRun: false })
  assert.equal(running.ok, false)
  assert.equal(running.error, 'session-active')
  const unknown = await tools.unified_session_purge.execute({ sessionId: UNKNOWN, dryRun: false })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error, 'unknown-existence')
})

test('批量：已归档 resident 进入结果，未归档 resident 按 session-loaded 跳过', async () => {
  const r = await tools.unified_session_purge.execute({ sessionIds: [ARCHIVED, OPEN], dryRun: false })
  assert.notEqual(r.ok, false)
  assert.deepEqual((r.results ?? []).map((x) => x.sessionId), [ARCHIVED])
  const reasons = Object.fromEntries((r.skipped ?? []).map((x) => [x.sessionId, x.reason]))
  assert.equal(reasons[OPEN], 'session-loaded')
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
