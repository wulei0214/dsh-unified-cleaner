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
import path from 'node:path'

import { humanBytes, isSymlink, sizeOf } from './paths.js'
import { trashPaths } from './trash.js'

function globToRegExp(glob) {
  // 只支持 **/ 与 *；足够覆盖 node_modules/**、.git/** 这类保护模式。
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '\u0000')
    .replace(/\*/gu, '[^/\\\\]*')
    .replace(/\u0000/gu, '.*')
  return new RegExp(`^${escaped}$`, 'u')
}

/**
 * 把保护 glob 编译成匹配器。
 *
 * D1：保护语义必须覆盖任意层级。默认 `node_modules/**` 既要命中工作区根下的
 * `<ws>/node_modules/...`，也要命中草稿夹内的 `<ws>/temp/node_modules/...`，
 * 并且 `node_modules` 目录本身也要命中。原先把它编译成整条路径锚定的
 * `^node_modules/.*$`，而 walk() 的相对路径基准是工作区根，草稿夹内是
 * `temp/node_modules/...`，永远匹配不上 —— 保护完全失效。
 *
 * 因此这里改为按**路径段**匹配：
 *   - `a/b/**`  → 段序列 [a, b] 在路径中任意位置连续出现即保护（含 a/b 自身）
 *   - 纯文件名模式（如 `*.bak`）→ 仅在 basename 上匹配，语义不变
 *
 * @param {string} glob
 */
function compileProtectedGlob(glob) {
  const segs = String(glob).split(/[\\/]+/u).filter((s) => s.length > 0)
  const prefix = []
  for (const s of segs) {
    if (s === '**') break
    prefix.push(s)
  }
  if (prefix.length > 0) return { kind: 'segment-seq', prefix }
  return { kind: 'basename', re: globToRegExp(glob) }
}

/** 判断路径段序列是否命中保护规则。 */
function matchProtected(segs, matchers) {
  for (const m of matchers) {
    if (m.kind === 'basename') {
      if (m.re.test(segs[segs.length - 1] ?? '')) return true
      continue
    }
    const p = m.prefix
    if (p.length === 0) return true
    for (let i = 0; i + p.length <= segs.length; i += 1) {
      let hit = true
      for (let j = 0; j < p.length; j += 1) {
        if (segs[i + j] !== p[j]) { hit = false; break }
      }
      if (hit) return true
    }
  }
  return false
}

/** 相对路径 → 段数组（统一分隔符，去掉空段）。 */
function toSegments(relPath) {
  return String(relPath)
    .split(/[\\/]+/u)
    .filter((s) => s.length > 0)
}

function fileMatchesPattern(name, patterns) {
  for (const p of patterns) {
    const re = globToRegExp(p)
    if (re.test(name)) return true
  }
  return false
}

const MAX_WALK_DEPTH = 12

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
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(base, full)
    if (matchProtected(toSegments(rel), protectedMatchers)) {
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
  const groups = { deletable: [], review: [], protected: [], depthSkippedDirs: 0 }
  // D1：保护规则按路径段匹配任意层级（详见 compileProtectedGlob）
  const protectedMatchers = (cfg.protectedGlobs ?? []).map(compileProtectedGlob)

  for (const draftName of cfg.draftDirs ?? []) {
    const draftPath = path.join(workspacePath, draftName)
    let stat
    try {
      stat = fs.lstatSync(draftPath)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    const out = { files: [], protected: [], depthSkippedDirs: 0 }
    walk(draftPath, workspacePath, out, protectedMatchers)
    for (const f of out.files) {
      if (fileMatchesPattern(path.basename(f.path), cfg.patterns ?? [])) {
        groups.deletable.push(f)
      } else {
        groups.review.push(f)
      }
    }
    for (const p of out.protected) groups.protected.push(p)
    groups.depthSkippedDirs += out.depthSkippedDirs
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
  const dryRun = options.dryRun ?? cfg.mode !== 'trash'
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
  for (const wsPath of workspacePaths) {
    const groups = scanWorkspace(wsPath, cfg)
    const bytesOf = (list) => list.reduce((s, f) => s + f.bytes, 0)
    const trim = (list) => list.slice(0, detailLimit).map((f) => ({
      path: f.path,
      rel: f.rel,
      bytes: f.bytes,
    }))
    fullDeletable.push(...groups.deletable)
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

  if (!dryRun && cfg.mode === 'trash' && fullDeletable.length > 0) {
    // 用完整列表删除，绝不用被截断的展示明细
    const r = trashPaths(fullDeletable.map((f) => f.path), {
      permanent: resolved.deletion === 'permanent',
    })
    result.deleted = r.deleted
    result.failed = r.failed
    result.freedBytes = fullDeletable
      .filter((f) => r.deleted.includes(f.path))
      .reduce((s, f) => s + f.bytes, 0)
    result.humanBytes = humanBytes(result.freedBytes)
  }
  return result
}
