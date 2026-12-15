/**
 * 删除的唯一出口。
 *
 * 默认走系统回收站（可还原）：批量交给一个 PowerShell 子进程，
 * 路径以 JSON 经环境变量传入，绝不做命令行字符串拼接。
 *
 * permanent 模式直接用 fs 删除，只在用户显式配置时启用。
 */

import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import fs from 'node:fs'

const PS_SCRIPT = [
  // 路径经 stdin 传入而非环境变量：Windows 环境变量上限约 32767 字符，
  // 批量删除几千个文件时会超限导致部分/全部失败（且错误难定位）。
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  // 关键：Windows PowerShell 5.1 的 [Console]::InputEncoding 默认是系统 ANSI 代码页
  // （简体中文系统为 gb2312/CP936），而 Node 的 spawnSync 以 UTF-8 字节写入 stdin。
  // 不显式声明就会把 UTF-8 中文路径按 GB2312 解码成乱码，Test-Path 全部返回 false，
  // 表现为「文件残留 + path still exists after recycle」。必须在 ReadToEnd 之前设置。
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '$raw = [Console]::In.ReadToEnd()',
  '$paths = $raw | ConvertFrom-Json',
  '$failed = @()',
  'foreach ($p in $paths) {',
  '  try {',
  '    if (Test-Path -LiteralPath $p) {',
  '      $item = Get-Item -LiteralPath $p -Force',
  '      if ($item.PSIsContainer) {',
  '        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, "OnlyErrorDialogs", "SendToRecycleBin")',
  '      } else {',
  '        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, "OnlyErrorDialogs", "SendToRecycleBin")',
  '      }',
  '    }',
  '  } catch {',
  '    $failed += [pscustomobject]@{ path = $p; error = $_.Exception.Message }',
  '  }',
  '}',
  'if ($failed.Count -gt 0) { $failed | ConvertTo-Json -Compress -Depth 3 }',
].join('\n')

/** 把一批路径移入回收站。返回逐项结果，不抛异常。 */
function recycleViaWindows(paths) {
  const recycled = []
  const failed = []
  if (paths.length === 0) return { recycled, failed }

  // 路径经 stdin 传：不受 Windows 环境变量长度上限（约 32767 字符）约束。
  // 额外保险：超大批次按每批 1000 条分批，避免单次 stdin 过大与超时。
  const CHUNK = 1000
  const reportedAll = []
  for (let i = 0; i < paths.length; i += CHUNK) {
    const chunk = paths.slice(i, i + CHUNK)
    const child = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      {
        input: JSON.stringify(chunk),
        encoding: 'utf8',
        windowsHide: true,
        // 批次越大越慢；按批大小线性放宽，基线 120s
        timeout: 120000 + chunk.length * 200,
      },
    )

    if (child.error) {
      for (const p of chunk) failed.push({ path: p, error: String(child.error) })
      continue
    }

    const out = (child.stdout || '').trim()
    if (out.length > 0) {
      try {
        const parsed = JSON.parse(out)
        reportedAll.push(...(Array.isArray(parsed) ? parsed : [parsed]))
      } catch {
        // 解析不了就靠下面的存在性校验兜底
      }
    }
  }

  const failedPaths = new Map(reportedAll.map((r) => [r.path, r.error]))

  for (const p of paths) {
    if (failedPaths.has(p)) {
      failed.push({ path: p, error: failedPaths.get(p) })
    } else if (fsExists(p)) {
      // 子进程正常退出但路径仍在 —— 视为失败，不谎报成功
      failed.push({ path: p, error: 'path still exists after recycle' })
    } else {
      recycled.push(p)
    }
  }
  return { recycled, failed }
}

