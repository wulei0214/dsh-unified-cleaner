/**
 * M1 会话深度清理。
 *
 * 设计要点：
 *   - 枚举与级联只依赖 sessionPersistence 的 header（parentSession / location），
 *     不去解压或改写 zstd 日志，避免破坏唯一真源。
 *   - 删除顺序：先日志、逐一验证删净；再投影缓存行；最后记账。
 *     半删会话不会掉出分组，且每一步失败都能如实报告。
 *   - 所有删除经 trash.js（默认回收站）。
 *   - 运行中的会话整体拒绝：预检整棵级联，任何节点活跃就一个文件都不删。
 *
 * 纯逻辑为主，外部能力全部经 deps 注入，方便在假 DSH_HOME 上测试。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  buildSessionDirIndex,
  canonicalSessionDir,
  existingSessionIds,
  humanBytes,
  isInside,
  isSessionId,
  isSymlink,
  sizeOf,
  subpaths,
} from './paths.js'
import { trashPaths } from './trash.js'

/**
 * 从 header 快照构建 id → header 映射，并计算级联后代。
 *
 * 深度语义（P2-2，已统一并锁定为直观口径）：
 *   maxDepth 表示「含 root 在内最多处理多少层」。
 *   - maxDepth = 1 → 只有 root（不级联子代理）；
 *   - maxDepth = 2 → root + 直接子代理；
 *   - maxDepth = 3 → root + 子代理 + 孙代理。
 *   有被截断的后代时返回 truncated = true。
 *
 * @param {{header:{id:string,parentSession?:string}}[]} snapshots
 * @param {string} rootId
 * @param {number} maxDepth
 */
export function computeCascade(snapshots, rootId, maxDepth) {
  const root = canonicalSessionDir(rootId)
  const depthLimit = Number.isFinite(maxDepth) ? Math.max(1, Math.trunc(maxDepth)) : 1
  const childrenByParent = new Map()
  for (const snap of snapshots) {
    const parent = snap.header?.parentSession
    if (!parent) continue
    const key = canonicalSessionDir(parent)
    if (!childrenByParent.has(key)) childrenByParent.set(key, [])
    childrenByParent.get(key).push(canonicalSessionDir(snap.header.id))
  }

  const included = []
  let truncated = false
  const queue = [{ id: root, depth: 1 }]
  const seen = new Set()
  while (queue.length > 0) {
    const { id, depth } = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    included.push(id)
    const kids = childrenByParent.get(id) ?? []
    for (const kid of kids) {
      if (depth + 1 > depthLimit) {
        truncated = true
        continue
      }
      queue.push({ id: kid, depth: depth + 1 })
    }
  }
  return { included, truncated }
}

/**
 * 计算应当通知前端刷新的会话 id。
 *
 * 只有「该 id 自己的目录确实从磁盘删除了」才可以通知：
 * 用全局 deleted/failed 判断会在级联部分失败时把失败的 id 也通知出去，
 * 前端据此移除展示、但磁盘文件还在，用户再也无法从面板清理它们。
 *
 * @param {string[]} included 本次级联涉及的 id
 * @param {Set<string>} deletedIds 删除成功的 id
 * @returns {string[]} 需要通知的 id（保持 included 顺序）
 */
export function selectNotifiableIds(included, deletedIds) {
  return included.filter((id) => deletedIds.has(id))
}

/**
 * 执行一个会话（可含级联）的深度清理。
 *
 * @param {string} sessionId
 * @param {object} deps
 *   - listSnapshots(): Promise<snapshots[]>            必填
 *   - isActive(id): boolean                            必填，运行中判定
 *   - detachWorkspace(id): {changed:boolean}           可选，实时注册表摘除
 *   - purgeProjCacheRow(id): {deleted:boolean}         必填，删投影缓存行
 *   - sweepTempOutputs(id, limits): {swept[], errors[]} 可选
 *   - notifyRemoved(id): void                          可选
 *   - recordTombstone(ids): void                       可选
 * @param {object} options normalizeConfig 的 session 段 + deletion + dryRun
 *   + dirIndex（可选，批量场景由调用方传入整批共用的会话目录索引）
 */
