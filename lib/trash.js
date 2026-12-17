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
import fsp from 'node:fs/promises'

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
  // 失败项 JSON 也要按 UTF-8 输出，否则中文路径在 stdout 会被按 GBK 解码成乱码。
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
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

/**
 * 三态存在性：只有 ENOENT/ENOTDIR 才能证明“不存在”。
 * EACCES/EIO 等错误绝不能当成删除成功。
 */
function pathState(p) {
  try {
    fs.lstatSync(p)
    return { exists: true }
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
    return { exists: null, error: String(code ?? error?.message ?? error) }
  }
}

function parseReportedErrors(stdout) {
  const errors = new Map()
  const out = (stdout || '').trim()
  if (!out) return errors
  try {
    const parsed = JSON.parse(out)
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (typeof item?.path === 'string') errors.set(item.path, String(item.error ?? 'recycle-failed'))
    }
  } catch {
    // 输出损坏时以三态存在性检查为准，不能因此把整批直接判失败。
  }
  return errors
}

const CHUNK = 1000

function classifyRecycled(paths, reportedErrors) {
  const recycled = []
  const failed = []
  for (const p of paths) {
    if (reportedErrors.has(p)) {
      failed.push({ path: p, error: reportedErrors.get(p) })
      continue
    }
    const state = pathState(p)
    if (state.exists === false) recycled.push(p)
    else if (state.exists === true) failed.push({ path: p, error: 'path still exists after recycle' })
    else failed.push({ path: p, error: `cannot verify deletion: ${state.error}` })
  }
  return { recycled, failed }
}

/** 把一批路径移入回收站。返回逐项结果，不抛异常。 */
function recycleViaWindows(paths) {
  if (paths.length === 0) return { recycled: [], failed: [] }

  // 路径经 stdin 传：不受 Windows 环境变量长度上限（约 32767 字符）约束。
  const reportedErrors = new Map()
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
      for (const p of chunk) {
        if (pathState(p).exists !== false) reportedErrors.set(p, String(child.error))
      }
      continue
    }
    for (const [p, error] of parseReportedErrors(child.stdout)) reportedErrors.set(p, error)
  }
  return classifyRecycled(paths, reportedErrors)
}

