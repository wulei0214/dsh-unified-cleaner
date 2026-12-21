import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tests = [
  'm1.test.mjs', 'm2.test.mjs', 'm3.test.mjs', 'routes.test.mjs', 'projectkey.test.mjs',
  'batch.test.mjs', 'trash.test.mjs', 'config.test.mjs', 'wiring.test.mjs', 'd2-report.test.mjs',
  'd34-tombstone.test.mjs', 's123-safety.test.mjs', 'd5d6p3.test.mjs', 'ui-label-title.test.mjs',
  'safety-b.test.mjs', 'session-safe.test.mjs', 'plans.test.mjs', 'cache-safe.test.mjs',
  'compat.test.mjs', 'layout-gate.test.mjs', 'history.test.mjs', 'blockers.test.mjs', 'ui-b.test.mjs',
  'm3-async.test.mjs', 'progress-cancel.test.mjs', 'jobs.test.mjs', 'overview.test.mjs',
  'scan-async.test.mjs', 'host-fallback.test.mjs', 'review-fixes.test.mjs', 'tool-planid.test.mjs',
  'status-detail.test.mjs', 'confirm-policy.test.mjs', 'integrity.test.mjs', 'execute-gate.test.mjs',
  'plan-integrity.test.mjs', 'history-integrity.test.mjs', 'panel-contract.test.mjs', 'cache-split.test.mjs',
  'detail-limit.test.mjs', 'single-trash.test.mjs', 'mode-switch.test.mjs', 'archived-hint.test.mjs',
  'title-history.test.mjs', 'active-status.test.mjs', 'resident-loaded.test.mjs',
  'dsh-0.3-contract.test.mjs', 'review-hardening.test.mjs',
  'audit-regression.test.mjs',
]

const tempParent = path.join(process.cwd(), 'draft', 'temp')
fs.mkdirSync(tempParent, { recursive: true })
const tempRoot = fs.mkdtempSync(path.join(tempParent, 'uc-npm-test-'))
const env = { ...process.env, TEMP: tempRoot, TMP: tempRoot, TMPDIR: tempRoot }
delete env.DSH_HOME

let exitCode = 0
try {
  for (const testFile of tests) {
    const result = spawnSync(process.execPath, [path.join('test', testFile)], {
      cwd: process.cwd(), env, stdio: 'inherit',
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      exitCode = result.status ?? 1
      break
    }
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

process.exitCode = exitCode
