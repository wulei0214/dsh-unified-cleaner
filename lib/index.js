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

// ---------------------------------------------------------------- config

const DEFAULTS = {
  deletion: 'recycle',
  dryRunByDefault: true,
  tombstoneRetentionDays: 30,
  session: {
    enabled: true,
    requireExplicitConfirm: true,
    cascadeSubagents: true,
    maxCascadeDepth: 8,
    purgeProjectionCache: true,
    purgeWorkspaceAccounting: true,
    sweepTempOutputs: true,
    tempSweepMaxFiles: 2000,
    tempSweepMaxBytes: 268435456,
  },
  cache: {
    enabled: true,
    requestImagesExpireDays: 7,
    orphanProjCacheExpireDays: 7,
    tempDirsExpireDays: 3,
    tempDirPrefixes: [
      'dsh-spill-',
      'dsh-subprocess-',
      'dsh-workspace-changes-',
      'dsh-acl-skill-',
    ],
    protectedTempPrefixes: ['dsh-acl-locks', 'dsh-acl-recovery'],
  },
  hygiene: {
    enabled: true,
    mode: 'report',
    draftDirs: ['draft', 'temp', 'tmp', '.draft'],
    patterns: ['*.tmp', '*.bak', '~$*', '_check-*.js'],
    protectedGlobs: ['node_modules/**', '.git/**'],
  },
  recycleBin: {
    // S3：默认禁止模型自行清空整个系统回收站。
    // 该操作会删掉用户手动删除的、与本插件无关的文件，属于不可逆的全局破坏，
    // 必须由用户在面板上亲手触发。置 true 才允许模型工具执行。
    allowModelEmpty: false,
  },
}

const bool = (v, f) => (typeof v === 'boolean' ? v : f)
const int = (v, f, min, max) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return f
  return Math.min(max, Math.max(min, Math.trunc(n)))
}
const oneOf = (v, allowed, f) => (typeof v === 'string' && allowed.includes(v) ? v : f)
const strList = (v, f) => {
  if (!Array.isArray(v)) return f
  const out = v.filter((x) => typeof x === 'string' && x.length > 0)
  return out.length > 0 ? out : f
}

export function normalizeConfig(raw) {
  const cfg = raw !== null && typeof raw === 'object' ? raw : {}
  const s = cfg.session ?? {}
  const c = cfg.cache ?? {}
  const h = cfg.hygiene ?? {}
  return {
    deletion: oneOf(cfg.deletion, ['recycle', 'permanent'], DEFAULTS.deletion),
    dryRunByDefault: bool(cfg.dryRunByDefault, DEFAULTS.dryRunByDefault),
    tombstoneRetentionDays: int(cfg.tombstoneRetentionDays, DEFAULTS.tombstoneRetentionDays, 1, 365),
    session: {
      enabled: bool(s.enabled, DEFAULTS.session.enabled),
      requireExplicitConfirm: bool(s.requireExplicitConfirm, DEFAULTS.session.requireExplicitConfirm),
      cascadeSubagents: bool(s.cascadeSubagents, DEFAULTS.session.cascadeSubagents),
      maxCascadeDepth: int(s.maxCascadeDepth, DEFAULTS.session.maxCascadeDepth, 1, 16),
      purgeProjectionCache: bool(s.purgeProjectionCache, DEFAULTS.session.purgeProjectionCache),
      purgeWorkspaceAccounting: bool(s.purgeWorkspaceAccounting, DEFAULTS.session.purgeWorkspaceAccounting),
      sweepTempOutputs: bool(s.sweepTempOutputs, DEFAULTS.session.sweepTempOutputs),
      tempSweepMaxFiles: int(s.tempSweepMaxFiles, DEFAULTS.session.tempSweepMaxFiles, 1, 100000),
      tempSweepMaxBytes: int(s.tempSweepMaxBytes, DEFAULTS.session.tempSweepMaxBytes, 1048576, 10737418240),
    },
    cache: {
      enabled: bool(c.enabled, DEFAULTS.cache.enabled),
      requestImagesExpireDays: int(c.requestImagesExpireDays, DEFAULTS.cache.requestImagesExpireDays, 1, 3650),
      orphanProjCacheExpireDays: int(c.orphanProjCacheExpireDays, DEFAULTS.cache.orphanProjCacheExpireDays, 1, 3650),
      tempDirsExpireDays: int(c.tempDirsExpireDays, DEFAULTS.cache.tempDirsExpireDays, 1, 3650),
      tempDirPrefixes: strList(c.tempDirPrefixes, DEFAULTS.cache.tempDirPrefixes),
      protectedTempPrefixes: strList(c.protectedTempPrefixes, DEFAULTS.cache.protectedTempPrefixes),
    },
    hygiene: {
      enabled: bool(h.enabled, DEFAULTS.hygiene.enabled),
      mode: oneOf(h.mode, ['report', 'trash'], DEFAULTS.hygiene.mode),
      draftDirs: strList(h.draftDirs, DEFAULTS.hygiene.draftDirs),
      patterns: strList(h.patterns, DEFAULTS.hygiene.patterns),
      protectedGlobs: strList(h.protectedGlobs, DEFAULTS.hygiene.protectedGlobs),
    },
    recycleBin: {
      allowModelEmpty: bool(
        (cfg.recycleBin ?? {}).allowModelEmpty,
        DEFAULTS.recycleBin.allowModelEmpty,
      ),
    },
  }
}

