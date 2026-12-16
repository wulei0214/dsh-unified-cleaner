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

import { canonicalSessionDir, dshHome, subpaths, readSessionTitle } from './paths.js'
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

export function apply(ctx, config) {
  const resolved = normalizeConfig(config)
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
   */
  function isActive(sessionId) {
    const agents = getAgents()
    if (!agents || typeof agents.get !== 'function') return 'unknown'
    try {
      const agent = agents.get(canonicalSessionDir(sessionId))
      if (!agent) return false
      // DSH Agent.status: 'idle' | 'running'
      if (typeof agent.status === 'string') return agent.status === 'running'
      // 兼容读不到状态的老宿主：既不放行也不谎报运行中，交给上层按未知拒绝
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  /** 会话快照：优先持久化 list()；否则退回 live store。 */
  async function listSnapshots() {
    const persistence = getPersistence()
    if (persistence && typeof persistence.list === 'function') {
      const snaps = await persistence.list()
      return snaps.map((s) => ({ header: s.header }))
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

  async function purgeProjCacheRow(sessionId,matches) {
    const id = canonicalSessionDir(sessionId)
    const file = path.join(subpaths.projCache(), `${id}.json`)
    const bare = path.join(subpaths.projCache(), `${id.replace(/^session-/u, '')}.json`)
    const files=[file,bare].filter(f=>fs.existsSync(f))
    if(files.some(f=>!matches?.(f))) return {failed:[{path:file,error:'projection-changed'}]}
    const r=await trashBatch(files,{permanent:resolved.deletion==='permanent'})
    return {deleted:r.deleted.length>0,paths:r.deleted,failed:r.failed}
  }

  async function detachWorkspace(sessionId) {
    const id = canonicalSessionDir(sessionId)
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
    const r = detachFromWorkspaceJson(id)
    return { changed: registryChanged || r.changed, registryError }
  }

  function notifyRemoved(sessionId) {
    try {
      ctx.emit('api-session/removed', canonicalSessionDir(sessionId))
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
    status() {
      return {
        stage: 'p6',
        version,
        deletion: resolved.deletion,
        dryRunByDefault: resolved.dryRunByDefault,
        dshHome: dshHome(),
        layout: { ok: layout.ok, readOnly: layout.readOnly, detail: describeLayout(layout), checks: layout.checks },
        hygieneMode: resolved.hygiene.mode,
        trashCapability: trashCapability(),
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
    mode: (args = {}) => actions.setMode(args),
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
