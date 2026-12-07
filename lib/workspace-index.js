/**
 * 工作区记账摘除。
 *
 * 两条路径，顺序不能反（见会话清理模块）：
 *   1. 实时注册表（Workspace.detachSession / unpin / unarchive）—— 权威内存态
 *   2. 落盘兜底：原子改写 storages/workspace.json —— 覆盖 Host 未运行的情况
 *
 * 这里只做第 2 步的文件级实现（纯函数，可测试）。
 */

import fs from 'node:fs'
import path from 'node:path'

import { subpaths, workspacePathToProjectKey } from './paths.js'

/**
 * 从 workspace.json 里摘除一个会话 id（归档集合 / 置顶集合 / 各工作区成员）。
 * 原子写：临时文件 + rename。返回是否发生了变化。
 */
export function detachFromWorkspaceJson(sessionId, filePath = subpaths.workspaceJson()) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return { changed: false, reason: 'workspace.json not found' }
  }

  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    return { changed: false, reason: 'workspace.json is not valid JSON' }
  }

  const id = String(sessionId).toLowerCase()
  let changed = false

  const strip = (list) => {
    if (!Array.isArray(list)) return list
    const next = list.filter((x) => String(x).toLowerCase() !== id)
    if (next.length !== list.length) changed = true
    return next
  }

  const global = doc.global ?? {}
  if (Array.isArray(global.archivedSessionIds)) {
    global.archivedSessionIds = strip(global.archivedSessionIds)
  }
  if (Array.isArray(global.pinnedSessionIds)) {
    global.pinnedSessionIds = strip(global.pinnedSessionIds)
  }
  doc.global = global

  const workspaces = doc.tables?.workspaces
  if (workspaces && typeof workspaces === 'object') {
    for (const key of Object.keys(workspaces)) {
      const ws = workspaces[key]
      if (ws && Array.isArray(ws.sessionIds)) {
        const next = strip(ws.sessionIds)
        if (next !== ws.sessionIds) ws.sessionIds = next
      }
    }
  }

  if (!changed) return { changed: false }

  const tmp = path.join(
    path.dirname(filePath),
    `.workspace.json.uc-${process.pid}-${Date.now()}.tmp`,
  )
  const body = JSON.stringify(doc, null, 2)
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, filePath)
  return { changed: true }
}

/** 找出某会话在 workspace.json 中的归属（工作区 id/标题/路径、是否归档/置顶）。只读。 */
export function locateInWorkspaceJson(sessionId, filePath = subpaths.workspaceJson()) {
  let doc
  try {
    doc = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
  const id = String(sessionId).toLowerCase()
  const global = doc.global ?? {}
  const archived = (global.archivedSessionIds ?? []).some(
    (x) => String(x).toLowerCase() === id,
  )
  const pinned = (global.pinnedSessionIds ?? []).some(
    (x) => String(x).toLowerCase() === id,
  )
  let workspaceId = null
  let workspaceTitle = null
  let workspacePath = null
  const workspaces = doc.tables?.workspaces
  if (workspaces && typeof workspaces === 'object') {
    for (const key of Object.keys(workspaces)) {
      const ws = workspaces[key]
      if (
        ws &&
        Array.isArray(ws.sessionIds) &&
        ws.sessionIds.some((x) => String(x).toLowerCase() === id)
      ) {
        workspaceId = key
        workspaceTitle = ws.title ?? null
        workspacePath = ws.path ?? null
        break
      }
    }
  }
  return { workspaceId, workspaceTitle, workspacePath, archived, pinned }
}

/**
 * 建立 projectKey -> 工作区 的映射，用于推断未被记账登记的会话归属。
 *
 * DSH 的 workspace.json 只记录「当时活动登记的会员」，历史会话、子代理会话、
 * 临时工作区创建的会话都不会补录，于是成为孤儿。它们的日志目录名就是
 * `--<编码后的绝对路径>--`，因此可以用工作区路径反推。
 *
 * @returns {Map<string, {workspaceId:string, workspaceTitle:string|null, workspacePath:string}>}
 */
export function buildProjectKeyMap(filePath = subpaths.workspaceJson()) {
  let doc
  try {
    doc = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return new Map()
  }
  const map = new Map()
  const workspaces = doc.tables?.workspaces
  if (!workspaces || typeof workspaces !== 'object') return map
  for (const key of Object.keys(workspaces)) {
    const ws = workspaces[key]
    if (!ws || typeof ws.path !== 'string') continue
    const pk = workspacePathToProjectKey(ws.path)
    map.set(pk, {
      workspaceId: key,
      workspaceTitle: ws.title ?? null,
      workspacePath: ws.path,
    })
  }
  return map
}

/**
 * 找出某会话在磁盘上的 projectKey（日志目录的父目录名）。
 * @returns {string|null}
 */
export function projectKeyOfSession(sessionId) {
  const root = subpaths.sessions()
  const want = String(sessionId).toLowerCase()
  let projects = []
  try {
    projects = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    try {
      fs.lstatSync(path.join(root, project.name, want))
      return project.name
    } catch {
      /* 不在这个 project 下 */
    }
  }
  return null
}
