import path from 'node:path'

import {
  canonicalSessionDir,
  existingSessionIds,
  humanBytes,
  hasSessionId,
  projectionCacheFiles,
} from './paths.js'
import { purgeCache } from './m2-cache.js'
import { purgeSession, purgeSessions, scanSessions } from './m1-session.js'
import { runHygieneAsync } from './m3-hygiene.js'
import { probeTrash, recycleSummary } from './trash.js'
import { probeLayout } from './compat.js'
import { decideExecution, buildBlockers } from './safety.js'
import { putPlan, takePlan, consumePlan } from './plans.js'
import { appendRecord, getRecord, expandPath } from './history.js'
import { createJob, updateJob, isCancelRequested, getJob, requestCancel } from './jobs.js'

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
 * @deprecated 0.10.0 起主路径不再调用本函数；破坏性入口恒要求
 * `dryRun:false` + `confirm:true` + `planId` 三件齐备。保留只为兼容旧测试。
 * 注意：requireExplicitConfirm 为 false 时不再放开确认（方案 B）。
 *
 * @param {object} resolved normalizeConfig 结果
 * @param {{dryRun?: boolean, confirm?: boolean}} args
 */
export function wantsExecute(resolved, args) {
  if (args?.dryRun !== false) return false
  if (resolved?.session?.requireExplicitConfirm === false) return true
  return args?.confirm === true
}
export function createActions(resolved,sessionDeps,getWorkspacePaths,context={}){
  const currentLayout = () => {
    try {
      return (context.probeLayout ?? probeLayout)()
    } catch {
      return { ok: false, readOnly: true, checks: [] }
    }
  }
  async function retryPaths(kind,opId,paths) {
    if (opId===undefined) return paths
    const record=await getRecord(opId)
    if(record?.kind!==kind || !record.failedPaths?.length) return null
    const norm=(p)=>{
      let value=expandPath(String(p))
      try { value=path.resolve(value) } catch { /* keep */ }
      return process.platform==='win32'?value.toLowerCase():value
    }
    const failed=new Set(record.failedPaths.map(norm))
    return paths.filter(p=>failed.has(norm(p)))
  }
  let opSeq = 0
  const nextOpId = () => `op_${Date.now().toString(36)}_${(opSeq += 1)}`
  // R-08：执行后留一条记录。失败不影响主流程（记录是附加价值，不是正确性前提）。
  async function logCleanup(entry, report) {
    try {
      await appendRecord({
        opId: nextOpId(),
        at: new Date().toISOString(),
        mode: resolved.deletion,
        ...entry }, resolved.history)
    } catch {
      report.warnings = [...(report.warnings ?? []),'清理记录写入失败，请手动核对结果。']
    }
  }
  // R-19：布局未验证时，任何「执行」都退回拒绝并说明原因（不静默降级为删除）
  async function executionBlock(plan) {
    const current = currentLayout()
    const modeChanged = plan.deletion && plan.deletion !== resolved.deletion
      ? [{
          code: 'mode-changed',
          message: '预演后删除方式已改变，本次拒绝执行；请重新预演并确认新的删除方式。',
        }]
      : []
    if (modeChanged.length) {
      return { ok: false, dryRun: true, readOnly: true, layout: current, blockers: modeChanged,
        error: modeChanged[0].code, hint: modeChanged[0].message }
    }
    const trash = current.ok && resolved.deletion === 'recycle'
      ? await (context.probeTrash ?? probeTrash)([...plan.paths,...(plan.related??[])]) : null
    const blockers = buildBlockers({layout:current,trash,deletion:resolved.deletion})
    if (!blockers.length) return null
    return {ok:false,dryRun:true,readOnly:true,layout:current,blockers,
      error:blockers[0].code,hint:blockers[0].message}
  }
  async function previewBlockers(paths = []) {
    const current = currentLayout()
    const trash = current.ok && resolved.deletion === 'recycle'
      ? await (context.probeTrash ?? probeTrash)(paths)
      : null
    return buildBlockers({ layout: current, trash, deletion: resolved.deletion })
  }
  /** 计划内所有目录及关联路径必须在第一次不可逆删除前保持原指纹。 */
  async function planChanged(plan) {
    const changed = [...new Set([...(plan.paths ?? []), ...(plan.related ?? [])])]
    const valid = plan.verifyPaths
      ? await plan.verifyPaths(changed)
      : changed.every((p) => plan.matches?.(p))
    if (valid) return null
    const current = []
    for (const p of changed) {
      const ok = plan.verifyPaths ? await plan.verifyPaths([p]) : plan.matches?.(p)
      if (!ok) current.push(p)
    }
    if (!current.length) return null
    return {
      ok: false,
      error: 'plan-changed',
      dryRun: true,
      reason: 'plan-changed',
      hint: '预演后目标或关联缓存发生变化，请重新预演；本次未删除任何内容。',
      changedPaths: current.slice(0, 20),
    }
  }
  let activeExecution = null
  function acquireExecution(kind) {
    if (activeExecution) return false
    activeExecution = kind
    return true
  }
  function releaseExecution() {
    activeExecution = null
  }
  function busyResult() {
    return {
      ok: false,
      dryRun: true,
      error: 'busy',
      reason: 'busy',
      hint: '已有清理任务正在执行，请等待完成后再试。',
    }
  }
  const sessionOptions = () => ({
    ...resolved.session,
    deletion: resolved.deletion,
    // P1-5：临时清扫的前缀白名单与保护前缀由 cache 段配置驱动
    tempDirPrefixes: resolved.cache.tempDirPrefixes,
    protectedTempPrefixes: resolved.cache.protectedTempPrefixes })

  // 工具与面板路由共用同一组业务动作：同一逻辑只写一遍，两边不会各自走样
  // （此前 execute 与 routeApi 各抄一份，默认行数等细节已经开始出现差异）
  const actions = {
    async listSessions(args = {}, defaultLimit = 50) {
      const disabled = assertEnabled(resolved, 'session')
      if (disabled) return disabled
      const scan = await scanSessions(sessionDeps)
      const totalRows = scan.rows.length
      let rows = scan.rows
      if (args.onlyArchived) rows = rows.filter((r) => r.archived)
      // N5：过滤前统计全量与会话，让面板能提示「另有 N 个未归档会话未显示」。
      const total = totalRows
      const archivedHidden = totalRows - rows.length
      const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.trunc(args.limit)) : defaultLimit
      const shown = rows.slice(0, limit)
      return {
        rows: shown,
        summary: {
          count: rows.length,
          total,
          archivedHidden,
          inferred: rows.filter(r=>r.inferred).length,
          ungrouped: rows.filter(r=>!r.workspaceId).length,
          bytes: rows.reduce((s, r) => s + r.bytes, 0),
          humanBytes: humanBytes(rows.reduce((s, r) => s + r.bytes, 0)),
          filteredByTombstone: scan.summary?.filteredByTombstone ?? 0,
          // R-20：服务不可用时如实上报，面板据此提示「无法读取」而不是「0 个」
          snapshotsUnavailable: scan.summary?.snapshotsUnavailable === true },
        truncated: rows.length > shown.length }
    },
    async purgeSession(args = {}) {
      const disabled = assertEnabled(resolved, 'session')
      if (disabled) return disabled
      const {execute,reason}=decideExecution({args})
      const batch = Array.isArray(args.sessionIds) ? args.sessionIds : null
      const planTtl = resolved.plan.ttlMinutes * 60000
      const runWith = (dryRun, extra = {}) => (batch
        ? purgeSessions(batch, sessionDeps, { ...sessionOptions(), ...extra, dryRun })
        : purgeSession(String(args.sessionId ?? ''), sessionDeps, { ...sessionOptions(), ...extra, dryRun }))
      // R-08：执行后留一条清理记录。同步与后台两种执行方式都必须记——
      // 面板的批量清理默认走后台任务，漏掉这条路径等于面板删过的会话在
      // 「清理记录 / 恢复检查」里永远查不到。
      const before = new Map()
      // P2-3：标题随投影缓存消失，必须在执行删除之前采集；覆盖主会话 + 全部级联 id。
      async function captureBefore(plan) {
        const ids = new Set([...(plan?.ids ?? []), ...(plan?.cascade ?? [])])
        for (const id of ids) {
          let loc = null
          try { loc = sessionDeps.locate?.(id) ?? null } catch { loc = null }
          let title = null
          try { title = sessionDeps.readSessionTitle?.(id) ?? null } catch { title = null }
          before.set(id, { ...(loc ?? {}), title })
        }
      }
      const recordCleanup = async (report) => {
        if (!report || report.ok === false) return
        const rows = batch ? (report.results ?? []) : [report]
        const snapshots = rows
          .flatMap((r) => (r.notified ?? []).map((id) => ({ sessionId: id, loc: before.get(id) })))
          .map(({ sessionId, loc }) => ({
            sessionId,
            workspaceId: loc?.workspaceId ?? null,
            archived: Boolean(loc?.archived),
            pinned: Boolean(loc?.pinned),
            ...(loc?.title ? { title: loc.title } : {}) }))
        const failedCount = Array.isArray(report.failed)
          ? report.failed.length
          : Number(report.failedSessions ?? 0)
        const hasErrors = failedCount > 0
          || (report.registryErrors?.length ?? 0) > 0
          || (report.tempSweepErrors?.length ?? 0) > 0
          || (report.skipped?.length ?? 0) > 0
          || (report.skippedByPlan?.length ?? 0) > 0
        await logCleanup({
          kind: 'session',
          ids: rows.flatMap((r) => r.notified ?? []),
          paths: rows.flatMap(r=>[...(r.deleted??[]),...(r.projectionPaths??[]),...(r.tempSweep??[])]),
          bytes: report.movedBytes ?? report.freedBytes ?? 0,
          // 空数组是 truthy：不能直接拿 failed 当条件，否则成功也会记成 partial
          result: report.cancelled ? 'cancelled' : hasErrors ? 'partial' : 'ok',
          failedIds: report.failedIds ?? [],
          workspaceSnapshot: snapshots }, report)
      }
      if (!execute) {
        const report = await runWith(true)
        const rows = batch ? (report.results ?? []) : [report]
        const paths = rows.flatMap((r) => (r.plan ?? []).map((it) => it.dir))
        // R-09：计划同时绑定会话 id。仅缓存会话在磁盘上没有目录，只记路径的话
        // 它在计划里不留任何痕迹，执行时换一个仅缓存会话也能通过 allowedPaths。
        const ids = report?.ok === false ? [] : rows.map((r) => r.sessionId).filter(Boolean)
        const cascade = new Set(rows.filter(r=>r.ok && !r.absent).flatMap(r=>r.cascade??[]))
        const cacheOnly = new Set(rows.flatMap(r=>r.cacheOnlyIds??[]))
        const projections = resolved.session.purgeProjectionCache
          ? [...new Set([...cascade].flatMap((id) => projectionCacheFiles(id)))]
          : []
        const temp = resolved.session.sweepTempOutputs && cascade.size ? await sessionDeps.sweepTempOutputs([...cascade],{
          dryRun:true,prefixes:resolved.cache.tempDirPrefixes,protectedPrefixes:resolved.cache.protectedTempPrefixes,
          maxFiles:resolved.session.tempSweepMaxFiles,maxBytes:resolved.session.tempSweepMaxBytes
        }) : null
        const tempPaths=new Set((temp?.candidates??[]).map(item=>item.path))
        const related=[...projections,...tempPaths]
        const refused = report?.ok === false
          ? [{ code: report.error ?? 'refused', message: `本次预检被拒绝：${report.error ?? 'unknown'}` }]
          : []
        const planResult = await putPlan('session', paths, {
          ttlMs: planTtl,
          ids,
          deletion: resolved.deletion,
          extra:{cascade,cacheOnly,tempPaths,related,temp},
        })
        const blockers = await previewBlockers([...paths, ...related])
        return {
          ...report,
          reason,
          blockers: [
            ...blockers,
            ...refused,
          ],
          related, tempReview:temp?.review??[],tempConflicts:temp?.conflicts??[],
          ...planResult }
      }
      const plan = await takePlan(args.planId, 'session', { consume: false })
      if (!plan.ok) return { ok: false, error: plan.error, dryRun: true, reason }
      // R-09：执行请求里的会话必须都在预演清单内，不在的按「不在计划内」处理
      const extra = { allowedPaths: plan.paths, allowedCascadeIds:plan.cascade,allowedCacheOnlyIds:plan.cacheOnly,
        tempPaths:plan.tempPaths,matches:plan.matches,verifyPaths:plan.verifyPaths }
      if (plan.ids) {
        if (batch) {
          extra.allowedIds = plan.ids
        } else if (!hasSessionId(plan.ids, canonicalSessionDir(String(args.sessionId ?? '')))) {
          return { ok: false, error: 'plan-mismatch', dryRun: true, reason }
        }
      }
      if (!acquireExecution('session')) return busyResult()
      let handedOff = false
      try {
      const executionDeletion = plan.deletion ?? resolved.deletion
      try {
        const blocked = await executionBlock({ ...plan, deletion: executionDeletion })
        if (blocked) return blocked
        const changed = await planChanged(plan)
        if (changed) return changed
        // P2-3：执行删除前采集主会话与全部级联会话的 loc/title（含异步后台路径启动前）。
        await captureBefore(plan)
        if (!await plan.verifyPaths?.([...plan.paths, ...plan.related]) && plan.verifyPaths) {
          return { ok: false, error: 'plan-changed', dryRun: true }
        }
        if (!consumePlan(args.planId)) return { ok: false, error: 'plan-mismatch', dryRun: true, reason }
        // R-13：批量执行可转后台，面板拿 jobId 轮询进度并可请求停止后续处理
        if (args.async === true && batch) {
          const jobId = createJob('session')
          void (async () => {
            try {
              const r = await runWith(false, {
                ...extra,
                deletion: executionDeletion,
                onProgress: (p) => updateJob(jobId, { progress: p }),
                shouldCancel: () => isCancelRequested(jobId),
              })
              await recordCleanup(r)
              updateJob(jobId, {
                state: 'done',
                progress: { phase: 'done', processed: r.results?.length ?? 0, total: (r.results?.length ?? 0) + (r.skipped?.length ?? 0) },
                result: r,
              })
            } catch (error) {
              updateJob(jobId, { state: 'error', error: String(error?.message ?? error) })
            } finally {
              releaseExecution()
            }
          })()
          handedOff = true
          return { ok: true, dryRun: false, jobId }
        }
        const report = await runWith(false, { ...extra, deletion: executionDeletion })
        report.tempReview=plan.temp?.review??[]
        report.tempConflicts=[...(plan.temp?.conflicts??[]),...(report.tempConflicts??[])]
        await recordCleanup(report)
        return report
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error), dryRun: true }
      }
      } finally {
        if (!handedOff) releaseExecution()
      }
    },
    async cache(args = {}) {
      const disabled = assertEnabled(resolved, 'cache')
      if (disabled) return disabled
      // S2：缓存清理与其余破坏性入口统一确认规则 —— 执行需 dryRun:false + confirm:true
      // （受 session.requireExplicitConfirm 控制，与 purgeSession 一致）
      const {execute,reason}=decideExecution({args})
      const planTtl = resolved.plan.ttlMinutes * 60000
      const scanOptions = {
        existingIds: existingSessionIds(),
        include: Array.isArray(args.include) ? args.include : undefined }
      if (!execute) {
        const report = await purgeCache(resolved, { ...scanOptions, dryRun: true })
        const paths = await retryPaths('cache',args.retryOpId,report.groups.flatMap((g) => g.items.map((i) => i.path)))
        if(!paths) return {ok:false,error:'invalid-retry',dryRun:true}
        const blockers = await previewBlockers(paths)
        return {
          ...report,
          reason,
          blockers,
          ...(await putPlan('cache', paths, { ttlMs: planTtl, deletion: resolved.deletion })),
          candidates: paths.slice(0, 200),
          candidateCount: paths.length }
      }
      const plan = await takePlan(args.planId, 'cache', { consume: false })
      if (!plan.ok) return { ok: false, error: plan.error, dryRun: true, reason }
      if (!acquireExecution('cache')) return busyResult()
      const executionDeletion = plan.deletion ?? resolved.deletion
      try {
        const blocked = await executionBlock({ ...plan, deletion: executionDeletion })
        if (blocked) return blocked
        const changed = await planChanged(plan)
        if (changed) return changed
        if (!consumePlan(args.planId)) return { ok: false, error: 'plan-mismatch', dryRun: true, reason }
        const report = await purgeCache({ ...resolved, deletion: executionDeletion }, { ...scanOptions, dryRun: false, allowedPaths: new Set([...plan.paths].filter(plan.matches)), verifyPaths: plan.verifyPaths })
        await logCleanup({
          kind: 'cache',
          ids: [],
          paths: report.deleted ?? [],
          bytes: report.freedBytes ?? 0,
          result: (report.failed?.length ?? 0) > 0 ? 'partial' : 'ok',
          failedPaths: (report.failed ?? []).map((f) => f.path) },report)
        return report
      } finally {
        releaseExecution()
      }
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
          try {
            const value = path.resolve(p)
            return process.platform === 'win32' ? value.toLowerCase() : value
          } catch {
            const value = String(p)
            return process.platform === 'win32' ? value.toLowerCase() : value
          }
        }
        const want = norm(requested)
        const hit = allPaths.find((p) => norm(p) === want)
        if (!hit) {
          return {
            ok: false,
            error: 'unknown-workspace',
            workspacePath: requested,
            hint: '只能清理已注册的工作区；请先在 DSH 里打开该工作区（或在面板中选择）。' }
        }
        targets = [hit]
      }
      const {execute,reason}=decideExecution({args,mode:resolved.hygiene.mode})
      if(resolved.invalid.length) return {ok:false,error:'invalid-config',dryRun:true,invalid:resolved.invalid}
      const planTtl = resolved.plan.ttlMinutes * 60000
      // P1-2：detailLimit 夹取到 [0,200]，默认 40；明细只截断展示，计数与删除仍基于完整列表。
      const detailLimit = Number.isFinite(args.detailLimit)
        ? Math.max(0, Math.min(200, Math.trunc(args.detailLimit)))
        : undefined
      if (!execute) {
        const report = await runHygieneAsync(targets, resolved, { dryRun: true, collectPaths: true, ...(detailLimit === undefined ? {} : { detailLimit }) })
        const paths = await retryPaths('hygiene',args.retryOpId,report.allDeletable ?? [])
        if(!paths) return {ok:false,error:'invalid-retry',dryRun:true}
        delete report.allDeletable
        const blockers = await previewBlockers(paths)
        return {
          ...report,
          reason,
          blockers,
          warnings: resolved.warnings,
          ...(await putPlan('hygiene', paths, { ttlMs: planTtl, deletion: resolved.deletion })),
          candidates: paths.slice(0, 200),
          candidateCount: paths.length }
      }
      const plan = await takePlan(args.planId, 'hygiene', { consume: false })
      if (!plan.ok) return { ok: false, error: plan.error, dryRun: true, reason }
      if (!acquireExecution('hygiene')) return busyResult()
      const executionDeletion = plan.deletion ?? resolved.deletion
      try {
        const blocked = await executionBlock({ ...plan, deletion: executionDeletion })
        if (blocked) return blocked
        const changed = await planChanged(plan)
        if (changed) return changed
        if (!consumePlan(args.planId)) return { ok: false, error: 'plan-mismatch', dryRun: true, reason }
        const report = await runHygieneAsync(targets, { ...resolved, deletion: executionDeletion }, { dryRun: false, allowedPaths: plan.paths, matches: plan.matches, verifyPaths: plan.verifyPaths, ...(detailLimit === undefined ? {} : { detailLimit }) })
        await logCleanup({
          kind: 'hygiene',
          ids: [],
          paths: report.deleted ?? [],
          bytes: report.freedBytes ?? 0,
          result: (report.failed?.length ?? 0) > 0 ? 'partial' : 'ok',
          failedPaths: (report.failed ?? []).map((f) => f.path) },report)
        return {
          ...report,
          reason,
          warnings: [...resolved.warnings,...(report.warnings??[])] }
      } finally {
        releaseExecution()
      }
    },
    // R-13/R-17：后台任务查询与「停止后续处理」
    jobStatus(jobId) {
      return getJob(String(jobId ?? '')) ?? { ok: false, error: 'unknown-job' }
    },
    jobCancel(jobId) {
      return requestCancel(String(jobId ?? ''))
    },
    // R-17：一次汇总三类数据，供面板顶部四卡（回收站单独探测，避免拖慢）
    async overview() {
      const result = { ok: true, scannedAt: new Date().toISOString() }
      const recycle = recycleSummary()
      if (resolved.session.enabled) {
        try {
          const scan = await scanSessions(sessionDeps)
          result.sessions = scan.summary.snapshotsUnavailable ? {error:'unknown'} : { count: scan.summary.count, bytes: scan.summary.bytes, humanBytes: scan.summary.humanBytes }
        } catch {
          result.sessions = { error: 'unknown' }
        }
      }
      if (resolved.cache.enabled) {
        const c = await purgeCache(resolved, { existingIds: existingSessionIds(), dryRun: true })
        result.cache = { count: c.summary.items, bytes: c.summary.bytes, humanBytes: c.summary.humanBytes }
      }
      if (resolved.hygiene.enabled) {
        const h = await runHygieneAsync(getWorkspacePaths(), resolved, { dryRun: true })
        result.drafts = {
          count: h.summary.deletable.count,
          bytes: h.summary.deletable.bytes,
          humanBytes: h.summary.humanBytes,
        }
      }
      const bin=await recycle
      result.recycle=bin.ok?{count:bin.items,bytes:bin.bytes,humanBytes:bin.bytes==null?'大小未知':humanBytes(bin.bytes)}:{error:'unavailable'}
      return result
    },
    // P2-1：面板删除方式开关（方案 C，纯内存态；重启回落配置默认）。
    async setMode(args = {}) {
      if (activeExecution) return busyResult()
      const mode = args?.deletion
      if (mode !== 'recycle' && mode !== 'permanent') {
        return { ok: false, error: 'invalid-mode', hint: 'deletion 只能是 recycle 或 permanent' }
      }
      if (mode === 'permanent' && args?.confirmText !== '永久删除') {
        return { ok: false, error: 'confirm-text-required', hint: '切换到永久删除需要输入确认词「永久删除」' }
      }
      const previous = resolved.deletion
      resolved.deletion = mode
      await logCleanup({
        kind: 'mode',
        ids: [],
        paths: [],
        bytes: 0,
        result: 'ok',
        mode,
        previousMode: previous,
      }, {})
      return { ok: true, deletion: mode, previous, persisted: false }
    },
  }
  for(const key of ['purgeSession','cache','hygiene']) {
    const run=actions[key]
    actions[key]=async args=>{
      const mode=resolved.deletion
      const result=await run(args)
      return {deletion:mode,...result}
    }
  }
  return actions
}
