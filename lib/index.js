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
import { purgeSession, purgeSessions, scanSessions } from './m1-session.js'
import { runHygiene } from './m3-hygiene.js'
import { detachFromWorkspaceJson, locateInWorkspaceJson, buildProjectKeyMap, projectKeyOfSession } from './workspace-index.js'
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
  }
}

// ---------------------------------------------------------------- tombstone

function tombstoneFile() {
  return path.join(dshHome(), 'storages', 'dsh-unified-cleaner', 'tombstones.json')
}

function readTombstones() {
  try {
    const doc = JSON.parse(fs.readFileSync(tombstoneFile(), 'utf8'))
    return Array.isArray(doc.ids) ? doc : { ids: [] }
  } catch {
    return { ids: [] }
  }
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

// ---------------------------------------------------------------- temp sweep

/** 内容归因：目录内容字符串提及会话 id 才删。受文件数/字节预算约束。 */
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
  let sweptFiles = 0
  let sweptBytes = 0

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    const isDshTemp =
      name.startsWith('dsh-spill-') ||
      name.startsWith('dsh-subprocess-') ||
      name.startsWith('dsh-workspace-changes-')
    if (!isDshTemp) continue
    const dirPath = path.join(root, name)
    let hit = false
    let scanFiles = []
    try {
      scanFiles = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const f of scanFiles) {
      if (!f.isFile()) continue
      const fp = path.join(dirPath, f.name)
      let content = ''
      try {
        const st = fs.statSync(fp)
        if (st.size > 32 * 1024 * 1024) continue // 单文件上限
        content = fs.readFileSync(fp, 'utf8').slice(0, 2 * 1024 * 1024).toLowerCase()
      } catch {
        continue
      }
      if (needles.some((n) => content.includes(n))) {
        hit = true
        break
      }
    }
    if (!hit) continue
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
    const doc = readTombstones()
    const set = new Set(doc.ids)
    for (const id of ids) set.add(id)
    writeTombstones({ ids: [...set], updatedAt: new Date().toISOString() })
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
    projectKeyOf: projectKeyOfSession,
  }

  const sessionOptions = () => ({
    ...resolved.session,
    deletion: resolved.deletion,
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

  // ---------------- tools ----------------

  // 自检
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'unified_cleaner_status',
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
    return dispose
  }, 'unified-cleaner.status-tool')

  // M2 缓存清理
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'unified_cache_clean',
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
      async execute(args) {
        const wantDry = typeof args?.dryRun === 'boolean' ? args.dryRun : resolved.dryRunByDefault
        const include = Array.isArray(args?.include) ? args.include : undefined
        return purgeCache(resolved, { existingIds: existingSessionIds(), include, dryRun: wantDry })
      },
    })
    return dispose
  }, 'unified-cleaner.cache-tool')

  // M1 会话列表
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'unified_session_list',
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
            lines.push(`  ${r.sessionId}  [${ws}]  ${humanBytes(r.bytes)}  ${flags}`.trimEnd())
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        const scan = await scanSessions(sessionDeps)
        let rows = scan.rows
        if (args?.onlyArchived) rows = rows.filter((r) => r.archived)
        const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.trunc(args.limit)) : 50
        const shown = rows.slice(0, limit)
        return {
          rows: shown,
          summary: {
            count: rows.length,
            bytes: rows.reduce((s, r) => s + r.bytes, 0),
            humanBytes: humanBytes(rows.reduce((s, r) => s + r.bytes, 0)),
          },
          truncated: rows.length > shown.length,
        }
      },
    })
    return dispose
  }, 'unified-cleaner.session-list-tool')

  // M1 会话清理
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'unified_session_purge',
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
                lines.push(
                  `  DONE ${r.sessionId} files=${r.deleted?.length ?? 0} freed=${r.humanBytes ?? '0 B'} projRows=${r.projRows ?? 0} wsRefs=${r.wsRefs ?? 0}`,
                )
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
            lines.push(
              `DONE session=${v.sessionId} deleted=${v.deleted?.length ?? 0} freed=${v.humanBytes ?? '0 B'} projRows=${v.projRows ?? 0} wsRefs=${v.wsRefs ?? 0} failed=${v.failed?.length ?? 0}`,
            )
            for (const f of v.failed ?? []) lines.push(`  FAILED ${f.path}: ${f.error}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        const wantExecute = args?.dryRun === false && args?.confirm === true
        const dryRun = !wantExecute
        const batch = Array.isArray(args?.sessionIds) ? args.sessionIds : null
        if (batch) {
          return purgeSessions(batch, sessionDeps, { ...sessionOptions(), dryRun })
        }
        const sessionId = String(args?.sessionId ?? '')
        return purgeSession(sessionId, sessionDeps, { ...sessionOptions(), dryRun })
      },
    })
    return dispose
  }, 'unified-cleaner.session-purge-tool')

  // M3 工作区卫生
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'unified_workspace_hygiene',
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
      async execute(args) {
        const targets = args?.workspacePath ? [String(args.workspacePath)] : getWorkspacePaths()
        const dryRun = typeof args?.dryRun === 'boolean' ? args.dryRun : resolved.hygiene.mode !== 'trash'
        return runHygiene(targets, resolved, { dryRun })
      },
    })
    return dispose
  }, 'unified-cleaner.hygiene-tool')

  // 回收站：一键清空（破坏性，需 confirm）
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'unified_empty_recycle_bin',
      description:
        'Empty the Windows Recycle Bin, which also frees the space taken by previously "deleted" (recycled) sessions and cache files. Destructive and irreversible. Defaults to a dry run that only counts items; set confirm=true to empty it.',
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
          if (v.ok === false) return [{ type: 'text', text: `ERROR ${v.error}` }]
          if (v.dryRun) return [{ type: 'text', text: `Recycle Bin holds ${v.items ?? '?'} items. Set confirm=true to empty it (irreversible).` }]
          return [{ type: 'text', text: `Recycle Bin emptied (${v.items ?? '?'} items removed).` }]
        },
      },
      async execute(args) {
        if (args?.confirm !== true) {
          const probe = emptyRecycleBinCount()
          return { ok: true, dryRun: true, items: probe.items }
        }
        const r = emptyRecycleBin()
        return { ...r, dryRun: false }
      },
    })
    return dispose
  }, 'unified-cleaner.empty-bin-tool')

  // 客户端面板调用的 fetch 路由。
  // 必须等 connection 服务就绪再注册：apply 执行时它可能还没挂载，
  // 直接 ctx.get('connection') 会拿到 undefined，路由就静默丢失，
  // 面板请求于是落到未知路径并收到纯文本 not found。
  let routeState = { registered: false, reason: 'not attempted' }
  let connectionCtx = null
  const routeApi = {
    status() {
      return {
        stage: 'p4',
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
    async listSessions(args = {}) {
      const scan = await scanSessions(sessionDeps)
      let rows = scan.rows
      if (args.onlyArchived) rows = rows.filter((r) => r.archived)
      const limit = Number.isFinite(args.limit) ? Math.max(1, Math.trunc(args.limit)) : 200
      const shown = rows.slice(0, limit)
      return {
        rows: shown,
        summary: {
          count: rows.length,
          bytes: rows.reduce((s, r) => s + r.bytes, 0),
          humanBytes: humanBytes(rows.reduce((s, r) => s + r.bytes, 0)),
        },
        truncated: rows.length > shown.length,
      }
    },
    async purgeSession(args = {}) {
      const wantExecute = args.dryRun === false && args.confirm === true
      const dryRun = !wantExecute
      if (Array.isArray(args.sessionIds)) {
        return purgeSessions(args.sessionIds, sessionDeps, { ...sessionOptions(), dryRun })
      }
      const sessionId = String(args.sessionId ?? '')
      return purgeSession(sessionId, sessionDeps, {
        ...sessionOptions(),
        dryRun,
      })
    },
    async cache(args = {}) {
      const wantDry = typeof args.dryRun === 'boolean' ? args.dryRun : resolved.dryRunByDefault
      return purgeCache(resolved, {
        existingIds: existingSessionIds(),
        include: Array.isArray(args.include) ? args.include : undefined,
        dryRun: wantDry,
      })
    },
    async hygiene(args = {}) {
      const targets = args.workspacePath ? [String(args.workspacePath)] : getWorkspacePaths()
      const dryRun = typeof args.dryRun === 'boolean' ? args.dryRun : resolved.hygiene.mode !== 'trash'
      return runHygiene(targets, resolved, { dryRun })
    },
  }

  ctx.inject(['connection'], (cctx) => {
    connectionCtx = cctx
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
