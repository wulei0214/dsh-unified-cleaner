/**
 * dsh-unified-cleaner — Host 入口。
 *
 * 三个模块：
 *   M1 会话深度清理（m1-session.js）
 *   M2 磁盘缓存清理（m2-cache.js）
 *   M3 工作区临时文件卫生（m3-hygiene.js）
 *
 * 全部为可选依赖：缺少某个服务时对应能力降级或报错，但不影响插件激活。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  dshHome,
  readSessionTitle,
  normalizeSessionId,
  sessionIdVariants,
  hasSessionId,
  projectionCacheFiles,
  projCacheFileOf,
} from './paths.js'
import { purgeSession } from './m1-session.js'
import { detachFromWorkspaceJson, locateInWorkspaceJson, buildProjectKeyMap } from './workspace-index.js'
import { trashBatch, trashCapability } from './trash.js'
import { registerRoutes } from './routes.js'
import { normalizeConfig } from './config.js'
import { createActions } from './actions.js'
import { registerTools } from './tools.js'
import { tombstones } from './tombstone.js'
import { probeLayout, describeLayout } from './compat.js'
import { listRecords, restoreCheck } from './history.js'
import { sweepTempOutputs } from './temp-sweep.js'

export { normalizeConfig }
export { wantsExecute, assertEnabled, disabledResult } from './actions.js'

export const name = 'dsh-unified-cleaner'

/** 全是可选：缺任何一个都不该让插件激活失败。 */
export const inject = ['tools']

// ---------------------------------------------------------------- apply

