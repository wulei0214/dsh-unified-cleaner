/**
 * M2 磁盘缓存清理。
 *
 * 只处理三类可重建的派生数据，且全部带过期判断：
 *   1. 请求图片缓存 cache/attachments/request-images（按天）
 *   2. 孤儿投影缓存行 storages/session_projcache/sessions/<id>.json（会话已不存在 + 按天）
 *   3. %TEMP% 下 DSH 临时目录（按前缀白名单 + 按天）
 *
 * 任一类别都先扫描出清单，dryRun 时只报告；执行时经 trash.js 统一删除。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  ageDaysOf,
  humanBytes,
  isSymlink,
  sizeOf,
  subpaths,
  tempRoot,
} from './paths.js'
import { trashPaths } from './trash.js'
import { inspectOutput } from './temp-sweep.js'
import { isSessionId, canonicalSessionDir } from './paths.js'

/**
 * 请求图片缓存。
 *
 * S4 结论（2026-12-11 核查本机布局后确定）：`cache/attachments/request-images`
 * **不是**会话图片的唯一存储 —— 持久附件在 `~/.dsh/attachments/v1/<sha256>`，
 * 本机实测 request-images 全为空桶（0 文件），而 attachments 有 160 个文件。
 * 但插件外部无法保证「任意 DSH 版本下都可重建」，因此不按纯时间删，改为
 * **只清理无主缓存**：分桶目录名若对应不到任何现存会话，且已过期，才清理。
 * 分桶名通常关联请求/会话；无法确定归属的一律不动（宁可少清理）。
 *
 * @param {object} cfg cache 段
 * @param {Set<string>} existingIds 现存会话 id 集合
 * @param {number} now
 */
function scanRequestImages(cfg, existingIds, now) {
  const root = subpaths.requestImages()
  const items = []
  // R-07：无法枚举现存会话时，「有没有主」就无从判断，整组不清理。
  if (existingIds.errors?.length) return { root, items, missing: false, unverified: true }
  let buckets = []
  try {
    buckets = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { root, items, missing: true }
  }
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    const bucketPath = path.join(root, bucket.name)
    // 不按时间直接删：先判断该分桶是否仍可能有主。
    // 分桶名若是 32 位以上十六进制/相似标识且能匹配现存会话，跳过整桶。
    const bucketKey = bucket.name.toLowerCase()
    const ownedBySession = [...existingIds].some(
      (id) => id.includes(bucketKey) || bucketKey.includes(id.replace(/^session-/u, '')),
    )
    if (ownedBySession) continue

    let files = []
    try {
      files = fs.readdirSync(bucketPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.isFile()) continue
      const filePath = path.join(bucketPath, file.name)
      // 保守：只有「无主 + 已过期」才清理
      const age = ageDaysOf(filePath, now)
      if (age >= cfg.requestImagesExpireDays) {
        items.push({
          path: filePath,
          bytes: sizeOf(filePath),
          ageDays: Math.floor(age),
          reason: `orphan + expired (${Math.floor(age)}d >= ${cfg.requestImagesExpireDays}d, bucket has no live session)`,
        })
      }
    }
  }
  return { root, items, missing: false }
}

/** 孤儿投影缓存行：对应会话目录已不存在，且本身也过期。 */
export function scanOrphanProjCache(cfg, existingIds, now) {
  const root = subpaths.projCache()
  const items = []
  if (existingIds.errors?.length) return { root, items, missing: false, unverified: true }
  let files = []
  try {
    files = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { root, items, missing: true }
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue
    const bare = file.name.slice(0, -'.json'.length).toLowerCase()
    const asSessionId = bare.startsWith('session-') ? bare : `session-${bare}`
    if (existingIds.has(asSessionId)) continue // 会话还在，行不孤儿
    const filePath = path.join(root, file.name)
    const age = ageDaysOf(filePath, now)
    if (age >= cfg.orphanProjCacheExpireDays) {
      items.push({
        path: filePath,
        bytes: sizeOf(filePath),
        ageDays: Math.floor(age),
        reason: `orphan + expired (${Math.floor(age)}d >= ${cfg.orphanProjCacheExpireDays}d)`,
      })
    }
  }
  return { root, items, missing: false }
}

/**
 * %TEMP% 下的 DSH 临时目录。
 * 只匹配白名单前缀；保护前缀（如 dsh-acl-locks）一律跳过；
 * 前缀命中必须再确认不是保护前缀之一。
 */
