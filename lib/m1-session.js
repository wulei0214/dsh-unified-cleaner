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
  buildSessionDirIndexAsync,
  normalizeSessionId,
  sessionIdVariants,
  hasSessionId,
  humanBytes,
  isInside,
  isSessionId,
  isSymlink,
  readSessionTitle,
  sizeOf,
  dirStatsAsync,
  subpaths,
} from './paths.js'
import { trashPaths } from './trash.js'

/**
 * 「宿主仍加载但没在跑」的会话能否删除：只有用户已归档的才允许。
 *
 * 归档是宿主自己给的「不再使用」声明（DSH 归档前会检查活动，有活动直接拒绝），
 * 所以已归档 + resident 等于「空闲、只是内存里没卸载」，删它的日志是安全的；
 * 未归档的 resident 通常就是当前正在看的会话，禁止删除。
 *
 * @param {string} state isActive() 的返回值
 * @param {string} id 会话 id
 * @param {object} deps 注入依赖（isArchived）
 * @param {object} [options] 可覆盖 isArchived，便于批量操作复用同一判定
 * @returns {boolean}
 */
export function residentDeletable(state, id, deps, options = {}) {
  if (state !== 'resident') return false
  const isArchived = options.isArchived ?? deps?.isArchived
  return typeof isArchived === 'function' ? Boolean(isArchived(id)) : false
}

/** 任意编号写法 → 当前快照/目录中真实存在的 ID；找不到时保留规范化输入。 */
function resolveRequestedSessionId(value, known, dirIndex, snapshotDirs = new Map()) {
  const id = normalizeSessionId(value)
  for (const variant of sessionIdVariants(id)) {
    if (known.has(variant) || dirIndex.has(variant) || snapshotDirs.has(variant)) return variant
  }
  return id
}

