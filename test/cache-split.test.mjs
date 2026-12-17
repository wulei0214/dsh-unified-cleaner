// P1-1：include:['projCache'] 只清孤儿投影缓存行，不动其它缓存组。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-split-'))
process.env.DSH_HOME = home
const isolatedTemp = path.join(home, 'tmp')
fs.mkdirSync(isolatedTemp, { recursive: true })
process.env.TEMP = process.env.TMP = isolatedTemp

const { normalizeConfig } = await import('../lib/index.js')
const { purgeCache, scanOrphanProjCache } = await import('../lib/m2-cache.js')

function touch(p, daysOld, bytes = 100) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, Buffer.alloc(bytes))
  const t = new Date(Date.now() - daysOld * 86400000)
  fs.utimesSync(p, t, t)
}

test('scanOrphanProjCache 已导出', () => {
  assert.equal(typeof scanOrphanProjCache, 'function')
})

test('include:[\'projCache\'] 只清孤儿投影缓存行，不动请求图片与临时目录', async () => {
  const old = new Date(Date.now() - 40 * 86400000)
  // 孤儿投影缓存行（应当被清）
  const orphan = path.join(home, 'storages/session_projcache/sessions/22222222-2222-4222-8222-222222222222.json')
  touch(orphan, 40, 700)
  // 存活会话的投影行（不应被动）
  const owned = path.join(home, 'storages/session_projcache/sessions/11111111-1111-4111-8111-111111111111.json')
  touch(owned, 40, 300)
  // 孤儿请求图片（不应被动，因为 include 排除了 requestImages）
  const img = path.join(home, 'cache/attachments/request-images/aa/orphan-old')
  touch(img, 40, 500)
  // 过期 DSH 临时目录（不应被动）
  const tmpDir = path.join(isolatedTemp, 'dsh-spill-old')
  fs.mkdirSync(tmpDir, { recursive: true })
  fs.writeFileSync(path.join(tmpDir, 'x'), 'x')
  fs.utimesSync(tmpDir, old, old)

  const cfg = normalizeConfig({ deletion: 'permanent' })
  const existing = new Set(['session-11111111-1111-4111-8111-111111111111'])
  const res = await purgeCache(cfg, { existingIds: existing, include: ['projCache'], dryRun: true })
  assert.deepEqual(res.groups.map((g) => g.key), ['projCache'])
  const plan = await purgeCache(cfg, { existingIds: existing, include: ['projCache'], dryRun: false })

  assert.ok(!fs.existsSync(orphan), '孤儿投影缓存行应被清理')
  assert.ok(fs.existsSync(owned), '存活会话的投影行不应被动')
  assert.ok(fs.existsSync(img), '请求图片不应被 include:projCache 清理')
  assert.ok(fs.existsSync(tmpDir), '临时目录不应被 include:projCache 清理')
  assert.equal(plan.freedBytes, 700)
  fs.rmSync(home, { recursive: true, force: true })
})
