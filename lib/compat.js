/**
 * 宿主布局探测（R-19）。
 *
 * 插件直接读写 DSH 的磁盘布局（sessions / 投影缓存 / workspace.json）。
 * 这些结构随宿主版本变化，因此每次装配都探测一次：
 *   - 目录不存在 → 视为空环境（合法，可能是刚装好还没用过）；
 *   - 存在但不是目录 / 读取报错 / workspace.json 不是合法 JSON → 判定未知，
 *     此时全局只读，宁可不能清理也不猜着删。
 */
import fs from 'node:fs'
import path from 'node:path'

import { dshHome, subpaths } from './paths.js'

/**
 * @returns {{ok:boolean, checks:{name:string, ok:boolean, detail?:string}[], readOnly:boolean}}
 */
export function probeLayout() {
  const checks = []
  const push = (name, ok, detail) => checks.push(detail ? { name, ok, detail } : { name, ok })

  const home = dshHome()
  let homeExists = false
  try {
    homeExists = fs.existsSync(home)
  } catch {
    homeExists = false
  }
  if (homeExists) {
    try {
      push('dsh-home', fs.statSync(home).isDirectory())
    } catch (error) {
      push('dsh-home', false, String(error?.code ?? error?.message ?? error))
    }
  } else {
    // 还没有 ~/.dsh：空环境，不删任何东西也没有东西可删
    push('dsh-home', true, 'absent')
  }

  for (const [name, dir] of [
    ['sessions', subpaths.sessions()],
    ['projcache', subpaths.projCache()],
  ]) {
    let stat = null
    try {
      stat = fs.statSync(dir)
    } catch {
      push(name, true, 'absent')
      continue
    }
    push(name, stat.isDirectory(), stat.isDirectory() ? undefined : 'not-a-directory')
  }

  const wsFile = subpaths.workspaceJson()
  try {
    const stat = fs.statSync(wsFile)
    if (!stat.isFile()) {
      push('workspace-json', false, 'not-a-file')
    } else {
      try {
        const doc = JSON.parse(fs.readFileSync(wsFile, 'utf8'))
        // detail 只在失败时给：成功还挂着 'not-an-object' 会让诊断信息自相矛盾
        const ok = doc !== null && typeof doc === 'object'
        push('workspace-json', ok, ok ? undefined : 'not-an-object')
      } catch (error) {
        push('workspace-json', false, String(error?.message ?? error))
      }
    }
  } catch {
    push('workspace-json', true, 'absent')
  }

  const ok = checks.every((c) => c.ok)
  return { ok, checks, readOnly: !ok }
}

/** 状态展示用的人话摘要。 */
export function describeLayout(layout) {
  if (!layout || layout.ok) return '布局正常'
  const bad = layout.checks.filter((c) => !c.ok).map((c) => `${c.name}${c.detail ? `(${c.detail})` : ''}`)
  return `布局未验证，已降级为只读：${bad.join('、')}`
}

export { path as _path }
