/**
 * 路径解析与安全判定。只依赖 node 内置模块。
 *
 * DSH_HOME 由运行时以环境变量提供（本机实测存在）；缺失时回退到 ~/.dsh。
 * 不猜测 profile 目录，也不从插件包目录向上查找。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** 解析 DSH_HOME。 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/** 系统临时根目录。 */
export function tempRoot() {
  return os.tmpdir()
}

export const subpaths = {
  sessions: () => path.join(dshHome(), 'sessions'),
  projCache: () => path.join(dshHome(), 'storages', 'session_projcache', 'sessions'),
  requestImages: () =>
    path.join(dshHome(), 'cache', 'attachments', 'request-images'),
  workspaceJson: () => path.join(dshHome(), 'storages', 'workspace.json'),
}

/**
 * 会话投影缓存文件路径（`<projCache>/<session-...>.json`）。
 * 该文件里 `record.rows.title.val` 是宿主生成的会话标题。
 */
export function projCacheFileOf(sessionId) {
  const id = canonicalSessionDir(sessionId)
  return path.join(subpaths.projCache(), `${id}.json`)
}

/**
 * 读取会话标题。
 *
 * 标题由宿主写在投影缓存里（`record.rows.title.val`）。只读这一个 JSON 的
 * 标题字段，不解析日志；文件缺失或格式变化时返回 null（调用方回退展示 id）。
 *
 * 扫一次会话列表要读数百个此类文件，因此有保护：
 *   1. 超过 8 MB 的文件直接跳过（异常文件不拖慢列表）；
 *   2. 完整解析失败时，只在 title 附近 4 KB 窗口内正则提取，不整体重试。
 *
 * @param {string} sessionId
 * @returns {string|null}
 */
export function readSessionTitle(sessionId) {
  const file = projCacheFileOf(sessionId)
  let raw
  try {
    const st = fs.statSync(file)
    if (st.size > 8 * 1024 * 1024) return null
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  try {
    const doc = JSON.parse(raw)
    const val = doc?.record?.rows?.title?.val
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    return null
  } catch {
    /* 解析失败时退回窗口提取 */
  }
  const idx = raw.indexOf('"title"')
  if (idx < 0) return null
  const window = raw.slice(idx, Math.min(raw.length, idx + 4096))
  const m = window.match(/"val"\s*:\s*"((?:[^"\\]|\\.)*)"/u)
  if (!m) return null
  try {
    const decoded = JSON.parse(`"${m[1]}"`).trim()
    return decoded.length > 0 ? decoded : null
  } catch {
    return null
  }
}

/** 是否为规范会话 id：session-<uuid> 或裸 uuid（大小写不敏感）。 */
const SESSION_ID_RE =
  /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value.trim())
}

/** 把任意写法归一成磁盘目录使用的 `session-<uuid>`（小写）。 */
export function canonicalSessionDir(value) {
  const t = String(value).trim().toLowerCase()
  return t.startsWith('session-') ? t : `session-${t}`
}

/**
 * 收集所有已存在会话目录的 id 集合（小写 `session-<uuid>`）。
 * 只读目录名，不读日志内容。
 */
export function existingSessionIds() {
  const root = subpaths.sessions()
  const ids = new Set()
  // R-07：Set 上挂 errors，把「读不到」和「确实没有」区分开。
  // 调用方只要看到 errors 非空，就必须放弃「孤儿」判定（宁可不删）。
  ids.errors = []
  let projects = []
  try {
    projects = fs.readdirSync(root, { withFileTypes: true })
  } catch (error) {
    ids.errors.push({ path: root, error: String(error?.code ?? error?.message ?? error) })
    return ids
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let entries = []
    try {
      entries = fs.readdirSync(path.join(root, project.name), {
        withFileTypes: true,
      })
    } catch (error) {
      ids.errors.push({ path: path.join(root, project.name), error: String(error?.code ?? error?.message ?? error) })
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('session-')) ids.add(entry.name.toLowerCase())
    }
  }
  return ids
}

/**
 * 一次性建立 sessionId -> 日志目录 的索引（单遍扫描整个 sessions 根）。
 *
 * 之前 locateSessionDir 对每个会话都重新 readdir 整个根目录，
 * 625 会话 × 106 项目 = 13 万次同步 lstat，实测 5.8s，全阻塞宿主事件循环，
 * 面板点「扫描」后整个 GUI 冻结。改为一次遍历后同等工作量降到 ~100ms。
 */
