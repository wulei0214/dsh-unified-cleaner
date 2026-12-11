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

/** 请求图片缓存：每个分桶目录即一个内容寻址对象。 */
function scanRequestImages(cfg, now) {
  const root = subpaths.requestImages()
  const items = []
  let buckets = []
  try {
    buckets = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { root, items, missing: true }
  }
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    const bucketPath = path.join(root, bucket.name)
    let files = []
    try {
      files = fs.readdirSync(bucketPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.isFile()) continue
      const filePath = path.join(bucketPath, file.name)
      const age = ageDaysOf(filePath, now)
      if (age >= cfg.requestImagesExpireDays) {
        items.push({
          path: filePath,
          bytes: sizeOf(filePath),
          ageDays: Math.floor(age),
          reason: `expired (${Math.floor(age)}d >= ${cfg.requestImagesExpireDays}d)`,
        })
      }
    }
  }
  return { root, items, missing: false }
}

/** 孤儿投影缓存行：对应会话目录已不存在，且本身也过期。 */
function scanOrphanProjCache(cfg, existingIds, now) {
  const root = subpaths.projCache()
  const items = []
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
function scanTempDirs(cfg, now) {
  const root = tempRoot()
  const items = []
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { root, items, missing: true }
  }
  const prefixes = cfg.tempDirPrefixes
  const protectedPrefixes = cfg.protectedTempPrefixes

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (!prefixes.some((p) => name.startsWith(p))) continue
    if (protectedPrefixes.some((p) => name.startsWith(p))) continue
    const dirPath = path.join(root, name)
    if (isSymlink(dirPath)) continue // 符号链接不碰
    const age = ageDaysOf(dirPath, now)
    if (age < cfg.tempDirsExpireDays) continue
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
    const r = scanRequestImages(cfg, now)
    groups.push({
      key: 'requestImages',
      label: 'Request image cache',
      root: r.root,
      missing: r.missing,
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
      items: r.items,
    })
  }

  if (cfg.enabled !== false && (!include || include.has('tempDirs'))) {
    const r = scanTempDirs(cfg, now)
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