/** 永久删除（仅 deletion=permanent）。 */
function permanentDelete(paths) {
  const removed = []
  const failed = []
  for (const p of paths) {
    try {
      fs.rmSync(p, { recursive: true, force: true })
      const state = pathState(p)
      if (state.exists === false) removed.push(p)
      else if (state.exists === true) failed.push({ path: p, error: 'path still exists' })
      else failed.push({ path: p, error: `cannot verify deletion: ${state.error}` })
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
  const failed = []
  for (const p of list) {
    const state = pathState(p)
    if (state.exists === true) existing.push(p)
    else if (state.exists === false) skipped.push(p)
    else failed.push({ path: p, error: `cannot check path: ${state.error}` })
  }
  if (existing.length === 0) {
    return { deleted: [], skipped, failed, mode: options.permanent === true ? 'permanent' : 'recycle' }
  }
  if (options.permanent === true) {
    const result = permanentDelete(existing)
    return { deleted: result.removed, skipped, failed: [...failed, ...result.failed], mode: 'permanent' }
  }
  const result = recycleViaWindows(existing)
  return { deleted: result.recycled, skipped, failed: [...failed, ...result.failed], mode: 'recycle' }
}

async function recycleBatchAsync(paths) {
  const deleted = []
  const failed = []
  const reportedErrors = new Map()
  for (let i = 0; i < paths.length; i += CHUNK) {
    const batch = paths.slice(i, i + CHUNK)
    const running = promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      { timeout: 120000 + batch.length * 200, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    )
    running.child.stdin.on('error', () => {})
    running.child.stdin.end(JSON.stringify(batch), 'utf8')
    let stdout = ''
    try {
      ;({ stdout } = await running)
    } catch (error) {
      // 超时/输出损坏时可能已经移走了一部分；必须逐路径用三态存在性复核。
      for (const p of batch) {
        if (pathState(p).exists !== false) {
          reportedErrors.set(p, String(error?.code ?? error?.message ?? 'recycle-unverified'))
        }
      }
      continue
    }
    for (const [p, error] of parseReportedErrors(stdout)) reportedErrors.set(p, error)
  }
  const classified = classifyRecycled(paths, reportedErrors)
  deleted.push(...classified.recycled)
  failed.push(...classified.failed)
  return { deleted, failed }
}

async function permanentDeleteAsync(paths) {
  const removed = []
  const failed = []
  for (const p of paths) {
    try {
      await fsp.rm(p, { recursive: true, force: true })
      const state = pathState(p)
      if (state.exists === false) removed.push(p)
      else if (state.exists === true) failed.push({ path: p, error: 'path still exists' })
      else failed.push({ path: p, error: `cannot verify deletion: ${state.error}` })
    } catch (error) {
      failed.push({ path: p, error: String(error?.message ?? error) })
    }
  }
  return { removed, failed }
}

// Host 等待批量移动时仍能处理进度查询与停止请求。失败时不重试已移动路径。
export async function trashBatch(paths, options = {}) {
  const raw = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : []
  const list = [...new Set(raw)]
  const skipped = []
  const failed = []
  const existing = []
  for (const p of list) {
    const state = pathState(p)
    if (state.exists === true) existing.push(p)
    else if (state.exists === false) skipped.push(p)
    else failed.push({ path: p, error: `cannot check path: ${state.error}` })
  }
  if (existing.length === 0) {
    return { deleted: [], skipped, failed, mode: options.permanent ? 'permanent' : 'recycle' }
  }
  if (options.permanent === true) {
    const result = await permanentDeleteAsync(existing)
    return { deleted: result.removed, skipped, failed: [...failed, ...result.failed], mode: 'permanent' }
  }
  const result = await recycleBatchAsync(existing)
  return { deleted: result.deleted, skipped, failed: [...failed, ...result.failed], mode: 'recycle' }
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
export async function emptyRecycleBin() {
  const before = await emptyRecycleBinCount()
  try {
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', EMPTY_BIN_SCRIPT],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    )
    const out = (stdout || '').trim()
    if (!out.includes('EMPTY')) {
      const remain = out.match(/REMAIN:(\d+)/)
      return {
        ok: false,
        error: remain
          ? `清空后仍有 ${remain[1]} 项残留（可能有文件被占用）`
          : (out || 'recycle bin not empty'),
      }
    }
    return { ok: true, items: before.items ?? null }
  } catch (error) {
    const stdout = String(error?.stdout ?? '').trim()
    const remain = stdout.match(/REMAIN:(\d+)/)
    if (remain) return { ok: false, error: `清空后仍有 ${remain[1]} 项残留（可能有文件被占用）` }
    return { ok: false, error: String(error?.stderr ?? error?.message ?? error).trim() || 'recycle bin empty failed' }
  }
}

const COUNT_BIN_SCRIPT = [
  '$shell = New-Object -ComObject Shell.Application',
  '$recycle = $shell.Namespace(0xA)',
  'Write-Output (@($recycle.Items()).Count)',
].join('\n')

/** 只统计回收站项目数，不删除。 */
export async function emptyRecycleBinCount() {
  if (process.platform !== 'win32') return { ok: false, error: 'unsupported-platform' }
  try {
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', COUNT_BIN_SCRIPT],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 },
    )
    const n = Number.parseInt((stdout || '').trim(), 10)
    return { ok: true, items: Number.isFinite(n) ? n : null }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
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
export async function trashCapability() {
  const now = Date.now()
  if (capabilityCache && now - capabilityAt < 5 * 60 * 1000) return capabilityCache
  if (process.platform !== 'win32') {
    capabilityCache = { mode: 'unavailable', detail: 'non-windows: no recycle bin implementation' }
    capabilityAt = now
    return capabilityCache
  }
  try {
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', probeScript],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 },
    )
    capabilityCache = stdout?.trim() === 'READY'
      ? { mode: 'recycle', detail: 'windows recycle bin available' }
      : { mode: 'unavailable', detail: 'recycle-probe-failed' }
  } catch (error) {
    capabilityCache = { mode: 'unavailable', detail: String(error?.code ?? error?.message ?? error) }
  }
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
