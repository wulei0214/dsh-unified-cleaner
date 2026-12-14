// M3 卫生模块自测：默认不删、只扫草稿夹、保护 glob 生效。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-m3-'))
const mk = (rel, content = 'x') => {
  const p = path.join(ws, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}

mk('draft/build.tmp')
mk('draft/old.bak')
mk('draft/sub/notes.txt')       // 草稿夹内的普通文件 -> review
mk('draft/node_modules/dep.js') // 保护
mk('src/main.js')               // 非草稿夹，不扫

const { runHygiene } = await import(new URL('../lib/m3-hygiene.js', import.meta.url).href)
const { normalizeConfig } = await import(new URL('../lib/index.js', import.meta.url).href)

const cfg = normalizeConfig({})
let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const res = runHygiene([ws], cfg, {})
expect(res.dryRun === true, 'default is dry-run')
expect(res.summary.deletable.count === 1, `deletable=1 (got ${res.summary.deletable.count})`)
const dpaths = res.workspaces[0].deletable.map((f) => f.rel).sort()
expect(dpaths.some((p) => p.endsWith('build.tmp')), 'build.tmp deletable')
expect(res.workspaces[0].review.some(f=>f.rel.endsWith('old.bak')), 'old.bak in review')
expect(runHygiene([ws],normalizeConfig({hygiene:{patterns:['*.bak']}})).workspaces[0].deletable.some(f=>f.rel.endsWith('old.bak')), 'explicit bak opt-in')
expect(res.workspaces[0].review.some((f) => f.rel.endsWith('notes.txt')), 'notes.txt in review')
expect(!res.workspaces[0].deletable.some((f) => f.rel.includes('node_modules')), 'node_modules protected')
expect(!res.workspaces[0].deletable.some((f) => f.rel.includes('src')), 'src not scanned')

// trash 模式清理可删除项（permanent 测试）
const cfgTrash = normalizeConfig({ deletion: 'permanent', hygiene: { mode: 'trash' } })
const run = runHygiene([ws], cfgTrash, { dryRun: false })
expect(run.deleted.length === 1 && fs.existsSync(path.join(ws,'draft/old.bak')), 'only temporary file removed')
expect(!fs.existsSync(path.join(ws, 'draft/build.tmp')), 'build.tmp removed')
expect(fs.existsSync(path.join(ws, 'draft/sub/notes.txt')), 'review file kept')
expect(fs.existsSync(path.join(ws, 'draft/node_modules/dep.js')), 'protected kept')
expect(fs.existsSync(path.join(ws, 'src/main.js')), 'non-draft kept')

fs.rmSync(ws, { recursive: true, force: true })

// —— 回归：可删除文件数超过展示上限时必须全部删除（P0-1）——
// 展示明细截断到 detailLimit（40），但删除与计数必须基于完整列表。
const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-m3-many-'))
const draft2 = path.join(ws2, 'draft')
fs.mkdirSync(draft2, { recursive: true })
const TOTAL = 60
for (let i = 0; i < TOTAL; i++) fs.writeFileSync(path.join(draft2, `f${i}.tmp`), 'x')

const dryMany = runHygiene([ws2], cfgTrash, { dryRun: true })
expect(dryMany.summary.deletable.count === TOTAL, `dry-run reports all ${TOTAL} (got ${dryMany.summary.deletable.count})`)
expect(dryMany.workspaces[0].deletable.length === 40, `dry-run detail trimmed to 40 (got ${dryMany.workspaces[0].deletable.length})`)
expect(dryMany.workspaces[0].truncated.deletable === TOTAL - 40, `dry-run truncated reports ${TOTAL - 40}`)

const realMany = runHygiene([ws2], cfgTrash, { dryRun: false })
expect(realMany.deleted.length === TOTAL, `deleted all ${TOTAL} (got ${realMany.deleted.length})`)
expect(realMany.summary.deletable.count === TOTAL, `summary counts all ${TOTAL}`)
const remaining = fs.readdirSync(draft2).filter((f) => f.endsWith('.tmp')).length
expect(remaining === 0, `no .tmp left on disk (got ${remaining})`)
expect(realMany.workspaces[0].deletable.length === 40, 'detail still trimmed after delete')
expect(realMany.freedBytes === TOTAL, `freedBytes counted from deleted items (got ${realMany.freedBytes})`)
fs.rmSync(ws2, { recursive: true, force: true })

// —— D1 回归：保护规则必须匹配任意层级的 node_modules / .git ——
// 原先保护 glob 被编译成整条路径锚定的 `^node_modules/.*$`，但 walk() 的相对
// 路径基准是工作区根，草稿夹内是 `temp/node_modules/...`，永远匹配不上，
// 导致草稿夹里的依赖目录可被 `mode=trash` + `deletion=permanent` 永久删除。
const ws3 = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-m3-protect-'))
const mkIn = (base, rel, content = 'x') => {
  const p = path.join(base, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}
// 草稿夹内
mkIn(ws3, 'temp/node_modules/pkg/a.tmp')
mkIn(ws3, 'temp/.git/objects/b.bak')
mkIn(ws3, 'temp/ok.tmp')                    // 应可删除
// 工作区根下（原有行为不得回退）
mkIn(ws3, 'node_modules/x/a.tmp')
mkIn(ws3, '.git/objects/c.bak')
mkIn(ws3, 'draft/node_modules/deep/d.bak')

const { scanWorkspace } = await import(new URL('../lib/m3-hygiene.js', import.meta.url).href)
const cfgH = normalizeConfig({}).hygiene
const scan3 = scanWorkspace(ws3, cfgH)
const del3 = scan3.deletable.map((f) => f.rel.split(path.sep).join('/'))
const rev3 = scan3.review.map((f) => f.rel.split(path.sep).join('/'))

expect(!del3.some((r) => r.includes('node_modules')), 'D1: draft node_modules never deletable')
expect(!del3.some((r) => r.includes('.git')), 'D1: draft .git never deletable')
expect(!rev3.some((r) => r.includes('node_modules')), 'D1: draft node_modules not in review either')
expect(!rev3.some((r) => r.includes('.git')), 'D1: draft .git not in review either')
expect(del3.some((r) => r.endsWith('temp/ok.tmp')), 'D1: normal draft file still deletable')
expect(scan3.protected.length > 0, `D1: protected entries counted (got ${scan3.protected.length})`)
expect(
  scan3.protected.some((p) => p.rel.split(path.sep).join('/').includes('node_modules')),
  'D1: node_modules reported as protected',
)

// 工作区根下的 node_modules（不在草稿夹内）本来就不被扫描，这里验证不误入 deletable
expect(!del3.some((r) => r.startsWith('node_modules/')), 'D1: workspace-root node_modules untouched')
expect(!del3.some((r) => r.startsWith('.git/')), 'D1: workspace-root .git untouched')

// 深度上限计数（修复前静默丢弃）
const deepRoot = path.join(ws3, 'draft')
let cur = deepRoot
for (let i = 0; i < 15; i++) {
  cur = path.join(cur, `d${i}`)
}
fs.mkdirSync(cur, { recursive: true })
fs.writeFileSync(path.join(cur, 'too-deep.tmp'), 'x')
const scanDeep = scanWorkspace(ws3, cfgH)
expect(scanDeep.depthSkippedDirs > 0, `D1: depth-skipped dirs reported (got ${scanDeep.depthSkippedDirs})`)

fs.rmSync(ws3, { recursive: true, force: true })

console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
