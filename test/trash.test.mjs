// trash.js 回归测试：
//   1. 单文件/目录移入回收站（permanent 模式，不污染回收站）
//   2. 大批量长路径（>300 条）不再因 Windows 环境变量长度上限失败（P1-6）
//   3. 中文/非 ASCII 路径走真实回收站（P0 编码回归，见下方说明）
//
// 注意：本测试会真实写文件到临时目录；第 3 组会真的把文件移入系统回收站。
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

// —— 3) 中文/非 ASCII 路径走真实回收站（P0 编码回归，显式开启才运行）——
// 本用例专门守护 PowerShell stdin 编码：Windows PowerShell 5.1 的
// [Console]::InputEncoding 默认是系统 ANSI 代码页（简中=gb2312），若 PS 脚本里
// 不显式设成 UTF8，UTF-8 中文路径会被按 GB2312 解码成乱码 → Test-Path 返回 false
// → 文件残留并报 path still exists。因此**必须用 permanent:false 走真实回收站路径**，
// 不能改成 permanent:true（那样绕开 PowerShell，测不到这个缺陷）。
//
// 默认 npm test 不污染真实回收站；需要真机验证时显式设置 DSH_CLEANER_REAL_TRASH_TEST=1。
const CN_MARKER = 'uc-cn-测试草稿-勿删'
if (process.env.DSH_CLEANER_REAL_TRASH_TEST !== '1') {
  console.log('SKIP real recycle-bin case (set DSH_CLEANER_REAL_TRASH_TEST=1 to enable)')
} else {
  const cnRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-cnenc-'))
  try {
    const cnDir = path.join(cnRoot, CN_MARKER)
    fs.mkdirSync(cnDir, { recursive: true })
    const cnFile = path.join(cnDir, '中文报告.tmp')
    const cnFile2 = path.join(cnDir, '日本語テスト-中文混合.tmp')
    fs.writeFileSync(cnFile, 'x')
    fs.writeFileSync(cnFile2, 'x')
    expect(fs.existsSync(cnFile), 'cn file exists before recycle')

    const r3 = trashPaths([cnFile, cnFile2], { permanent: false })
    expect(r3.deleted.length === 2, `cn paths recycled (deleted ${r3.deleted.length})`)
    expect(r3.failed.length === 0, `cn paths no failures (${JSON.stringify(r3.failed)})`)
    expect(!fs.existsSync(cnFile), 'cn file gone after recycle')
    expect(!fs.existsSync(cnFile2), 'cn+ja mixed name gone after recycle')

    // 中文目录整体删除（目录名同样含中文）
    const cnSub = path.join(cnRoot, '子目录-中文')
    fs.mkdirSync(cnSub, { recursive: true })
    fs.writeFileSync(path.join(cnSub, 'a.tmp'), 'x')
    const r4 = trashPaths([cnSub], { permanent: false })
    expect(r4.deleted.length === 1 && r4.failed.length === 0, 'cn directory recycled')
    expect(!fs.existsSync(cnSub), 'cn directory gone after recycle')
  } finally {
    fs.rmSync(cnRoot, { recursive: true, force: true })
  }
}

fs.rmSync(root, { recursive: true, force: true })
console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)
