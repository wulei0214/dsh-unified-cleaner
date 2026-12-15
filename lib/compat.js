import fs from 'node:fs'
import path from 'node:path'
import { dshHome, subpaths, isSessionId } from './paths.js'

const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const ids = v => Array.isArray(v) && v.every(isSessionId)

export function validWorkspace(doc) {
  if (!object(doc) || !object(doc.tables)) return false
  if (doc.unit !== undefined && (doc.unit?.name !== 'workspace' || doc.unit.version !== 2)) return false
  if (doc.global !== undefined && !object(doc.global)) return false
  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    if (doc.global?.[key] !== undefined && !ids(doc.global[key])) return false
  }
  const table = doc.tables.workspaces
  if (table === undefined) return Object.keys(doc.tables).length === 0
  return object(table) && Object.values(table).every(ws => object(ws) && ids(ws.sessionIds) &&
    typeof ws.path === 'string' && path.isAbsolute(ws.path))
}

// 只把确实不存在的可选目录视为空。拒绝链接、读权限错误和未知结构。
export function probeLayout() {
  const checks = []
  const home = path.resolve(dshHome())
  function check(name, target, inspect) {
    try {
      let current = home
      for (const part of ['', ...path.relative(home,target).split(path.sep).filter(Boolean)]) {
        current = path.join(current,part)
        const stat = fs.lstatSync(current)
        if (stat.isSymbolicLink()) throw Error('symlink-refused')
        if (current !== target && !stat.isDirectory()) throw Error('not-a-directory')
      }
      inspect(target, fs.lstatSync(target))
      checks.push({name,ok:true})
    } catch (e) {
      const missing = e.code === 'ENOENT' && name !== 'dsh-home'
      checks.push({name,ok:missing,detail:missing?'absent':e.code ?? e.message})
    }
  }
  const directory=(dir,st)=>{
    if (!st.isDirectory()) throw Error('not-a-directory')
    fs.accessSync(dir,fs.constants.R_OK)
  }
  check('dsh-home',home,directory)
  check('sessions',subpaths.sessions(),directory)
  check('projcache',subpaths.projCache(),directory)
  check('request-images',subpaths.requestImages(),directory)
  check('workspace-json',subpaths.workspaceJson(),(file,st)=>{
    if (!st.isFile() || !validWorkspace(JSON.parse(fs.readFileSync(file,'utf8')))) throw Error('unknown-workspace-schema')
  })
  const ok = checks.every(c=>c.ok)
  return {ok,checks,readOnly:!ok}
}

export function describeLayout(layout) {
  if (layout?.ok) return '布局正常'
  return '布局未验证，已降级为只读：'+(layout?.checks??[]).filter(c=>!c.ok).map(c=>`${c.name}(${c.detail})`).join('、')
}
