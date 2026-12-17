/**
 * 清理计划（R-09）。
 *
 * 预演产出一份固定候选清单并发放 planId；执行时只处理清单内的路径，
 * 执行期新增的文件不纳入，消失的路径计入 skipped。
 *
 * 存内存：计划是短生命周期的一次性凭据，进程重启即失效——失效后按
 * plan-expired 让用户重新扫描，比持久化后拿到过期清单更安全。
 */

import fsp from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
const store = new Map()

// 绑定文件身份、修改时间和目录成员。任意链接、读取异常、超深目录都不可执行。
// P1-3：异步版，避免对 5000 文件目录做两次全树同步走查阻塞事件循环。
// 哈希范围与同步版完全一致（只改异步化，不缩小范围）。
export async function fingerprint(target) {
  const hash=createHash('sha256')
  async function visit(p,depth) {
    if(depth>64) throw Error('depth')
    const st=await fsp.lstat(p,{bigint:true})
    if(st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw Error('unsafe-path')
    hash.update(JSON.stringify([p,...[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].map(String)]))
    if(st.isDirectory()) for(const name of (await fsp.readdir(p)).sort()) await visit(path.join(p,name),depth+1)
  }
  try {await visit(target,0);return hash.digest('hex')} catch {return null}
}

// 保留同步版给旧调用方（导出兼容）；生产路径走上面的异步版。
export function fingerprintSync(target) {
  const hash=createHash('sha256')
  function visit(p,depth) {
    if(depth>64) throw Error('depth')
    const st=fs.lstatSync(p,{bigint:true})
    if(st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw Error('unsafe-path')
    hash.update(JSON.stringify([p,...[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].map(String)]))
    if(st.isDirectory()) for(const name of fs.readdirSync(p).sort()) visit(path.join(p,name),depth+1)
  }
  try {visit(target,0);return hash.digest('hex')} catch {return null}
}

const DEFAULT_TTL_MS = 10 * 60 * 1000

/**
 * @param {'session'|'cache'|'hygiene'} kind
 * @param {Iterable<string>} paths 计划内允许删除的路径
 * @param {{ttlMs?: number, ids?: Iterable<string>, deletion?: string}} [options]
 *   ids：计划同时绑定的对象 id（会话清理用）。仅缓存会话在磁盘上没有目录，
 *   只靠路径无法约束它的连带清理（投影缓存行 / 记账 / 临时目录），所以要另外记下 id。
 */
export async function putPlan(kind, paths, options = {}) {
  prune()
  if (store.size>=128) store.delete(store.keys().next().value)
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS
  const planId = `ucp_${randomUUID()}`
  const expiresAt = Date.now() + ttlMs
  const stampEntries = await Promise.all([...paths,...(options.extra?.related??[])].map(async p=>[p,await fingerprint(p)]))
  store.set(planId, {
    kind,
    deletion: options.deletion ?? null,
    extra:options.extra ?? {},
    stamps:new Map(stampEntries),
    paths: new Set(paths),
    ids: options.ids ? new Set(options.ids) : null,
    expiresAt,
  })
  return { planId, planExpiresAt: new Date(expiresAt).toISOString(), count: store.get(planId).paths.size }
}

/**
 * 取出并校验计划。取用即作废（一次性），避免同一份清单被反复执行。
 * @returns {{ok:true, paths:Set<string>, ids:Set<string>|null} | {ok:false, error:string}}
 */
export async function takePlan(planId, kind, options = {}) {
  if (typeof planId !== 'string' || planId.length === 0) return { ok: false, error: 'plan-required' }
  const record = store.get(planId)
  if (!record) return { ok: false, error: 'plan-mismatch' }
  if (record.expiresAt <= Date.now()) {
    store.delete(planId)
    return { ok: false, error: 'plan-expired' }
  }
  if (record.kind !== kind) return { ok: false, error: 'plan-mismatch' }
  if (options.consume !== false) store.delete(planId)
  // 异步核对：预先计算所有受控路径指纹，matches 同步查表（调用方循环里可直接用）
  const current = new Map()
  for (const p of record.stamps.keys()) current.set(p, await fingerprint(p))
  const matches=p=>!!record.stamps.get(p) && record.stamps.get(p)===current.get(p)
  const verifyPaths = async (paths) => {
    for (const p of paths ?? []) {
      const expected = record.stamps.get(p)
      if (!expected || expected !== await fingerprint(p)) return false
    }
    return true
  }
  return {
    ok: true,
    planId,
    expiresAt: record.expiresAt,
    deletion: record.deletion ?? null,
    paths: record.paths,
    ids: record.ids ?? null,
    matches,
    verifyPaths,
    ...record.extra,
  }
}

/** 执行前显式作废计划；作废失败说明计划已被另一个请求取走。 */
export function consumePlan(planId) {
  return store.delete(planId)
}

export function prune() {
  const now = Date.now()
  for (const [id, record] of store) {
    if (record.expiresAt <= now) store.delete(id)
  }
}

/** 仅供测试与状态自检。 */
export function planStats() {
  prune()
  return { count: store.size }
}

export function clearPlans() {
  store.clear()
}
