// trash.js 回归测试：
//   1. 单文件/目录移入回收站（用 permanent 模式避免测试污染回收站的部分见 m2/m3）；
//   2. 大批量长路径（>300 条）不再因 Windows 环境变量长度上限失败（P1-6）。
// 注意：本测试会真实写文件到临时目录，删除后仅校验路径消失。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { trashPaths } = await import(new URL('../lib/trash.js', import.meta.url).href)

let fails = 0
const expect = (c, m) => { if (!c) { console.error('FAIL:', m); fails++ } else console.log('ok:', m) }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-trash-'))

// —— 1) 小批量（permanent，避免污染回收站）——
const small = []
for (let i = 0; i < 5; i++) {
  const f = path.join(root, `s${i}.txt`)
  fs.writeFileSync(f, 'x')
  small.push(f)
}
const r1 = trashPaths(small, { permanent: true })
expect(r1.deleted.length === 5, `small batch deleted 5 (got ${r1.deleted.length})`)
expect(r1.failed.length === 0, 'small batch no failures')

// —— 2) 大批量长路径（P1-6：环境变量长度上限回归）——
// 构造 400 个约 200 字符的长路径文件，序列化后远超 32767 字符环境变量上限。
const deepDir = path.join(root, 'a-very-long-directory-name-segment-'.repeat(4).slice(0, 150))
fs.mkdirSync(deepDir, { recursive: true })
const many = []
for (let i = 0; i < 400; i++) {
  const f = path.join(deepDir, `file-with-a-long-name-${String(i).padStart(4, '0')}.tmp`)
  fs.writeFileSync(f, 'x')
  many.push(f)
}
const payloadLen = JSON.stringify(many).length
expect(payloadLen > 32767, `payload ${payloadLen} chars exceeds Windows env limit (32k)`)

const r2 = trashPaths(many, { permanent: true })
expect(r2.deleted.length === 400, `long batch deleted all 400 (got ${r2.deleted.length})`)
expect(r2.failed.length === 0, `long batch no failures (${r2.failed.length})`)
const left = fs.existsSync(deepDir) ? fs.readdirSync(deepDir).length : 0
expect(left === 0, `no files left in deep dir (got ${left})`)

fs.rmSync(root, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)