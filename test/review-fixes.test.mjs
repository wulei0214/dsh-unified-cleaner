// 独立代码审查（WorkBuddy，2026-12-14）发现的四个缺陷的回归测试。
// 每个用例在修复前的代码上都是失败的，修复后才通过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-review-'))
process.env.DSH_HOME = home
// P0-a：隔离真实 %TEMP%，冲突/独占目录只建在本夹具内。
const isolatedTemp = path.join(home, 'tmp')
fs.mkdirSync(isolatedTemp, { recursive: true })
process.env.TEMP = process.env.TMP = isolatedTemp
const { apply } = await import('../lib/index.js')
const jobs = await import('../lib/jobs.js')
const history = await import('../lib/history.js')

const uuid = () => crypto.randomUUID()
const sid = () => `session-${uuid()}`
const sessionDir = (id) => path.join(home, 'sessions', 'p', id)
const projRow = (id) => path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)

function ctxWith(headers) {
  const tools = {}
  const services = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => headers.map((id) => ({ header: { id } })) },
    agents: { get: () => null },
  }
  const ctx = { tools: { register: (t) => (tools[t.name] = t) }, effect: (f) => f(), inject: (_, f) => f(ctx), get: (n) => services[n] }
apply(ctx, { deletion: 'permanent', session: { allowModelPurge: true } }, { allowPermanent: true })
  return tools
}

async function waitJob(jobId) {
  for (let i = 0; i < 500; i += 1) {
    const st = jobs.getJob(jobId)
    if (st && st.done) return st
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('job timeout')
}

// —— 1. 临时目录冲突检测：内容同时提到别的现存会话时必须禁删 ——
test('临时目录：名字可证归属但内容提到别的现存会话 → 冲突禁删', async () => {
  const a = sid()
  const b = sid()
  fs.mkdirSync(sessionDir(a), { recursive: true })
  fs.mkdirSync(sessionDir(b), { recursive: true })
  const tmp = os.tmpdir()
  const made = []
  const mk = (name, content) => {
    const dir = path.join(tmp, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'out.txt'), content)
    made.push(dir)
    return dir
  }
  // 名字带 A、内容同时提到 B：汇总报告引用多个会话的典型场景
  const conflictDir = mk(`dsh-subprocess-${a}`, `汇总：${a} 与 ${b}`)
  // 名字不带任何会话 id、内容同时提到 A 和 B：同样禁删，而不是进待确认
  const contentOnlyDir = mk(`dsh-subprocess-mixed-${uuid()}`, `${a} ... ${b}`)
  // 对照：名字带 A、内容只提到 A，应正常清扫
  const ownDir = mk(`dsh-subprocess-${a}-own`, `${a}`)
  try {
    const purge = ctxWith([a, b]).unified_session_purge
    const preview = await purge.execute({ sessionId: a, dryRun: false })
    const r = await purge.execute({ sessionId: a, dryRun: false, confirm: true, planId: preview.planId })
    assert.ok(r.tempConflicts.some((c) => c.path === conflictDir), `应报告冲突：${JSON.stringify(r.tempConflicts)}`)
    assert.ok(fs.existsSync(conflictDir), '冲突目录必须保留')
    assert.ok(!r.tempSweep.includes(conflictDir), '冲突目录不得被清扫')
    assert.ok(r.tempConflicts.some((c) => c.path === contentOnlyDir), '仅内容同时提及多个会话也应判为冲突')
    assert.ok(fs.existsSync(contentOnlyDir), '内容冲突目录必须保留')
    assert.ok(!r.tempReview.some((x) => x.path === contentOnlyDir), '冲突目录不进待确认')
    assert.ok(r.tempSweep.includes(ownDir), `只提到自身的目录应正常清扫：${JSON.stringify(r.tempSweep)}`)
  } finally {
    for (const d of made) fs.rmSync(d, { recursive: true, force: true })
  }
})

// —— 2. 后台批量清理也必须写清理记录 ——
test('后台批量清理执行后写入清理记录', async () => {
  const ids = [sid(), sid(), sid()]
  for (const id of ids) fs.mkdirSync(sessionDir(id), { recursive: true })
  const purge = ctxWith(ids).unified_session_purge
  const preview = await purge.execute({ sessionIds: ids, dryRun: false })
  const started = await purge.execute({ sessionIds: ids, dryRun: false, confirm: true, planId: preview.planId, async: true })
  assert.match(started.jobId, /^ucj_/)
  const st = await waitJob(started.jobId)
  assert.equal(st.state, 'done')
  assert.equal(st.result.deletedSessions, 3)
  const records = await history.listRecords()
  const rec = records.find((x) => x.kind === 'session' && x.ids.includes(ids[0]))
  assert.ok(rec, '后台批量清理必须留下清理记录')
  assert.equal(rec.ids.length, 3)
  assert.equal(rec.paths.length, 3)
  assert.equal(rec.result, 'ok')
})

// —— 3. 清理计划必须绑定会话 id（仅缓存会话没有目录，路径约束管不到） ——
test('执行时换成预演之外的仅缓存会话 → 被计划拒绝', async () => {
  const x = sid()
  const y = sid()
  fs.mkdirSync(sessionDir(x), { recursive: true })
  fs.mkdirSync(path.dirname(projRow(y)), { recursive: true })
  fs.writeFileSync(projRow(y), '{}')
  const purge = ctxWith([x, y]).unified_session_purge

  // 批量：Y 不在预演清单内 → 跳过，关联数据不动
  const p1 = await purge.execute({ sessionIds: [x], dryRun: false })
  const batch = await purge.execute({ sessionIds: [y], dryRun: false, confirm: true, planId: p1.planId })
  assert.equal(batch.results.length, 0, '计划外会话不得执行')
  assert.ok(batch.skipped.some((s) => s.sessionId === y && s.reason === 'not-in-plan'), JSON.stringify(batch.skipped))
  assert.ok(fs.existsSync(projRow(y)), '计划外的仅缓存会话的投影缓存行必须保留')

  // 单条：Y 不在预演清单内 → plan-mismatch
  const p2 = await purge.execute({ sessionId: x, dryRun: false })
  const single = await purge.execute({ sessionId: y, dryRun: false, confirm: true, planId: p2.planId })
  assert.equal(single.ok, false)
  assert.equal(single.error, 'plan-mismatch')
  assert.ok(fs.existsSync(projRow(y)), '计划外的仅缓存会话的投影缓存行必须保留')

  // 对照：Y 经过自己的预演后可以正常清理
  const p3 = await purge.execute({ sessionIds: [y], dryRun: false })
  const ok = await purge.execute({ sessionIds: [y], dryRun: false, confirm: true, planId: p3.planId })
  assert.equal(ok.results.length, 1)
  assert.ok(!fs.existsSync(projRow(y)), '预演过的仅缓存会话应正常清理')
  const rec = (await history.listRecords()).find((r) => r.ids.includes(y))
  assert.ok(rec, '仅缓存会话清理后同样写入清理记录')
})

// —— 4. AI 工具参数表必须声明 planId ——
test('三个两段式工具的参数表声明了 planId', () => {
  const tools = ctxWith([])
  for (const name of ['unified_session_purge', 'unified_cache_clean', 'unified_workspace_hygiene']) {
    const def = tools[name]
    assert.ok(def, `${name} 已注册`)
    assert.equal(def.parameters.additionalProperties, false)
    assert.equal(def.parameters.properties.planId?.type, 'string', `${name} 的参数表必须声明 planId`)
    assert.equal(def.parameters.properties.confirm?.type, 'boolean', `${name} 的参数表必须声明 confirm`)
  }
})
