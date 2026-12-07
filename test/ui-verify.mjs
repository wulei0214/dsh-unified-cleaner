// DOM 级 UI 验证：不依赖截图，直接断言元素、可点击性、交互状态与控制台错误。
import fs from 'node:fs'

const CDP = 'http://127.0.0.1:9223'
// 认证 URL 由本机验证脚本写入临时文件；路径可用 UC_AUTH_URL_FILE 覆盖
const AUTH_FILE = process.env.UC_AUTH_URL_FILE || 'F:\\Claude\\temp\\uc-auth-url.txt'
if (!fs.existsSync(AUTH_FILE)) {
  console.error('缺少认证 URL 文件：' + AUTH_FILE + '（仅在本地 UI 验证时需要）')
  process.exit(2)
}
const authUrl = fs.readFileSync(AUTH_FILE, 'utf8').trim()

const targets = await (await fetch(`${CDP}/json/list`)).json()
// 开新标签页：复用旧页面会把上一次加载的控制台历史一起带进来，导致误报
const page = await (await fetch(`${CDP}/json/new?about:blank`, { method: 'PUT' })).json()
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))

let id = 0
const pending = new Map()
const consoleErrors = []
const exceptions = []

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
    return
  }
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
    const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ')
    consoleErrors.push(`[${msg.params.type}] ${text.slice(0, 300)}`)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    exceptions.push(String(msg.params.exceptionDetails?.exception?.description ?? '').slice(0, 400))
  }
}

function send(method, params = {}) {
  const msgId = ++id
  return new Promise((resolve, reject) => {
    pending.set(msgId, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)))
    ws.send(JSON.stringify({ id: msgId, method, params }))
    setTimeout(() => {
      if (pending.has(msgId)) { pending.delete(msgId); reject(new Error(`timeout ${method}`)) }
    }, 30000)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval error')
  return r.result.value
}

