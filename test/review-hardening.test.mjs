// 本轮复查修复的回归测试：计划模式绑定、删除前指纹预检、单条级联跳过、历史重试路径、模型闸门、工具渲染。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { normalizeConfig } = await import('../lib/index.js')
const { createActions } = await import('../lib/actions.js')
const { apply } = await import('../lib/index.js')
const { appendRecord } = await import('../lib/history.js')
const { purgeSession } = await import('../lib/m1-session.js')
const { trashBatch } = await import('../lib/trash.js')

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-hard-'))
let seq = 0
function isolated() {
  const home = path.join(tmpBase, `home-${++seq}`)
  const temp = path.join(tmpBase, `temp-${++seq}`)
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  fs.mkdirSync(temp, { recursive: true })
  process.env.DSH_HOME = home
  process.env.TEMP = temp
  process.env.TMP = temp
  return { home, temp }
}
function apiCtx(config, services = {}) {
  const tools = new Map()
  const base = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => [] },
    agents: { get: () => null },
  }
  const merged = { ...base, ...services }
  const ctx = {
    get: (name) => merged[name],
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn(ctx),
    tools: { register: (tool) => { tools.set(tool.name, tool); return () => {} } },
  }
  apply(ctx, config)
  return { ctx, tools }
}

test('trashBatch 异步永久删除将不存在路径计入 skipped，真正删除才计入 deleted', async () => {
  const { temp } = isolated()
  const file = path.join(temp, 'a.tmp')
  const missing = path.join(temp, 'missing.tmp')
  fs.writeFileSync(file, 'x')
  const r = await trashBatch([file, file, missing], { permanent: true })
  assert.deepEqual(r.deleted, [file])
  assert.deepEqual(r.skipped, [missing])
  assert.deepEqual(r.failed, [])
  assert.equal(fs.existsSync(file), false)
})

test('预演计划绑定删除方式：模式变化拒绝且不烧掉计划，改回后可执行', async () => {
  const { home, temp } = isolated()
  const target = path.join(home, 'storages', 'session_projcache', 'sessions', '33333333-3333-4333-8333-333333333333.json')
  fs.writeFileSync(target, 'x'.repeat(100))
  const old = new Date(Date.now() - 30 * 86400000)
  fs.utimesSync(target, old, old)
  const cfg = normalizeConfig({ deletion: 'permanent' })
  const actions = createActions(cfg, {}, () => [], {
    probeLayout: () => ({ ok: true, readOnly: false, checks: [] }),
    probeTrash: async () => ({ mode: 'recycle' }),
  })
  const preview = await actions.cache({ dryRun: true, include: ['projCache'] })
  assert.ok(preview.planId)
  assert.equal(preview.candidates.length, 1)
  await actions.setMode({ deletion: 'recycle' })
  const blocked = await actions.cache({ dryRun: false, confirm: true, planId: preview.planId, include: ['projCache'] })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'mode-changed')
  assert.equal(fs.existsSync(target), true)
  await actions.setMode({ deletion: 'permanent', confirmText: '永久删除' })
  const done = await actions.cache({ dryRun: false, confirm: true, planId: preview.planId, include: ['projCache'] })
  assert.equal(done.dryRun, false)
  assert.deepEqual(done.deleted, [target])
  assert.equal(fs.existsSync(target), false)
  assert.equal(fs.existsSync(temp), true)
})

test('执行前发现计划内文件指纹变化：返回 plan-changed 且不删除', async () => {
  const { home } = isolated()
  const target = path.join(home, 'storages', 'session_projcache', 'sessions', '33333333-3333-4333-8333-333333333334.json')
  fs.writeFileSync(target, 'x'.repeat(100))
  const old = new Date(Date.now() - 30 * 86400000)
  fs.utimesSync(target, old, old)
  const actions = createActions(normalizeConfig({ deletion: 'permanent' }), {}, () => [], {
    probeLayout: () => ({ ok: true, readOnly: false, checks: [] }),
    probeTrash: async () => ({ mode: 'recycle' }),
  })
  const preview = await actions.cache({ dryRun: true, include: ['projCache'] })
  fs.writeFileSync(target, 'changed')
  const refused = await actions.cache({ dryRun: false, confirm: true, planId: preview.planId, include: ['projCache'] })
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'plan-changed')
  assert.equal(fs.existsSync(target), true)
})