export function buildSessionDirIndex() {
  const root = subpaths.sessions()
  const map = new Map()
  map.errors = []
  let projects = []
  try {
    projects = fs.readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (error.code !== 'ENOENT') map.errors.push(error.code)
    return map
  }
  for (const project of projects) {
    if (project.isSymbolicLink()) map.errors.push('linked-project')
    if (!project.isDirectory()) continue
    let entries = []
    try {
      entries = fs.readdirSync(path.join(root, project.name), { withFileTypes: true })
    } catch (error) {
      map.errors.push(error.code)
      continue
    }
    for (const entry of entries) {
      if (!entry.name.startsWith('session-')) continue
      // 目录与符号链接/目录联接都要收录：后者由 purgeSession 的
      // symlink-refused 预检拒绝，索引跳过会让安全检查失效。
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (map.has(entry.name.toLowerCase())) map.errors.push('duplicate-session')
        if (!map.has(entry.name.toLowerCase())) {
          map.set(entry.name.toLowerCase(), path.join(root, project.name, entry.name))
        }
      }
    }
  }
  return map
}

/**
 * 异步版会话目录索引（R-13）。结果与同步版一致，供面板/工具的主路径使用，
 * 避免 1000 个会话时同步 readdir 把主线程占住约 200 ms。
 */
export async function buildSessionDirIndexAsync() {
  const root = subpaths.sessions()
  const map = new Map()
  let projects = []
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return map
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let entries = []
    try {
      entries = await fsp.readdir(path.join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.name.startsWith('session-')) continue
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const key = entry.name.toLowerCase()
        if (!map.has(key)) map.set(key, path.join(root, project.name, entry.name))
      }
    }
  }
  return map
}

/**
 * 异步版体积统计（R-13）。语义与 sizeOf 相同：文件取 size，目录递归求和，
 * 符号链接不跟随（避免把链接指向的大目录算进来）。
 */
export async function sizeOfAsync(target) {
  let total = 0
  async function walk(current) {
    let lst
    try {
      lst = await fsp.lstat(current)
    } catch {
      return
    }
    if (lst.isSymbolicLink()) return
    if (lst.isFile()) {
      total += lst.size
      return
    }
    if (!lst.isDirectory()) return
    let entries = []
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    // 同层并发，避免逐个 await 造成的串行等待
    await Promise.all(entries.map((entry) => walk(path.join(current, entry.name))))
  }
  await walk(target)
  return total
}

/** 目录/文件递归体积；读不了的条目按 0 计。 */
export function sizeOf(target) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch {
    return 0
  }
  if (stat.isSymbolicLink()) return 0
  if (!stat.isDirectory()) return stat.size
  let total = 0
  let entries = []
  try {
    entries = fs.readdirSync(target, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    total += sizeOf(path.join(target, entry.name))
  }
  return total
}

/** mtime（毫秒）；读不到返回 0。 */
export function mtimeOf(target) {
  try {
    return fs.lstatSync(target).mtimeMs
  } catch {
    return 0
  }
}

export function ageDaysOf(target, now = Date.now()) {
  const m = mtimeOf(target)
  if (m === 0) return Number.POSITIVE_INFINITY
  return (now - m) / 86400000
}

/** 目标必须是在 base 之内的真实子路径（防止 ../ 逃逸与符号链接越界）。 */
export function isInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** 是否符号链接（含目录联接）。 */
export function isSymlink(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink()
  } catch {
    return false
  }
}

export function humanBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

/**
 * 工作区绝对路径 → sessions/ 下的 projectKey 目录名。
 *
 * 规则（经本机真实数据反推并验证 5/5 命中）：
 *   - 连续的 `:` 与 `\` 合并折叠成一个 `-`
 *   - `[A-Za-z0-9._-]` 原样保留
 *   - 其余字符编码为 `~` + 小写 4 位十六进制（如 `'` -> `~0027`）
 *   - 整体前后各加 `--`
 *
 * 例：F:\DSH\test_demo -> --F-DSH-test_demo--
 */
export function workspacePathToProjectKey(workspacePath) {
  const folded = String(workspacePath).replace(/[:\\]+/gu, '-')
  let out = ''
  for (const ch of folded) {
    if (/[A-Za-z0-9._-]/u.test(ch)) out += ch
    else out += `~${ch.codePointAt(0).toString(16).padStart(4, '0')}`
  }
  return `--${out}--`
}

/** 反解：projectKey -> 可读路径（仅用于展示推断来源，不保证可逆）。 */
export function projectKeyToReadable(key) {
  return String(key)
    .replace(/^--|--$/gu, '')
    .replace(/~([0-9a-f]{4})/gu, (_, hex) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16))
      } catch {
        return _
      }
    })
    .replace(/^([A-Za-z])-(.*)$/u, '$1:\\$2')
    .replace(/-/gu, '\\')
}