function fsExists(p) {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** 永久删除（仅 deletion=permanent）。 */
function permanentDelete(paths) {
  const removed = []
  const failed = []
  for (const p of paths) {
    try {
      fs.rmSync(p, { recursive: true, force: true })
      if (fsExists(p)) failed.push({ path: p, error: 'path still exists' })
      else removed.push(p)
    } catch (error) {
      failed.push({ path: p, error: String(error?.message ?? error) })
    }
  }
  return { removed, failed }
}

/**
 * 统一删除入口。
 *
 * D5：不存在的路径计入 skipped，不计入 deleted —— 与 README「目标不存在时幂等
 * 返回，不虚报成功」一致（典型场景：扫描与删除之间文件被别的程序删掉）。
 *
 * @param {string[]} paths 绝对路径列表
 * @param {{permanent?: boolean}} options
 * @returns {{deleted: string[], skipped: string[], failed: {path:string,error:string}[], mode: string}}
 */
export function trashPaths(paths, options = {}) {
  const raw = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : []
  // 去重（同一路径重复传入只处理一次）
  const list = [...new Set(raw)]
  const skipped = []
  const existing = []
  for (const p of list) {
    if (fsExists(p)) existing.push(p)
    else skipped.push(p)
  }
  if (existing.length === 0) {
    return { deleted: [], skipped, failed: [], mode: options.permanent === true ? 'permanent' : 'recycle' }
  }
  if (options.permanent === true) {
    const { removed, failed } = permanentDelete(existing)
    return { deleted: removed, skipped, failed, mode: 'permanent' }
  }
  const { recycled, failed } = recycleViaWindows(existing)
  return { deleted: recycled, skipped, failed, mode: 'recycle' }
}

// Host 等待批量移动时仍能处理进度查询与停止请求。失败时不重试已移动路径。
export async function trashBatch(paths, options={}) {
  if(options.permanent || !paths.length) return trashPaths(paths,options)
  const batch=[...new Set(paths)]
  const failed=[],deleted=[]
  const running=promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',PS_SCRIPT],
    {timeout:120000+batch.length*200,windowsHide:true})
  running.child.stdin.on('error',()=>{})
  running.child.stdin.end(JSON.stringify(batch),'utf8')
  let errors
  try {
    const {stdout}=await running
    errors=new Map((stdout.trim()?[JSON.parse(stdout)].flat():[]).map(e=>[e.path,e.error]))
  } catch(error) {
    return {deleted,failed:batch.map(path=>({path,error:error.code??'recycle-unverified'}))}
  }
  for(const path of batch) {
    if(errors.has(path)||fsExists(path)) failed.push({path,error:errors.get(path)??'recycle-unverified'})
    else deleted.push(path)
  }
  return {deleted,failed,mode:'recycle'}
}

const EMPTY_BIN_SCRIPT = [
  // Clear-RecycleBin -Force：一次性清空且不弹任何确认框
  // （旧实现 Shell.Application InvokeVerb("delete") 会对每一项弹系统确认对话框，
  //  上千项时要逐个点确认，根本没法用）
  // 空回收站上 Clear-RecycleBin -Force 会报 "cannot find the file"（Windows 已知行为），
  // 此时以回收站计数为准：清后计数为 0 即成功。
  '$ErrorActionPreference = "Continue"',
  'try { Clear-RecycleBin -Force -ErrorAction Stop } catch { }',
  '$shell = New-Object -ComObject Shell.Application',
  '$n = @($shell.Namespace(0xA).Items()).Count',
  'if ($n -eq 0) { Write-Output "EMPTY" } else { Write-Output "REMAIN:$n"; exit 2 }',
].join('\n')

/**
 * 清空回收站。返回清空前的项目数。
 * 仅在用户显式要求时调用，破坏性且不可撤销。
 * Clear-RecycleBin 不返回条目数，所以先 count 再清。
 */
export function emptyRecycleBin() {
  const before = emptyRecycleBinCount()
  const child = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', EMPTY_BIN_SCRIPT],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 },
  )
  if (child.error) return { ok: false, error: String(child.error) }
  const out = (child.stdout || '').trim()
  if (child.status !== 0 || !out.includes('EMPTY')) {
    // 脚本只有在清后仍有残留才 exit 2；把残留数带回去
    const remain = out.match(/REMAIN:(\d+)/)
    return {
      ok: false,
      error: remain
        ? `清空后仍有 ${remain[1]} 项残留（可能有文件被占用）`
        : (child.stderr || '').trim() || `exit ${child.status}`,
    }
  }
  return { ok: true, items: before.items ?? null }
}

