/**
 * 清理计划（R-09）。
 *
 * 预演产出一份固定候选清单并发放 planId；执行时只处理清单内的路径，
 * 执行期新增的文件不纳入，消失的路径计入 skipped。
 *
 * 存内存：计划是短生命周期的一次性凭据，进程重启即失效——失效后按
 * plan-expired 让用户重新扫描，比持久化后拿到过期清单更安全。
 */

const store = new Map()
let seq = 0

const DEFAULT_TTL_MS = 10 * 60 * 1000

/**
 * @param {'session'|'cache'|'hygiene'} kind
 * @param {Iterable<string>} paths 计划内允许删除的路径
 * @param {{ttlMs?: number, ids?: Iterable<string>}} [options]
 *   ids：计划同时绑定的对象 id（会话清理用）。仅缓存会话在磁盘上没有目录，
 *   只靠路径无法约束它的连带清理（投影缓存行 / 记账 / 临时目录），所以要另外记下 id。
 */
export function putPlan(kind, paths, options = {}) {
  prune()
  seq += 1
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS
  const planId = `ucp_${Date.now().toString(36)}_${seq}`
  const expiresAt = Date.now() + ttlMs
  store.set(planId, {
    kind,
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
export function takePlan(planId, kind) {
  if (typeof planId !== 'string' || planId.length === 0) return { ok: false, error: 'plan-required' }
  const record = store.get(planId)
  if (!record) return { ok: false, error: 'plan-mismatch' }
  if (record.expiresAt <= Date.now()) {
    store.delete(planId)
    return { ok: false, error: 'plan-expired' }
  }
  if (record.kind !== kind) return { ok: false, error: 'plan-mismatch' }
  store.delete(planId)
  return { ok: true, paths: record.paths, ids: record.ids ?? null }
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
