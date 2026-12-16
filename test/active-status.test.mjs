// 回归：宿主保留的「已加载但空闲」会话不能算运行中。
// 2026-12-16 线上表现：其他工作区已归档会话被误标运行中，复选框和删除按钮全部禁用。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-active-'))
process.env.DSH_HOME = home

const sid = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`
const IDLE = sid(1)
const RUNNING = sid(2)
const UNKNOWN = sid(3)

for (const id of [IDLE, RUNNING, UNKNOWN]) {
  fs.mkdirSync(path.join(home, 'sessions', '--F-DSH-blender-demo--', id), { recursive: true })
}
fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { archivedSessionIds: [IDLE, RUNNING, UNKNOWN] },
  tables: { workspaces: {
    'ws-blender': { title: 'blender-demo', path: 'F:\\DSH\\blender-demo', sessionIds: [IDLE, RUNNING, UNKNOWN] },
  } },
}))

const { apply } = await import('../lib/index.js')

function makeApp(agents) {
  const tools = {}
  const services = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => [IDLE, RUNNING, UNKNOWN].map((id) => ({ header: { id } })) },
    agents,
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
  return tools
}

// 模拟宿主 AgentRegistry：空闲（idle）的 Agent 仍留在注册表里，status 为 idle；未知状态缺字段。
const liveAgents = new Map([
  [IDLE, { status: 'idle' }],
  [RUNNING, { status: 'running' }],
  [UNKNOWN, {}],
])
const tools = makeApp({ get: (id) => liveAgents.get(id) })

test('扫描：已加载但空闲的归档会话不算运行中，真正在跑回合的才算', async () => {
  const r = await tools.unified_session_list.execute({ onlyArchived: true, limit: 50 })
  assert.equal(r.rows.length, 3)
  const row = Object.fromEntries(r.rows.map((x) => [x.sessionId, x]))
  assert.equal(row[IDLE].active, false)
  assert.equal(row[IDLE].activeUnknown, false)
  assert.equal(row[IDLE].archived, true)
  assert.equal(row[IDLE].workspaceTitle, 'blender-demo')
  assert.equal(row[RUNNING].active, true)
  assert.equal(row[UNKNOWN].active, false)
  assert.equal(row[UNKNOWN].activeUnknown, true)
})

test('单条预演：空闲归档会话可生成计划，运行中拒绝，状态未知按未知拒绝', async () => {
  const idle = await tools.unified_session_purge.execute({ sessionId: IDLE, dryRun: false })
  assert.notEqual(idle.ok, false)
  assert.match(idle.planId ?? '', /^ucp_/)
  assert.equal(idle.blockers?.length ?? 0, 0)

  const running = await tools.unified_session_purge.execute({ sessionId: RUNNING, dryRun: false })
  assert.equal(running.ok, false)
  assert.equal(running.error, 'session-active')

  const unknown = await tools.unified_session_purge.execute({ sessionId: UNKNOWN, dryRun: false })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error, 'unknown-existence')
})

test('批量预演：空闲项进入结果，运行中/未知项跳过', async () => {
  const r = await tools.unified_session_purge.execute({ sessionIds: [IDLE, RUNNING, UNKNOWN], dryRun: false })
  assert.notEqual(r.ok, false)
  assert.deepEqual((r.results ?? []).map((x) => x.sessionId), [IDLE])
  const reasons = Object.fromEntries((r.skipped ?? []).map((x) => [x.sessionId, x.reason]))
  assert.equal(reasons[RUNNING], 'session-active')
  assert.equal(reasons[UNKNOWN], 'unknown-existence')
})

test('面板：不再出现「沿用上次预演参数重新预演」，状态未知有单独文案', () => {
  const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('沿用上次预演参数重新预演'))
  assert.ok(!src.includes('lastPreview'))
  assert.ok(src.includes('activeUnknown'))
  assert.ok(src.includes('状态未知'))
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