const COUNT_BIN_SCRIPT = [
  '$shell = New-Object -ComObject Shell.Application',
  '$recycle = $shell.Namespace(0xA)',
  'Write-Output (@($recycle.Items()).Count)',
].join('\n')

/** 只统计回收站项目数，不删除。 */
export function emptyRecycleBinCount() {
  const child = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', COUNT_BIN_SCRIPT],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  )
  if (child.error) return { ok: false, error: String(child.error) }
  const n = Number.parseInt((child.stdout || '').trim(), 10)
  return { ok: true, items: Number.isFinite(n) ? n : null }
}

// 不创建试删文件。只允许本地固定卷，验证移动所需的程序集与 Shell 回收站。
const probeScript = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
$null=[Microsoft.VisualBasic.FileIO.FileSystem]
$bin=(New-Object -ComObject Shell.Application).Namespace(10)
if (!$bin) {exit 2}
Write-Output 'READY'`

export async function probeTrash(paths = []) {
  const volumes = new Set(paths.map(p=>path.parse(p).root.toUpperCase()))
  if (process.platform !== 'win32' || [...volumes].some(v=>!(/^[A-Z]:\\$/u.test(v)))) {
    return {mode:'unavailable',detail:'unsupported-volume'}
  }
  const checks = [...volumes].map(v=>`if ([IO.DriveInfo]::new('${v}').DriveType -ne 'Fixed') {exit 3}`).join('\n')
  try {
    const {stdout} = await promisify(execFile)('powershell.exe',
      ['-NoProfile','-NonInteractive','-Command',checks+'\n'+probeScript],{timeout:10000,windowsHide:true})
    if (stdout.trim()==='READY') return {mode:'recycle'}
  } catch { /* 禁止自动切换删除方式 */ }
  return {mode:'unavailable',detail:'recycle-probe-failed'}
}

let capabilityCache = null
export async function recycleSummary() {
  if(process.platform!=='win32') return {ok:false}
  const script=`$ErrorActionPreference='Stop'
$bin=(New-Object -ComObject Shell.Application).Namespace(10)
if (!$bin) {exit 2}
$items=$bin.Items(); $sum=0L; $known=$true
foreach ($entry in $items) {
  $size=$entry.ExtendedProperty('System.Size')
  if ($null -eq $size) {$known=$false} else {$sum+=[long]$size}
}
if (!$known) {$sum=$null}
@{items=$items.Count;bytes=$sum}|ConvertTo-Json -Compress`
  try {
    const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:15000,windowsHide:true})
    const data=JSON.parse(stdout)
    return {...data,ok:Number.isSafeInteger(data.items)}
  } catch {return {ok:false}}
}
let capabilityAt = 0

/**
 * 回收站能力探测（S-9 / R-18）。
 *
 * 只在 Windows 上有回收站实现；探测一次并缓存 5 分钟，避免每次预演都起进程。
 * 探测失败一律返回 unavailable —— 调用方必须拒绝执行，而不是降级为永久删除。
 */
export function trashCapability() {
  const now = Date.now()
  if (capabilityCache && now - capabilityAt < 5 * 60 * 1000) return capabilityCache
  if (process.platform !== 'win32') {
    capabilityCache = { mode: 'unavailable', detail: 'non-windows: no recycle bin implementation' }
    capabilityAt = now
    return capabilityCache
  }
  const child = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', probeScript],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 },
  )
  capabilityCache = child.error || child.status !== 0 || child.stdout?.trim() !== 'READY'
    ? { mode: 'unavailable', detail: String(child.error ?? `powershell exit ${child.status}`) }
    : { mode: 'recycle', detail: 'windows recycle bin available' }
  capabilityAt = now
  return capabilityCache
}

/**
 * 打开系统回收站（只读入口，R-12）。
 * 面板把「看回收站」与「清空回收站」分开：前者安全，后者高风险。
 */
export function openRecycleBin() {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'unsupported-platform' }
  }
  try {
    const child = spawn('explorer.exe', ['shell:RecycleBinFolder'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    return new Promise(resolve=>{
      child.once('error',error=>resolve({ok:false,error:error.message}))
      child.once('spawn',()=>{child.unref();resolve({ok:true})})
    })
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}
