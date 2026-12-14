import fs from 'node:fs'
import path from 'node:path'
import {dshHome,canonicalSessionDir} from './paths.js'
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
export function tombstones(resolved){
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
return {recordTombstone,activeTombstoneIds}
}
