// DSH 0.3 契约回归：裸 UUID 子代理、side/rewind 隔离、spill 保护、宿主活动信号。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-dsh03-'))
process.env.DSH_HOME = home
const isolatedTemp = path.join(home, 'tmp')
fs.mkdirSync(isolatedTemp, { recursive: true })
process.env.TEMP = process.env.TMP = isolatedTemp

const { normalizeConfig } = await import('../lib/index.js')
const {
  buildSessionDirIndex,
  buildSessionDirIndexAsync,
  existingSessionIds,
  readSessionTitle,
  projectionCacheFiles,
} = await import('../lib/paths.js')
const { computeCascade, scanSessions, planSessionPurge } = await import('../lib/m1-session.js')
const { scanCache, scanOrphanProjCache } = await import('../lib/m2-cache.js')
const { locateInWorkspaceJson, detachFromWorkspaceJson } = await import('../lib/workspace-index.js')
const { apply } = await import('../lib/index.js')

const proj = path.join(home, 'sessions', 'proj')
const parent = 'session-aaaaaaaa-1111-4111-8111-111111111111'
const bare = 'bbbbbbbb-2222-4222-8222-222222222222'
const parentDir = path.join(proj, parent)
const bareDir = path.join(proj, bare)
fs.mkdirSync(parentDir, { recursive: true })
fs.mkdirSync(bareDir, { recursive: true })
fs.writeFileSync(path.join(parentDir, 'session.v4.jsonl.zstd'), 'p'.repeat(120))
fs.writeFileSync(path.join(bareDir, 'session.v4.jsonl.zstd'), 'b'.repeat(80))
const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
fs.mkdirSync(cacheDir, { recursive: true })
const bareCacheFile = path.join(cacheDir, `${bare}.json`)
fs.writeFileSync(bareCacheFile, JSON.stringify({
  version: 7,
  record: { rows: { title: { ver: 1, seq: 1, val: '子代理标题' } } },
}))
fs.utimesSync(bareCacheFile, new Date(Date.now() - 40 * 86400000), new Date(Date.now() - 40 * 86400000))
const workspaceFile = path.join(home, 'storages', 'workspace.json')
const workspaceDoc = {
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [bare], pinnedSessionIds: [parent] },
  tables: { workspaces: { w1: { path: 'F:\\DSH\\demo', title: 'demo', sessionIds: [parent, bare], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } },
}
fs.writeFileSync(workspaceFile, JSON.stringify(workspaceDoc, null, 2))

const snapshots = [
  { header: { id: parent, createdAt: Date.now(), cwd: 'F:\\DSH\\demo', isSeeded: false } },
  { header: { id: bare, createdAt: Date.now(), cwd: 'F:\\DSH\\demo', origin: 'subagent', parentSession: parent, isSeeded: false }, location: { path: path.join(bareDir, 'session.v4.jsonl.zstd') } },
]

test('裸 UUID 子代理被目录索引、标题、扫描与级联计划识别', async () => {
  const syncIndex = buildSessionDirIndex()
  const asyncIndex = await buildSessionDirIndexAsync()
  assert.equal(syncIndex.get(bare), bareDir)
  assert.equal(asyncIndex.get(bare), bareDir)
  assert.equal(existingSessionIds().has(bare), true)
  assert.equal(readSessionTitle(bare), '子代理标题')
  assert.deepEqual(projectionCacheFiles(bare), [path.join(cacheDir, `${bare}.json`)])
  assert.equal(scanOrphanProjCache(normalizeConfig({}).cache, existingSessionIds(), Date.now()).items.length, 0)

  const deps = {
    listSnapshots: async () => snapshots,
    isActive: () => false,
    locate: (id) => locateInWorkspaceJson(id, workspaceFile),
    readSessionTitle,
    projectKeyMap: new Map(),
  }
  const scan = await scanSessions(deps)
  const row = scan.rows.find((r) => r.sessionId === bare)
  assert.ok(row)
  assert.equal(row.onDisk, true)
  assert.equal(row.bytes, 80)
  assert.equal(row.title, '子代理标题')
  assert.equal(row.archived, true)
  assert.equal(row.workspaceId, 'w1')
  assert.equal(typeof row.updatedAt, 'number')

  const cfg = normalizeConfig({})
  const planned = await planSessionPurge(parent, deps, {
    ...cfg.session,
    deletion: 'recycle',
    dryRun: true,
  })
  assert.equal(planned.ok, true)
  assert.equal(planned.kind, 'plan')
  assert.deepEqual(planned.cascade, [parent, bare])
  assert.deepEqual(planned.plan.map((p) => p.dir).sort(), [bareDir, parentDir].sort())
  assert.deepEqual(planned.cacheOnlyIds, [])

  const detach = detachFromWorkspaceJson(bare)
  assert.equal(detach.changed, true)
  const doc = JSON.parse(fs.readFileSync(workspaceFile, 'utf8'))
  assert.equal(doc.tables.workspaces.w1.sessionIds.includes(bare), false)
  assert.equal(doc.global.archivedSessionIds.includes(bare), false)
})

