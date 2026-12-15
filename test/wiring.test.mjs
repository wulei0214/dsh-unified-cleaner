// T1：入口装配测试。
//
// 存在理由：此前工具注册与路由接线没有任何自动化测试保护。第三轮精简补丁的
// 第一版误删了 getWorkspacePaths()，而 npm test 依然全绿——说明入口装配完全没有
// 回归依据。本文件用最小 ctx 替身加载真实 apply()，锁定：
//   1. 6 个工具全部注册（名称 + 参数结构 + execute/render 存在）
//   2. 6 条路由全部注册
//   3. 工具 execute 与对应路由方法对同一输入返回一致结果（列表默认行数除外）
//   4. 模块被禁用时，工具与路由都返回禁用结果
//   5. 工作区路径解析（getWorkspacePaths）在装配链路中真实可用
//
// 故意删掉任意一个工具注册、或破坏 getWorkspacePaths()，本测试必须失败。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-wire-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
fs.mkdirSync(path.join(home, 'cache', 'attachments', 'request-images'), { recursive: true })

const plugin = await import(new URL('../lib/index.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

// —— 最小 ctx 替身 ——
function makeCtx({ workspacePaths = [], connection = true } = {}) {
  const tools = new Map()
  const slots = { effects: [] }
  const registry = {
    list: () => workspacePaths.map((p, i) => ({ path: p, title: `ws${i}`, sessionIds: [] })),
  }
  const services = {
    workspaceRegistry: registry,
    // 会话持久化：空库即可，装配测试不关心内容
    sessionPersistence: { list: async () => [] },
    agents: { get: () => null },
  }
  if (connection) {
    services.connection = {
      fetch: {
        registered: [],
        register(route) {
          this.registered.push(route)
          return () => {}
        },
      },
    }
  }
  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') slots.effects.push(dispose)
      return dispose
    },
    get(name) { return services[name] },
    inject(deps, fn) {
      // 只注入 connection：模拟宿主服务就绪后回调
      if (deps.includes('connection') && services.connection) fn(ctx)
    },
    emit() {},
    logger: { warn() {} },
    _tools: tools,
    _fetch: services.connection?.fetch,
  }
  return ctx
}

// —— 1) 6 个工具全部注册 ——
const ctx = makeCtx({ workspacePaths: ['F:\\ws-a', 'F:\\ws-b'] })
plugin.apply(ctx, {})

const EXPECTED_TOOLS = [
  'unified_cleaner_status',
  'unified_cache_clean',
  'unified_session_list',
  'unified_session_purge',
  'unified_workspace_hygiene',
  'unified_empty_recycle_bin',
]
expect(ctx._tools.size === EXPECTED_TOOLS.length,
  `registered ${EXPECTED_TOOLS.length} tools (got ${ctx._tools.size}: ${[...ctx._tools.keys()].join(',')})`)
for (const name of EXPECTED_TOOLS) {
  const def = ctx._tools.get(name)
  expect(Boolean(def), `tool registered: ${name}`)
  if (!def) continue
  expect(typeof def.execute === 'function', `${name}: has execute`)
  expect(typeof def.output?.render === 'function', `${name}: output.render present`)
  expect(def.parameters && def.parameters.type === 'object', `${name}: parameters is object schema`)
}

// 参数结构快照（防止无意改动对外接口）
expect(ctx._tools.get('unified_session_list').parameters.properties.limit?.type === 'number',
  'session_list: limit is number')
expect(ctx._tools.get('unified_session_purge').parameters.properties.confirm?.type === 'boolean',
  'session_purge: confirm is boolean')
expect(Array.isArray(ctx._tools.get('unified_cache_clean').parameters.properties.include?.items?.enum),
  'cache_clean: include has enum')
expect(ctx._tools.get('unified_workspace_hygiene').parameters.properties.workspacePath?.type === 'string',
  'hygiene: workspacePath is string')

// —— 2) 6 条路由全部注册 ——
const EXPECTED_ROUTES = [
  '/api/unified-cleaner/status',
  '/api/unified-cleaner/sessions',
  '/api/unified-cleaner/session/purge',
  '/api/unified-cleaner/cache',
  '/api/unified-cleaner/hygiene',
  '/api/unified-cleaner/recycle-bin',
  '/api/unified-cleaner/mode',
]
const registeredPaths = (ctx._fetch?.registered ?? []).map((r) => r.path)
expect(registeredPaths.length === EXPECTED_ROUTES.length,
  `registered ${EXPECTED_ROUTES.length} routes (got ${registeredPaths.length})`)
