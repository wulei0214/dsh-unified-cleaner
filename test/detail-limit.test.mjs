// P1-2：detailLimit 夹取到 [0,200]，明细截断但 summary 计数为全量。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-detail-'))
process.env.DSH_HOME = home
const ws = path.join(home, 'ws')
fs.mkdirSync(path.join(ws, 'draft'), { recursive: true })
for (let i = 0; i < 60; i += 1) fs.writeFileSync(path.join(ws, 'draft', `f${i}.tmp`), 'x')

const { runHygieneAsync } = await import('../lib/m3-hygiene.js')
const { normalizeConfig } = await import('../lib/index.js')
const cfg = normalizeConfig({})

test('detailLimit=5 只回 5 条明细，summary 计数仍是全量', async () => {
  const r = await runHygieneAsync([ws], cfg, { dryRun: true, detailLimit: 5 })
  assert.equal(r.workspaces[0].deletable.length, 5)
  assert.equal(r.summary.deletable.count, 60)
  assert.equal(r.workspaces[0].truncated.deletable, 55)
})

test('detailLimit=200 上限内返回更多，但不超过 200', async () => {
  const many = fs.mkdtempSync(path.join(home, 'many-'))
  fs.mkdirSync(path.join(many, 'draft'), { recursive: true })
  for (let i = 0; i < 260; i += 1) fs.writeFileSync(path.join(many, 'draft', `g${i}.tmp`), 'x')
  const r = await runHygieneAsync([many], cfg, { dryRun: true, detailLimit: 200 })
  assert.equal(r.workspaces[0].deletable.length, 200)
  assert.equal(r.summary.deletable.count, 260)
})

test('actions.hygiene 透传 detailLimit（夹取至 200）', async () => {
  const { createActions } = await import('../lib/actions.js')
  const api = createActions(normalizeConfig({}), {}, () => [ws])
  const r = await api.hygiene({ dryRun: true, detailLimit: 3 })
  assert.equal(r.workspaces[0].deletable.length, 3)
  assert.equal(r.summary.deletable.count, 60)
  const tooBig = await api.hygiene({ dryRun: true, detailLimit: 9999 })
  assert.equal(tooBig.workspaces[0].deletable.length, 60)
  fs.rmSync(home, { recursive: true, force: true })
})
