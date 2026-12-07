// 验证工作区路径 → projectKey 的编码规则（用真实 DSH_HOME）。
import fs from 'node:fs'

const { workspacePathToProjectKey } = await import(
  'file:///F:/DSH/plugins/dsh-unified-cleaner/lib/paths.js'
)

const home = process.env.DSH_HOME
const doc = JSON.parse(fs.readFileSync(home + '/storages/workspace.json', 'utf8'))
const keys = new Set(
  fs
    .readdirSync(home + '/sessions', { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name),
)

let fails = 0
const expect = (c, m) => {
  if (!c) {
    console.error('FAIL:', m)
    fails++
  } else console.log('ok:', m)
}

// 固定用例
expect(workspacePathToProjectKey('F:\\DSH\\test_demo') === '--F-DSH-test_demo--', 'F:\\DSH\\test_demo')
expect(workspacePathToProjectKey('F:\\Desktop\\django-hotel') === '--F-Desktop-django-hotel--', 'django-hotel')
expect(
  workspacePathToProjectKey("C:\\Users\\wu'lei\\Documents\\deepseek-harness\\default-workspace") ===
    '--C-Users-wu~0027lei-Documents-deepseek-harness-default-workspace--',
  "apostrophe -> ~0027",
)
expect(workspacePathToProjectKey('F:\\WorkBuddy\\AgentFiles\\flight-2.5d') === '--F-WorkBuddy-AgentFiles-flight-2.5d--', 'dot kept')

// 真实工作区全覆盖
const wsList = Object.values(doc.tables.workspaces ?? {})
let hit = 0
for (const w of wsList) {
  const k = workspacePathToProjectKey(w.path)
  if (keys.has(k)) hit++
  else console.error('  MISS', w.path, '->', k)
}
expect(hit === wsList.length, `all ${wsList.length} real workspaces encode to existing projectKeys (got ${hit})`)

// 覆盖率统计
const enc = new Map(wsList.map((w) => [workspacePathToProjectKey(w.path), w]))
let covered = 0
let unowned = 0
for (const k of keys) {
  if (enc.has(k)) covered++
  else unowned++
}
console.log(`projectKey 覆盖: ${covered} 个工作区 / 未归属 ${unowned} 个`)
expect(covered === wsList.length, 'every workspace has a session dir')

console.log(fails === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${fails})`)
process.exit(fails === 0 ? 0 : 1)