test('单条级联有子目录被指纹跳过时整单拒绝且父目录不删', async () => {
  const { home } = isolated()
  const root = 'session-aaaaaaaa-1111-4111-8111-111111111111'
  const child = 'bbbbbbbb-2222-4222-8222-222222222222'
  const rootDir = path.join(home, 'sessions', 'proj', root)
  const childDir = path.join(home, 'sessions', 'proj', child)
  fs.mkdirSync(rootDir, { recursive: true })
  fs.mkdirSync(childDir, { recursive: true })
  fs.writeFileSync(path.join(rootDir, 'x'), 'p')
  fs.writeFileSync(path.join(childDir, 'x'), 'c')
  let trashCalls = 0
  const deps = {
    listSnapshots: async () => [{ header: { id: root } }, { header: { id: child, origin: 'subagent', parentSession: root } }],
    isActive: () => false,
    trashPaths: async (paths) => { trashCalls += 1; for (const p of paths) fs.rmSync(p, { recursive: true, force: true }); return { deleted: paths, failed: [] } },
    purgeProjCacheRow: async () => ({ deleted: false, paths: [], failed: [] }),
    detachWorkspace: async () => ({ changed: false }),
    sweepTempOutputs: async () => ({ swept: [], errors: [] }),
  }
  const r = await purgeSession(root, deps, {
    ...normalizeConfig({ deletion: 'permanent' }).session,
    deletion: 'permanent',
    dryRun: false,
    allowedPaths: new Set([rootDir, childDir]),
    allowedCascadeIds: new Set([root, child]),
    allowedCacheOnlyIds: new Set(),
    matches: (p) => p === rootDir,
    purgeProjectionCache: false,
    purgeWorkspaceAccounting: false,
    sweepTempOutputs: false,
  })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'plan-changed')
  assert.equal(trashCalls, 0)
  assert.equal(fs.existsSync(rootDir), true)
  assert.equal(fs.existsSync(childDir), true)
})

test('历史失败项重试在 Windows 跨盘/正斜杠路径下仍能匹配工作区草稿', async () => {
  const { home } = isolated()
  const ws = fs.mkdtempSync(path.join(process.cwd(), '.uc-retry-ws-'))
  try {
    const draft = path.join(ws, 'draft')
    fs.mkdirSync(draft, { recursive: true })
    const failed = path.join(draft, 'a.tmp')
    fs.writeFileSync(failed, 'x')
    fs.writeFileSync(path.join(draft, 'b.tmp'), 'y')
    await appendRecord({
      opId: 'retry-path-op',
      at: new Date().toISOString(),
      kind: 'hygiene',
      paths: [],
      failedPaths: [failed],
      result: 'partial',
    })
    const actions = createActions(normalizeConfig({ deletion: 'permanent', hygiene: { mode: 'trash' } }), {}, () => [ws], {
      probeLayout: () => ({ ok: true, readOnly: false, checks: [] }),
      probeTrash: async () => ({ mode: 'recycle' }),
    })
    const preview = await actions.hygiene({ retryOpId: 'retry-path-op', dryRun: true })
    assert.deepEqual(preview.candidates, [failed])
    assert.equal(preview.candidateCount, 1)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    assert.equal(fs.existsSync(path.join(home, 'sessions')), true)
  }
})

test('模型会话清理默认只允许预演；显式 allowModelPurge 才可执行', async () => {
  const { home } = isolated()
  const id = 'session-12345678-1111-4111-8111-000000000009'
  const dir = path.join(home, 'sessions', 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'x'), 'x')
  const services = { sessionPersistence: { list: async () => [{ header: { id } }] } }
  const a = apiCtx({ deletion: 'permanent' }, services)
  const preview = await a.tools.get('unified_session_purge').execute({ sessionId: id, dryRun: false })
  assert.ok(preview.planId)
  const blocked = await a.tools.get('unified_session_purge').execute({ sessionId: id, dryRun: false, confirm: true, planId: preview.planId })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'model-confirm-required')
  assert.equal(fs.existsSync(dir), true)

  const b = apiCtx({ deletion: 'permanent', session: { allowModelPurge: true } }, services)
  const p2 = await b.tools.get('unified_session_purge').execute({ sessionId: id, dryRun: false })
  const done = await b.tools.get('unified_session_purge').execute({ sessionId: id, dryRun: false, confirm: true, planId: p2.planId })
  assert.equal(done.dryRun, false)
  assert.deepEqual(done.deleted, [dir])
  assert.equal(fs.existsSync(dir), false)
})

test('工具 render 将模块禁用、服务不可用和未验证显示为错误而非 0 项', () => {
  const { tools } = apiCtx({})
  const text = (name, value) => tools.get(name).output.render({}, value).map((x) => x.text).join('\n')
  assert.match(text('unified_cache_clean', { ok: false, error: 'module-disabled', hint: 'disabled-here' }), /REFUSED.*disabled-here/s)
  assert.match(text('unified_session_list', { ok: false, error: 'module-disabled', hint: 'disabled-here' }), /REFUSED.*disabled-here/s)
  assert.match(text('unified_session_list', { summary: { snapshotsUnavailable: true } }), /UNAVAILABLE/)
  assert.match(text('unified_workspace_hygiene', { ok: false, error: 'invalid-config' }), /REFUSED.*invalid-config/s)
  assert.match(text('unified_cache_clean', {
    dryRun: true,
    mode: 'recycle',
    summary: { items: 0, humanBytes: '0 B' },
    groups: [{ label: 'Request image cache', unverified: true, detail: 'ownership unavailable', items: [] }],
  }), /unverified/)
})

process.on('beforeExit', () => {
  try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* ignore */ }
})
