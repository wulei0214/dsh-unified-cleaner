/**
 * 后台任务表（R-13/R-17）。
 *
 * 批量清理可能跑几十秒，面板需要进度与「停止后续处理」。任务只存内存：
 * 进程重启即丢，符合「结果以磁盘实际状态为准」的设计（重启后可重新扫描）。
 */
const jobs = new Map()
let seq = 0
const TTL_MS = 30 * 60 * 1000

export function createJob(kind) {
  prune()
  seq += 1
  const jobId = `ucj_${Date.now().toString(36)}_${seq}`
  jobs.set(jobId, {
    jobId,
    kind,
    state: 'running',
    progress: { phase: 'start', processed: 0, total: 0 },
    cancelRequested: false,
    result: null,
    error: null,
    createdAt: Date.now(),
  })
  return jobId
}

export function updateJob(jobId, patch = {}) {
  const job = jobs.get(jobId)
  if (!job) return null
  if (patch.state && patch.state !== 'running' && job.finishedAt === undefined) {
    job.finishedAt = Date.now()
  }
  Object.assign(job, patch)
  return job
}

export function getJob(jobId) {
  prune()
  const job = jobs.get(jobId)
  if (!job) return null
  // 对外只暴露状态，不暴露 cancelRequested 这类内部字段的语义混淆
  return {
    jobId: job.jobId,
    kind: job.kind,
    state: job.state,
    progress: job.progress,
    done: job.state !== 'running',
    result: job.state === 'done' ? job.result : null,
    error: job.error,
  }
}

export function requestCancel(jobId) {
  const job = jobs.get(jobId)
  if (!job) return { ok: false, error: 'unknown-job' }
  if (job.state !== 'running') return { ok: false, error: 'job-finished' }
  job.cancelRequested = true
  return { ok: true }
}

/** 供执行体轮询：是否已被要求停止后续处理。 */
export function isCancelRequested(jobId) {
  return jobs.get(jobId)?.cancelRequested === true
}

export function jobStats() {
  prune()
  return { count: jobs.size }
}

export function prune() {
  const now = Date.now()
  for (const [id, job] of jobs) {
    // 运行中的任务绝不能因为创建时间过期而被移出表：后台循环还在删除，
    // 删表会让取消接口返回 unknown-job、结果更新变成 no-op。
    const endedAt = job.finishedAt ?? job.createdAt
    if (job.state !== 'running' && now - endedAt > TTL_MS) jobs.delete(id)
  }
}
