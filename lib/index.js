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
  canonicalSessionDir,
  dshHome,
  existingSessionIds,
  humanBytes,
  sizeOf,
  subpaths,
  tempRoot,
} from './paths.js'
import { purgeCache, scanCache } from './m2-cache.js'
import { purgeSession, purgeSessions, scanSessions, classifyPurgeResult } from './m1-session.js'
import { runHygiene } from './m3-hygiene.js'
import { detachFromWorkspaceJson, locateInWorkspaceJson, buildProjectKeyMap } from './workspace-index.js'
import { trashPaths, emptyRecycleBin, emptyRecycleBinCount } from './trash.js'
import { registerRoutes } from './routes.js'

export const name = 'dsh-unified-cleaner'

/** 全是可选：缺任何一个都不该让插件激活失败。 */
export const inject = ['tools']

import {normalizeConfig} from './config.js'
import {createActions} from './actions.js'
import {registerTools} from './tools.js'
import {tombstones} from './tombstone.js'
import {probeLayout, describeLayout} from './compat.js'
export {normalizeConfig}
export {wantsExecute,assertEnabled,disabledResult} from './actions.js'
// ---------------------------------------------------------------- temp sweep

/**
 * 临时目录归属分级（R-06）。
 *
 * 旧实现「只要目录里某个文件提到这个会话 id 就删整个目录」，风险在于：
 * 提到 ≠ 属于。一份汇总报告同时引用多个会话时，清掉其中一个是错的。
 *
 * 现在分四级，只有前两级允许自动删除：
 *   - name：目录名里带这个会话 id（`dsh-spill-<id>` 这类），可证明归属；
 *   - metadata：宿主元数据标记（当前版本没有，预留）；
 *   - content-only：仅内容提及 → 只进 review 桶，不自动删；
 *   - conflict：内容同时提及别的活跃会话 → 禁删。
 */
function sweepTempOutputs(sessionIds, limits) {
  const root = tempRoot()
  const needles = sessionIds.map((id) => String(id).toLowerCase())
  const swept = []
  const errors = []
  const review = []
  const conflicts = []
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { swept, errors, review, conflicts }
  }
  const prefixes = Array.isArray(limits.prefixes) && limits.prefixes.length > 0
    ? limits.prefixes
    : ['dsh-spill-', 'dsh-subprocess-', 'dsh-workspace-changes-']
  const protectedPrefixes = Array.isArray(limits.protectedPrefixes) ? limits.protectedPrefixes : []
  let sweptFiles = 0
  let sweptBytes = 0
  // 其它已知会话：用于冲突判定（比「活跃」更保守——任何别的已知会话引用就禁删）。
  // 只读一次目录树，不在每个目录上重复枚举。
  const otherKnown = limits.activeIds instanceof Set
    ? limits.activeIds
    : (() => {
        const all = existingSessionIds()
        for (const id of needles) all.delete(id)
        return all
      })()

  // P-3：只读取文件前 2 MB 判断归属，不把整个文件（最大 32 MB）读成字符串再切片；
// 同时递归子目录（有深度上限），避免只扫第一层导致子目录内容漏判。
  const SCAN_HEAD_BYTES = 2 * 1024 * 1024
  const SINGLE_FILE_LIMIT = 32 * 1024 * 1024
  const MAX_SCAN_DEPTH = 6

  /** 目录名里出现的会话 id（精确匹配，不做子串猜测）。 */
  function idsInName(name) {
    const lower = name.toLowerCase()
    return needles.filter((n) => lower.includes(n))
  }

  /** 目录树里出现的会话 id 集合（只读文件头，有深度与单文件上限）。 */
  function idsInContent(dirPath, depth = 0) {
    const found = new Set()
    if (depth > MAX_SCAN_DEPTH) return found
    let items = []
    try {
      items = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return found
    }
    for (const f of items) {
      const fp = path.join(dirPath, f.name)
      if (f.isDirectory()) {
        for (const id of idsInContent(fp, depth + 1)) found.add(id)
        continue
      }
      if (!f.isFile()) continue
      let head = ''
      try {
        const st = fs.statSync(fp)
        if (st.size > SINGLE_FILE_LIMIT) continue // 单文件上限保持不变
        // 只读前 N 字节：用 fd + 定长 buffer，避免整文件读入
        const fd = fs.openSync(fp, 'r')
        try {
          const buf = Buffer.alloc(Math.min(SCAN_HEAD_BYTES, st.size))
          const read = fs.readSync(fd, buf, 0, buf.length, 0)
          head = buf.subarray(0, read).toString('utf8').toLowerCase()
        } finally {
          fs.closeSync(fd)
        }
      } catch {
        continue
      }
      for (const n of needles) if (head.includes(n)) found.add(n)
    }
    return found
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    // 保护前缀优先：即使命中白名单也绝不动
    if (protectedPrefixes.some((p) => name.startsWith(p))) continue
    if (!prefixes.some((p) => name.startsWith(p))) continue
    const dirPath = path.join(root, name)
    const activeElsewhere = otherKnown
    const targets = idsInName(name)
    if (targets.length === 0) {
      // 名字不能证明归属，只能看内容：命中目标但没有别的活跃会话 → 待确认
      const mentioned = idsInContent(dirPath)
      if (mentioned.size === 0) continue
      const others = [...mentioned].filter((id) => activeElsewhere.has(id) && !needles.includes(id))
      if (others.length > 0) {
        conflicts.push({ path: dirPath, active: others, reason: 'conflict' })
        continue
      }
      review.push({ path: dirPath, reason: 'content-only', bytes: sizeOf(dirPath) })
      continue
    }
    // 名字已能证明归属；但若内容里出现别的活跃会话，仍然禁删
    const mentioned = idsInContent(dirPath)
    const others = [...mentioned].filter((id) => activeElsewhere.has(id) && !targets.includes(id))
    if (others.length > 0) {
      conflicts.push({ path: dirPath, active: others, reason: 'conflict' })
      continue
    }
    // 预算按真实字节与目录数分别判定，任一超限即停止（当前项不删）
    const dirBytes = sizeOf(dirPath)
    if (sweptFiles + 1 > limits.maxFiles || sweptBytes + dirBytes > limits.maxBytes) {
      errors.push({ path: dirPath, error: 'budget exceeded' })
      break
    }
    const r = trashPaths([dirPath], { permanent: limits.permanent })
    if (r.deleted.length > 0) {
      swept.push(dirPath)
      sweptFiles += 1
      sweptBytes += dirBytes
    } else {
      errors.push({ path: dirPath, error: r.failed[0]?.error ?? 'failed' })
    }
  }
  return { swept, errors, review, conflicts, sweptBytes }
}