export async function purgeSession(sessionId, deps, options) {
  const dryRun = options.dryRun !== false
  if (!isSessionId(sessionId)) {
    return { ok: false, error: 'invalid-session-id', sessionId }
  }
  const root = canonicalSessionDir(sessionId)

  // 批量场景由调用方传入一次性的快照，避免每个会话都重新列举整库（O(N²)）
  const snapshots = options.snapshots ?? (await deps.listSnapshots())
  const { included, truncated } = options.cascadeSubagents
    ? computeCascade(snapshots, root, options.maxCascadeDepth)
    : { included: [root], truncated: false }

  // 会话目录索引：单遍扫描代替逐会话全根查找。
  // 一次清理（含整棵级联）只建一次；批量场景整批共用一份——
  // 此前每个 id 要建两次索引，批量删 50 个会话就是 100 次全库扫描。
  const dirIndex = options.dirIndex ?? buildSessionDirIndex()

  // 目标不存在：幂等
  const known = new Set(snapshots.map((s) => canonicalSessionDir(s.header.id)))
  const onDisk = included.filter((id) => dirIndex.has(id))
  if (!known.has(root) && onDisk.length === 0) {
    return {
      ok: true,
      existed: false,
      sessionId: root,
      cascade: included,
      cascadeTruncated: truncated,
      deleted: [],
      freedBytes: 0,
    }
  }

  // 预检 1：运行中整体拒绝，一个文件都不删
  const activeNodes = included.filter((id) => deps.isActive(id))
  if (activeNodes.length > 0) {
    return {
      ok: false,
      error: 'session-active',
      sessionId: root,
      active: activeNodes,
      cascade: included,
    }
  }

  // 预检 2：路径必须落在 <home>/sessions 之内，且不是符号链接
  const sessionsRoot = subpaths.sessions()
  const plan = []
  for (const id of included) {
    // 整批共用索引时，该目录可能已作为同批前一个会话的级联子节点被删掉
    const dir = dirIndex.get(id) ?? null
    if (!dir || !fs.existsSync(dir)) continue
    if (!isInside(sessionsRoot, dir)) {
      return { ok: false, error: 'path-outside-sessions', sessionId: root, path: dir }
    }
    if (isSymlink(dir)) {
      return { ok: false, error: 'symlink-refused', sessionId: root, path: dir }
    }
    plan.push({ id, dir, bytes: sizeOf(dir) })
  }

  const freedBytes = plan.reduce((s, p) => s + p.bytes, 0)

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      existed: true,
      sessionId: root,
      cascade: included,
      cascadeTruncated: truncated,
      plan,
      freedBytes,
      humanBytes: humanBytes(freedBytes),
      active: [],
    }
  }

  // —— 执行：先日志 ——
  const report = {
    ok: true,
    dryRun: false,
    sessionId: root,
    cascade: included,
    cascadeTruncated: truncated,
    deleted: [],
    failed: [],
    projRows: 0,
    wsRefs: 0,
    registryErrors: [],
    tempSweep: [],
    tempSweepErrors: [],
    notified: [],
    freedBytes: 0,
  }

  // 按 id 记录删除结果：通知阶段只能通知「该 id 自己的目录确实删掉了」的那些。
  // 用全局 deleted/failed 判断会导致部分失败时把失败的 id 也通知出去，
  // 前端据此移除展示、但磁盘上文件还在，用户再也无法从面板清理。
  const deletedIds = new Set()
  const failedIds = new Set()
  for (const item of plan) {
    const res = trashPaths([item.dir], { permanent: options.deletion === 'permanent' })
    if (res.deleted.length > 0 && !fs.existsSync(item.dir)) {
      report.deleted.push(item.dir)
      report.freedBytes += item.bytes
      deletedIds.add(item.id)
    } else {
      const err = res.failed[0]?.error ?? 'delete verification failed'
      report.failed.push({ path: item.dir, error: err })
      failedIds.add(item.id)
    }
  }

  // —— 再投影缓存行 ——
  // 删除失败的会话不动投影缓存与记账：它仍在磁盘上，缓存与记账要继续可用
  if (options.purgeProjectionCache) {
    for (const id of included) {
      if (failedIds.has(id)) continue
      const r = deps.purgeProjCacheRow(id)
      if (r?.deleted) report.projRows += 1
    }
  }

  // —— 记账摘除 ——
  if (options.purgeWorkspaceAccounting) {
    for (const id of included) {
      if (failedIds.has(id)) continue
      const r = await deps.detachWorkspace?.(id)
      if (r?.changed) report.wsRefs += 1
      if (r?.registryError) report.registryErrors.push({ sessionId: id, error: r.registryError })
    }
  }

  // —— 临时输出清扫（内容归因，预算约束）——
  if (options.sweepTempOutputs && deps.sweepTempOutputs) {
    const r = deps.sweepTempOutputs(included, {
      maxFiles: options.tempSweepMaxFiles,
      maxBytes: options.tempSweepMaxBytes,
      permanent: options.deletion === 'permanent',
      // 配置驱动的前缀白名单与保护前缀（缺省由 sweepTempOutputs 自带默认值）
      prefixes: options.tempDirPrefixes,
      protectedPrefixes: options.protectedTempPrefixes,
    })
    report.tempSweep = r?.swept ?? []
    report.tempSweepErrors = r?.errors ?? []
  }

  // —— 通知前端刷新：只通知本批实际删除成功的 id ——
  for (const id of selectNotifiableIds(included, deletedIds)) {
    deps.notifyRemoved?.(id)
    report.notified.push(id)
  }

  // —— tombstone 收尾记录：只记实际删掉的 ——
  deps.recordTombstone?.([...deletedIds])

  report.humanBytes = humanBytes(report.freedBytes)
  return report
}

