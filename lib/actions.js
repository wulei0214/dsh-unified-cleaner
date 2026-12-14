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
import { trashPaths, emptyRecycleBin, emptyRecycleBinCount, trashCapability } from './trash.js'
import {decideExecution, buildBlockers} from './safety.js'
import {putPlan, takePlan} from './plans.js'
import {appendRecord} from './history.js'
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
export function createActions(resolved,sessionDeps,getWorkspacePaths,context={}){
  const layout = context.layout ?? { ok: true, readOnly: false }
  let opSeq = 0
  const nextOpId = () => `op_${Date.now().toString(36)}_${(opSeq += 1)}`
  // R-08：执行后留一条记录。失败不影响主流程（记录是附加价值，不是正确性前提）。
  async function logCleanup(entry) {
    try {
      await appendRecord({
        opId: nextOpId(),
        at: new Date().toISOString(),
        mode: resolved.deletion,
        ...entry,
      }, resolved.history)
    } catch {
      /* 记录失败不改变清理结果 */
    }
  }
  // R-19：布局未验证时，任何「执行」都退回拒绝并说明原因（不静默降级为删除）
  const layoutBlock = () => (layout.ok ? null : {
    ok: false,
    error: 'layout-unverified',
    dryRun: true,
    readOnly: true,
    layout,
    hint: '当前 DSH 磁盘布局未被本插件验证过，已降级为只读。请升级插件，或只做扫描。',
  })
  const sessionOptions = () => ({
    ...resolved.session,
    deletion: resolved.deletion,
    // P1-5：临时清扫的前缀白名单与保护前缀由 cache 段配置驱动
    tempDirPrefixes: resolved.cache.tempDirPrefixes,
    protectedTempPrefixes: resolved.cache.protectedTempPrefixes,
  })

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
      const {execute,reason}=decideExecution({args})
      const batch = Array.isArray(args.sessionIds) ? args.sessionIds : null
      const planTtl = resolved.plan.ttlMinutes * 60000
      const runWith = (dryRun, extra = {}) => (batch
        ? purgeSessions(batch, sessionDeps, { ...sessionOptions(), ...extra, dryRun })
        : purgeSession(String(args.sessionId ?? ''), sessionDeps, { ...sessionOptions(), ...extra, dryRun }))
      if (!execute) {
        const report = await runWith(true)
        const paths = batch
          ? (report.results ?? []).flatMap((r) => (r.plan ?? []).map((it) => it.dir))
          : (report.plan ?? []).map((it) => it.dir)
        const refused = report?.ok === false
          ? [{ code: report.error ?? 'refused', message: `本次预检被拒绝：${report.error ?? 'unknown'}` }]
          : []
        return {
          ...report,
          reason,
          blockers: [
            ...buildBlockers({ layout, trash: trashCapability(), deletion: resolved.deletion }),
            ...refused,
          ],
          ...putPlan('session', paths, { ttlMs: planTtl }),
        }
      }
      const plan = takePlan(args.planId, 'session')
      if (!plan.ok) return { ok: false, error: plan.error, dryRun: true, reason }
      const blocked = layoutBlock()
      if (blocked) return blocked
      const report = await runWith(false, { allowedPaths: plan.paths })
      const rows = batch ? (report.results ?? []) : [report]
      const snapshots = rows
        .flatMap((r) => (r.notified ?? []).map((id) => ({ sessionId: id, loc: sessionDeps.locate?.(id) ?? null })))
        .map(({ sessionId, loc }) => ({
          sessionId,
          workspaceId: loc?.workspaceId ?? null,
          archived: Boolean(loc?.archived),
          pinned: Boolean(loc?.pinned),
        }))
      await logCleanup({
        kind: 'session',
        ids: rows.flatMap((r) => r.notified ?? []),
        paths: rows.flatMap((r) => r.deleted ?? []),
        bytes: report.movedBytes ?? report.freedBytes ?? 0,
        result: (report.failed ?? report.failedSessions > 0) ? 'partial' : 'ok',
        failedIds: rows.flatMap((r) => (r.failed ?? []).map((f) => f.path)),
        workspaceSnapshot: snapshots,
      })
      return report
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
        include: Array.isArray(args.include) ? args.include : undefined,
      }
      if (!execute) {
        const report = purgeCache(resolved, { ...scanOptions, dryRun: true })
        const paths = report.groups.flatMap((g) => g.items.map((i) => i.path))
        return {
          ...report,
          reason,
          blockers: buildBlockers({ layout, trash: trashCapability(), deletion: resolved.deletion }),
          ...putPlan('cache', paths, { ttlMs: planTtl }),
          candidates: paths.slice(0, 200),
          candidateCount: paths.length,
        }
      }
      const plan = takePlan(args.planId, 'cache')
      if (!plan.ok) return { ok: false, error: plan.error, dryRun: true, reason }
      const blocked = layoutBlock()
      if (blocked) return blocked
      const report = purgeCache(resolved, { ...scanOptions, dryRun: false, allowedPaths: plan.paths })
      await logCleanup({
        kind: 'cache',
        ids: [],
        paths: report.deleted ?? [],
        bytes: report.freedBytes ?? 0,
        result: (report.failed?.length ?? 0) > 0 ? 'partial' : 'ok',
        failedIds: (report.failed ?? []).map((f) => f.path),
      })
      return report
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
      const {execute,reason}=decideExecution({args,mode:resolved.hygiene.mode})
      if(resolved.invalid.length) return {ok:false,error:'invalid-config',dryRun:true,invalid:resolved.invalid}
      const planTtl = resolved.plan.ttlMinutes * 60000
      if (!execute) {
        const report = runHygiene(targets, resolved, { dryRun: true, collectPaths: true })
        const paths = report.allDeletable ?? []
        delete report.allDeletable
        return {
          ...report,
          reason,
          blockers: buildBlockers({ layout, trash: trashCapability(), deletion: resolved.deletion }),
          warnings: resolved.warnings,
          ...putPlan('hygiene', paths, { ttlMs: planTtl }),
          candidates: paths.slice(0, 200),
          candidateCount: paths.length,
        }
      }
      const plan = takePlan(args.planId, 'hygiene')
      if (!plan.ok) return { ok: false, error: plan.error, dryRun: true, reason }
      const blocked = layoutBlock()
      if (blocked) return blocked
      const report = runHygiene(targets, resolved, { dryRun: false, allowedPaths: plan.paths })
      await logCleanup({
        kind: 'hygiene',
        ids: [],
        paths: report.deleted ?? [],
        bytes: report.freedBytes ?? 0,
        result: (report.failed?.length ?? 0) > 0 ? 'partial' : 'ok',
        failedIds: (report.failed ?? []).map((f) => f.path),
      })
      return {
        ...report,
        reason,
        warnings: resolved.warnings,
      }
    },
  }
return actions
}