// ---------------------------------------------------------------- apply

export function apply(ctx, config) {
  const resolved = normalizeConfig(config)
  // R-19：装配时探测一次宿主布局；不通过则全局只读（只扫描，不删除）
  const layout = probeLayout()

  const getSessionsStore = () => ctx.get('sessions')
  const getPersistence = () => ctx.get('sessionPersistence')
  const getAgents = () => ctx.get('agents')
  const getRegistry = () => ctx.get('workspaceRegistry')

  /** 活跃判定：live agent 存在即活跃。 */
  function isActive(sessionId) {
    const agents = getAgents()
    // 服务本身不存在（例如插件被单独装配）按「不活跃」处理，保持既有语义；
    // 但服务在、调用抛错时必须返回 'unknown' —— R-20：无法确认运行状态就不许删。
    if (!agents || typeof agents.get !== 'function') return false
    try {
      return Boolean(agents.get(canonicalSessionDir(sessionId)))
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
    return []
  }

  function isArchived(sessionId) {
    const loc = locateInWorkspaceJson(sessionId)
    return Boolean(loc?.archived)
  }

  function locate(sessionId) {
    return locateInWorkspaceJson(sessionId)
  }

  function purgeProjCacheRow(sessionId) {
    const id = canonicalSessionDir(sessionId)
    const file = path.join(subpaths.projCache(), `${id}.json`)
    const bare = path.join(subpaths.projCache(), `${id.replace(/^session-/u, '')}.json`)
    let deleted = false
    for (const f of [file, bare]) {
      if (fs.existsSync(f)) {
        const r = trashPaths([f], { permanent: resolved.deletion === 'permanent' })
        if (r.deleted.length > 0) deleted = true
      }
    }
    return { deleted }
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
    listSnapshots,
    isActive,
    isArchived,
    locate,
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
    },
  }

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
  registerTools(ctx,resolved,actions,routeState,{layout})
  const routeApi = {
    status() {
      return {
        stage: 'p6',
        deletion: resolved.deletion,
        dryRunByDefault: resolved.dryRunByDefault,
        dshHome: dshHome(),
        layout: { ok: layout.ok, readOnly: layout.readOnly, detail: describeLayout(layout), checks: layout.checks },
        routes: {
          registered: routeState.registered,
          count: routeState.count ?? 0,
          reason: routeState.reason ?? null,
        },
        modules: {
          session: resolved.session.enabled,
          cache: resolved.cache.enabled,
          hygiene: resolved.hygiene.enabled,
        },
      }
    },
    // 面板一屏能看更多行，默认上限与模型工具不同（50 / 200），行为与此前一致
    listSessions: (args = {}) => actions.listSessions(args, 200),
    purgeSession: actions.purgeSession,
    cache: actions.cache,
    hygiene: actions.hygiene,
  }

  ctx.inject(['connection'], (cctx) => {
    const r = registerRoutes(cctx, routeApi)
    Object.assign(routeState,r)
    if (!r.registered) {
      ctx.logger?.warn?.(
        `dsh-unified-cleaner: fetch routes NOT registered (${r.reason}); the panel cannot load data.`,
      )
    }
    return r.dispose ?? (() => {})
  })
}