// ---------------------------------------------------------------- tombstone

/**
 * 墓碑（tombstone）用途：记录已删除的会话 id，保留一段时间。
 *
 * 作用：会话日志删掉后，如果宿主还有残留的内存态／投影缓存行，
 * scanSessions 仍可能把该 id 列出来，让人误以为「没删掉」而反复清理。
 * 因此扫描时用未过期的墓碑把这些幽灵条目过滤掉。
 *
 * 保留期由 tombstoneRetentionDays 控制（默认 30 天），过期即从文件里清除，
 * 避免文件无限膨胀。
 */

function tombstoneFile() {
  return path.join(dshHome(), 'storages', 'dsh-unified-cleaner', 'tombstones.json')
}

/** 把任意格式（旧 {ids:[...]} / 新 {entries:[{id,deletedAt}]}）统一成 entries。 */
function tombstoneEntries(doc) {
  if (Array.isArray(doc?.entries)) {
    return doc.entries
      .filter((e) => e && typeof e.id === 'string')
      .map((e) => ({ id: e.id, deletedAt: e.deletedAt ?? null }))
  }
  if (Array.isArray(doc?.ids)) {
    return doc.ids
      .filter((id) => typeof id === 'string')
      .map((id) => ({ id, deletedAt: null }))
  }
  return []
}

/**
 * 读取墓碑，并按保留期过滤过期条目（有过期时顺带回写盘）。
 *
 * @param {number} [retentionDays] 省略则不过滤
 * @returns {{ids: string[]}}
 */
