/**
 * 供客户端面板调用的 Host fetch 路由。
 *
 * 通过 ctx.connection.fetch.register 注册：Host 统一执行 Origin/认证校验，
 * 只允许 owner peer 调用，插件不自行判断来源。
 */

import { emptyRecycleBin, emptyRecycleBinCount, openRecycleBin } from './trash.js'

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

async function readJson(request) {
  try {
    const text = await request.text()
    const parsed=text ? JSON.parse(text) : {}
    return parsed && typeof parsed==='object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} api 由 index.js 提供的业务函数集合
 */
export function registerRoutes(ctx, api) {
  const connection = ctx.get('connection')
  if (!connection || !connection.fetch) {
    return { registered: false, reason: 'connection service unavailable', dispose: () => {} }
  }

  const routes = [
    {
      path: '/api/unified-cleaner/status',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url)
        // R-08：清理记录与恢复检查共用 status 通道，避免再加路由
        if (url.searchParams.get('history') === '1') {
          const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
          return json({ ok: true, records: await api.history({ limit }) })
        }
        const restore = url.searchParams.get('restore')
        if (restore) return json({ ok: true, opId: restore, ...(await api.restore(restore)) })
        const jobId = url.searchParams.get('jobId')
        if (jobId) return json({ ok: true, ...api.jobStatus(jobId) })
        if (url.searchParams.get('overview') === '1') return json(await api.overview())
        return json(await api.status())
      },
    },
    {
      path: '/api/unified-cleaner/sessions',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url)
        const onlyArchived = url.searchParams.get('onlyArchived') === '1'
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
        return json(await api.listSessions({ onlyArchived, limit }))
      },
    },
    {
      path: '/api/unified-cleaner/session/purge',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJson(request)
        if (!body) return json({ok:false,error:'invalid-json',dryRun:true},400)
        // R-17：请求停止后续处理（不中断正在执行的文件操作）
        if (body.cancel) return json({ ok: true, ...api.jobCancel(body.cancel) })
        return json(await api.purgeSession(body))
      },
    },
    {
      path: '/api/unified-cleaner/cache',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = request.method === 'POST' ? await readJson(request) : {dryRun:true}
        if (!body) return json({ok:false,error:'invalid-json',dryRun:true},400)
        return json(await api.cache(body))
      },
    },
    {
      path: '/api/unified-cleaner/hygiene',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = request.method === 'POST' ? await readJson(request) : {dryRun:true}
        if (!body) return json({ok:false,error:'invalid-json',dryRun:true},400)
        return json(await api.hygiene(body))
      },
    },
    {
      path: '/api/unified-cleaner/recycle-bin',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = request.method === 'POST' ? await readJson(request) : {dryRun:true}
        if (!body) return json({ok:false,error:'invalid-json',dryRun:true},400)
        if (body.open === true) return json({dryRun:true,...await (api.openBin ?? openRecycleBin)()})
        // R-12：清空整个系统回收站是全局不可逆操作，后端也必须要求确认词，
        // 只靠面板拦不住 —— 直接 POST {confirm:true} 否则就能绕过。
        if (body.confirm === true) {
          if (body.confirmText !== '清空') {
            return json({
              ok: false,
              dryRun: true,
              error: 'confirm-text-required',
              hint: '清空系统回收站需要 confirmText 为「清空」。',
            }, 400)
          }
          return json({ ok: true, dryRun: false, ...await emptyRecycleBin() })
        }
        const probe = await emptyRecycleBinCount()
        if (probe.ok === false) {
          return json({ ok: false, dryRun: true, error: probe.error ?? 'recycle-bin-unavailable', hint: '无法读取系统回收站。' }, 503)
        }
        return json({ ok: true, dryRun: true, items: probe.items })
      },
    },
    {
      // P2-1：面板删除方式开关（方案 C，内存态；重启回落配置默认）。
      path: '/api/unified-cleaner/mode',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJson(request)
        if (!body) return json({ ok: false, error: 'invalid-json' }, 400)
        const result = await api.mode(body)
        return json(result, result.ok ? 200 : 400)
      },
    },
  ]

  const disposers = routes.map((route) => connection.fetch.register(route))
  return {
    registered: true,
    count: routes.length,
    dispose: () => {
      for (const d of disposers) {
        try {
          Promise.resolve(d()).catch(() => {})
        } catch {
          /* ignore */
        }
      }
    },
  }
}