export function apply(ctx, config, options = {}) {
  // 产品路径固定回收站：即使旧配置写了 deletion: permanent 也忽略；options 仅供测试夹具清理。
  const resolved = normalizeConfig(config, { allowPermanent: options.allowPermanent === true })
  // R-19：装配时探测一次宿主布局；不通过则全局只读（只扫描，不删除）
  const layout = probeLayout()

  const getSessionsStore = () => ctx.get('sessions')
  const getPersistence = () => ctx.get('sessionPersistence')
  const getAgents = () => ctx.get('agents')
  const getRegistry = () => ctx.get('workspaceRegistry')

  /**
   * 活跃判定：只有宿主 Agent 正在执行回合才算运行中。
   *
   * 宿主会把打开过的会话保留在 agents 注册表里（之后状态变为 idle），
   * 因此不能把「agents.get() 有值」等同于运行中，否则任何打开过、
   * 甚至已归档的会话都会被永久标成运行中而无法删除。
   *
   * 返回值区分四态：
   *   true       正在执行回合（含 job/子代理/定时任务这类活动信号）
   *   false      宿主不持有，磁盘可安全删除
   *   'resident' 宿主内存里仍持有该 Session，但没有在跑（归档不会卸载它）
   *   'unknown'  读不到宿主状态（服务缺失或报错），未知即拒绝
   *
   * 'resident' 与 'unknown' 必须分开：前者是「空闲但未卸载」，重启 DSH 后自然消失，
   * 已归档的这类会话删除是安全的；把它并进 unknown 会让归档会话永久变灰，
   * 既不给原因也不给出路（2026-12-21 线上表现）。
   */
  async function isActive(sessionId) {
    const agents = getAgents()
    if (!agents || typeof agents.get !== 'function') return 'unknown'
    try {
      let unknown = false
      for (const id of sessionIdVariants(sessionId)) {
        const agent = agents.get(id)
        if (!agent) continue
        // DSH Agent.status: 'idle' | 'running'
        if (agent.status === 'running') return true
        if (typeof agent.status !== 'string') unknown = true
      }
      // DSH 0.3 的权威活动信号包含 turn/job/subagent/schedule，比 Agent.status 更完整。
      if (typeof ctx.waterfall === 'function') {
        const activity = await ctx.waterfall(
          'workspace/session-activity',
          { sessionId: normalizeSessionId(sessionId) },
          () => Promise.resolve([]),
        )
        if (Array.isArray(activity) && activity.length > 0) return true
      } else if (typeof agents.list === 'function') {
        // 无瀑布接口时退回显式检查运行中的后代 Agent。
        const targets = new Set(sessionIdVariants(sessionId))
        for (const agent of agents.list()) {
          if (agent?.status !== 'running') continue
          if (hasSessionId(targets, agent.id) || hasSessionId(targets, agent.session?.header?.id)) return true
          let header = agent.session?.header
          for (let depth = 0; header && depth < 64; depth++) {
            const parent = header.parentSession
            if (!parent) break
            if (hasSessionId(targets, parent)) return true
            header = agents.get?.(parent)?.session?.header
          }
        }
      }
      if (unknown) return 'unknown'
      // 宿主仍持有 Session 对象：卸载能力属于加载方（enter() 的 detach），插件拿不到。
      // 这里只报告「已加载未运行」，是否允许删除由上层按归档状态决定。
      const sessions = getSessionsStore()
      if (sessions && typeof sessions.get === 'function') {
        for (const id of sessionIdVariants(sessionId)) {
          if (sessions.get(id)) return 'resident'
        }
      }
      return false
    } catch {
      return 'unknown'
    }
  }

  /** 会话快照：优先持久化 list()；否则退回 live store。 */
  async function listSnapshots() {
    const persistence = getPersistence()
    if (persistence && typeof persistence.list === 'function') {
      const snaps = await persistence.list()
      return snaps.map((s) => ({ header: s.header, location: s.location, sizeBytes: s.sizeBytes }))
    }
    const store = getSessionsStore()
    if (store && typeof store.list === 'function') {
      return store.list().map((sess) => ({ header: sess.header }))
    }
    // R-20：两个宿主入口都不可用时不假装「没有会话」——调用方必须能区分
    // 「确实为空」与「读不到」。前者可以清空，后者必须拒绝删除。
    throw new Error('session service unavailable')
  }

  function isArchived(sessionId) {
    const loc = locateInWorkspaceJson(sessionId)
    return Boolean(loc?.archived)
  }

  function locate(sessionId) {
    return locateInWorkspaceJson(sessionId)
  }

  async function purgeProjCacheRow(sessionId, matches, deletion = resolved.deletion, verifyPaths) {
    const files = projectionCacheFiles(sessionId)
    if(files.some(f=>!matches?.(f))) return {failed:[{path:files.find(f=>!matches?.(f)) ?? projCacheFileOf(sessionId),error:'projection-changed'}]}
    if (verifyPaths && !(await verifyPaths(files))) return { failed: files.map((file) => ({ path: file, error: 'plan-changed' })) }
    const r=await trashBatch(files,{permanent:deletion==='permanent'})
    return {deleted:r.deleted.length>0,paths:r.deleted,failed:r.failed}
  }

  async function detachWorkspace(sessionId) {
    const id = normalizeSessionId(sessionId)
    let changed = false
    let registryChanged = false
    let registryError = null
    const registry = getRegistry()
    if (registry) {
      try {
        const ws = registry
          .list()
          .find((w) => w.sessionIds?.some((x) => String(x).toLowerCase() === id))
        // 必须 await：注册表写的是内存权威态并会回写 workspace.json，
        // fire-and-forget 会和下面的落盘兜底竞争，把刚摘掉的 id 又写回来。
        if (ws && typeof ws.detachSession === 'function') {
          await ws.detachSession(id)
          registryChanged = true
        }
        if (typeof registry.unpinSession === 'function') await registry.unpinSession(id)
        if (typeof registry.unarchiveSession === 'function') await registry.unarchiveSession(id)
      } catch (error) {
        // 注册表不可用时仍继续走文件兜底，但要如实回报
        registryError = String(error?.message ?? error)
      }
    }
    // 落盘兜底（原子写）：覆盖 Host 未运行或注册表未收录的情况
    try {
      const r = detachFromWorkspaceJson(id)
      return { changed: registryChanged || r.changed, registryError: registryError ?? r.reason ?? null }
    } catch (error) {
      return {
        changed: registryChanged,
        registryError: registryError ?? String(error?.message ?? error),
        diskError: String(error?.message ?? error),
      }
    }
  }

  function notifyRemoved(sessionId) {
    try {
      ctx.emit('api-session/removed', normalizeSessionId(sessionId))
    } catch {
      /* ignore */
    }
  }

  const {recordTombstone, activeTombstoneIds} = tombstones(resolved)
  const sessionDeps = {
    trashPaths:trashBatch,
    listSnapshots,
    isActive,
    isArchived,
    locate,
    readSessionTitle,
    purgeProjCacheRow,
    detachWorkspace,
    sweepTempOutputs,
    notifyRemoved,
    recordTombstone,
    // 每次扫描重建：工作区会增删改，缓存一次会失真
    get projectKeyMap() {
      return buildProjectKeyMap()
    },
    // P1-3：未过期墓碑集合，扫描时过滤已删会话的残留条目
    get tombstoneIds() {
      return activeTombstoneIds()
    } }

  function getWorkspacePaths() {
    const paths = []
    const registry = getRegistry()
    if (registry && typeof registry.list === 'function') {
      try {
        for (const ws of registry.list()) {
          if (typeof ws.path === 'string') paths.push(ws.path)
        }
      } catch {
        /* ignore */
      }
    }
    return paths
  }

  const actions=createActions(resolved,sessionDeps,getWorkspacePaths,{layout})
  // 客户端面板调用的 fetch 路由。
  // 必须等 connection 服务就绪再注册：apply 执行时它可能还没挂载，
  // 直接 ctx.get('connection') 会拿到 undefined，路由就静默丢失，
  // 面板请求于是落到未知路径并收到纯文本 not found。
  const routeState = { registered: false, reason: 'not attempted' }
  const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
  registerTools(ctx,resolved,actions,routeState,{layout,version})
  const routeApi = {
    async status() {
      let current = layout
      try { current = probeLayout() } catch { current = { ok: false, readOnly: true, checks: [] } }
      return {
        stage: 'p6',
        version,
        deletion: resolved.deletion,
        dryRunByDefault: resolved.dryRunByDefault,
        dshHome: dshHome(),
        layout: { ok: current.ok, readOnly: current.readOnly, detail: describeLayout(current), checks: current.checks },
        hygieneMode: resolved.hygiene.mode,
        trashCapability: await trashCapability(),
        routes: {
          registered: routeState.registered,
          count: routeState.count ?? 0,
          reason: routeState.reason ?? null },
        modules: {
          session: resolved.session.enabled,
          cache: resolved.cache.enabled,
          hygiene: resolved.hygiene.enabled } }
    },
    // 面板一屏能看更多行，默认上限与模型工具不同（50 / 200），行为与此前一致
    listSessions: (args = {}) => actions.listSessions(args, 200),
    purgeSession: actions.purgeSession,
    cache: actions.cache,
    hygiene: actions.hygiene,
    history: (args = {}) => listRecords({...args,keepFiles:resolved.history.keepFiles}),
    restore: (opId) => restoreCheck(opId),
    jobStatus: (jobId) => actions.jobStatus(jobId),
    jobCancel: (jobId) => actions.jobCancel(jobId),
    overview: () => actions.overview(),
  }
  ctx.inject(['connection'], (cctx) => {
    const r = registerRoutes(cctx, routeApi)
    Object.assign(routeState, r)
    // 注册成功后不再保留「未尝试」这类初期原因，否则状态里会同时出现
    // registered:true 与 reason:'not attempted'，读起来自相矛盾
    if (r.registered) routeState.reason = null
    if (!r.registered) {
      ctx.logger?.warn?.(
        `dsh-unified-cleaner: fetch routes NOT registered (${r.reason}); the panel cannot load data.`,
      )
    }
    return r.dispose ?? (() => {})
  })
}
