// 验证工作区路径 → projectKey 的编码规则。
//
// 两部分：
//   1. 固定用例 —— 纯函数，任何环境都能跑，是回归保护的主体；
//   2. 真实工作区全覆盖 —— 仅在设置了 DSH_HOME 且 workspace.json 存在时运行，
//      否则 SKIP（不抛异常，不阻断 npm test）。
import fs from 'node:fs'
import path from 'node:path'

const { workspacePathToProjectKey } = await import(
  new URL('../lib/paths.js', import.meta.url).href
)

let fails = 0
const expect = (c, m) => {
  if (!c) {
    console.error('FAIL:', m)
    fails++
  } else console.log('ok:', m)
}

// —— 固定用例（与 fixture 对应，见 test/fixtures/workspace.json）——
expect(workspacePathToProjectKey('F:\\DSH\\test_demo') === '--F-DSH-test_demo--', 'F:\\DSH\\test_demo')
expect(workspacePathToProjectKey('F:\\Desktop\\django-hotel') === '--F-Desktop-django-hotel--', 'django-hotel')
expect(
  workspacePathToProjectKey("C:\\Users\\wu'lei\\Documents\\deepseek-harness\\default-workspace") ===
    '--C-Users-wu~0027lei-Documents-deepseek-harness-default-workspace--',
  "apostrophe -> ~0027",
)
expect(workspacePathToProjectKey('F:\\WorkBuddy\\AgentFiles\\flight-2.5d') === '--F-WorkBuddy-AgentFiles-flight-2.5d--', 'dot kept')

// —— 夹具验证：用仓库内 fixture 跑「工作区 → 目录名」闭环，不依赖真实 DSH_HOME ——
const fixtureFile = new URL('./fixtures/workspace.json', import.meta.url)
if (!fs.existsSync(fixtureFile)) {
  console.error('FAIL: 缺少夹具 test/fixtures/workspace.json')
  fails++
} else {
  const doc = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'))
  const wsList = Object.values(doc.tables?.workspaces ?? {})
  const projectKeys = new Set(doc.__projectKeys ?? [])
  let hit = 0
  for (const w of wsList) {
    const k = workspacePathToProjectKey(w.path)
    if (projectKeys.has(k)) hit++
    else console.error('  MISS', w.path, '->', k)
  }
  expect(wsList.length > 0, `fixture has workspaces (${wsList.length})`)
  expect(hit === wsList.length, `all ${wsList.length} fixture workspaces encode to existing projectKeys (got ${hit})`)
}

// —— 真实工作区全覆盖（可选，跑真机时才生效）——
const home = process.env.DSH_HOME
if (!home) {
  console.log('SKIP 真实工作区覆盖：未设置 DSH_HOME')
} else {
  const wsPath = path.join(home, 'storages', 'workspace.json')
  const sessionsDir = path.join(home, 'sessions')
  if (!fs.existsSync(wsPath) || !fs.existsSync(sessionsDir)) {
    console.log(`SKIP 真实工作区覆盖：${wsPath} 或 sessions/ 不存在`)
  } else {
    try {
      const doc = JSON.parse(fs.readFileSync(wsPath, 'utf8'))
      const keys = new Set(
        fs
          .readdirSync(sessionsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name),
      )
      const wsList = Object.values(doc.tables?.workspaces ?? {})
      let hit = 0
      for (const w of wsList) {
        const k = workspacePathToProjectKey(w.path)
        if (keys.has(k)) hit++
        else console.error('  MISS', w.path, '->', k)
      }
      expect(hit === wsList.length, `all ${wsList.length} real workspaces encode to existing projectKeys (got ${hit})`)
    } catch (e) {
      console.log('SKIP 真实工作区覆盖：读取失败', e.message)
    }
  }
}

console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)