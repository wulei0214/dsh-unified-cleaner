/**
 * 临时目录归属分级与清扫（R-06）。
 *
 * 从 index.js 拆出：入口只做装配，不再承载业务逻辑（R-14）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { canonicalSessionDir, existingSessionIds, sizeOf, tempRoot } from './paths.js'
import { trashPaths } from './trash.js'

// ---------------------------------------------------------------- temp sweep

/**
 * 临时目录归属分级（R-06）。
 *
 * 旧实现「只要目录里某个文件提到这个会话 id 就删整个目录」，风险在于：
 * 提到 ≠ 属于。一份汇总报告同时引用多个会话时，清掉其中一个是错的。
 *
 * 现在分四级，只有前两级允许自动删除：
 *   - name：目录名里带这个会话 id（`dsh-spill-<id>` 这类），可证明归属；
 *   - metadata：宿主元数据标记（当前版本没有，预留）；
 *   - content-only：仅内容提及 → 只进 review 桶，不自动删；
 *   - conflict：内容同时提及别的活跃会话 → 禁删。
 */
export function sweepTempOutputs(sessionIds, limits) {
  const root = tempRoot()
  const needles = sessionIds.map((id) => String(id).toLowerCase())
  const swept = []
  const errors = []
  const review = []
  const conflicts = []
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { swept, errors, review, conflicts }
  }
  const prefixes = Array.isArray(limits.prefixes) && limits.prefixes.length > 0
    ? limits.prefixes
    : ['dsh-spill-', 'dsh-subprocess-', 'dsh-workspace-changes-']
  const protectedPrefixes = Array.isArray(limits.protectedPrefixes) ? limits.protectedPrefixes : []
  let sweptFiles = 0
  let sweptBytes = 0
  // 其它已知会话：用于冲突判定（比「活跃」更保守——任何别的已知会话引用就禁删）。
  // 只读一次目录树，不在每个目录上重复枚举。
  const otherKnown = limits.activeIds instanceof Set
    ? limits.activeIds
    : (() => {
        const all = existingSessionIds()
        for (const id of needles) all.delete(id)
        return all
      })()

  // P-3：只读取文件前 2 MB 判断归属，不把整个文件（最大 32 MB）读成字符串再切片；
// 同时递归子目录（有深度上限），避免只扫第一层导致子目录内容漏判。
  const SCAN_HEAD_BYTES = 2 * 1024 * 1024
  const SINGLE_FILE_LIMIT = 32 * 1024 * 1024
  const MAX_SCAN_DEPTH = 6
  // 内容里的会话 id 标记（带或不带 session- 前缀，大小写不敏感）
  const SESSION_TOKEN_RE =
    /(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu

  /** 目录名里出现的会话 id（精确匹配，不做子串猜测）。 */
  function idsInName(name) {
    const lower = name.toLowerCase()
    return needles.filter((n) => lower.includes(n))
  }

  /**
   * 目录树里出现的会话 id 集合（只读文件头，有深度与单文件上限）。
   *
   * 必须提取内容里出现的**全部**会话 id，而不只是目标 id：冲突判定要找的是
   * 「目标之外、且仍然存在的其他会话」。只搜目标 id 的话，结果必然是目标的子集，
   * 冲突检测就永远为空。
   */
  function idsInContent(dirPath, depth = 0) {
    const found = new Set()
    if (depth > MAX_SCAN_DEPTH) return found
    let items = []
    try {
      items = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return found
    }
    for (const f of items) {
      const fp = path.join(dirPath, f.name)
      if (f.isDirectory()) {
        for (const id of idsInContent(fp, depth + 1)) found.add(id)
        continue
      }
      if (!f.isFile()) continue
      let head = ''
      try {
        const st = fs.statSync(fp)
        if (st.size > SINGLE_FILE_LIMIT) continue // 单文件上限保持不变
        // 只读前 N 字节：用 fd + 定长 buffer，避免整文件读入
        const fd = fs.openSync(fp, 'r')
        try {
          const buf = Buffer.alloc(Math.min(SCAN_HEAD_BYTES, st.size))
          const read = fs.readSync(fd, buf, 0, buf.length, 0)
          head = buf.subarray(0, read).toString('utf8').toLowerCase()
        } finally {
          fs.closeSync(fd)
        }
      } catch {
        continue
      }
      for (const match of head.matchAll(SESSION_TOKEN_RE)) found.add(canonicalSessionDir(match[0]))
    }
    return found
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    // 保护前缀优先：即使命中白名单也绝不动
    if (protectedPrefixes.some((p) => name.startsWith(p))) continue
    if (!prefixes.some((p) => name.startsWith(p))) continue
    const dirPath = path.join(root, name)
    const activeElsewhere = otherKnown
    const targets = idsInName(name)
    if (targets.length === 0) {
      // 名字不能证明归属，只能看内容：命中目标但没有别的现存会话 → 待确认
      const mentioned = idsInContent(dirPath)
      if (!needles.some((n) => mentioned.has(n))) continue
      // 内容同时提到别的现存会话：一份汇总报告引用多个会话，禁删
      const others = [...mentioned].filter((id) => activeElsewhere.has(id) && !needles.includes(id))
      if (others.length > 0) {
        conflicts.push({ path: dirPath, active: others, reason: 'conflict' })
        continue
      }
      review.push({ path: dirPath, reason: 'content-only', bytes: sizeOf(dirPath) })
      continue
    }
    // 名字已能证明归属；但若内容里出现别的现存会话，仍然禁删
    const mentioned = idsInContent(dirPath)
    const others = [...mentioned].filter((id) => activeElsewhere.has(id) && !targets.includes(id))
    if (others.length > 0) {
      conflicts.push({ path: dirPath, active: others, reason: 'conflict' })
      continue
    }
    // 预算按真实字节与目录数分别判定，任一超限即停止（当前项不删）
    const dirBytes = sizeOf(dirPath)
    if (sweptFiles + 1 > limits.maxFiles || sweptBytes + dirBytes > limits.maxBytes) {
      errors.push({ path: dirPath, error: 'budget exceeded' })
      break
    }
    const r = trashPaths([dirPath], { permanent: limits.permanent })
    if (r.deleted.length > 0) {
      swept.push(dirPath)
      sweptFiles += 1
      sweptBytes += dirBytes
    } else {
      errors.push({ path: dirPath, error: r.failed[0]?.error ?? 'failed' })
    }
  }
  return { swept, errors, review, conflicts, sweptBytes }
}
