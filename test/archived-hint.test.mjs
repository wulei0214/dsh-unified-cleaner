// N5：onlyArchived 过滤提示统计（过滤前 total / archivedHidden；默认值不变）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-arch-'))
process.env.DSH_HOME = home
const { createActions } = await import('../lib/actions.js')
const { normalizeConfig } = await import('../lib/index.js')
const { apply } = await import('../lib/index.js')

const ids = ['session-00000001-1111-4111-8111-000000000001', 'session-00000002-1111-4111-8111-000000000002', 'session-00000003-1111-4111-8111-000000000003']
for (const id of ids) fs.mkdirSync(path.join(home, 'sessions', 'p', id), { recursive: true })
// 第 1 个归档、第 2 个归档、第 3 个未归档
const workspace = { tables: { workspaces: { w1: { path: 'F:\\w', sessionIds: ids } } }, global: { archivedSessionIds: [ids[0], ids[1]] } }
fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify(workspace))

const tools = {}
const services = {
  workspaceRegistry: { list: () => [{ path: 'F:\\w', sessionIds: ids }] },
  sessionPersistence: { list: async () => ids.map((id) => ({ header: { id } })) },
  agents: { get: () => null },
}
const ctx = { tools: { register: (t) => (tools[t.name] = t) }, effect: (f) => f(), inject: (_d, f) => f(ctx), get: (n) => services[n], emit: () => {}, logger: { warn: () => {} } }
apply(ctx, {})
const api = createActions(normalizeConfig({}), {}, () => [])
// 直接用完整 apply 的 unified_session_list（它接了真实的 workspace-index locate/isArchived）
const list = (args) => tools.unified_session_list.execute(args)

test('N5：onlyArchived=1 时响应含 total/archivedHidden 且数值正确', async () => {
  const r = await list({ onlyArchived: true })
  assert.equal(r.rows.length, 2)
  assert.equal(r.summary.total, 3)
  assert.equal(r.summary.archivedHidden, 1)
  assert.equal(r.summary.count, 2)
})

test('N5：onlyArchived=0 时 archivedHidden=0，total=count', async () => {
  const r = await list({ onlyArchived: false })
  assert.equal(r.rows.length, 3)
  assert.equal(r.summary.total, 3)
  assert.equal(r.summary.archivedHidden, 0)
  assert.equal(r.summary.count, 3)
})

test('N5：全部会话都已归档时 archivedHidden=0（提示隐藏）', async () => {
  const cur = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
  cur.global.archivedSessionIds = [...ids]
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify(cur))
  // 重新 apply 一个全新的 ctx 读到新文件
  const liveTools = {}
  const liveCtx = { tools: { register: (t) => (liveTools[t.name] = t) }, effect: (f) => f(), inject: (_d, f) => f(liveCtx), get: (n) => services[n], emit: () => {}, logger: { warn: () => {} } }
  apply(liveCtx, {})
  const none = await liveTools.unified_session_list.execute({ onlyArchived: true })
  assert.equal(none.rows.length, 3)
  assert.equal(none.summary.archivedHidden, 0)
  assert.equal(none.summary.total, 3)
  fs.rmSync(home, { recursive: true, force: true })
})