function readTombstones(retentionDays) {
  let doc
  let fileMtime = null
  try {
    const file = tombstoneFile()
    doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    // D4：旧格式 {ids:[...]} 没有时间戳，原始注释承诺「下次写入补上」，
    // 但写入逻辑只给新出现的 id 打时间，已有 id 永远不会补 —— 从旧版本升级的
    // 用户，之前删除的会话被永久隐藏，与 tombstoneRetentionDays 设计不符。
    // 这里用文档的 updatedAt，缺失则用文件 mtime 作为兜底时间戳。
    try {
      fileMtime = fs.statSync(file).mtimeMs
    } catch {
      /* ignore */
    }
  } catch {
    return { ids: [] }
  }
  const entries = tombstoneEntries(doc)
  if (!Number.isFinite(retentionDays)) {
    return { ids: entries.map((e) => e.id) }
  }

  // 给缺时间戳的条目补时间戳（优先文档 updatedAt，其次文件 mtime）
  const docStamp = typeof doc?.updatedAt === 'string' && Number.isFinite(Date.parse(doc.updatedAt))
    ? Date.parse(doc.updatedAt)
    : null
  let stampedSome = false
  for (const e of entries) {
    if (Number.isFinite(Date.parse(e.deletedAt ?? ''))) continue
    const fallback = docStamp ?? fileMtime ?? Date.now()
    e.deletedAt = new Date(fallback).toISOString()
    stampedSome = true
  }

  const cutoff = Date.now() - retentionDays * 86400000
  const kept = []
  for (const e of entries) {
    const at = Date.parse(e.deletedAt ?? '')
    if (!Number.isFinite(at) || at >= cutoff) kept.push(e)
  }
  if (kept.length !== entries.length || stampedSome) {
    // 有过期条目被清掉、或有条目补了时间戳：回写
    writeTombstones({ entries: kept, updatedAt: new Date().toISOString() })
  }
  return { ids: kept.map((e) => e.id) }
}

function writeTombstones(doc) {
  try {
    const file = tombstoneFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8')
  } catch {
    // tombstone 只用于收尾，写失败不影响主流程
  }
}

// ---------------------------------------------------------------- 配置门禁

/**
 * P1-1：模块开关检查结果。三个 enabled 开关此前只被解析和展示，
 * 执行入口从不检查，导致禁用后照常删除。
 *
 * @param {string} moduleName session / cache / hygiene
 */
export function disabledResult(moduleName) {
  return {
    ok: false,
    error: 'module-disabled',
    module: moduleName,
    hint: `配置里 ${moduleName}.enabled = false，该模块已禁用；把它设为 true 后重启（或重载插件）生效。`,
  }
}

/**
 * 返回 null 表示允许执行；否则返回禁用结果。
 * @param {object} resolved normalizeConfig 结果
 * @param {string} moduleName
 */
export function assertEnabled(resolved, moduleName) {
  if (resolved?.[moduleName]?.enabled === false) return disabledResult(moduleName)
  return null
}

/**
 * P1-2：是否真的要执行删除。
 *
 * requireExplicitConfirm 为 true（默认）时必须 dryRun=false 且 confirm=true；
 * 设为 false 时只要 dryRun=false 就执行。
 * 注意：dryRunByDefault 仍独立生效——不传 dryRun 时依旧只扫描不删除。
 *
 * @param {object} resolved normalizeConfig 结果
 * @param {{dryRun?: boolean, confirm?: boolean}} args
 */
export function wantsExecute(resolved, args) {
  if (args?.dryRun !== false) return false
  if (resolved?.session?.requireExplicitConfirm === false) return true
  return args?.confirm === true
}

// ---------------------------------------------------------------- temp sweep

/**
 * 内容归因：目录内容字符串提及会话 id 才删。受文件数/字节预算约束。
 *
 * 前缀匹配由配置驱动（cache.tempDirPrefixes），并显式跳过保护前缀
 * （cache.protectedTempPrefixes），避免配置改了却不生效。
 *
 * @param {string[]} sessionIds
 * @param {{maxFiles:number,maxBytes:number,permanent?:boolean,
 *          prefixes?:string[],protectedPrefixes?:string[]}} limits
 */
function sweepTempOutputs(sessionIds, limits) {
  const root = tempRoot()
  const needles = sessionIds.map((id) => String(id).toLowerCase())
  const swept = []
  const errors = []
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { swept, errors }
  }
  const prefixes = Array.isArray(limits.prefixes) && limits.prefixes.length > 0
    ? limits.prefixes
    : ['dsh-spill-', 'dsh-subprocess-', 'dsh-workspace-changes-']
  const protectedPrefixes = Array.isArray(limits.protectedPrefixes) ? limits.protectedPrefixes : []
  let sweptFiles = 0
  let sweptBytes = 0

  // P-3：只读取文件前 2 MB 判断归属，不把整个文件（最大 32 MB）读成字符串再切片；