/** 从快照的 location.path 提取位于 sessions 根下、目录名与 ID 一致的真实目录。 */
function snapshotDirMap(snapshots) {
  const root = subpaths.sessions()
  const map = new Map()
  for (const snap of snapshots ?? []) {
    const id = normalizeSessionId(snap?.header?.id ?? '')
    const location = snap?.location?.path
    if (!isSessionId(id) || typeof location !== 'string') continue
    const dir = path.dirname(path.resolve(location))
    if (normalizeSessionId(path.basename(dir)) !== id) continue
    if (isInside(root, dir) && fs.existsSync(dir)) map.set(id, dir)
  }
  return map
}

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
  const graphKey = (value) => {
    const id = normalizeSessionId(value)
    return id.startsWith('session-') ? id.slice(8) : id
  }
  const normalizedRoot = normalizeSessionId(rootId)
  const allIds = new Set(
    (snapshots ?? [])
      .map((snap) => normalizeSessionId(snap?.header?.id ?? ''))
      .filter(isSessionId),
  )
  const root = sessionIdVariants(normalizedRoot).find((id) => allIds.has(id)) ?? normalizedRoot
  const depthLimit = Number.isFinite(maxDepth) ? Math.max(1, Math.trunc(maxDepth)) : 1
  const childrenByParent = new Map()
  for (const snap of snapshots) {
    const parent = snap.header?.parentSession
    if (!parent) continue
    // 只有明确的 subagent 才进入级联。side/rewind 以及普通 fork 不能连带删除。
    if (snap.header?.origin !== 'subagent') continue
    const key = graphKey(parent)
    const child = normalizeSessionId(snap.header.id)
    if (!isSessionId(key) || !isSessionId(child)) continue
    if (!childrenByParent.has(key)) childrenByParent.set(key, [])
    childrenByParent.get(key).push(child)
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
    const kids = childrenByParent.get(graphKey(id)) ?? []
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
 * 只做预检与规划，不删除任何东西（P-1 第一阶段）。
 *
 * 供批量清理把多个会话的目录汇总后一次删除。返回值与 purgeSession 的
 * dryRun 分支同形，并额外带上内部用的 plan/included/failedIds。
 *
 * @returns {Promise<object>} 其中 kind 为 'refused' | 'noop' | 'plan'
 */
export async function planSessionPurge(sessionId, deps, options) {
  if (!isSessionId(sessionId)) {
    return { kind: 'refused', ok: false, error: 'invalid-session-id', sessionId }
  }
  // R-07：快照读取失败不等于「会话不存在」——无法确认时一律拒绝，
  // 否则会把仍在用的数据当成孤儿清理掉。
  let snapshots
  try {
    snapshots = options.snapshots ?? (await deps.listSnapshots())
  } catch (error) {
    return {
      kind: 'refused',
      ok: false,
      error: 'unknown-existence',
      sessionId: normalizeSessionId(sessionId),
      detail: String(error?.message ?? error) }
  }
  const dirIndex = options.dirIndex ?? buildSessionDirIndex()
  const snapshotDirs = options.snapshotDirs ?? snapshotDirMap(snapshots)
  const known = options.known ?? new Set(snapshots.map((s) => normalizeSessionId(s.header.id)))
  const root = resolveRequestedSessionId(sessionId, known, dirIndex, snapshotDirs)
  const { included, truncated } = options.cascadeSubagents
    ? computeCascade(snapshots, root, options.maxCascadeDepth)
    : { included: [root], truncated: false }

  if (dirIndex.errors?.length || included.some(id => !isSessionId(id))) {
    return {kind:'refused',ok:false,error:'unknown-existence',sessionId:root}
  }
  if (included.some(id => options.allowedCascadeIds && !hasSessionId(options.allowedCascadeIds,id))) {
    return {kind:'refused',ok:false,error:'cascade-changed',sessionId:root}
  }
  if (!known.has(root) && !dirIndex.has(root)) {
    // R-07：宿主与磁盘都查不到 → 确认不存在。这种「本就不存在」的 id 不能
    // 进入缓存/记账/清扫/墓碑流程（否则等于凭一个 id 就能清掉别人的关联数据）。
    // 注意与「仅缓存会话」（known 有、磁盘无）区分：后者是 D3 要求继续清理的。
    return {
      kind: 'absent',
      ok: true,
      existed: false,
      sessionId: root,
      cascade: included,
      cascadeTruncated: truncated,
      deleted: [],
      freedBytes: 0,
      plan: [] }
  }

  // R-20：活断状态可能是 'unknown'（宿主服务不可用）。未知即拒绝，不当作不活跃。
  const states = await Promise.all(included.map(async (id) => [id, await deps.isActive(id)]))
  const activeNodes = states.filter(([, state]) => state === true || state === 'active').map(([id]) => id)
  const unknownActive = states.filter(([, state]) => state === 'unknown').map(([id]) => id)
  if (unknownActive.length > 0) {
    return {
      kind: 'refused',
      ok: false,
      error: 'unknown-existence',
      sessionId: root,
      sessionStates: unknownActive,
      cascade: included }
  }
  // 宿主仍加载但没在跑：仅已归档的可以删，未归档的（多半是当前正开着的）拒绝。
  const residentBlocked = states
    .filter(([id, state]) => state === 'resident' && !residentDeletable(state, id, deps, options))
    .map(([id]) => id)
  if (residentBlocked.length > 0) {
    return {
      kind: 'refused',
      ok: false,
      error: 'session-loaded',
      sessionId: root,
      sessionStates: residentBlocked,
      cascade: included }
  }
  if (activeNodes.length > 0) {
    return {
      kind: 'refused',
      ok: false,
      error: 'session-active',
      sessionId: root,
      active: activeNodes,
      cascade: included }
  }

  const sessionsRoot = subpaths.sessions()
  const plan = []
  // R-09：执行只处理计划内目录；计划外（扫描后新增或已变化）的一律跳过
  const allowed = options.allowedPaths instanceof Set ? options.allowedPaths : null
  const skippedByPlan = []
  const cacheOnlyIds = []
  for (const id of included) {
    const dir = snapshotDirs.get(id) ?? dirIndex.get(id) ?? null
    if (!dir) {
      if (known.has(id) && (!options.allowedCacheOnlyIds || hasSessionId(options.allowedCacheOnlyIds,id))) cacheOnlyIds.push(id)
      else skippedByPlan.push({id,reason:'directory-missing'})
      continue
    }
    if (!fs.existsSync(dir)) return {kind:'refused',ok:false,error:'unknown-existence',sessionId:root}
    if (allowed && (!allowed.has(dir) || (options.matches && !options.matches(dir)))) {
      skippedByPlan.push({ id, dir, reason: 'not-in-plan' })
      continue
    }
    if (!isInside(sessionsRoot, dir)) {
      return { kind: 'refused', ok: false, error: 'path-outside-sessions', sessionId: root, path: dir }
    }
    if (isSymlink(dir)) {
      return { kind: 'refused', ok: false, error: 'symlink-refused', sessionId: root, path: dir }
    }
    plan.push({ id, dir, bytes: sizeOf(dir) })
  }

  const freedBytes = plan.reduce((s, p) => s + p.bytes, 0)
  return {
    // D3：已知会话但磁盘上已无可删目录（典型是「仅缓存」会话）同样属于 noop ——
    // 调用方据此继续清理缓存/记账并记删除记录，而不是当成「删了 0 个目录的成功」。
    // R-09：若空是「全部不在计划内」造成的，则不是仅缓存会话，必须零副作用。
    kind: plan.length === 0 ? (skippedByPlan.length > 0 ? 'plan-emptied' : 'noop') : 'plan',
    ok: true,
    dryRun: true,
    existed: plan.length > 0,
    sessionId: root,
    cascade: included,
    cascadeTruncated: truncated,
    plan,
    skippedByPlan, cacheOnlyIds,
    freedBytes,
    humanBytes: humanBytes(freedBytes),
    active: [] }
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
  // 批量场景：阶段 1 已规划好 plan，阶段 2 的目录可能已被整批删除，
  // 此时不能重新规划（fs.existsSync 会过滤掉已删目录，导致 freedBytes/统计丢失），
  // 直接沿用阶段 1 的规划结果。
  const planned = options.preplan ?? await planSessionPurge(sessionId, deps, options)
  if (planned.kind === 'refused') {
    const { kind, ...rest } = planned
    return rest
  }

  // R-07：确认不存在的 id 直接幂等返回，不产生任何连带副作用。
  if (planned.kind === 'absent') {
    return {
      ok: true,
      dryRun,
      existed: false,
      absent: true,
      sessionId: planned.sessionId,
      cascade: planned.cascade,
      cascadeTruncated: planned.cascadeTruncated,
      plan: [],
      deleted: [],
      failed: [],
      projRows: 0,
      wsRefs: 0,
      tempSweep: [],
      tempSweepErrors: [],
      notified: [],
      freedBytes: 0,
      humanBytes: humanBytes(0) }
  }

  // R-09：计划内的目录已全部不存在 —— 什么都不做，也不碰缓存/记账/临时目录。
  if (planned.kind === 'plan-emptied') {
    return {
      ok: true,
      dryRun,
      existed: false,
      nothingToDo: true,
      sessionId: planned.sessionId,
      cascade: planned.cascade,
      skippedByPlan: planned.skippedByPlan ?? [],
      plan: [],
      deleted: [],
      failed: [],
      projRows: 0,
      wsRefs: 0,
      tempSweep: [],
      tempSweepErrors: [],
      notified: [],
      freedBytes: 0,
      humanBytes: humanBytes(0) }
  }

  // 单条执行若在规划阶段发现部分级联目录消失/变化，不能只删剩余项还报成功。
  // 批量路径已在阶段 1 整条跳过；单条路径在这里采取同样的 fail-closed 语义。
  if (!dryRun && planned.skippedByPlan?.length) {
    return {
      ok: false,
      dryRun: false,
      error: 'plan-changed',
      sessionId: planned.sessionId,
      cascade: planned.cascade,
      skippedByPlan: planned.skippedByPlan,
      skipped: planned.skippedByPlan,
      hint: '预演后级联目录已变化，请重新预演',
      deleted: [],
      failed: [],
      freedBytes: 0,
      humanBytes: humanBytes(0) }
  }

  // D3：「仅缓存」的会话（磁盘上已无目录，只剩投影缓存与记账）不能在这里直接
  // 返回。原实现走 noop 早退，导致缓存清了但既不记删除记录、也不通知前端，
  // 面板上它会永远留着，可以反复「清理成功」却永不消失。
  // 因此 noop 仍然继续走下面的缓存/记账/墓碑/通知流程（plan 为空即可）。
  const noopOnly = planned.kind === 'noop'

  const root = planned.sessionId
  const included = planned.cascade
  const truncated = planned.cascadeTruncated
  const plan = noopOnly ? [] : planned.plan
  const freedBytes = noopOnly ? 0 : planned.freedBytes

  if (dryRun) {
    // 预演仍按原语义返回（不产生副作用）
    const { kind, ...rest } = planned
    return rest
  }

  // —— 执行：先日志 ——
  const report = {
    ok: true,
    dryRun: false,
    // noop（磁盘上已无目录、仅剩缓存）时如实标记，避免调用方按「删了目录」计数
    existed: !noopOnly,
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
    freedBytes: 0 }

  // 按 id 记录删除结果：通知阶段只能通知「该 id 自己的目录确实删掉了」的那些。
  // 用全局 deleted/failed 判断会导致部分失败时把失败的 id 也通知出去，
  // 前端据此移除展示、但磁盘上文件还在，用户再也无法从面板清理。
  const deletedIds = new Set()
  const failedIds = new Set()

  // P-1：批量场景由调用方（purgeSessions）预先合并所有会话的目录做**一次**
  // trashPaths 调用，再通过 options.preDeleted 把逐路径结果传回来 —— 避免每个
  // 会话各启动一个 PowerShell 子进程（实测每次启动 415–432 ms，批量 50 个就
  // 冻结界面 20 秒以上）。单条场景仍在此就地删除。
  if (options.preDeleted) {
    for (const item of plan) {
      const entry = options.preDeleted.get(item.dir)
      if (entry && entry.deleted) {
        report.deleted.push(item.dir)
        report.freedBytes += item.bytes
        deletedIds.add(item.id)
      } else {
        const err = entry?.error ?? 'delete verification failed'
        report.failed.push({ path: item.dir, error: err })
        failedIds.add(item.id)
      }
    }
  } else {
    // P1-3：单条清理也把本次计划内的所有目录合并成一次 trashBatch 调用，
    // 不再逐目录起 PowerShell 子进程；结果按目录重新归因，保留失败隔离（R-05）。
    const doTrash = deps.trashPaths ?? trashPaths
    const dirs = plan.map((item) => item.dir)
    if (options.verifyPaths && !(await options.verifyPaths(dirs))) {
      return {
        ok: false,
        dryRun: false,
        error: 'plan-changed',
        sessionId: root,
        deleted: [],
        failed: dirs.map((dir) => ({ path: dir, error: 'plan-changed' })),
        freedBytes: 0,
        humanBytes: humanBytes(0),
      }
    }
    let result = { deleted: [], failed: [] }
    if (dirs.length > 0) {
      result = await doTrash(dirs, { permanent: options.deletion === 'permanent' })
    }
    const deletedSet = new Set(result?.deleted ?? [])
    const failureByPath = new Map((result?.failed ?? []).map((f) => [f.path, f.error]))
    for (const item of plan) {
      if (deletedSet.has(item.dir) && !fs.existsSync(item.dir)) {
        report.deleted.push(item.dir)
        report.freedBytes += item.bytes
        deletedIds.add(item.id)
      } else {
        const err = failureByPath.get(item.dir) ?? 'delete verification failed'
        report.failed.push({ path: item.dir, error: err })
        failedIds.add(item.id)
      }
    }
  }

  // R-05：统一「可继续处理集合」。只有目录确实删掉的 id、或确认仅缓存（磁盘无目录
  // 但宿主确实知道它）的 id 才能进入后续任何连带动作。失败项必须完整保留：
  // 否则会出现「日志还在、缓存/记账/临时目录已被清」的半删状态，用户无法恢复。
  let eligible = [...new Set([
    ...deletedIds,
    ...(planned.cacheOnlyIds ?? []),
  ])]

  report.projectionPaths = []
  // —— 再投影缓存行 ——
  if (options.purgeProjectionCache) {
    for (const id of eligible) {
       const r = await deps.purgeProjCacheRow(id, options.matches, options.deletion, options.verifyPaths)
      if (r?.deleted) report.projRows += 1
      report.projectionPaths.push(...(r?.paths ?? []))
      if (r?.failed?.length) {
        failedIds.add(id)
        report.failed.push(...r.failed)
      }
    }
  }

  eligible = eligible.filter(id => !failedIds.has(id))
  // —— 记账摘除 ——
  if (options.purgeWorkspaceAccounting) {
    for (const id of eligible) {
      let r
      try {
        r = await deps.detachWorkspace?.(id)
      } catch (error) {
        r = { changed: false, registryError: String(error?.message ?? error) }
      }
      if (r?.changed) report.wsRefs += 1
      if (r?.registryError) {
        failedIds.add(id)
        report.registryErrors.push({ sessionId: id, error: r.registryError })
        report.failed.push({ path: `workspace:${id}`, error: r.registryError })
      }
    }
    eligible = eligible.filter(id => !failedIds.has(id))
  }

  // —— 临时输出清扫（内容归因，预算约束）——
  if (options.sweepTempOutputs && deps.sweepTempOutputs && eligible.length > 0) {
    const r = await deps.sweepTempOutputs(eligible, {
      allowedPaths:options.tempPaths, matches:options.matches,
      maxFiles: options.tempSweepMaxFiles,
      maxBytes: options.tempSweepMaxBytes,
      permanent: options.deletion === 'permanent',
      // 配置驱动的前缀白名单与保护前缀（缺省由 sweepTempOutputs 自带默认值）
      prefixes: options.tempDirPrefixes,
      protectedPrefixes: options.protectedTempPrefixes,
      verifyPaths: options.verifyPaths })
    report.tempSweep = r?.swept ?? []
    report.tempSweepErrors = r?.errors ?? []
    // R-06：仅内容提及与存在冲突的目录只报告，不删除
    report.tempReview = r?.review ?? []
    report.tempConflicts = r?.conflicts ?? []
  }

  // —— 通知前端刷新 ——
  // D3：除「目录确实删掉」的 id 外，「磁盘上本就没有目录、只剩缓存」的 noop 会话
  // 也必须通知并记删除记录 —— 它们恰恰最需要被记为已清理，否则会永远留在列表里。
  // 约束保持第一轮修复：失败的 id 一律不通知（前端移除展示但文件还在就再也清不掉）。
  // 通知与墓碑同样只走 eligible：失败项既不通知（否则前端移除展示、文件还在就
  // 再也清不掉），也不写墓碑（否则会被过滤成幽灵条目）。
  const notifiableIds = new Set(eligible)
  for (const id of eligible) {
    deps.notifyRemoved?.(id)
    report.notified.push(id)
  }

  // —— tombstone 收尾记录：记下所有未失败、且确实已无目录的 id ——
  if (notifiableIds.size) deps.recordTombstone?.([...notifiableIds])
  report.failedIds = [...failedIds]
  report.movedBytes = report.freedBytes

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
 * P-1：两阶段执行。
 *   阶段 1 —— 逐个会话做预检与规划（不删除），收集所有待删目录；
 *   阶段 2 —— 把整批目录合并成**一次** trashPaths() 调用（其内部已按 1000 条
 *             分批），再把逐路径结果按会话归因，完成缓存、记账、删除记录与通知。
 *
 * 之前是逐条 purgeSession，每个会话各启动一次 PowerShell 子进程
 * （实测 415–432 ms/次），批量 50 个会话仅进程启动就要约 21 秒，界面全程冻结。
 *
 * 先做整批筛选：非法 id、重复项、运行中的会话跳过（不删任何文件）。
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
  // R-13：进度与取消都由调用方注入，模块本身不关心 UI。
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : () => false
  let cancelled = false

  // 整批只列举一次快照、只建一次会话目录索引：每个会话各做一次的代价是 O(N²)
  // R-20：快照不可用时整批拒绝（不是把每个会话都判成「不存在」）
  let snapshots
  try {
    snapshots = await deps.listSnapshots()
  } catch (error) {
    return {
      ok: false,
      error: 'unknown-existence',
      dryRun,
      detail: String(error?.message ?? error),
      requested: requested.length,
      results: [],
      skipped: [],
      deletedSessions: 0,
      failedSessions: 0,
      uniqueDirs: 0,
      plannedBytes: 0,
      movedBytes: 0,
      freedBytes: 0,
      humanBytes: humanBytes(0),
      trashCalls: 0,
    }
  }
  const dirIndex = buildSessionDirIndex()
  const snapshotDirs = snapshotDirMap(snapshots)
  const known = new Set(snapshots.map((s) => normalizeSessionId(s.header.id)))
  const shared = { ...options, dryRun, snapshots, dirIndex, snapshotDirs, known }
  // R-09：计划若绑定了会话 id，不在计划内的会话整条跳过（仅缓存会话在磁盘上
  // 没有目录，allowedPaths 管不到它的连带清理，必须按 id 再拦一道）
  const allowedIds = options.allowedIds instanceof Set ? options.allowedIds : null

  // —— 阶段 1：筛选 + 规划 ——
  const planned = []
  for (const [index, raw] of requested.entries()) {
    const sid = normalizeSessionId(raw ?? '')

    // 取消只影响「还没规划」的项：已规划但未删除的，统一在阶段 2b 之前处理
    if (shouldCancel()) {
      cancelled = true
      skipped.push({ sessionId: sid, reason: 'cancelled' })
      continue
    }
    onProgress({ phase: 'plan', processed: index + 1, total: requested.length })

    if (!isSessionId(sid)) {
      skipped.push({ sessionId: sid, reason: 'invalid-session-id' })
      continue
    }
    const canonical = resolveRequestedSessionId(sid, known, dirIndex, snapshotDirs)
    if (seen.has(canonical)) {
      skipped.push({ sessionId: canonical, reason: 'duplicate' })
      continue
    }
    seen.add(canonical)

    if (allowedIds && !allowedIds.has(canonical)) {
      skipped.push({ sessionId: canonical, reason: 'not-in-plan' })
      continue
    }

    const activity = await deps.isActive?.(canonical)
    if (activity === 'unknown') {
      skipped.push({ sessionId: canonical, reason: 'unknown-existence' })
      continue
    }
    if (activity === true || activity === 'active') {
      skipped.push({ sessionId: canonical, reason: 'session-active' })
      continue
    }
    if (activity === 'resident' && !residentDeletable(activity, canonical, deps, options)) {
      skipped.push({ sessionId: canonical, reason: 'session-loaded' })
      continue
    }

    let p
    try {
      p = await planSessionPurge(canonical, deps, shared)
    } catch (error) {
      results.push({ sessionId: canonical, ok: false, error: String(error?.message ?? error) })
      failedSessions += 1
      continue
    }
    if (p.kind === 'refused') {
      skipped.push({ sessionId: canonical, reason: p.error ?? 'refused' })
      continue
    }
    if (p.kind === 'absent' || p.kind === 'plan-emptied' || p.skippedByPlan?.length) {
      skipped.push({sessionId:canonical,reason:p.kind==='absent'?'absent':'not-in-plan'})
      continue
    }
    planned.push(p)
  }

  // R-10：统计一律按「唯一真实目录」汇总。父子会话同时勾选时，同一个目录会
  // 同时出现在两份计划里；按会话累加会把体积算两遍（实测 150 MB 被报成 200 MB）。
  const dirBytes = new Map()
  for (const p of planned) {
    for (const item of p.plan ?? []) {
      if (!dirBytes.has(item.dir)) dirBytes.set(item.dir, item.bytes ?? 0)
    }
  }
  const uniqueDirs = dirBytes.size
  const plannedBytes = [...dirBytes.values()].reduce((sum, bytes) => sum + bytes, 0)

  // 取消发生在任何删除之前：一条都不删，剩余项如实标记为已取消。
  // 这样不会出现「删了一半」的中间态（阶段 2b 是一次性批量删除，无法逐条中断）。
  if (!dryRun && cancelled) {
    for (const p of planned) skipped.push({ sessionId: p.sessionId, reason: 'cancelled' })
    return {
      ok: true,
      dryRun: false,
      cancelled: true,
      deletion: options.deletion === 'permanent' ? 'permanent' : 'recycle',
      requested: requested.length,
      results: [],
      skipped,
      deletedSessions: 0,
      failedSessions: 0,
      uniqueDirs,
      plannedBytes,
      movedBytes: 0,
      freedBytes: 0,
      humanBytes: humanBytes(0),
      trashCalls: 0,
    }
  }

  if (!dryRun) onProgress({ phase: 'execute', processed: 0, total: planned.length })

  // —— 阶段 2a：预演不删除 ——
  if (dryRun) {
    for (const p of planned) {
      const { kind, ...rest } = p
      results.push(rest)
    }
    return {
      ok: true,
      dryRun: true,
      deletion: options.deletion === 'permanent' ? 'permanent' : 'recycle',
      requested: requested.length,
      results,
      skipped,
      deletedSessions,
      failedSessions,
      uniqueDirs,
      plannedBytes,
      movedBytes: 0,
      freedBytes: plannedBytes,
      humanBytes: humanBytes(plannedBytes) }
  }

  // 每个会话只执行一次。先扁平化，避免父子同时勾选导致重复通知与记账。
  const targets = new Map()
  for (const p of planned) {
    for (const id of p.cascade) {
      if (targets.has(id)) continue
      const item = p.plan.find(x => x.id === id)
      if (!item && !p.cacheOnlyIds.includes(id)) continue
      targets.set(id, { ...p, sourceRoot: p.sessionId, sourceCascade: [...p.cascade], sessionId:id, cascade:[id], plan:item?[item]:[],
        kind:item?'plan':'noop', cacheOnlyIds:item?[]:[id], freedBytes:item?.bytes ?? 0 })
    }
  }
  const queue = [...targets.values()]
  let trashCalls = 0
  const failedIds = []
  const blockedCascadeIds = new Set()
  for (const p of planned) {
    let reason = null
    for (const id of p.cascade) {
      const state = await deps.isActive(id)
      if (state === false) continue
      // 已归档且只是宿主仍加载的，可以在删除前放行（没有活动可抢）
      if (residentDeletable(state, id, deps, options)) continue
      reason = state === 'unknown' ? 'unknown-existence' : state === 'resident' ? 'session-loaded' : 'activity-changed'
      break
    }
    if (reason) {
      for (const id of p.cascade) {
        blockedCascadeIds.add(id)
        skipped.push({ sessionId: id, reason })
      }
    }
  }
  for (let start=0; start<queue.length; start+=50) {
    await new Promise(resolve => setImmediate(resolve))
    if (shouldCancel()) {
      cancelled = true
      for (const p of queue.slice(start)) skipped.push({sessionId:p.sessionId,reason:'cancelled'})
      break
    }
    const chunk = []
    for (const p of queue.slice(start,start+50)) {
      if (!blockedCascadeIds.has(p.sessionId)) chunk.push(p)
    }
    if (chunk.length === 0) continue
    const dirs = chunk.flatMap(p => p.plan.map(x => x.dir)).filter(dir=>!options.matches || options.matches(dir))
    const preDeleted = new Map()
    if (dirs.length) {
      if (options.verifyPaths && !(await options.verifyPaths(dirs))) {
        for (const p of chunk) skipped.push({ sessionId: p.sessionId, reason: 'plan-changed' })
        continue
      }
      trashCalls++
      const r = await (deps.trashPaths ?? trashPaths)(dirs,{permanent:options.deletion==='permanent'})
      for (const dir of r.deleted ?? []) {
        if (!fs.existsSync(dir)) preDeleted.set(dir,{deleted:true})
      }
      for (const f of r.failed ?? []) preDeleted.set(f.path,{deleted:false,error:f.error})
      for (const [dir,value] of preDeleted) if(value.deleted) freedBytes += dirBytes.get(dir) ?? 0
    }
    for (const p of chunk) {
      try {
        const r = await purgeSession(p.sessionId,deps,{...shared,preplan:p,preDeleted})
        results.push(r)
        if (r.failed?.length || r.registryErrors?.length || r.tempSweepErrors?.length) {
          failedSessions++
          failedIds.push(p.sessionId)
        } else if (r.deleted.length) deletedSessions++
      } catch(error) {
        failedSessions++
        failedIds.push(p.sessionId)
        results.push({sessionId:p.sessionId,ok:false,error:String(error?.message ?? error)})
      }
      onProgress({phase:'execute',processed:results.length,total:queue.length,deletedSessions,failedSessions,skipped:skipped.length})
    }
  }
  return {ok:true,dryRun:false,cancelled,deletion:options.deletion??'recycle',requested:requested.length,
    results,skipped,deletedSessions,failedSessions,failedIds,uniqueDirs,plannedBytes,movedBytes:freedBytes,
    freedBytes,humanBytes:humanBytes(freedBytes),trashCalls}
}

/**
 * 只读扫描：列出可清理的会话（含归档标记、工作区归属、体积、是否活跃）。
 *
 * 归属判定两级：
 *   1. workspace.json 的会员登记（权威）
 *   2. 未登记时，用日志目录的 projectKey 反推工作区（推断，标记 inferred）
 */
export async function scanSessions(deps) {
  // R-20：快照读不到时不能显示「0 个会话」假装正常，要显式标记不可用
  let snapshots = []
  let snapshotsUnavailable = false
  try {
    snapshots = await deps.listSnapshots()
  } catch {
    snapshotsUnavailable = true
  }
  const projectKeyMap = deps.projectKeyMap ?? new Map()
  // 一次遍历建立「会话目录」与「projectKey 归属」索引，供所有行复用；
  // 之前每行都各做一次全根 readdir，会话多时是 O(N²) 同步 IO。
  // R-13：列表扫描走异步，避免大量会话时阻塞宿主（结果与同步版一致）
  const dirIndex = await buildSessionDirIndexAsync()
  const snapshotDirs = snapshotDirMap(snapshots)
  const projectKeyBySession = new Map()
  for (const [id, dir] of dirIndex) {
    projectKeyBySession.set(id, path.basename(path.dirname(dir)))
  }
  for (const [id, dir] of snapshotDirs) {
    if (!projectKeyBySession.has(id)) projectKeyBySession.set(id, path.basename(path.dirname(dir)))
  }
  const rows = []
  const rowDirs = new Map()
  // P1-3：已删会话的残留条目（宿主内存态/投影缓存未同步）用未过期墓碑过滤掉，
  // 否则面板会一直列出「删不掉」的幽灵会话。墓碑过期后自然重新可见。
  const tombstoned = deps.tombstoneIds ?? new Set()
  let filteredByTombstone = 0
  for (const snap of snapshots) {
    const id = normalizeSessionId(snap.header.id)
    const dir = dirIndex.get(id) ?? snapshotDirs.get(id) ?? null
    // 磁盘上还有目录就不按墓碑过滤（真面目仍在，需用户处理）
    if (dir === null && hasSessionId(tombstoned, id)) {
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

    const activityState = await deps.isActive(id)
    rowDirs.set(id, dir)
    rows.push({
      sessionId: id,
      // 会话标题由宿主写在投影缓存里；读不到时保持 null，客户端回退展示 session id。
      // 用 deps 注入便于测试，缺省走真实读取。
      title: (deps.readSessionTitle ?? readSessionTitle)(id) ?? null,
      cwd: snap.header.cwd ?? null,
      parent: snap.header.parentSession ?? null,
      // R-15：宿主旧字段优先；v4 header 没有 updatedAt，稍后用最新日志文件 mtime 补齐。
      updatedAt: snap.updatedAt ?? snap.header.updatedAt ?? snap.header.updated_at ?? null,
      archivedAt: snap.header.archivedAt ?? snap.header.archived_at ?? null,
      // R-13：先占位，循环结束后并发统计，避免逐行同步递归
      bytes: 0,
      onDisk: dir !== null,
      // active 只表示「正在执行回合」；已加载但空闲的 Agent 不算运行中。
      // resident 表示宿主内存里仍持有该 Session（归档不会卸载它）：已归档的可以删除，
      // 未归档的由客户端保持禁用。状态读不到时单列 activeUnknown，显示「状态未知」。
      active: activityState === true || activityState === 'active',
      activeUnknown: activityState === 'unknown',
      resident: activityState === 'resident',
      archived: loc?.archived ?? deps.isArchived?.(id) ?? false,
      workspaceId,
      workspaceTitle,
      workspacePath,
      inferred,
      projectKey })
  }
  // 并发取体积：1000 个会话逐行同步 sizeOf 会把主线程占住；异步版同层并发，
  // 结果与同步版一致（有对比测试）。
  await Promise.all(rows.map(async (row) => {
    const dir = rowDirs.get(row.sessionId) ?? null
    if (dir) {
      const stats = await dirStatsAsync(dir)
      row.bytes = stats.bytes
      if (!Number.isFinite(row.updatedAt) && !(typeof row.updatedAt === 'string' && row.updatedAt)) {
        row.updatedAt = stats.latestMtime || null
      }
    }
  }))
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
      // 宿主会话服务不可用：面板据此提示「无法读取」，删除入口也会拒绝
      snapshotsUnavailable } }
}
