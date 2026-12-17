/**
 * M3 工作区临时文件卫生。
 *
 * 默认只盘点不删除。只扫描草稿夹（draft/temp/tmp/.draft），
 * 按全局规范把候选分成「可删除 / 待确认 / 禁止删除」三类：
 *   - 可删除：位于草稿夹内，且文件名命中 tmp/bak/~$/_check-* 模式
 *   - 待确认：草稿夹内的其它文件
 *   - 禁止删除：命中 protectedGlobs（node_modules/.git）或符号链接
 *
 * mode='trash' 时只清理「可删除」桶。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { humanBytes, isSymlink, sizeOf } from './paths.js'
import { trashBatch, trashPaths } from './trash.js'

function globToRegExp(glob) {
  // 只支持 **/ 与 *；足够覆盖 node_modules/**、.git/** 这类保护模式。
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '\u0000')
    .replace(/\*/gu, '[^/\\\\]*')
    .replace(/\u0000/gu, '.*')
  return new RegExp(`^${escaped}$`, 'u')
}

import {compileProtection,validDraftName,safeChild} from './safety.js'

const MAX_WALK_DEPTH = 12

/**
 * 异步遍历（R-13）。与 walk() 保持同一判定顺序：保护 → 符号链接 → 目录/文件。
 * 同层文件的大小用 Promise.all 并发取，避免逐个 await。
 */
async function walkAsync(dir, base, out, protectedMatchers, depth = 0) {
  if (depth > MAX_WALK_DEPTH) {
    out.depthSkippedDirs += 1
    return
  }
  let entries = []
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    out.unreadableDirs = (out.unreadableDirs ?? 0) + 1
    return
  }
  const files = []
  const dirs = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(base, full)
    if (protectedMatchers.some((re) => re.test(rel.replaceAll('\\', '/')))) {
      out.protected.push({ path: full, rel, reason: 'protected-glob' })
      continue
    }
    let lst = null
    try {
      lst = await fsp.lstat(full)
    } catch {
      out.unreadableDirs = (out.unreadableDirs ?? 0) + 1
      continue
    }
    if (lst.isSymbolicLink()) {
      out.protected.push({ path: full, rel, reason: 'symbolic link' })
      continue
    }
    if (entry.isDirectory()) dirs.push(full)
    else if (entry.isFile()) files.push({ full, rel })
  }
  const sizes = await Promise.all(files.map(async ({ full }) => {
    try {
      return (await fsp.stat(full)).size
    } catch {
      return 0
    }
  }))
  files.forEach((entry, i) => out.files.push({ path: entry.full, rel: entry.rel, bytes: sizes[i] }))
  for (const sub of dirs) await walkAsync(sub, base, out, protectedMatchers, depth + 1)
}

/**
 * 异步版 scanWorkspace。分类与保护规则与同步版一致，供面板与工具使用。
 */
