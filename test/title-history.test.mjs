// P2-3：清理记录带会话标题（删除前采集），主会话 loc/title 不再为 null；超长标题截断。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-title-rec-'))
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')
const { listRecords, cleanTitle } = await import('../lib/history.js')
const { appendRecord } = await import('../lib/history.js')

const sid = 'session-00000001-1111-4111-8111-000000000001'
const child = 'session-00000002-1111-4111-8111-000000000002'
const dir = path.join(home, 'sessions', 'p')
fs.mkdirSync(path.join(dir, sid), { recursive: true })
fs.mkdirSync(path.join(dir, child), { recursive: true })
const proj = path.join(home, 'storages', 'session_projcache', 'sessions')
fs.mkdirSync(proj, { recursive: true })
const writeTitle = (id, title) => fs.writeFileSync(path.join(proj, `${id}.json`), JSON.stringify({ record: { rows: { title: { ver: 1, seq: 1, val: title } } } }))
writeTitle(sid, '清理插件开发与回归测试')
writeTitle(child, '子代理会话标题')
fs.mkdirSync(path.join(home, 'storages'), { recursive: true })
fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
  tables: { workspaces: { w1: { path: 'F:\\w', title: '项目工作区', sessionIds: [sid, child] } } },
  global: { archivedSessionIds: [sid], pinnedSessionIds: [] },
}))

function mkCtx() {
  const tools = {}
  const services = {
    workspaceRegistry: { list: () => [{ path: 'F:\\w', title: '项目工作区', sessionIds: [sid, child] }] },
    sessionPersistence: { list: async () => [{ header: { id: sid } }, { header: { id: child, origin: 'subagent', parentSession: sid } }] },
    agents: { get: () => null },
  }
  const ctx = { tools: { register: (t) => (tools[t.name] = t) }, effect: (f) => f(), inject: (_d, f) => f(ctx), get: (n) => services[n], emit: () => {}, logger: { warn: () => {} } }
  return { ctx, tools }
}

test('P2-3：cleanTitle 去控制字符/换行并截断 120 字符', () => {
  assert.equal(cleanTitle('a\nb\tc'), 'a b c')
  assert.equal(cleanTitle(null), null)
  assert.equal(cleanTitle('  '), null)
  const long = cleanTitle('x'.repeat(200))
  assert.equal(long.length, 121) // 120 + 省略号
  assert.ok(long.endsWith('…'))
})

test('P2-3：单条清理记录含主会话 title、workspaceId 与归档状态（不再 loc:null）', async () => {
  const { ctx, tools } = mkCtx()
apply(ctx, { deletion: 'permanent', session: { allowModelPurge: true } }, { allowPermanent: true })
  const purge = tools.unified_session_purge
  const p = await purge.execute({ sessionId: sid, dryRun: false })
  const done = await purge.execute({ sessionId: sid, dryRun: false, confirm: true, planId: p.planId })
  assert.equal(done.ok, true)
  const [rec] = await listRecords()
  assert.equal(rec.kind, 'session')
  const main = rec.workspaceSnapshot.find((x) => x.sessionId === sid)
  assert.ok(main, '主会话应在 workspaceSnapshot 中')
  assert.equal(main.workspaceId, 'w1')
  assert.equal(main.archived, true)
  assert.equal(main.title, '清理插件开发与回归测试')
  const sub = rec.workspaceSnapshot.find((x) => x.sessionId === child)
  assert.ok(sub, '级联子会话也应有记录')
  assert.equal(sub.title, '子代理会话标题')
})

test('P2-3：sanitize 仍丢弃白名单外字段，title 超长被截断，旧记录可读', async () => {
  const h2 = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-title-old-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = h2
  await appendRecord({ opId: 'oldrec', kind: 'session', paths: [], ids: [sid], workspaceSnapshot: [{ sessionId: sid, workspaceId: 'w', archived: false, pinned: false }] })
  await appendRecord({ opId: 'longrec', kind: 'session', paths: [], ids: [sid], hiddenField: 'SECRET', workspaceSnapshot: [{ sessionId: sid, workspaceId: 'w', title: 'y'.repeat(300) }] })
  const rows = await listRecords()
  const old = rows.find((x) => x.opId === 'oldrec')
  assert.ok(old, '旧记录可读不报错')
  assert.equal(old.workspaceSnapshot[0].title, undefined)
  const long = rows.find((x) => x.opId === 'longrec')
  assert.equal(long.workspaceSnapshot[0].title.length, 121)
  assert.ok(!JSON.stringify(long).includes('SECRET'), '白名单外字段仍被丢弃')
  process.env.DSH_HOME = oldHome
  fs.rmSync(h2, { recursive: true, force: true })
  fs.rmSync(home, { recursive: true, force: true })
})
