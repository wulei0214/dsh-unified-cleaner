/**
 * 删除的唯一出口。
 *
 * 默认走系统回收站（可还原）：批量交给一个 PowerShell 子进程，
 * 路径以 JSON 经环境变量传入，绝不做命令行字符串拼接。
 *
 * permanent 模式直接用 fs 删除，只在用户显式配置时启用。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const PS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$paths = $env:UC_TRASH_PATHS | ConvertFrom-Json',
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

  const child = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
    {
      env: { ...process.env, UC_TRASH_PATHS: JSON.stringify(paths) },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    },
  )

  if (child.error) {
    for (const p of paths) failed.push({ path: p, error: String(child.error) })
    return { recycled, failed }
  }

  let reported = []
  const out = (child.stdout || '').trim()
  if (out.length > 0) {
    try {
      const parsed = JSON.parse(out)
      reported = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      reported = []
    }
  }
  const failedPaths = new Map(reported.map((r) => [r.path, r.error]))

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
 * @param {string[]} paths 绝对路径列表
 * @param {{permanent?: boolean}} options
 * @returns {{deleted: string[], failed: {path:string,error:string}[], mode: string}}
 */
export function trashPaths(paths, options = {}) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : []
  if (options.permanent === true) {
    const { removed, failed } = permanentDelete(list)
    return { deleted: removed, failed, mode: 'permanent' }
  }
  const { recycled, failed } = recycleViaWindows(list)
  return { deleted: recycled, failed, mode: 'recycle' }
}

const EMPTY_BIN_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$n = 0',
  'try {',
  '  $shell = New-Object -ComObject Shell.Application',
  '  $recycle = $shell.Namespace(0xA)',
  '  $items = @($recycle.Items())',
  '  $n = $items.Count',
  '  foreach ($item in $items) { $item.InvokeVerb("delete") }',
  '} catch { Write-Error $_.Exception.Message; exit 2 }',
  'Write-Output $n',
].join('\n')

/**
 * 清空回收站。返回清空前统计到的项目数。
 * 仅在用户显式要求时调用，破坏性且不可撤销。
 */
export function emptyRecycleBin() {
  const child = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', EMPTY_BIN_SCRIPT],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 },
  )
  if (child.error) return { ok: false, error: String(child.error) }
  if (child.status !== 0) {
    return { ok: false, error: (child.stderr || '').trim() || `exit ${child.status}` }
  }
  const n = Number.parseInt((child.stdout || '').trim(), 10)
  return { ok: true, items: Number.isFinite(n) ? n : null }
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
