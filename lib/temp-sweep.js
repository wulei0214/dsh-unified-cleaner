import fs from 'node:fs'
import path from 'node:path'
import { hasSessionId, normalizeSessionId, tempRoot } from './paths.js'
import { safeChild } from './safety.js'
import { trashBatch } from './trash.js'

const token = /(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu
const decoder = new TextDecoder('utf-8',{fatal:true})

// 仅精确名称或已知独占后缀能归属；截断、链接、不可读或二进制均不能证明独占。
export function inspectOutput(dir, budget) {
  const ids = new Set()
  let bytes = 0, complete = true
  function walk(current, depth) {
    if (depth > 6) { complete=false; return }
    for (const f of fs.readdirSync(current,{withFileTypes:true})) {
      if (--budget.files < 0 || budget.bytes <= 0) { complete=false; return }
      const file=path.join(current,f.name)
      const st=fs.lstatSync(file)
      if (st.isSymbolicLink()) { complete=false; continue }
      if (st.isDirectory()) { walk(file,depth+1); continue }
      if (!st.isFile()) { complete=false; continue }
      bytes += st.size
      const max=Math.min(st.size,2*1024*1024,budget.bytes)
      const buf=Buffer.alloc(max)
      const fd=fs.openSync(file,'r')
      try {
        const read=fs.readSync(fd,buf,0,max,0)
        budget.bytes-=max
        if (read!==st.size) complete=false
        const text=decoder.decode(buf.subarray(0,read))
        if (text.includes('\0')) complete=false
        for (const match of text.matchAll(token)) ids.add(normalizeSessionId(match[0]))
      } finally { fs.closeSync(fd) }
    }
  }
  try { walk(dir,0) } catch { complete=false }
  return {complete,ids,bytes}
}

export async function sweepTempOutputs(sessionIds, limits) {
  const root=tempRoot()
  const targets=new Set(sessionIds.map(normalizeSessionId))
  const sameTarget=(id)=>hasSessionId(targets,id)
  const result={swept:[],errors:[],review:[],conflicts:[],candidates:[],sweptBytes:0}
  const budget={files:limits.maxFiles??2000,bytes:limits.maxBytes??268435456}
  const prefixes=limits.prefixes??['dsh-subprocess-','dsh-workspace-changes-']
  const protectedPrefixes=['dsh-acl-locks','dsh-acl-recovery','dsh-spill-',...(limits.protectedPrefixes??[])]
  let entries
  try {entries=fs.readdirSync(root,{withFileTypes:true})} catch {return result}
  for(const entry of entries){
    if(!entry.isDirectory()) continue
    const name=entry.name.toLowerCase()
    if(protectedPrefixes.some(p=>name.startsWith(p.toLowerCase()))) continue
    const prefix=prefixes.find(p=>name.startsWith(p.toLowerCase()))
    if(!prefix) continue
    const dir=path.join(root,entry.name)
    const owner=name.slice(prefix.length).replace(/-own$/u,'')
    const exact=sameTarget(owner)
    if(!limits.dryRun && (!exact || !limits.allowedPaths?.has(dir))) continue
    if(!safeChild(root,dir)) continue
    const {ids,complete,bytes}=inspectOutput(dir,budget)
    if(!exact && ![...ids].some(id=>sameTarget(id))) continue
    const ownerSet=new Set([owner])
    const others=[...ids].filter(id=>exact?!hasSessionId(ownerSet,id):!sameTarget(id))
    if(others.length) {result.conflicts.push({path:dir,active:others,reason:'conflict'});continue}
    if(!complete || !exact){result.review.push({path:dir,bytes,reason:complete?'content-only':'unknown'});continue}
    result.candidates.push({path:dir,bytes,id:owner})
    if(limits.dryRun || !limits.matches?.(dir)) continue
    if (limits.verifyPaths && !(await limits.verifyPaths([dir]))) {
      result.errors.push({path:dir,error:'plan-changed'})
      continue
    }
    const moved=await trashBatch([dir],{permanent:limits.permanent})
    if(moved.deleted.length){result.swept.push(dir);result.sweptBytes+=bytes}
    else result.errors.push({path:dir,error:moved.failed[0]?.error??'failed'})
  }
  return result
}
