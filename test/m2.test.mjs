// M2 假 DSH_HOME 自测：不触碰真实数据。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-home-'))
process.env.DSH_HOME = home
process.env.TEMP = path.join(home, 'TEMP')
fs.mkdirSync(process.env.TEMP, { recursive: true })

// os.tmpdir() 读 TMPDIR/TEMP/TMP；为了确定性再显式覆盖
process.env.TMP = process.env.TEMP

const { normalizeConfig } = await import(new URL('../lib/index.js', import.meta.url).href)
const { scanCache, purgeCache } = await import(new URL('../lib/m2-cache.js', import.meta.url).href)

function touch(p, daysOld, bytes = 100) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, Buffer.alloc(bytes))
  const t = new Date(Date.now() - daysOld * 86400000)
  fs.utimesSync(p, t, t)
}

// 请求图片：一个过期、一个新鲜
// S4：现在只清理「无主」缓存（分桶关联不到现存会话）才删，见下方专项断言。
touch(path.join(home, 'cache/attachments/request-images/aa/old'), 30, 500)
touch(path.join(home, 'cache/attachments/request-images/bb/new'), 0, 500)

// 投影缓存：孤儿+过期、孤儿但新鲜、有主+过期
const existing = new Set(['session-11111111-1111-4111-8111-111111111111'])
touch(path.join(home, 'storages/session_projcache/sessions/22222222-2222-4222-8222-222222222222.json'), 40, 800)
touch(path.join(home, 'storages/session_projcache/sessions/33333333-3333-4333-8333-333333333333.json'), 0, 800)
touch(path.join(home, 'storages/session_projcache/sessions/11111111-1111-4111-8111-111111111111.json'), 40, 800)

// 临时目录：过期可删、新鲜保留、保护前缀保留、非白名单前缀保留
const mk = (name, days) => {
  const p = path.join(process.env.TEMP, name)
  fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(p, 'x'), 'x')
  const t = new Date(Date.now() - days * 86400000)
  fs.utimesSync(p, t, t)
}
mk('dsh-subprocess-old', 10)
mk('dsh-subprocess-new', 0)
mk('dsh-spill-ABC123', 100)
mk('dsh-acl-locks', 100)
mk('dsh-acl-recovery', 100)
mk('dsh-subprocess-x', 9)
mk('other-app-dir', 100)

const cfg = normalizeConfig({})
const now = Date.now()
const scan = scanCache(cfg, { existingIds: existing, now })

function expect(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('ok:', msg)
  }
}

const byKey = Object.fromEntries(scan.groups.map((g) => [g.key, g]))
expect(
  byKey.requestImages.unverified === true && byKey.requestImages.items.length === 0,
  'requestImages: ownership unverified, no automatic candidate',
)
expect(byKey.projCache.items.length === 1, 'projCache: only orphan+expired')
expect(byKey.projCache.items[0].path.includes('22222222'), 'projCache: correct orphan')
expect(byKey.tempDirs.items.length === 2, 'tempDirs: subprocess-old + subprocess-x only')
expect(
  byKey.tempDirs.items.every((i) => !i.path.includes('dsh-acl-')),
  'tempDirs: protected prefixes untouched',
)
expect(
  byKey.tempDirs.items.every((i) => !i.path.includes('other-app-dir')),
  'tempDirs: non-whitelisted untouched',
)

// dryRun 不删
const dry = await purgeCache(cfg, { existingIds: existing, now, dryRun: true })
expect(dry.deleted.length === 0, 'dryRun deletes nothing')
expect(fs.existsSync(path.join(home, 'cache/attachments/request-images/aa/old')), 'dryRun keeps files')

// 真删（permanent，避免测试污染回收站）
const cfgPerm = normalizeConfig({ deletion: 'permanent' })
const run = await purgeCache(cfgPerm, { existingIds: existing, now, dryRun: false })
expect(run.deleted.length === 3, `permanent deleted 3 (got ${run.deleted.length})`)
expect(fs.existsSync(path.join(home, 'cache/attachments/request-images/aa/old')), 'request image kept without ownership evidence')
expect(fs.existsSync(path.join(home, 'cache/attachments/request-images/bb/new')), 'fresh image kept')
expect(fs.existsSync(path.join(process.env.TEMP, 'dsh-subprocess-new')), 'fresh temp kept')
expect(fs.existsSync(path.join(process.env.TEMP, 'dsh-spill-ABC123')), 'DSH spill root is protected')
expect(fs.existsSync(path.join(process.env.TEMP, 'dsh-acl-locks')), 'protected temp kept')
expect(fs.existsSync(path.join(process.env.TEMP, 'other-app-dir')), 'unrelated temp kept')
expect(fs.existsSync(path.join(home, 'storages/session_projcache/sessions/11111111-1111-4111-8111-111111111111.json')), 'owned projcache kept')

// —— S4：请求图片缓存只清理无主的，有主的必须保留 ——
// 结论：持久附件在 ~/.dsh/attachments/v1（内容寻址），request-images 只是请求期缓存；
// 但插件外部无法保证任意 DSH 版本下都能重建，因此改为「无主 + 过期」才清理。
const OWNED_ID = 'session-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const ownedBucket = OWNED_ID.replace(/^session-/u, '').slice(0, 8)
const ownedExisting = new Set([OWNED_ID])

// 有主分桶：分桶名取自会话 id，内容过期也**不得**清理
touch(path.join(home, `cache/attachments/request-images/${ownedBucket}/owned-old`), 40, 400)
// 无主分桶：过期可清理
touch(path.join(home, 'cache/attachments/request-images/zz/orphan-old'), 40, 400)

const cfgS4 = normalizeConfig({})
const scanS4 = scanCache(cfgS4, { existingIds: ownedExisting, now })
const riGroup = scanS4.groups.find((g) => g.key === 'requestImages')
expect(riGroup.unverified === true && riGroup.items.length === 0,
  'S4: request image bucket ownership is unverified')

const runS4 = await purgeCache(normalizeConfig({ deletion: 'permanent' }),
  { existingIds: ownedExisting, now, dryRun: false })
expect(fs.existsSync(path.join(home, `cache/attachments/request-images/${ownedBucket}/owned-old`)),
  'S4: owned cache file survives a real purge')
expect(fs.existsSync(path.join(home, 'cache/attachments/request-images/zz/orphan-old')),
  'S4: unverified request image file is not auto-deleted')

fs.rmSync(home, { recursive: true, force: true })
console.log(process.exitCode ? 'RESULT: FAIL' : 'RESULT: PASS')