// 同时递归子目录（有深度上限），避免只扫第一层导致子目录内容漏判。
  const SCAN_HEAD_BYTES = 2 * 1024 * 1024
  const SINGLE_FILE_LIMIT = 32 * 1024 * 1024
  const MAX_SCAN_DEPTH = 6

  /** 在目录树里找第一个内容提及目标 id 的文件；找到即返回 true。 */
  function dirMentions(dirPath, depth = 0) {
    if (depth > MAX_SCAN_DEPTH) return false
    let items = []
    try {
      items = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return false
    }
    for (const f of items) {
      const fp = path.join(dirPath, f.name)
      if (f.isDirectory()) {
        if (dirMentions(fp, depth + 1)) return true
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
      if (needles.some((n) => head.includes(n))) return true
    }
    return false
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    // 保护前缀优先：即使命中白名单也绝不动
    if (protectedPrefixes.some((p) => name.startsWith(p))) continue
    if (!prefixes.some((p) => name.startsWith(p))) continue
    const dirPath = path.join(root, name)
    if (!dirMentions(dirPath)) continue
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
  return { swept, errors, sweptBytes }
}

// ---------------------------------------------------------------- apply

export function apply(ctx, config) {
  const resolved = normalizeConfig(config)

  const getSessionsStore = () => ctx.get('sessions')
  const getPersistence = () => ctx.get('sessionPersistence')
  const getAgents = () => ctx.get('agents')
  const getRegistry = () => ctx.get('workspaceRegistry')

  /** 活跃判定：live agent 存在即活跃。 */
  function isActive(sessionId) {
    const agents = getAgents()
    if (agents && typeof agents.get === 'function') {
      try {
        if (agents.get(canonicalSessionDir(sessionId))) return true
      } catch {
        /* ignore */
      }
    }
    return false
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

  function recordTombstone(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return
    const list = ids.map((id) => canonicalSessionDir(id))
    const retention = resolved.tombstoneRetentionDays
    // 先读并按保留期过滤一遍（顺带回写掉过期条目）
    const existing = new Map()
    try {
      const raw = JSON.parse(fs.readFileSync(tombstoneFile(), 'utf8'))
      for (const e of tombstoneEntries(raw)) existing.set(e.id, e)
    } catch {
      /* 首次写入 */
    }
    const now = Date.now()
    const cutoff = now - retention * 86400000
    for (const [id, e] of [...existing]) {
      const at = Date.parse(e.deletedAt ?? '')
      if (Number.isFinite(at) && at < cutoff) existing.delete(id)
    }
    const stamp = new Date(now).toISOString()
    for (const id of list) {
      // 已存在则保留原删除时间，避免重复写入刷新过期计时
      if (!existing.has(id)) existing.set(id, { id, deletedAt: stamp })
    }
    writeTombstones({ entries: [...existing.values()], updatedAt: stamp })
  }

  /** 未过期的墓碑 id 集合，供 scanSessions 过滤幽灵条目。 */
  function activeTombstoneIds() {
    try {
      return new Set(readTombstones(resolved.tombstoneRetentionDays).ids)
    } catch {
      return new Set()
    }
  }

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

  const sessionOptions = () => ({
    ...resolved.session,
    deletion: resolved.deletion,
    // P1-5：临时清扫的前缀白名单与保护前缀由 cache 段配置驱动
    tempDirPrefixes: resolved.cache.tempDirPrefixes,
    protectedTempPrefixes: resolved.cache.protectedTempPrefixes,
  })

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

  // 工具与面板路由共用同一组业务动作：同一逻辑只写一遍，两边不会各自走样
  // （此前 execute 与 routeApi 各抄一份，默认行数等细节已经开始出现差异）
  const actions = {
    async listSessions(args = {}, defaultLimit = 50) {
      const disabled = assertEnabled(resolved, 'session')
      if (disabled) return disabled
      const scan = await scanSessions(sessionDeps)
      let rows = scan.rows
      if (args.onlyArchived) rows = rows.filter((r) => r.archived)
      const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.trunc(args.limit)) : defaultLimit
      const shown = rows.slice(0, limit)
      return {
        rows: shown,
        summary: {
          count: rows.length,
          bytes: rows.reduce((s, r) => s + r.bytes, 0),
          humanBytes: humanBytes(rows.reduce((s, r) => s + r.bytes, 0)),
          filteredByTombstone: scan.summary?.filteredByTombstone ?? 0,
        },
        truncated: rows.length > shown.length,
      }
    },
    async purgeSession(args = {}) {
      const disabled = assertEnabled(resolved, 'session')
      if (disabled) return disabled
      const dryRun = !wantsExecute(resolved, args)
      const batch = Array.isArray(args.sessionIds) ? args.sessionIds : null
      if (batch) return purgeSessions(batch, sessionDeps, { ...sessionOptions(), dryRun })
      return purgeSession(String(args.sessionId ?? ''), sessionDeps, { ...sessionOptions(), dryRun })
    },
    async cache(args = {}) {
      const disabled = assertEnabled(resolved, 'cache')
      if (disabled) return disabled
      // S2：缓存清理与其余破坏性入口统一确认规则 —— 执行需 dryRun:false + confirm:true
      // （受 session.requireExplicitConfirm 控制，与 purgeSession 一致）
      const dryRun = !wantsExecute(resolved, args)
      return purgeCache(resolved, {
        existingIds: existingSessionIds(),
        include: Array.isArray(args.include) ? args.include : undefined,
        dryRun,
      })
    },
    async hygiene(args = {}) {
      const disabled = assertEnabled(resolved, 'hygiene')
      if (disabled) return disabled
      // S1：workspacePath 只接受已注册工作区，禁止任意路径（deletion=permanent 时
      // 可永久删除该路径下 temp/tmp/draft 里的文件，属于高危越权）。
      const allPaths = getWorkspacePaths()
      let targets = allPaths
      if (args.workspacePath) {
        const requested = String(args.workspacePath)
        const norm = (p) => {
          try { return path.resolve(p).toLowerCase() } catch { return String(p).toLowerCase() }
        }
        const want = norm(requested)
        const hit = allPaths.find((p) => norm(p) === want)
        if (!hit) {
          return {
            ok: false,
            error: 'unknown-workspace',
            workspacePath: requested,
            hint: '只能清理已注册的工作区；请先在 DSH 里打开该工作区（或在面板中选择）。',
          }
        }
        targets = [hit]
      }
      const dryRun = typeof args.dryRun === 'boolean' ? args.dryRun : resolved.hygiene.mode !== 'trash'
      return runHygiene(targets, resolved, { dryRun })
    },
  }

  // ---------------- tools ----------------

  const registerTool = (name, label, def) =>
    ctx.effect(() => ctx.tools.register({ name, ...def }), label)

  // 自检
  registerTool('unified_cleaner_status', 'unified-cleaner.status-tool', {
    description:
      'Show the effective configuration of the unified cleaner plugin. Read-only; performs no scan and deletes nothing.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          stage: { type: 'string' },
          deletion: { type: 'string' },
          dryRunByDefault: { type: 'boolean' },
          dshHome: { type: 'string' },
          modules: { type: 'object' },
          config: { type: 'object' },
        },
        additionalProperties: true,
      },
      render(_a, v) {
        return [{ type: 'text', text: JSON.stringify(v, null, 2) }]
      },
    },
    async execute() {
      return {
        stage: 'p6',
        deletion: resolved.deletion,
        dryRunByDefault: resolved.dryRunByDefault,
        dshHome: dshHome(),
        // 路由注册真实状态：面板能否取数完全取决于它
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
        config: resolved,
      }
    },
  })

  // M2 缓存清理
  registerTool('unified_cache_clean', 'unified-cleaner.cache-tool', {
    description:
      'Scan or clean rebuildable disk caches: request image cache, orphan projection-cache rows, and expired DSH temp directories. Defaults to a dry run that only reports; set dryRun=false to actually delete (Recycle Bin by default).',
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'true (default) only report; false delete.' },
        include: {
          type: 'array',
          items: { type: 'string', enum: ['requestImages', 'projCache', 'tempDirs'] },
          description: 'Restrict to these groups; omit for all.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        const lines = [
          `mode=${v.mode ?? '-'} dryRun=${v.dryRun} items=${v.summary?.items ?? 0} size=${v.summary?.humanBytes ?? '0 B'}`,
        ]
        for (const g of v.groups ?? []) {
          if (g.missing) { lines.push(`- ${g.label}: (not found)`); continue }
          const bytes = g.items.reduce((s, i) => s + i.bytes, 0)
          lines.push(`- ${g.label}: ${g.items.length} items, ${humanBytes(bytes)} @ ${g.root}`)
          for (const item of g.items.slice(0, 10)) lines.push(`    ${item.reason} | ${item.path}`)
          if (g.items.length > 10) lines.push(`    … +${g.items.length - 10} more`)
        }
        if (v.dryRun === false) {
          lines.push(`deleted=${v.deleted?.length ?? 0} failed=${v.failed?.length ?? 0}`)
          for (const f of (v.failed ?? []).slice(0, 10)) lines.push(`    FAILED ${f.path}: ${f.error}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.cache(args ?? {}),
  })

  // M1 会话列表
  registerTool('unified_session_list', 'unified-cleaner.session-list-tool', {
    description:
      'List stored sessions with size, workspace and active/archived flags, to choose what to purge. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        onlyArchived: { type: 'boolean', description: 'Only archived sessions.' },
        limit: { type: 'number', description: 'Max rows (default 50).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        const lines = [`sessions=${v.summary?.count ?? 0} total=${v.summary?.humanBytes ?? '0 B'}`]
        for (const r of v.rows ?? []) {
          const flags = [r.active ? 'ACTIVE' : '', r.archived ? 'archived' : '', r.onDisk ? '' : 'cache-only']
            .filter(Boolean)
            .join(',')
          const ws = r.workspaceTitle || r.workspacePath || '未分组'
          // 有标题就显示标题（用户一眼能认出是哪个会话），没有才退回 session id
          const label = r.title || r.sessionId
          lines.push(`  ${label}  [${ws}]  ${humanBytes(r.bytes)}  ${flags}`.trimEnd())
          if (r.title) lines.push(`    ${r.sessionId}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.listSessions(args ?? {}),
  })

  // M1 会话清理
  registerTool('unified_session_purge', 'unified-cleaner.session-purge-tool', {
    description:
      'Permanently purge one session or a batch of sessions and (optionally) their subagent cascade: disk logs, projection-cache rows, workspace accounting, and temp outputs that mention them. Defaults to a dry run; set confirm=true to execute. Deletions go to the Recycle Bin by default. Running sessions are skipped.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'session-<uuid> or bare uuid (single).' },
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Batch of session ids; omit sessionId to use this.',
        },
        dryRun: { type: 'boolean', description: 'true (default) plan only; false requires confirm.' },
        confirm: { type: 'boolean', description: 'Must be true together with dryRun=false to delete.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        const lines = []
        if (v.ok === false) {
          if (v.error === 'module-disabled') {
            return [{ type: 'text', text: `DISABLED module=${v.module}\n${v.hint ?? ''}` }]
          }
          return [{ type: 'text', text: `REFUSED ${v.error ?? ''}\n${JSON.stringify(v, null, 2)}` }]
        }
        // 批量结果
        if (Array.isArray(v.results) || Array.isArray(v.skipped)) {
          lines.push(
            `BATCH dryRun=${v.dryRun} requested=${v.requested ?? 0} deleted=${v.deletedSessions ?? 0} failed=${v.failedSessions ?? 0} skipped=${v.skipped?.length ?? 0} freed=${v.humanBytes ?? '0 B'}`,
          )
          if (v.dryRun) {
            for (const r of v.results ?? []) {
              lines.push(`  PLAN ${r.sessionId} cascade=${r.cascade?.length ?? 0} size=${r.humanBytes ?? '0 B'}`)
            }
          } else {
            for (const r of v.results ?? []) {
              // D2：批量里每条也要区分成功/部分/失败，不能一律 DONE
              const kind = classifyPurgeResult(r)
              if (kind === 'success') {
                lines.push(
                  `  DONE ${r.sessionId} files=${r.deleted?.length ?? 0} freed=${r.humanBytes ?? '0 B'} projRows=${r.projRows ?? 0} wsRefs=${r.wsRefs ?? 0}`,
                )
              } else if (kind === 'partial') {
                lines.push(
                  `  PARTIAL ${r.sessionId} files=${r.deleted?.length ?? 0} failed=${r.failed?.length ?? 0} — 部分目录未能删除`,
                )
              } else if (kind === 'failed') {
                lines.push(`  FAILED ${r.sessionId} deleted=0 failed=${r.failed?.length ?? 0} — 文件仍在磁盘上`)
                for (const f of r.failed ?? []) lines.push(`    FAILED ${f.path}: ${f.error}`)
              } else {
                lines.push(`  NOTHING ${r.sessionId} — 没有可删除的目录`)
              }
            }
          }
          for (const s of v.skipped ?? []) lines.push(`  SKIP ${s.sessionId}: ${s.reason}`)
          if (v.dryRun) lines.push('dry run — set confirm=true, dryRun=false to delete')
          return [{ type: 'text', text: lines.join('\n') }]
        }
        // 单条结果
        if (v.dryRun) {
          lines.push(`PLAN session=${v.sessionId} cascade=${v.cascade?.length ?? 0} size=${v.humanBytes ?? '0 B'}`)
          for (const p of v.plan ?? []) lines.push(`  ${humanBytes(p.bytes)} ${p.dir}`)
          if (v.cascadeTruncated) lines.push('  (cascade truncated at max depth)')
          lines.push('dry run — set confirm=true, dryRun=false to delete')
        } else {
          // D2：删除失败不得显示为 DONE。三条分支按 deleted/failed 区分，
          // 全部失败与部分失败都必须出现 FAILED 字样与失败原因。
          const kind = classifyPurgeResult(v)
          if (kind === 'success') {
            lines.push(
              `DONE session=${v.sessionId} deleted=${v.deleted?.length ?? 0} freed=${v.humanBytes ?? '0 B'} projRows=${v.projRows ?? 0} wsRefs=${v.wsRefs ?? 0} failed=0`,
            )
          } else if (kind === 'partial') {
            lines.push(
              `PARTIAL session=${v.sessionId} deleted=${v.deleted?.length ?? 0} freed=${v.humanBytes ?? '0 B'} failed=${v.failed?.length ?? 0} — 部分目录未能删除，磁盘上仍有残留`,
            )
            for (const f of v.failed ?? []) lines.push(`  FAILED ${f.path}: ${f.error}`)
          } else if (kind === 'failed') {
            lines.push(
              `FAILED session=${v.sessionId} deleted=0 failed=${v.failed?.length ?? 0} — 删除失败，文件仍在磁盘上`,
            )
            for (const f of v.failed ?? []) lines.push(`  FAILED ${f.path}: ${f.error}`)
          } else {
            lines.push(`NOTHING session=${v.sessionId} — 没有可删除的目录（目标不存在或仅剩缓存）`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.purgeSession(args ?? {}),
  })

  // M3 工作区卫生
  registerTool('unified_workspace_hygiene', 'unified-cleaner.hygiene-tool', {
    description:
      'Report or clean temp files inside workspace draft folders (draft/temp/tmp/.draft). Defaults to a report-only pass that classifies candidates as deletable/review/protected; set dryRun=false only when hygiene.mode is trash.',
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'true (default) only report.' },
        workspacePath: { type: 'string', description: 'Limit to one workspace path.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        const lines = [`mode=${v.mode} dryRun=${v.dryRun} deletable=${v.summary?.deletable?.count ?? 0} (${v.summary?.humanBytes ?? '0 B'})`]
        for (const w of v.workspaces ?? []) {
          lines.push(`- ${w.path}: deletable=${w.summary.deletable.count} review=${w.summary.review.count} protected=${w.summary.protected}`)
          for (const f of w.deletable.slice(0, 10)) lines.push(`    [del] ${f.rel} (${humanBytes(f.bytes)})`)
          for (const f of w.review.slice(0, 5)) lines.push(`    [review] ${f.rel}`)
        }
        if (v.dryRun === false) lines.push(`deleted=${v.deleted?.length ?? 0} failed=${v.failed?.length ?? 0}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.hygiene(args ?? {}),
  })

  // 回收站：一键清空（破坏性，需 confirm）
  // S3：模型默认不能自行清空整个系统回收站（配置 recycleBin.allowModelEmpty，
  // 默认 false）。该操作会删掉用户手动删除的、与本插件无关的文件，不可逆，
  // 必须由用户在面板上亲手触发；模型侧只回报条目数并提示去面板操作。
  registerTool('unified_empty_recycle_bin', 'unified-cleaner.empty-bin-tool', {
    description:
      'Count items in the Windows Recycle Bin. IMPORTANT: emptying is disabled for the model by default (config recycleBin.allowModelEmpty=false), because it clears the ENTIRE system Recycle Bin — including files you deleted manually and files unrelated to this plugin — and is irreversible. Empty it from the plugin panel instead. When the config is enabled, set confirm=true to empty.',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true to actually empty the Recycle Bin.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        if (v.ok === false) return [{ type: 'text', text: `REFUSED ${v.error}\n${v.hint ?? ''}` }]
        if (v.blocked) {
          return [{
            type: 'text',
            text: `Recycle Bin holds ${v.items ?? '?'} items. Emptying is disabled for the model `
              + '(recycleBin.allowModelEmpty=false). Use the plugin panel to empty it — it clears '
              + 'the entire system Recycle Bin, including files unrelated to this plugin.',
          }]
        }
        if (v.dryRun) return [{ type: 'text', text: `Recycle Bin holds ${v.items ?? '?'} items. Set confirm=true to empty it (irreversible).` }]
        return [{ type: 'text', text: `Recycle Bin emptied (${v.items ?? '?'} items removed).` }]
      },
    },
    async execute(args) {
      const probe = emptyRecycleBinCount()
      // 未获授权：只回报数量，绝不调用清空
      if (!resolved.recycleBin.allowModelEmpty) {
        return { ok: true, blocked: true, dryRun: true, items: probe.items }
      }
      if (args?.confirm !== true) {
        return { ok: true, dryRun: true, items: probe.items }
      }
      return { ...emptyRecycleBin(), dryRun: false }
    },
  })

  // 客户端面板调用的 fetch 路由。
  // 必须等 connection 服务就绪再注册：apply 执行时它可能还没挂载，
  // 直接 ctx.get('connection') 会拿到 undefined，路由就静默丢失，
  // 面板请求于是落到未知路径并收到纯文本 not found。
  let routeState = { registered: false, reason: 'not attempted' }
  const routeApi = {
    status() {
      return {
        stage: 'p6',
        deletion: resolved.deletion,
        dryRunByDefault: resolved.dryRunByDefault,
        dshHome: dshHome(),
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
    routeState = r
    if (!r.registered) {
      ctx.logger?.warn?.(
        `dsh-unified-cleaner: fetch routes NOT registered (${r.reason}); the panel cannot load data.`,
      )
    }
    return r.dispose ?? (() => {})
  })
}