/**
 * 单条清理的结果分类（D2）。
 *
 * 无论成败 purgeSession 都返回 ok:true（批量层靠 ok:false 判「跳过」，
 * 改成 ok:false 会让统计失真），因此调用方必须自己看 deleted / failed：
 *   - 'success'  全部目录删除成功
 *   - 'partial'  部分成功、部分失败（有文件残留）
 *   - 'failed'   一个目录都没删掉
 *   - 'noop'     本就没有可删的目录（目标不存在 / 仅剩缓存）
 *
 * @param {{deleted?: string[], failed?: {path:string,error:string}[]}} result
 */
export function classifyPurgeResult(result) {
  const deleted = Array.isArray(result?.deleted) ? result.deleted.length : 0
  const failed = Array.isArray(result?.failed) ? result.failed.length : 0
  if (failed === 0 && deleted === 0) return 'noop'
  if (failed === 0) return 'success'
  if (deleted === 0) return 'failed'
  return 'partial'
}

/**
 * 批量清理多个会话。
 *
 * 逐条调用 purgeSession，但先做一次整批筛选：
 *   - 非法 id 与重复项跳过
 *   - 运行中的会话跳过（不删任何文件）
 *
 * 这不是事务：中途失败不回滚已删的会话，逐条结果如实返回。
 */
export async function purgeSessions(sessionIds, deps, options) {
  const requested = Array.isArray(sessionIds) ? sessionIds : []
  const dryRun = options.dryRun !== false
  const results = []
  const skipped = []
  const seen = new Set()
  let freedBytes = 0
  let deletedSessions = 0
  let failedSessions = 0

  // 整批只列举一次快照、只建一次会话目录索引：每个会话各做一次的代价是 O(N²)
  const snapshots = await deps.listSnapshots()
  const shared = { ...options, dryRun, snapshots, dirIndex: buildSessionDirIndex() }

  for (const raw of requested) {
    const sid = String(raw ?? '').trim().toLowerCase()

    if (!isSessionId(sid)) {
      skipped.push({ sessionId: sid, reason: 'invalid-session-id' })
      continue
    }
    const canonical = canonicalSessionDir(sid)
    if (seen.has(canonical)) {
      skipped.push({ sessionId: canonical, reason: 'duplicate' })
      continue
    }
    seen.add(canonical)

    if (deps.isActive?.(canonical)) {
      skipped.push({ sessionId: canonical, reason: 'session-active' })
      continue
    }

    let r
    try {
      r = await purgeSession(canonical, deps, shared)
    } catch (error) {
      results.push({ sessionId: canonical, ok: false, error: String(error?.message ?? error) })
      failedSessions += 1
      continue
    }

    if (r.ok === false) {
      skipped.push({ sessionId: canonical, reason: r.error ?? 'refused' })
      continue
    }

    results.push(r)
    if (!dryRun) {
      if ((r.failed ?? []).length > 0) failedSessions += 1
      else if (r.existed === false) {
        // 目标本就不存在：幂等成功，但不计入"已删除"
      } else deletedSessions += 1
      freedBytes += r.freedBytes ?? 0
    }
  }

  return {
    ok: true,
    dryRun,
    deletion: options.deletion === 'permanent' ? 'permanent' : 'recycle',
    requested: requested.length,
    results,
    skipped,
    deletedSessions,
    failedSessions,
    freedBytes,
    humanBytes: humanBytes(freedBytes),
  }
}

