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
    return path.relative(fs.realpathSync.native(root),fs.realpathSync.native(target))===rel
  } catch { return false }
}
