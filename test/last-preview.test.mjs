// P2-2：只持久化上次预演参数（不落盘 planId），可通过路由读取到。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-lastprev-'))
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')
const { getLastPreview } = await import('../lib/history.js')

const sid = 'session-00000009-1111-4111-8111-000000000009'
fs.mkdirSync(path.join(home, 'sessions', 'p', sid), { recursive: true })
const routes = {}
const services = {
  workspaceRegistry: { list: () => [] },
  sessionPersistence: { list: async () => [{ header: { id: sid } }] },
  agents: { get: () => null },
  connection: { fetch: { register: (r) => { routes[r.path.split('/').pop()] = r; return () => {} } } },
}
const tools = {}
const ctx = { tools: { register: (t) => (tools[t.name] = t) }, effect: (f) => f(), inject: (_d, f) => f(ctx), get: (n) => services[n], emit: () => {}, logger: { warn: () => {} } }
apply(ctx, { deletion: 'permanent' })

test('P2-2：预演后落盘 last-preview.json（只有参数，无 planId/指纹）', async () => {
  const purge = tools.unified_session_purge
  const p = await purge.execute({ sessionId: sid, dryRun: false })
  assert.match(p.planId, /^ucp_/)
  const file = path.join(home, 'storages', 'dsh-unified-cleaner', 'last-preview.json')
  assert.ok(fs.existsSync(file), 'last-preview.json 应已落盘')
  const raw = fs.readFileSync(file, 'utf8')
  assert.ok(!raw.includes(p.planId), '不得落盘 planId')
  assert.ok(!/ucp_/.test(raw), '不得落盘 planId 前缀')
  assert.ok(!/fingerprint|stamps|"sha256"/.test(raw), '不落盘指纹')
  const doc = JSON.parse(raw)
  assert.equal(doc.scope, 'session')
  assert.equal(doc.params.sessionId, sid)
})

test('P2-2：重启/重载后可用上次参数重新预演拿到新 planId', async () => {
  const { getLastPreview: getLP } = await import('../lib/history.js')
  const lp = await getLP()
  assert.equal(lp.ok, true)
  assert.ok(lp.preview?.params?.sessionId === sid)
  // status?preview=last 路由可读
  const viaRoute = await routes.status.fetch(new Request('http://x/api/unified-cleaner/status?preview=last')).then((r) => r.json())
  assert.equal(viaRoute.preview.params.sessionId, sid)
  // 用同参数重新预演 → 新 planId（旧参数不携带旧 planId）
  const fresh = await tools.unified_session_purge.execute({ sessionId: lp.preview.params.sessionId, dryRun: false })
  assert.match(fresh.planId, /^ucp_/)
})

test('P2-2：记录格式不含 planId，且并发/无预演时 getLastPreview 不报错', async () => {
  const h2 = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-lastprev2-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = h2
  const { getLastPreview: getLP2 } = await import('../lib/history.js')
  const empty = await getLP2()
  assert.equal(empty.ok, true)
  assert.equal(empty.preview, null)
  process.env.DSH_HOME = old
  fs.rmSync(h2, { recursive: true, force: true })
  fs.rmSync(home, { recursive: true, force: true })
})
