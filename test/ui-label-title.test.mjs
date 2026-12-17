// 面板可读性回归（本轮用户反馈的三点）。
//
// 1. 删除按钮文字就是「删除」，不带省略号（原先「删除…」让人以为还有后续内容）；
// 2. 工作区列的「推断」标签有明确的悬停说明，且文案改为「按目录推断」；
// 3. 会话列表展示会话标题（来自投影缓存的 record.rows.title.val），
//    让用户能认出是哪个会话，而不是只看到一长串 session id。
//
// 第 1、2 项是纯前端改动，用源码断言锁定（不引入 DOM 测试框架）；
// 第 3 项走真实后端：写投影缓存 -> scanSessions -> 断言 title 字段。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-title-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'sessions', 'proj'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'dsh-unified-cleaner'), { recursive: true })

const paths = await import(new URL('../lib/paths.js', import.meta.url).href)
const { scanSessions } = await import(new URL('../lib/m1-session.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const sid = (n) => `session-${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`

// —— 3) 会话标题 ——
const S1 = sid(1)
const S2 = sid(2)   // 无投影缓存 -> 无标题
const S3 = sid(3)   // 投影缓存格式异常但有 title 片段 -> 兜底提取

// S1：真实结构（record.rows.title.val）
fs.mkdirSync(path.join(home, 'sessions', 'proj', S1), { recursive: true })
fs.writeFileSync(path.join(home, 'sessions', 'proj', S1, 'log.zstd'), 'x')
fs.writeFileSync(
  path.join(home, 'storages', 'session_projcache', 'sessions', `${S1}.json`),
  JSON.stringify({
    version: 7,
    record: {
      identity: { cwd: 'F:\\ws' },
      rows: { title: { ver: 1, seq: 9, val: '社区冷启动内容来源与原型开发部署' } },
    },
  }),
)

// S2：只有日志目录，没有投影缓存
fs.mkdirSync(path.join(home, 'sessions', 'proj', S2), { recursive: true })
fs.writeFileSync(path.join(home, 'sessions', 'proj', S2, 'log.zstd'), 'x')

// S3：投影缓存被截断（非法 JSON），但 title 片段存在
fs.mkdirSync(path.join(home, 'sessions', 'proj', S3), { recursive: true })
fs.writeFileSync(path.join(home, 'sessions', 'proj', S3, 'log.zstd'), 'x')
fs.writeFileSync(
  path.join(home, 'storages', 'session_projcache', 'sessions', `${S3}.json`),
  '{"version":7,"record":{"rows":{"title":{"ver":1,"val":"被截断文件里的标题"},"other":',
)

// readSessionTitle 直接契约
expect(paths.readSessionTitle(S1) === '社区冷启动内容来源与原型开发部署', 'title: read from real structure')
expect(paths.readSessionTitle(S2) === null, 'title: missing projcache yields null')
expect(paths.readSessionTitle(S3) === '被截断文件里的标题', 'title: fallback extraction from malformed json')

// scanSessions 填充 title
const deps = {
  listSnapshots: async () => [{ header: { id: S1 } }, { header: { id: S2 } }, { header: { id: S3 } }],
  isActive: () => false,
  isArchived: () => false,
  locate: () => null,
  get projectKeyMap() { return new Map() },
}
const scan = await scanSessions(deps)
const byId = Object.fromEntries(scan.rows.map((r) => [r.sessionId, r]))
expect(byId[S1]?.title === '社区冷启动内容来源与原型开发部署', 'scan: S1 carries title')
expect(byId[S2]?.title === null, 'scan: S2 has null title (client falls back to id)')
expect(byId[S3]?.title === '被截断文件里的标题', 'scan: S3 title recovered via fallback')

// deps 可注入（测试/降级）
const injected = await scanSessions({
  ...deps,
  readSessionTitle: () => '注入的标题',
})
expect(injected.rows.every((r) => r.title === '注入的标题'), 'scan: readSessionTitle overridable via deps')

// —— 1) / 2) 前端源码断言 ——
const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// 删除按钮不带省略号
expect(!clientSrc.includes("'删除…'"), 'client: per-row delete button has no ellipsis')
expect(!clientSrc.includes("'批量删除…'"), 'client: batch delete button has no ellipsis')
expect(!/busy \? '[^']*…'/.test(clientSrc), 'client: busy button labels have no ellipsis')
expect(!/'高风险操作…'/.test(clientSrc), 'client: clear recycle bin button has no ellipsis')
expect(!/切换到永久删除|仅本次运行生效|API\.mode/.test(clientSrc), 'client: no permanent-delete switch or mode API')
expect(/'删除'\)/.test(clientSrc), 'client: delete button label is 删除')

// 「推断」标签改为可理解文案 + 悬停解释
expect(!/'推断'\)/.test(clientSrc), 'client: bare 推断 label removed')
expect(clientSrc.includes('按目录推断'), 'client: label renamed to 按目录推断')
expect(/title:\s*'该会话没有在工作区记录里登记归属/.test(clientSrc),
  'client: inferred badge has explanatory tooltip')

// 新增会话标题列
expect(clientSrc.includes("'会话标题'"), 'client: session title column present')
expect(/r\.title \|\| '（无标题）'/.test(clientSrc), 'client: falls back to （无标题）')

fs.rmSync(home, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