let fails = 0
const check = (cond, label, detail) => {
  if (cond) console.log('  ok  ', label)
  else { console.error('  FAIL', label, detail !== undefined ? `:: ${JSON.stringify(detail)}` : ''); fails++ }
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.navigate', { url: authUrl })
await sleep(7000)

console.log('\n=== 1. 应用装载 ===')
check((await ev('document.readyState')) === 'complete', 'readyState complete')
const btnCount = await ev('document.querySelectorAll("button,[role=button]").length')
check(btnCount > 10, `可点元素 >= 10 (${btnCount})`)

console.log('\n=== 2. 左侧栏面板图标 ===')
const sidebarInfo = await ev(`(() => {
  // 面板图标区：找 aria-label / title 含"一体化清理"的可点元素，或 toolbar 里的图标按钮
  const all = [...document.querySelectorAll('button,[role=button],[role=tab]')]
  const byLabel = all.filter(el => {
    const t = (el.getAttribute('aria-label')||'') + ' ' + (el.textContent||'') + ' ' + (el.getAttribute('title')||'')
    return t.includes('一体化清理')
  })
  return {
    total: all.length,
    byLabel: byLabel.length,
    labels: all.map(el => (el.getAttribute('aria-label')||el.getAttribute('title')||el.textContent||'').trim().slice(0,24)).filter(Boolean).slice(0,40)
  }
})()`)
console.log('  可点元素标签样本:', JSON.stringify(sidebarInfo.labels))
check(sidebarInfo.byLabel >= 1, `找到"一体化清理"入口 (${sidebarInfo.byLabel})`)

console.log('\n=== 3. 点击入口，面板是否渲染 ===')
if (sidebarInfo.byLabel >= 1) {
  await ev(`(() => {
    const all = [...document.querySelectorAll('button,[role=button],[role=tab]')]
    const el = all.find(e => {
      const t = (e.getAttribute('aria-label')||'') + ' ' + (e.textContent||'') + ' ' + (e.getAttribute('title')||'')
      return t.includes('一体化清理')
    })
    el.click(); return true
  })()`)
  // 轮询等数据到位（取数是异步的，固定 sleep 会误报）
  for (let i = 0; i < 40; i++) {
    const has = await ev(`Boolean(document.querySelector('table tbody tr'))`)
    if (has) break
    await sleep(500)
  }
}

const panel = await ev(`(() => {
  const txt = document.body.innerText || ''
  const has = (s) => txt.includes(s)
  return {
    hasTitle: has('一体化清理'),
    hasSession: has('会话清理'),
    hasCache: has('磁盘缓存清理'),
    hasHygiene: has('工作区临时文件卫生'),
    hasRecycle: has('回收站'),
    hasArchived: has('只看已归档'),
    hasRefresh: has('刷新'),
    buttons: [...document.querySelectorAll('button')].map(b=>b.textContent.trim()).filter(Boolean).slice(0,30),
    bodyLen: txt.length,
    snippet: txt.slice(0, 500)
  }
})()`)
console.log('  面板文本片段:', JSON.stringify(panel.snippet.slice(0, 300)))
console.log('  按钮列表:', JSON.stringify(panel.buttons))
check(panel.hasSession, '渲染「会话清理」')
check(panel.hasCache, '渲染「磁盘缓存清理」')
check(panel.hasHygiene, '渲染「工作区临时文件卫生」')
check(panel.hasRecycle, '渲染「回收站」')
check(panel.hasArchived, '渲染「只看已归档」勾选框')

console.log('\n=== 4. 加载失败提示是否消失 ===')
check(!(await ev(`(document.body.innerText||'').includes('加载失败')`)), '无「加载失败」提示',
  await ev(`(() => { const m=(document.body.innerText||'').match(/加载失败[^\\n]*/); return m?m[0]:null })()`))

console.log('\n=== 5. 会话表格 ===')
const table = await ev(`(() => {
  const tables = [...document.querySelectorAll('table')]
  if (!tables.length) return { tables: 0 }
  const t = tables[0]
  const headers = [...t.querySelectorAll('thead th')].map(th=>th.textContent.trim())
  const rows = t.querySelectorAll('tbody tr').length
  const checkboxes = t.querySelectorAll('input[type=checkbox]').length
  return { tables: tables.length, headers, rows, checkboxes }
})()`)
console.log('  表格:', JSON.stringify(table))
check(table.tables >= 1, '存在会话表格')
check(Array.isArray(table.headers) && table.headers.some(h=>h.includes('工作区')), '表头含「工作区」')
check(table.rows > 0, `表格有数据行 (${table.rows})`)
check(table.checkboxes > 1, `有勾选框 (${table.checkboxes})`)

console.log('\n=== 6. 勾选交互 ===')
const sel = await ev(`(() => {
  const t = document.querySelector('table')
  const boxes = [...t.querySelectorAll('tbody input[type=checkbox]')].filter(b=>!b.disabled)
  if (!boxes.length) return { clicked: 0 }
  boxes[0].click()
  return { clicked: 1 }
})()`)
await sleep(800)
const afterSel = await ev(`(() => {
  const txt = document.body.innerText || ''
  const m = txt.match(/已选\\s*(\\d+)\\s*个/)
  const btns = [...document.querySelectorAll('button')].map(b=>b.textContent.trim())
  return { selectedText: m?m[0]:null, hasBatchBtn: btns.includes('批量删除…'), hasClear: btns.includes('清空选择') }
})()`)
console.log('  勾选后:', JSON.stringify(afterSel))
check(sel.clicked === 1, '可点击行勾选框')
check(Boolean(afterSel.selectedText), '出现「已选 N 个」', afterSel)
check(afterSel.hasBatchBtn, '出现「批量删除…」按钮')
check(afterSel.hasClear, '出现「清空选择」按钮')

console.log('\n=== 7. 全选 ===')
const allSel = await ev(`(() => {
  const t = document.querySelector('table')
  const head = t.querySelector('thead input[type=checkbox]')
  if (!head) return { found: false }
  head.click()
  return { found: true }
})()`)
await sleep(900)
const afterAll = await ev(`(() => {
  const txt = document.body.innerText || ''
  const m = txt.match(/已选\\s*(\\d+)\\s*个/)
  return { selectedText: m?m[0]:null, n: m?Number(m[1]):0 }
})()`)
console.log('  全选后:', JSON.stringify(afterAll))
check(allSel.found, '表头有全选勾选框')
check(afterAll.n > 1, `全选生效 (${afterAll.n})`)

console.log('\n=== 8. 批量预览（不执行删除）===')
await ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='批量删除…'); if(b) b.click(); return !!b })()`)
await sleep(4000)
const preview = await ev(`(() => {
  const txt = document.body.innerText || ''
  const hasPreview = txt.includes('批量预览')
  const confirm = [...document.querySelectorAll('button')].find(b=>b.textContent.includes('确认删除'))
  return { hasPreview, confirmLabel: confirm?confirm.textContent.trim():null }
})()`)
console.log('  预览:', JSON.stringify(preview))
check(preview.hasPreview, '批量预览出现')
check(Boolean(preview.confirmLabel), '出现确认删除按钮')
// 取消，避免误删
await ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='取消'); if(b) b.click(); return !!b })()`)
await sleep(600)

console.log('\n=== 9. 其它区块按钮存在性 ===')
const sections = await ev(`(() => {
  const btns = [...document.querySelectorAll('button')].map(b=>b.textContent.trim())
  return { all: btns }
})()`)
check(sections.all.includes('扫描'), '缓存区块有「扫描」')
check(sections.all.includes('扫描工作区'), '卫生区块有「扫描工作区」')
check(sections.all.includes('查看回收站'), '回收站区块有「查看回收站」')

console.log('\n=== 10. 控制台错误 ===')
const realErrors = consoleErrors.filter(e => !/favicon|Download the React DevTools|DevTools/i.test(e))
console.log('  errors:', realErrors.length ? JSON.stringify(realErrors.slice(0,6)) : 'none')
console.log('  exceptions:', exceptions.length ? JSON.stringify(exceptions.slice(0,4)) : 'none')
check(realErrors.length === 0, '无控制台错误')
check(exceptions.length === 0, '无未捕获异常')

console.log(`\n=== 结果: ${fails === 0 ? 'PASS' : `FAIL (${fails})`} ===`)
ws.close()
process.exit(fails === 0 ? 0 : 1)
