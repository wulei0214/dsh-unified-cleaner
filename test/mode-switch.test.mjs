// P2-1：面板删除方式开关（方案 C，内存态；重启回落配置默认）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-mode-'))
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')

function mkCtx() {
  const routes = {}
  const services = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => [] },
    agents: { get: () => null },
    connection: { fetch: { register: (r) => { routes[r.path.split('/').pop()] = r; return () => {} } } },
  }
  const ctx = {
    tools: { register: () => () => {} }, effect: (f) => f(), inject: (_d, f) => f(ctx),
    get: (n) => services[n], emit: () => {}, logger: { warn: () => {} }, _routes: routes,
  }
  return ctx
}
const call = async (ctx, body) => {
  const res = await ctx._routes.mode.fetch(new Request('http://x/api/unified-cleaner/mode', { method: 'POST', body: JSON.stringify(body) }))
  return { status: res.status, body: await res.json() }
}
const status = async (ctx) => (await ctx._routes.status.fetch(new Request('http://x/api/unified-cleaner/status'))).json()

test('P2-1：非法删除模式被拒绝', async () => {
  const ctx = mkCtx()
  apply(ctx, {})
  const r = await call(ctx, { deletion: 'nuke' })
  assert.equal(r.status, 400)
  assert.equal(r.body.ok, false)
  assert.equal(r.body.error, 'invalid-mode')
  assert.equal((await status(ctx)).deletion, 'recycle')
})

test('P2-1：切换到 permanent 需要确认词「永久删除」', async () => {
  const ctx = mkCtx()
  apply(ctx, {})
  const missing = await call(ctx, { deletion: 'permanent' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error, 'confirm-text-required')
  assert.equal((await status(ctx)).deletion, 'recycle')
  const ok = await call(ctx, { deletion: 'permanent', confirmText: '永久删除' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.deletion, 'permanent')
  assert.equal((await status(ctx)).deletion, 'permanent')
})

test('P2-1：切换后 status 返回新模式，且切回 recycle 无需确认词', async () => {
  const ctx = mkCtx()
  apply(ctx, {})
  await call(ctx, { deletion: 'permanent', confirmText: '永久删除' })
  assert.equal((await status(ctx)).deletion, 'permanent')
  const back = await call(ctx, { deletion: 'recycle' })
  assert.equal(back.status, 200)
  assert.equal((await status(ctx)).deletion, 'recycle')
})

test('P2-1：模块重新 apply 后回落配置默认（纯内存态、不持久）', async () => {
  const ctx1 = mkCtx()
  apply(ctx1, { deletion: 'recycle' })
  await call(ctx1, { deletion: 'permanent', confirmText: '永久删除' })
  assert.equal((await status(ctx1)).deletion, 'permanent')
  const ctx2 = mkCtx()
  apply(ctx2, { deletion: 'recycle' })
  assert.equal((await status(ctx2)).deletion, 'recycle')
  // 配置默认 permanent 时，重启后仍是配置值，不会回到 recycle
  const ctx3 = mkCtx()
  apply(ctx3, { deletion: 'permanent' })
  assert.equal((await status(ctx3)).deletion, 'permanent')
})

test('P2-1：删除路由绝不接受请求体 deletion 覆盖（只信 resolved.deletion）', async () => {
  // hygiene 请求体带 deletion 不应改变执行模式：未确认时仍预演
  const ctx = mkCtx()
  apply(ctx, { deletion: 'recycle', hygiene: { mode: 'report' } })
  const r = await ctx._routes.hygiene.fetch(new Request('http://x/api/unified-cleaner/hygiene', {
    method: 'POST', body: JSON.stringify({ dryRun: true, deletion: 'permanent' }),
  })).then((x) => x.json())
  assert.equal(r.dryRun, true)
  assert.notEqual(r.mode, 'permanent')

  fs.rmSync(home, { recursive: true, force: true })
})
