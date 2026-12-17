// 0.12.2：移除永久删除模式切换，产品入口固定回收站删除。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-recycle-only-'))
process.env.DSH_HOME = home
const { apply, normalizeConfig } = await import('../lib/index.js')
const { createActions } = await import('../lib/actions.js')
const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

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

test('旧配置写 permanent 也被强制回收站，状态仍返回 recycle', async () => {
  const ctx = mkCtx()
  apply(ctx, { deletion: 'permanent' })
  const status = await ctx._routes.status.fetch(new Request('http://x/api/unified-cleaner/status')).then((r) => r.json())
  assert.equal(status.deletion, 'recycle')
  assert.equal(normalizeConfig({ deletion: 'permanent' }, { allowPermanent: false }).deletion, 'recycle')
})

test('永久删除模式接口和路由已移除', async () => {
  const ctx = mkCtx()
  apply(ctx, {})
  assert.equal(ctx._routes.mode, undefined)
  const paths = Object.keys(ctx._routes)
  assert.equal(paths.includes('mode'), false)
  const createActionsSrc = fs.readFileSync(new URL('../lib/actions.js', import.meta.url), 'utf8')
  assert.doesNotMatch(createActionsSrc, /async setMode\s*\(/)
  assert.equal(typeof createActions(normalizeConfig({}), {}, () => []).setMode, 'undefined')
})

test('请求体不能把删除方式改成 permanent，未确认时仍只预演', async () => {
  const ctx = mkCtx()
  apply(ctx, { hygiene: { mode: 'report' } })
  const r = await ctx._routes.hygiene.fetch(new Request('http://x/api/unified-cleaner/hygiene', {
    method: 'POST', body: JSON.stringify({ dryRun: true, deletion: 'permanent' }),
  })).then((x) => x.json())
  assert.equal(r.dryRun, true)
  assert.notEqual(r.mode, 'permanent')
})

test('面板没有永久删除切换及“仅本次运行生效”说明，回收站清空按钮无省略号', () => {
  assert.doesNotMatch(clientSrc, /切换到永久删除|仅本次运行生效|切回回收站|确认切换/)
  assert.doesNotMatch(clientSrc, /API\.mode/)
  assert.match(clientSrc, /删除进系统回收站（可还原）/)
  assert.match(clientSrc, /'清空回收站'/)
  assert.doesNotMatch(clientSrc, /高风险操作…/)
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