test('级联只包含 origin=subagent，不吞 side/rewind/普通 fork', () => {
  const child = (id, origin) => ({ header: { id, origin, parentSession: parent } })
  const list = [
    snapshots[0],
    child('cccccccc-3333-4333-8333-333333333333', 'subagent'),
    child('dddddddd-4444-4444-8444-444444444444', 'side'),
    child('eeeeeeee-5555-4555-8555-555555555555', 'rewind'),
    child('ffffffff-6666-4666-8666-666666666666', undefined),
  ]
  const out = computeCascade(list, parent, 8)
  assert.deepEqual(out.included, [parent, 'cccccccc-3333-4333-8333-333333333333'])
  assert.equal(out.truncated, false)
})

test('M2 不接管 dsh-spill，每个临时目录独立预算并回报截断', () => {
  const mk = (name, files, days) => {
    const dir = path.join(isolatedTemp, name)
    fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < files; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), `body ${i}`)
    const t = new Date(Date.now() - days * 86400000)
    fs.utimesSync(dir, t, t)
  }
  mk('dsh-spill-ABC123', 1, 10)
  fs.mkdirSync(path.join(isolatedTemp, 'dsh-spill-ABC123', 'session-0123456789ab'), { recursive: true })
  fs.writeFileSync(path.join(isolatedTemp, 'dsh-spill-ABC123', 'session-0123456789ab', 'x'), 'no uuid')
  mk('dsh-subprocess-old', 1, 10)
  mk('dsh-subprocess-big', 2, 10)
  mk('other-tool-dir', 2, 10)
  const cfg = normalizeConfig({ cache: { tempDirsMaxFiles: 1, tempDirsMaxBytes: 1048576 } })
  assert.equal(cfg.cache.tempDirPrefixes.includes('dsh-spill-'), false)
  const scan = scanCache(cfg, { existingIds: new Set(), now: Date.now() })
  const group = scan.groups.find((g) => g.key === 'tempDirs')
  const names = group.items.map((i) => path.basename(i.path))
  assert.deepEqual(names, ['dsh-subprocess-old'])
  assert.ok(group.truncated >= 1)
  assert.equal(fs.existsSync(path.join(isolatedTemp, 'dsh-spill-ABC123')), true)
})

test('活跃判定读取宿主 waterfall；宿主仍持有但没在跑时单列 resident', async () => {
  const sessionId = 'session-12345678-1111-4111-8111-000000000001'
  const services = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => [{ header: { id: sessionId } }] },
    agents: { get: () => ({ status: 'idle' }) },
    sessions: { get: () => undefined },
  }
  let activity = [{ kind: 'job', items: [{ id: 'job-1' }] }]
  let calls = 0
  const tools = new Map()
  const ctx = {
    get: (name) => services[name],
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn(ctx),
    tools: { register: (tool) => { tools.set(tool.name, tool); return () => {} } },
    async waterfall(name, payload, next) {
      if (name !== 'workspace/session-activity') return next()
      calls += 1
      return activity
    },
  }
  apply(ctx, { session: { allowModelPurge: true } })
  fs.mkdirSync(path.join(home, 'sessions', 'proj', sessionId), { recursive: true })
  const listed = await tools.get('unified_session_list').execute({})
  assert.ok(calls >= 1)
  assert.equal(listed.rows[0].active, true)
  const preview = await tools.get('unified_session_purge').execute({ sessionId, dryRun: false })
  assert.equal(preview.error, 'session-active')

  activity = []
  const idle = await tools.get('unified_session_list').execute({})
  assert.equal(idle.rows[0].active, false)
  services.sessions.get = () => ({ id: sessionId })
  const live = await tools.get('unified_session_list').execute({})
  // 已加载未运行：单独报 resident，不能再并进「状态未知」；未归档时仍然拒绝删除。
  assert.equal(live.rows[0].resident, true)
  assert.equal(live.rows[0].activeUnknown, false)
  const blocked = await tools.get('unified_session_purge').execute({ sessionId, dryRun: false })
  assert.equal(blocked.error, 'session-loaded')
})