/**
 * 只读扫描：列出可清理的会话（含归档标记、工作区归属、体积、是否活跃）。
 *
 * 归属判定两级：
 *   1. workspace.json 的会员登记（权威）
 *   2. 未登记时，用日志目录的 projectKey 反推工作区（推断，标记 inferred）
 */
export async function scanSessions(deps) {
  const snapshots = await deps.listSnapshots()
  const projectKeyMap = deps.projectKeyMap ?? new Map()
  // 一次遍历建立「会话目录」与「projectKey 归属」索引，供所有行复用；
  // 之前每行都各做一次全根 readdir，会话多时是 O(N²) 同步 IO。
  const dirIndex = buildSessionDirIndex()
  const projectKeyBySession = new Map()
  for (const [id, dir] of dirIndex) {
    projectKeyBySession.set(id, path.basename(path.dirname(dir)))
  }
  const rows = []
  // P1-3：已删会话的残留条目（宿主内存态/投影缓存未同步）用未过期墓碑过滤掉，
  // 否则面板会一直列出「删不掉」的幽灵会话。墓碑过期后自然重新可见。
  const tombstoned = deps.tombstoneIds ?? new Set()
  let filteredByTombstone = 0
  for (const snap of snapshots) {
    const id = canonicalSessionDir(snap.header.id)
    const dir = dirIndex.get(id) ?? null
    // 磁盘上还有目录就不按墓碑过滤（真面目仍在，需用户处理）
    if (dir === null && tombstoned.has(id)) {
      filteredByTombstone += 1
      continue
    }
    const loc = deps.locate?.(id) ?? null

    let workspaceId = loc?.workspaceId ?? null
    let workspaceTitle = loc?.workspaceTitle ?? null
    let workspacePath = loc?.workspacePath ?? null
    let inferred = false
    let projectKey = null

    if (!workspaceId) {
      projectKey = projectKeyBySession.get(id) ?? null
      const guess = projectKey ? projectKeyMap.get(projectKey) : null
      if (guess) {
        workspaceId = guess.workspaceId
        workspaceTitle = guess.workspaceTitle
        workspacePath = guess.workspacePath
        inferred = true
      } else if (projectKey) {
        // 推断不出工作区，但至少把 cwd 来源（projectKey）露出来
        workspacePath = null
      }
    }

    rows.push({
      sessionId: id,
      cwd: snap.header.cwd ?? null,
      parent: snap.header.parentSession ?? null,
      bytes: dir ? sizeOf(dir) : 0,
      onDisk: dir !== null,
      active: deps.isActive(id),
      archived: loc?.archived ?? deps.isArchived?.(id) ?? false,
      workspaceId,
      workspaceTitle,
      workspacePath,
      inferred,
      projectKey,
    })
  }
  return {
    rows: rows.sort((a, b) => b.bytes - a.bytes),
    summary: {
      count: rows.length,
      bytes: rows.reduce((s, r) => s + r.bytes, 0),
      humanBytes: humanBytes(rows.reduce((s, r) => s + r.bytes, 0)),
      ungrouped: rows.filter((r) => !r.workspaceId).length,
      inferred: rows.filter((r) => r.inferred).length,
      // 被墓碑过滤掉的幽灵条目数（已删但宿主仍报告）
      filteredByTombstone,
    },
  }
}