for (const p of EXPECTED_ROUTES) {
  expect(registeredPaths.includes(p), `route registered: ${p}`)
}

// —— 3) 工具 execute 与路由方法结果一致（列表默认行数除外）——
const routeByName = new Map((ctx._fetch?.registered ?? []).map((r) => [r.path, r]))

async function callRoute(routePath, body = {}, method = 'POST') {
  const route = routeByName.get(routePath)
  if (!route) return null
  const req = new Request(`http://localhost${routePath}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
  const res = await route.fetch(req)
  return await res.json()
}

// status：工具与路由都应报告 stage=p6 与路由注册状态
const statusTool = await ctx._tools.get('unified_cleaner_status').execute({})
const statusRoute = await callRoute('/api/unified-cleaner/status', {}, 'GET')
expect(statusTool.stage === 'p6' && statusRoute.stage === 'p6', 'status: tool & route both stage=p6')
expect(statusTool.routes.registered === true, 'status: routes reported as registered')
expect(statusRoute.routes.count === EXPECTED_ROUTES.length, 'status: route count matches')

// 会话列表：字段结构一致（默认行数允许不同）
const listTool = await ctx._tools.get('unified_session_list').execute({})
const listRoute = await callRoute('/api/unified-cleaner/sessions', {}, 'GET')
expect(JSON.stringify(Object.keys(listTool).sort()) === JSON.stringify(Object.keys(listRoute).sort()),
  'session list: tool & route return same field set')
expect(JSON.stringify(Object.keys(listTool.summary).sort()) === JSON.stringify(Object.keys(listRoute.summary).sort()),
  'session list: same summary fields')

// 缓存预演：两者都不应删除，且结构一致
const cacheTool = await ctx._tools.get('unified_cache_clean').execute({ dryRun: true })
const cacheRoute = await callRoute('/api/unified-cleaner/cache', { dryRun: true })
expect(JSON.stringify(Object.keys(cacheTool).sort()) === JSON.stringify(Object.keys(cacheRoute).sort()),
  'cache: tool & route return same field set')
expect(cacheTool.dryRun === true && cacheRoute.dryRun === true, 'cache: both dry run')

// —— 4) 模块禁用时工具与路由都返回禁用结果 ——
const offCtx = makeCtx({ workspacePaths: ['F:\\ws-a'] })
plugin.apply(offCtx, {
  session: { enabled: false },
  cache: { enabled: false },
  hygiene: { enabled: false },
})
for (const name of ['unified_session_list', 'unified_session_purge', 'unified_cache_clean', 'unified_workspace_hygiene']) {
  const r = await offCtx._tools.get(name).execute({})
  expect(r?.ok === false && r?.error === 'module-disabled', `${name}: disabled via tool`)
}
const offRouteByName = new Map((offCtx._fetch?.registered ?? []).map((r) => [r.path, r]))
async function callOffRoute(p, body = {}, method = 'POST') {
  const route = offRouteByName.get(p)
  const req = new Request(`http://localhost${p}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
  return await (await route.fetch(req)).json()
}
for (const [p, method] of [
  ['/api/unified-cleaner/sessions', 'GET'],
  ['/api/unified-cleaner/cache', 'POST'],
  ['/api/unified-cleaner/hygiene', 'POST'],
  ['/api/unified-cleaner/session/purge', 'POST'],
]) {
  const r = await callOffRoute(p, {}, method)
  expect(r?.ok === false && r?.error === 'module-disabled', `${p}: disabled via route`)
}

// —— 5) 工作区路径解析在装配链路中真实可用 ——
// getWorkspacePaths 被 hygiene 的动作依赖：workspaceRegistry 有两条路径时，
// 不传 workspacePath 的卫生扫描应覆盖这两个工作区（而不是空数组）。
const wsA = path.join(home, 'ws-a')
const wsB = path.join(home, 'ws-b')
for (const d of [wsA, wsB]) {
  fs.mkdirSync(path.join(d, 'draft'), { recursive: true })
  fs.writeFileSync(path.join(d, 'draft', 'x.tmp'), 'x')
}
const wsCtx = makeCtx({ workspacePaths: [wsA, wsB] })
plugin.apply(wsCtx, {})
const hy = await wsCtx._tools.get('unified_workspace_hygiene').execute({ dryRun: true })
expect(Array.isArray(hy.workspaces) && hy.workspaces.length === 2,
  `hygiene: getWorkspacePaths wired (workspaces=${hy.workspaces?.length})`)
expect(hy.workspaces.every((w) => w.summary.deletable.count === 1),
  'hygiene: each workspace scanned via registry paths')

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)