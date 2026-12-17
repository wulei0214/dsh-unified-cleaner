// routes.js 的假 ctx 自测：验证 connection 可用时注册、不可用时明确报未注册。
const { registerRoutes } = await import(new URL('../lib/routes.js', import.meta.url).href)

let fails = 0
const expect = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); fails++ } else console.log('ok:', msg)
}

const registered = []
function fakeCtx(withConnection) {
  return {
    get(name) {
      if (name !== 'connection') return undefined
      if (!withConnection) return undefined
      return {
        fetch: {
          register(route) {
            registered.push(route)
            return () => {}
          },
        },
      }
    },
  }
}

// 1) 无 connection：明确报告未注册，不抛错
const r1 = registerRoutes(fakeCtx(false), {})
expect(r1.registered === false, 'no connection -> registered:false')
expect(typeof r1.dispose === 'function', 'no connection -> safe dispose')
expect(registered.length === 0, 'no connection -> nothing registered')

// 2) 有 connection：6 条路由全部注册（永久删除模式路由已移除）
const r2 = registerRoutes(fakeCtx(true), {
  status: () => ({}),
  listSessions: async () => ({}),
  purgeSession: async () => ({}),
  cache: async () => ({}),
  hygiene: async () => ({}),
})
expect(r2.registered === true, 'with connection -> registered:true')
expect(r2.count === 6, `registered 6 routes (got ${r2.count})`)
const paths = registered.map((r) => r.path).sort()
expect(paths.includes('/api/unified-cleaner/status'), 'has status route')
expect(paths.includes('/api/unified-cleaner/sessions'), 'has sessions route')
expect(paths.includes('/api/unified-cleaner/session/purge'), 'has purge route')
expect(paths.includes('/api/unified-cleaner/cache'), 'has cache route')
expect(paths.includes('/api/unified-cleaner/hygiene'), 'has hygiene route')
expect(paths.includes('/api/unified-cleaner/recycle-bin'), 'has recycle-bin route')
expect(!paths.includes('/api/unified-cleaner/mode'), 'mode route removed')

// 3) 每条路由都声明了 methods 与 fetch
expect(registered.every((r) => Array.isArray(r.methods) && typeof r.fetch === 'function'),
  'every route has methods + fetch')

// 4) dispose 可调用
await r2.dispose()
expect(true, 'dispose callable')

console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