function scanTempDirs(cfg, now, existingIds) {
  const root = tempRoot()
  const items = []
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { root, items, missing: true }
  }
  const prefixes = cfg.tempDirPrefixes
  const protectedPrefixes = ['dsh-acl-locks','dsh-acl-recovery',...cfg.protectedTempPrefixes]
  const budget={files:2000,bytes:268435456}

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (!prefixes.some((p) => name.startsWith(p))) continue
    if (protectedPrefixes.some((p) => name.toLowerCase().startsWith(p.toLowerCase()))) continue
    const dirPath = path.join(root, name)
    if (isSymlink(dirPath)) continue // 符号链接不碰
    const age = ageDaysOf(dirPath, now)
    if (age < cfg.tempDirsExpireDays) continue
    if (existingIds.errors?.length) continue
    const owner=name.slice(prefixes.find(p=>name.startsWith(p)).length).replace(/-own$/u,'')
    if (isSessionId(owner) && existingIds.has(canonicalSessionDir(owner))) continue
    const scan=inspectOutput(dirPath,budget)
    if (!scan.complete || scan.ids.size || (!isSessionId(owner) && name.includes('session-'))) continue
    items.push({
      path: dirPath,
      bytes: sizeOf(dirPath),
      ageDays: Math.floor(age),
      reason: `expired temp (${Math.floor(age)}d >= ${cfg.tempDirsExpireDays}d)`,
    })
  }
  return { root, items, missing: false }
}

/**
 * 扫描 M2 全部目标，返回清单（不删除）。
 * @param {object} resolved normalizeConfig 结果
 * @param {{existingIds?: Set<string>, now?: number, include?: string[]}} options
 */
export function scanCache(resolved, options = {}) {
  const cfg = resolved.cache
  const now = options.now ?? Date.now()
  const include = Array.isArray(options.include) ? new Set(options.include) : null
  const existingIds = options.existingIds ?? new Set()

  const groups = []

  if (cfg.enabled !== false && (!include || include.has('requestImages'))) {
    const r = scanRequestImages(cfg, existingIds, now)
    groups.push({
      key: 'requestImages',
      label: 'Request image cache',
      root: r.root,
      missing: r.missing,
      unverified: r.unverified ?? false,
      items: r.items,
    })
  }

  if (cfg.enabled !== false && (!include || include.has('projCache'))) {
    const r = scanOrphanProjCache(cfg, existingIds, now)
    groups.push({
      key: 'projCache',
      label: 'Orphan projection cache rows',
      root: r.root,
      missing: r.missing,
      unverified: r.unverified ?? false,
      items: r.items,
    })
  }

  if (cfg.enabled !== false && (!include || include.has('tempDirs'))) {
    const r = scanTempDirs(cfg, now,existingIds)
    groups.push({
      key: 'tempDirs',
      label: 'DSH temp directories',
      root: r.root,
      missing: r.missing,
      items: r.items,
    })
  }

  const all = groups.flatMap((g) => g.items)
  return {
    groups,
    summary: {
      items: all.length,
      bytes: all.reduce((s, i) => s + i.bytes, 0),
      humanBytes: humanBytes(all.reduce((s, i) => s + i.bytes, 0)),
    },
  }
}

/**
 * 执行 M2 清理。
 * @param {object} resolved
 * @param {{existingIds?: Set<string>, now?: number, include?: string[], dryRun?: boolean}} options
 */
export function purgeCache(resolved, options = {}) {
  const dryRun = options.dryRun ?? resolved.dryRunByDefault
  const scan = scanCache(resolved, options)
  // R-09：只处理计划内路径；计划之外的一律保留
  if (options.allowedPaths instanceof Set) {
    const allowed = options.allowedPaths
    const present = new Set(scan.groups.flatMap((g) => g.items.map((i) => i.path)))
    for (const group of scan.groups) {
      group.items = group.items.filter((item) => allowed.has(item.path))
    }
    const all = scan.groups.flatMap((g) => g.items)
    scan.summary = {
      items: all.length,
      bytes: all.reduce((s, i) => s + i.bytes, 0),
      humanBytes: humanBytes(all.reduce((s, i) => s + i.bytes, 0)),
    }
    scan.missingFromScan = [...allowed].filter((path) => !present.has(path))
  }
  if (dryRun) {
    return {
      dryRun: true,
      mode: resolved.deletion === 'permanent' ? 'permanent' : 'recycle',
      ...scan,
      deleted: [],
      failed: [],
      freedBytes: 0,
      humanFreedBytes: humanBytes(0),
    }
  }
  // 记下每项的字节，按「实际删除成功」累加，避免把失败项的体积也算进释放量
  const bytesByPath = new Map(scan.groups.flatMap((g) => g.items.map((i) => [i.path, i.bytes])))
  const paths = scan.groups.flatMap((g) => g.items.map((i) => i.path))
  const result = trashPaths(paths, { permanent: resolved.deletion === 'permanent' })
  const freedBytes = (result.deleted ?? []).reduce((s, p) => s + (bytesByPath.get(p) ?? 0), 0)
  return {
    dryRun: false,
    ...scan,
    ...result,
    freedBytes,
    humanFreedBytes: humanBytes(freedBytes),
  }
}
