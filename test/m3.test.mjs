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

const { runHygiene } = await import('file:///F:/DSH/plugins/dsh-unified-cleaner/lib/m3-hygiene.js')
const { normalizeConfig } = await import('file:///F:/DSH/plugins/dsh-unified-cleaner/lib/index.js')

const cfg = normalizeConfig({})
let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const res = runHygiene([ws], cfg, {})
expect(res.dryRun === true, 'default is dry-run')
expect(res.summary.deletable.count === 2, `deletable=2 (got ${res.summary.deletable.count})`)
const dpaths = res.workspaces[0].deletable.map((f) => f.rel).sort()
expect(dpaths.some((p) => p.endsWith('build.tmp')), 'build.tmp deletable')
expect(dpaths.some((p) => p.endsWith('old.bak')), 'old.bak deletable')
expect(res.workspaces[0].review.some((f) => f.rel.endsWith('notes.txt')), 'notes.txt in review')
expect(!res.workspaces[0].deletable.some((f) => f.rel.includes('node_modules')), 'node_modules protected')
expect(!res.workspaces[0].deletable.some((f) => f.rel.includes('src')), 'src not scanned')

// trash 模式清理可删除项（permanent 测试）
const cfgTrash = normalizeConfig({ deletion: 'permanent', hygiene: { mode: 'trash' } })
const run = runHygiene([ws], cfgTrash, { dryRun: false })
expect(run.deleted.length === 2, `trash deleted 2 (got ${run.deleted.length})`)
expect(!fs.existsSync(path.join(ws, 'draft/build.tmp')), 'build.tmp removed')
expect(fs.existsSync(path.join(ws, 'draft/sub/notes.txt')), 'review file kept')
expect(fs.existsSync(path.join(ws, 'draft/node_modules/dep.js')), 'protected kept')
expect(fs.existsSync(path.join(ws, 'src/main.js')), 'non-draft kept')

fs.rmSync(ws, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
