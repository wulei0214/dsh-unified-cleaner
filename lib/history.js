/**
 * 清理记录与恢复辅助（R-08）。
 *
 * 目标：删了能查、能核、能重试。记录只追加、不改写；不写文件内容，不写密钥。
 *
 * 恢复语义要说清：记录只能告诉你「文件是否回到了原位」，以及「原来归哪个工作区、
 * 是否归档/置顶」。关联信息能不能恢复取决于宿主接口，插件不假装能完整还原。
 */
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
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
  'skipped', 'workspaceSnapshot', 'failedIds', 'schemaVersion',
  'previousMode',
]

/** 会话标题清洗：去控制字符/换行，截断 120 字符（P2-3）。 */
export function cleanTitle(title) {
  if (typeof title !== 'string') return null
  const cleaned = title.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned
}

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
  out.failedPaths = (record.failedPaths ?? []).map(redactPath)
  // P2-3：workspaceSnapshot 是整体透传字段；只对其中的 title 做清洗与截断。
  if (Array.isArray(record.workspaceSnapshot)) {
    out.workspaceSnapshot = record.workspaceSnapshot.map((s) => {
      if (!s || typeof s !== 'object') return s
      const { title, ...rest } = s
      const cleaned = cleanTitle(title)
      return cleaned ? { ...rest, title: cleaned } : rest
    })
  }
  return out
}

// —— P2-2：只持久化「上次预演参数/摘要」，不落盘 planId，也不落盘指纹 ——
function previewFile() {
  return path.join(DIR(), 'last-preview.json')
}
export async function saveLastPreview(scope, params = {}) {
  try {
    await fsp.mkdir(DIR(), { recursive: true })
    const doc = {
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      scope,
      params: {
        kind: scope,
        planScope: params.planScope ?? null,
        sessionId: params.sessionId ?? null,
        sessionIds: Array.isArray(params.sessionIds) ? params.sessionIds : [],
        include: Array.isArray(params.include) ? params.include : undefined,
        workspacePath: params.workspacePath ?? null,
        summary: params.summary ?? null,
      },
    }
    await fsp.writeFile(previewFile(), JSON.stringify(doc, null, 2), 'utf8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}
export async function getLastPreview() {
  try {
    const doc = JSON.parse(await fsp.readFile(previewFile(), 'utf8'))
    if (!doc || typeof doc !== 'object' || !doc.params) return { ok: true, preview: null }
    return { ok: true, preview: doc }
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, preview: null }
    return { ok: false, error: String(e?.message ?? e), preview: null }
  }
}

let pending = Promise.resolve()
let lastStamp = 0
async function archives(dir) {
  try {
    return (await fsp.readdir(dir,{withFileTypes:true}))
      .filter(e=>e.isFile() && /^history-\d[\dTZ.-]+(?:-[a-f0-9-]+)?\.jsonl$/u.test(e.name))
      .map(e=>e.name).sort().reverse()
  } catch(e) { if(e.code==='ENOENT') return []; throw e }
}

// keepFiles 仅限制最近列表的热归档数量；不销毁历史，按编号仍可跨全部归档查找。
export function appendRecord(record,cfg=DEFAULTS) {
  const file=historyFile(),dir=DIR(),line=JSON.stringify(sanitize(record))+'\n'
  const task=pending.then(async()=>{
    await fsp.mkdir(dir,{recursive:true})
    if ((await fsp.lstat(dir)).isSymbolicLink()) throw Error('unsafe-history')
    const stat=await fsp.lstat(file).catch(e=>{if(e.code!=='ENOENT') throw e})
    if (stat && !stat.isFile()) throw Error('unsafe-history')
    if (stat?.size && stat.size+Buffer.byteLength(line)>(cfg.maxBytes??DEFAULTS.maxBytes)) {
      lastStamp=Math.max(Date.now(),lastStamp+1)
      const stamp=new Date(lastStamp).toISOString().replace(/[:.]/gu,'-')
      await fsp.rename(file,path.join(dir,'history-'+stamp+'-'+randomUUID()+'.jsonl'))
    }
    await fsp.appendFile(file,line,'utf8')
    return {ok:true}
  })
  pending=task.catch(()=>{})
  return task
}

async function* records(keepFiles=Infinity) {
  await pending
  const dir=DIR()
  const names=await archives(dir)
  for(const name of ['history.jsonl',...names.slice(0,keepFiles)]) {
    const file=path.join(dir,name)
    let raw
    try {
      if(!(await fsp.lstat(file)).isFile()) continue
      raw=await fsp.readFile(file,'utf8')
    } catch(e) { if(e.code==='ENOENT') continue; throw e }
    for(const line of raw.split('\n').reverse()) {
      if(!line.trim()) continue
      let row
      try {row=JSON.parse(line)} catch {continue}
      if(typeof row?.opId==='string' && Array.isArray(row.paths)) yield row
    }
  }
}
export async function listRecords({limit,keepFiles}={}) {
  const rows=[]
  for await(const row of records(keepFiles)) {
    rows.push(row)
    if(rows.length >= (Number.isFinite(limit)?Math.max(1,limit):200)) break
  }
  return rows
}
export async function getRecord(opId) {
  for await(const row of records()) if(row.opId===opId) return row
  return null
}

/**
 * 恢复检查：文件是否回到原位、关联信息是否需要人工核对。
 * @returns {{restored:string[], missing:string[], manual:string[]}}
 */
export async function restoreCheck(opId) {
  const record = await getRecord(opId)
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