export async function scanWorkspaceAsync(workspacePath, cfg) {
  const groups = { deletable: [], review: [], protected: [], depthSkippedDirs: 0, unreadableDirs: 0 }
  const { ok, matchers: protectedMatchers } = compileProtection(cfg.protectedGlobs ?? [])
  if (!ok) return { ...groups, error: 'invalid-config' }
  const patterns = (cfg.patterns ?? []).map(globToRegExp)

  for (const draftName of cfg.draftDirs ?? []) {
    if (!validDraftName(draftName)) continue
    const draftPath = path.join(workspacePath, draftName)
    let stat
    try {
      stat = await fsp.lstat(draftPath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue
    if (!safeChild(workspacePath, draftPath)) {
      groups.protected.push({ path: draftPath, reason: 'unsafe-path' })
      continue
    }
    const out = { files: [], protected: [], depthSkippedDirs: 0, unreadableDirs: 0 }
    await walkAsync(draftPath, workspacePath, out, protectedMatchers)
    for (const f of out.files) {
      if (patterns.some((re) => re.test(path.basename(f.path)))) groups.deletable.push(f)
      else groups.review.push(f)
    }
    for (const p of out.protected) groups.protected.push(p)
    groups.depthSkippedDirs += out.depthSkippedDirs
    groups.unreadableDirs += out.unreadableDirs
  }
  return groups
}

function walk(dir, base, out, protectedMatchers, depth = 0) {
  if (depth > MAX_WALK_DEPTH) {
    // 深度上限：静默返回会让第 13 层及更深的文件既不扫描也无提示，
    // 因此在结果里如实计数（D1 附带要求）。
    out.depthSkippedDirs += 1
    return
  }
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    // 读不到的目录如实计数（与异步版同名同义），不能静默当成「空目录」
    out.unreadableDirs = (out.unreadableDirs ?? 0) + 1
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(base, full)
    if (protectedMatchers.some(re=>re.test(rel.replaceAll('\\','/')))) {
      // 命中的目录/文件整体跳过；目录记一条，便于面板展示「保护了多少」
      out.protected.push({ path: full, rel, reason: 'protected-glob' })
      continue
    }
    if (isSymlink(full)) {
      out.protected.push({ path: full, rel, reason: 'symbolic link' })
      continue
    }
    if (entry.isDirectory()) {
      walk(full, base, out, protectedMatchers, depth + 1)
    } else if (entry.isFile()) {
      out.files.push({ path: full, rel, bytes: sizeOf(full) })
    }
  }
}

/**
 * 扫描一个工作区的草稿夹。
 * @param {string} workspacePath
 * @param {object} cfg hygiene 段
 */
export function scanWorkspace(workspacePath, cfg) {
  // unreadableDirs 与异步版保持同名字段：读不到的目录数要如实回报，不能静默当成空
  const groups = { deletable: [], review: [], protected: [], depthSkippedDirs: 0, unreadableDirs: 0 }
  // D1：保护规则按路径段匹配任意层级（详见 compileProtectedGlob）
  const {ok,matchers:protectedMatchers}=compileProtection(cfg.protectedGlobs??[])
  if(!ok) return {...groups,error:'invalid-config'}
  const patterns=(cfg.patterns??[]).map(globToRegExp)

  for (const draftName of cfg.draftDirs ?? []) {
    if(!validDraftName(draftName)) continue
    const draftPath = path.join(workspacePath, draftName)
    let stat
    try {
      stat = fs.lstatSync(draftPath)
    } catch {
      continue
    }
    if(!safeChild(workspacePath,draftPath)) {groups.protected.push({path:draftPath,reason:'unsafe-path'}); continue}
    if (!stat.isDirectory()) continue
    const out = { files: [], protected: [], depthSkippedDirs: 0, unreadableDirs: 0 }
    walk(draftPath, workspacePath, out, protectedMatchers)
    for (const f of out.files) {
      if (patterns.some(re=>re.test(path.basename(f.path)))) {
        groups.deletable.push(f)
      } else {
        groups.review.push(f)
      }
    }
    for (const p of out.protected) groups.protected.push(p)
    groups.depthSkippedDirs += out.depthSkippedDirs
    groups.unreadableDirs += out.unreadableDirs ?? 0
  }
  return groups
}

/**
 * @param {string[]} workspacePaths
 * @param {object} resolved
 * @param {{dryRun?: boolean, detailLimit?: number}} options
 */
export function runHygiene(workspacePaths, resolved, options = {}) {
  const cfg = resolved.hygiene
  const perWorkspace = workspacePaths.map((wsPath) => ({ wsPath, groups: scanWorkspace(wsPath, cfg) }))
  return assemble(perWorkspace, resolved, options)
}

/**
 * 异步版扫描（R-13）：用 fs.promises 递归，避免大草稿夹把主线程占满。
 * 分类规则与统计完全复用 assemble()，所以同步/异步结果必须一致（有对比测试）。
 */
export async function runHygieneAsync(workspacePaths, resolved, options = {}) {
  const cfg = resolved.hygiene
  const perWorkspace = []
  for (const wsPath of workspacePaths) {
    perWorkspace.push({ wsPath, groups: await scanWorkspaceAsync(wsPath, cfg) })
  }
  const dryRun = options.dryRun !== false || cfg.mode !== 'trash'
  const deferred = !dryRun && cfg.mode === 'trash'
  const result = assemble(perWorkspace, resolved, {
    ...options,
    dryRun,
    deferDelete: deferred,
    collectTargets: deferred,
  })
  const targets = result._deleteTargets ?? []
  delete result._deleteTargets
  if (deferred) {
    const safeTargets = targets.filter((f) => safeChild(f.root, f.path))
    if (options.verifyPaths && !(await options.verifyPaths(safeTargets.map((f) => f.path)))) {
      result.failed = safeTargets.map(f => ({ path: f.path, error: 'plan-changed' }))
      result.freedBytes = 0
      result.humanBytes = humanBytes(0)
      return result
    }
    const r = await trashBatch(safeTargets.map((f) => f.path), {
      permanent: resolved.deletion === 'permanent',
    })
    result.deleted = r.deleted
    result.failed = r.failed
    const moved = new Set(r.deleted)
    result.freedBytes = safeTargets
      .filter((f) => moved.has(f.path))
      .reduce((s, f) => s + f.bytes, 0)
    result.humanBytes = humanBytes(result.freedBytes)
  }
  return result
}

/** 统计与删除共用这一段：两版扫描都走它，行为不会走样。 */
function assemble(perWorkspace, resolved, options = {}) {
  const cfg = resolved.hygiene
  const dryRun = options.dryRun !== false || cfg.mode !== 'trash'
  // 响应体积保护：草稿夹可能有上万文件，全量明细会把 JSON 撑到数 MB，
  // 客户端解析时整页冻结（实测 2.7 万文件 → 页面无法滚动）。
  // 每桶只保留前 N 条明细用于展示；**计数、字节与删除必须基于完整列表**，
  // 否则超过 detailLimit 的文件永远删不掉（0.8.0 的回归缺陷）。
  const detailLimit = Number.isFinite(options.detailLimit) ? Math.max(0, Math.trunc(options.detailLimit)) : 40

  const workspaces = []
  // 完整列表只在本函数内部使用，不进入响应体
  const fullDeletable = []
  let fullReviewCount = 0
  let fullReviewBytes = 0
  for (const { wsPath, groups } of perWorkspace) {
    const bytesOf = (list) => list.reduce((s, f) => s + f.bytes, 0)
    const trim = (list) => list.slice(0, detailLimit).map((f) => ({
      path: f.path,
      rel: f.rel,
      bytes: f.bytes,
    }))
    for(const f of groups.deletable) fullDeletable.push({...f,root:wsPath})
    fullReviewCount += groups.review.length
    fullReviewBytes += bytesOf(groups.review)
    workspaces.push({
      path: wsPath,
      exists: fs.existsSync(wsPath),
      // 以下两项仅供客户端展示（各自最多 detailLimit 条）
      deletable: trim(groups.deletable),
      review: trim(groups.review),
      protected: groups.protected.length,
      // 因遍历深度上限（MAX_WALK_DEPTH）而未扫描的目录数，如实回报
      depthSkippedDirs: groups.depthSkippedDirs ?? 0,
      truncated: {
        deletable: Math.max(0, groups.deletable.length - detailLimit),
        review: Math.max(0, groups.review.length - detailLimit),
      },
      summary: {
        deletable: { count: groups.deletable.length, bytes: bytesOf(groups.deletable) },
        review: { count: groups.review.length, bytes: bytesOf(groups.review) },
        protected: groups.protected.length,
      },
    })
  }

  const result = {
    dryRun,
    mode: cfg.mode,
    workspaces,
    summary: {
      deletable: {
        count: fullDeletable.length,
        bytes: fullDeletable.reduce((s, f) => s + f.bytes, 0),
      },
      review: { count: fullReviewCount, bytes: fullReviewBytes },
      humanBytes: humanBytes(fullDeletable.reduce((s, f) => s + f.bytes, 0)),
    },
    deleted: [],
    failed: [],
  }

  // R-09：执行只处理计划内路径。计划外的（扫描之后才出现的）一律不删，
  // 避免「用户确认 20 个、实际删了 25 个」。
  const allowed = options.allowedPaths instanceof Set ? options.allowedPaths : null
  const targets = allowed ? fullDeletable.filter((f) => allowed.has(f.path) && (!options.matches || options.matches(f.path))) : fullDeletable
  if (allowed) {
    const current = new Set(fullDeletable.map((f) => f.path))
    result.plannedOutside = fullDeletable.length - targets.length
    result.skippedByPlan = fullDeletable.filter((f) => !allowed.has(f.path)).map((f) => ({ path: f.path, bytes: f.bytes }))
    // R-09：计划里有、但现在已不存在 → 如实报告「已消失」，不假装处理过
    result.missingFromScan = [...allowed].filter((path) => !current.has(path))
  }

  if (options.collectTargets) result._deleteTargets = targets
  if (!options.deferDelete && !dryRun && cfg.mode === 'trash' && targets.length > 0) {
    // 用完整列表删除，绝不用被截断的展示明细
    const r = trashPaths(targets.filter(f=>safeChild(f.root,f.path)).map((f) => f.path), {
      permanent: resolved.deletion === 'permanent',
    })
    result.deleted = r.deleted
    result.failed = r.failed
    const moved=new Set(r.deleted)
    result.freedBytes = targets
      .filter((f) => moved.has(f.path))
      .reduce((s, f) => s + f.bytes, 0)
    result.humanBytes = humanBytes(result.freedBytes)
  }
  // 计划生成用：完整路径清单（不进响应体，由调用方取走后删除该字段）
  if (options.collectPaths) result.allDeletable = fullDeletable.map((f) => f.path)
  return result
}
