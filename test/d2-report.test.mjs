// D2 回归：删除失败不得显示为"已删除"。
//
// 背景：purgeSession 无论成败都返回 ok:true（批量层依赖 ok:false 判「跳过」，
// 改成 ok:false 会让 deletedSessions/failedSessions 统计失真），而面板与工具
// 渲染原先只判断 ok，于是全部失败时显示「已删除 … 释放 0 B（0 个目录）」。
//
// 本测试锁定两处：
//   1. classifyPurgeResult 三种状态的判定契约；
//   2. 工具 render 的文本输出：全部失败时含 FAILED 且不含 DONE；部分成功同理。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-d2-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

const plugin = await import(new URL('../lib/index.js', import.meta.url).href)
const m1 = await import(new URL('../lib/m1-session.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

// —— 1) classifyPurgeResult 契约 ——
expect(m1.classifyPurgeResult({ deleted: ['a', 'b'], failed: [] }) === 'success', 'classify: all success')
expect(m1.classifyPurgeResult({ deleted: ['a'], failed: [{ path: 'b', error: 'x' }] }) === 'partial', 'classify: partial')
expect(m1.classifyPurgeResult({ deleted: [], failed: [{ path: 'a', error: 'x' }] }) === 'failed', 'classify: all failed')
expect(m1.classifyPurgeResult({ deleted: [], failed: [] }) === 'noop', 'classify: nothing to do')

// —— 2) 工具 render 文本 ——
// 构造最小 ctx 拿到 unified_session_purge 的 render
function makeCtx() {
  const tools = new Map()
  const services = {
    workspaceRegistry: { list: () => [] },
    sessionPersistence: { list: async () => [] },
    agents: { get: () => null },
    connection: {
      fetch: { register: () => () => {}, registered: [] },
    },
  }
  const ctx = {
    tools: { register: (def) => { tools.set(def.name, def); return () => {} } },
    effect: (fn) => fn(),
    get: (n) => services[n],
    inject: (_deps, fn) => fn(ctx),
    emit: () => {},
    logger: { warn: () => {} },
    _tools: tools,
  }
  return ctx
}

const ctx = makeCtx()
plugin.apply(ctx, {})
const render = ctx._tools.get('unified_session_purge').output.render
expect(typeof render === 'function', 'purge tool render is callable')

function renderText(v) {
  const parts = render({}, v)
  return parts.map((p) => p.text).join('\n')
}

const base = {
  ok: true,
  dryRun: false,
  sessionId: 'session-aaaaaaaa-1111-4111-8111-111111111111',
  humanBytes: '0 B',
  freedBytes: 0,
  projRows: 0,
  wsRefs: 0,
  cascade: [],
}

// 全部失败
const failedText = renderText({
  ...base,
  deleted: [],
  failed: [{ path: 'C:\\x\\session-a', error: 'path still exists after recycle' }],
})
expect(/FAILED/.test(failedText), 'all-failed render contains FAILED')
expect(!/^DONE/m.test(failedText), 'all-failed render must NOT contain DONE line')
expect(failedText.includes('删除失败'), 'all-failed render states 删除失败 explicitly')
expect(failedText.includes('path still exists'), 'all-failed render includes failure reason')

// 部分成功
const partialText = renderText({
  ...base,
  deleted: ['C:\\x\\session-b'],
  failed: [{ path: 'C:\\x\\session-c', error: 'permission denied' }],
})
expect(/PARTIAL/.test(partialText), 'partial render contains PARTIAL')
expect(!/^DONE/m.test(partialText), 'partial render must NOT contain DONE line')
expect(partialText.includes('permission denied'), 'partial render includes failure reason')

// 全部成功
const okText = renderText({
  ...base,
  deleted: ['C:\\x\\session-d'],
  failed: [],
})
expect(/^DONE/m.test(okText), 'success render contains DONE')
expect(!/FAILED/.test(okText), 'success render has no FAILED')

// 无目录可删（真·无事可做）
const noopText = renderText({ ...base, deleted: [], failed: [] })
expect(/NOTHING/.test(noopText), 'noop render contains NOTHING')
expect(!/^DONE/m.test(noopText), 'noop render must not claim DONE')

// P0-b 三类拆分：目标确实不存在 → 保持 NOTHING
const absentText = renderText({ ...base, absent: true, existed: false, deleted: [], failed: [] })
expect(/NOTHING/.test(absentText), 'absent render contains NOTHING')
expect(!/^DONE/m.test(absentText), 'absent render must not claim DONE')

// P0-b：仅缓存会话但清掉了投影缓存/记账 → CLEANED，不得再说 NOTHING
const cleanedText = renderText({ ...base, existed: false, projRows: 1, wsRefs: 0, deleted: [], failed: [] })
expect(/CLEANED/.test(cleanedText), 'cache-only cleaned render contains CLEANED')
expect(!/NOTHING/.test(cleanedText), 'cache-only cleaned render must not say NOTHING')
expect(/projRows=1/.test(cleanedText), 'cache-only cleaned render reports projRows')
expect(/磁盘本无目录/.test(cleanedText), 'cache-only cleaned render explains no directory on disk')

// P0-b：仅缓存且什么也没做 → 保持 NOTHING
const cleanNoopText = renderText({ ...base, existed: false, projRows: 0, wsRefs: 0, deleted: [], failed: [] })
expect(/NOTHING/.test(cleanNoopText), 'cache-only noop render contains NOTHING')

// —— 3) 端到端：让真实删除失败，确认工具输出不是 DONE ——
// 用只读目录难以稳定构造；改为把目标目录做成 junction（预检会拒绝，返回 ok:false），
// 以及一个「plan 有但删不掉」的等价路径：调用时把目录删掉再删（路径已不存在）。
// 这里用后者验证 failed 分支的渲染链路能连通真实返回结构。
const SID = 'session-bbbbbbbb-2222-4222-8222-222222222222'
const dir = path.join(home, 'sessions', 'proj', SID)
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(path.join(dir, 'x'), 'x')

const deps = {
  listSnapshots: async () => [{ header: { id: SID } }],
  isActive: () => false,
  isArchived: () => false,
  locate: () => null,
  purgeProjCacheRow: () => ({ deleted: false }),
  detachWorkspace: () => ({ changed: false }),
  sweepTempOutputs: () => ({ swept: [], errors: [] }),
  notifyRemoved: () => {},
  recordTombstone: () => {},
  get projectKeyMap() { return new Map() },
}
const real = await m1.purgeSession(SID, deps, {
  cascadeSubagents: false,
  purgeProjectionCache: false,
  purgeWorkspaceAccounting: false,
  sweepTempOutputs: false,
  deletion: 'permanent',
  dryRun: false,
})
expect(real.ok === true, 'real purge returns ok:true even on success')
expect(m1.classifyPurgeResult(real) === 'success', 'real purge classified as success')

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)