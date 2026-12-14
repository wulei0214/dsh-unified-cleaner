/**
 * 清理记录与恢复辅助（R-08）。
 *
 * 目标：删了能查、能核、能重试。记录只追加、不改写；不写文件内容，不写密钥。
 *
 * 恢复语义要说清：记录只能告诉你「文件是否回到了原位」，以及「原来归哪个工作区、
 * 是否归档/置顶」。关联信息能不能恢复取决于宿主接口，插件不假装能完整还原。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { dshHome, tempRoot } from './paths.js'

const DIR = () => path.join(dshHome(), 'storages', 'dsh-unified-cleaner')
export const historyFile = () => path.join(DIR(), 'history.jsonl')

const DEFAULTS = { maxBytes: 5 * 1024 * 1024, keepFiles: 20 }

/** 路径脱敏：DSH_HOME 内写相对路径，临时根用 ~tmp 标记，其它保持绝对。 */
export function redactPath(target) {
  const normalized = String(target)
  const home = dshHome()
  try {
    const rel = path.relative(home, normalized)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return `~dsh/${rel.replaceAll('\\', '/')}`
  } catch {
    /* ignore */
  }
  try {
    const rel = path.relative(tempRoot(), normalized)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return `~tmp/${rel.replaceAll('\\', '/')}`
  } catch {
    /* ignore */
  }
  return normalized.replaceAll('\\', '/')
}

/** 反解：~dsh/... → 绝对路径。 */
export function expandPath(value) {
  const text = String(value)
  if (text.startsWith('~dsh/')) return path.join(dshHome(), text.slice(5))
  if (text.startsWith('~tmp/')) return path.join(tempRoot(), text.slice(5))
  return text
}

const ALLOWED = [
  'opId', 'at', 'kind', 'ids', 'paths', 'bytes', 'mode', 'result',
  'skipped', 'workspaceSnapshot', 'failedIds', 'note', 'schemaVersion',
]

/** 只保留白名单字段，避免把调用方的额外内容（可能含内容片段）写进磁盘。 */
function sanitize(record) {
  const out = { schemaVersion: 1 }
  for (const key of ALLOWED) {
    if (record?.[key] === undefined) continue
    out[key] = record[key]
  }
  out.at = typeof record.at === 'string' ? record.at : new Date().toISOString()
  out.opId = String(record.opId ?? `op_${Date.now()}`)
  out.paths = Array.isArray(record.paths) ? record.paths.map(redactPath) : []
  out.ids = Array.isArray(record.ids) ? record.ids.map(String) : []
  out.failedIds = Array.isArray(record.failedIds) ? record.failedIds.map(String) : []
  return out
}

async function rotate(cfg) {
  const file = historyFile()
  let size = 0
  try {
    size = (await fsp.stat(file)).size
  } catch {
    return
  }
  const maxBytes = Number.isFinite(cfg?.maxBytes) ? cfg.maxBytes : DEFAULTS.maxBytes
  if (size <= maxBytes) return
  // 改名归档，不删除；保留最近 keepFiles 个归档
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const archived = path.join(DIR(), `history-${stamp}.jsonl`)
  try {
    await fsp.rename(file, archived)
  } catch {
    return
  }
  const keepFiles = Number.isFinite(cfg?.keepFiles) ? cfg.keepFiles : DEFAULTS.keepFiles
  let names = []
  try {
    names = (await fsp.readdir(DIR())).filter((n) => /^history-\d/u.test(n)).sort()
  } catch {
    return
  }
  // 只修剪超出保留数的归档（仍不碰当前 history.jsonl）
  for (const name of names.slice(0, Math.max(0, names.length - keepFiles))) {
    try {
      await fsp.unlink(path.join(DIR(), name))
    } catch {
      /* 删不掉就留着 */
    }
  }
}

/**
 * 追加一条记录。
 * @param {object} record
 * @param {{maxBytes?:number, keepFiles?:number}} [cfg]
 */
export async function appendRecord(record, cfg = DEFAULTS) {
  const line = JSON.stringify(sanitize(record))
  await fsp.mkdir(DIR(), { recursive: true })
  await rotate(cfg)
  await fsp.appendFile(historyFile(), `${line}\n`, 'utf8')
  return { ok: true }
}

/** 读记录（新 → 旧）。损坏的行跳过，不中断。 */
export async function listRecords(options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(1, options.limit) : 200
  let raw = ''
  try {
    raw = await fsp.readFile(historyFile(), 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line))
    } catch {
      /* 跳过坏行 */
    }
  }
  return rows.reverse().slice(0, limit)
}

/**
 * 恢复检查：文件是否回到原位、关联信息是否需要人工核对。
 * @returns {{restored:string[], missing:string[], manual:string[]}}
 */
export async function restoreCheck(opId) {
  const rows = await listRecords({ limit: 5000 })
  const record = rows.find((r) => r.opId === opId)
  if (!record) return { restored: [], missing: [], manual: [] }

  const restored = []
  const missing = []
  for (const stored of record.paths ?? []) {
    const real = expandPath(stored)
    let exists = false
    try {
      exists = fs.existsSync(real)
    } catch {
      exists = false
    }
    if (exists) restored.push(real)
    else missing.push(real)
  }

  const manual = []
  for (const snap of record.workspaceSnapshot ?? []) {
    if (!snap?.workspaceId) continue
    manual.push(
      `会话 ${snap.sessionId} 原属工作区 ${snap.workspaceId}` +
        `${snap.archived ? '（已归档）' : ''}${snap.pinned ? '（已置顶）' : ''}——`
        + '文件复原后需在 DSH 里重新挂回该工作区并重设归档/置顶状态。',
    )
  }
  if (missing.length > 0) {
    manual.push('缺失的路径可从系统回收站还原，再重新执行本检查。')
  }
  return { restored, missing, manual }
}

export { DEFAULTS as historyDefaults }
