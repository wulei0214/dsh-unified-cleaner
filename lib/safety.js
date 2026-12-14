import fs from 'node:fs'
import path from 'node:path'

export function decideExecution({args, method, mode, requireConfirm=true, moduleEnabled=true}) {
  const reason = method === 'GET' ? 'get-request' : mode === 'report' ? 'mode-report-only'
    : args?.dryRun !== false ? 'dry-run-default' : requireConfirm && args.confirm !== true ? 'confirm-required'
    : !moduleEnabled ? 'module-disabled' : null
  return {execute: !reason, reason}
}

export function validDraftName(name) {
  return typeof name === 'string' && name.length > 0 && name === name.trim() && !name.includes('..') &&
    !/[<>:"/\\|?*~\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name)
}

export function compileProtection(globs) {
  const invalid=[], matchers=[]
  for (const glob of globs) {
    const parts = typeof glob === 'string' ? glob.split(/[\\/]/u) : []
    if (parts.at(-1)==='**') parts.pop()
    if (!parts.length || parts.some(s=>!s || s==='.' || s==='..' || s.includes('**') || /[\[\]{}?:<>|"\x00-\x1f]/u.test(s))) {
      invalid.push(glob); continue
    }
    const source=parts.map(s=>s.split('*').map(x=>x.replace(/[.+^$()]/gu,'\\$&')).join('[^/]*')).join('/')
    matchers.push(new RegExp(`(?:^|/)${source}(?:/|$)`, process.platform==='win32'?'iu':'u'))
  }
  return {ok: !invalid.length, matchers, invalid}
}

// 每次执行时重新检查祖先，不能仅比较字符串前缀。
export function safeChild(root, target) {
  try {
    const rel=path.relative(root,target)
    if(!rel || rel==='..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) return false
    let p=path.resolve(root)
    if(fs.lstatSync(p).isSymbolicLink()) return false
    for(const part of rel.split(path.sep)) {
      p=path.join(p,part)
      if(fs.lstatSync(p).isSymbolicLink()) return false
    }
    // Windows 路径不区分大小写：realpath 返回磁盘真实大小写，可能与调用方传入的
    // 字符串不同。直接比较会误判「越界」，所以按平台选择比较方式。
    const realRel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(target))
    return process.platform === 'win32'
      ? realRel.toLowerCase() === rel.toLowerCase()
      : realRel === rel
  } catch { return false }
}

/**
 * 执行前检查清单（R-18）。返回阻断项数组；空数组表示可以执行。
 * 每条都给 code + message，前端只做展示与合并，不再各自判断。
 */
export function buildBlockers(snapshot = {}) {
  const blockers = []
  const add = (code, message) => blockers.push({ code, message })

  if (snapshot.layout && snapshot.layout.ok === false) {
    add('layout-unverified', '当前 DSH 磁盘布局未被验证，已降级为只读。')
  }
  if (snapshot.deletion !== 'permanent' && snapshot.trash && snapshot.trash.mode === 'unavailable') {
    add('trash-unavailable', '系统回收站不可用，已拒绝执行（不会改用永久删除）。')
  }
  for (const id of snapshot.activeIds ?? []) {
    add('session-active', `会话仍在运行：${id}`)
  }
  for (const id of snapshot.unknownActive ?? []) {
    add('unknown-existence', `无法确认会话运行状态：${id}`)
  }
  return blockers
}
