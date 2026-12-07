// 通过真实 UI 点击完成一次删除：勾选 1 个未分组会话 → 批量预览 → 确认 → 校验落盘。
import fs from 'node:fs'
import path from 'node:path'

const CDP = 'http://127.0.0.1:9223'
// 认证 URL 由本机验证脚本写入临时文件；路径可用 UC_AUTH_URL_FILE 覆盖
const AUTH_FILE = process.env.UC_AUTH_URL_FILE || 'F:\\Claude\\temp\\uc-auth-url.txt'
if (!fs.existsSync(AUTH_FILE)) {
  console.error('缺少认证 URL 文件：' + AUTH_FILE + '（仅在本地 UI 验证时需要）')
  process.exit(2)
}
const authUrl = fs.readFileSync(AUTH_FILE, 'utf8').trim()
const HOME = process.env.DSH_HOME || 'C:\\Users\\wu\'lei\\.dsh'

const targets = await (await fetch(`${CDP}/json/list`)).json()
// 开新标签页，避免继承旧页面的控制台历史
const page = await (await fetch(`${CDP}/json/new?about:blank`, { method: 'PUT' })).json()
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))

let id = 0
const pending = new Map()
const exceptions = []
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return }
  if (msg.method === 'Runtime.exceptionThrown') exceptions.push(String(msg.params.exceptionDetails?.exception?.description ?? '').slice(0, 300))
}
function send(method, params = {}) {
  const msgId = ++id
  return new Promise((resolve, reject) => {
    pending.set(msgId, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)))
    ws.send(JSON.stringify({ id: msgId, method, params }))
    setTimeout(() => { if (pending.has(msgId)) { pending.delete(msgId); reject(new Error('timeout ' + method)) } }, 60000)
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval error')
  return r.result.value
}

let fails = 0
const check = (c, l, d) => { if (c) console.log('  ok  ', l); else { console.error('  FAIL', l, d !== undefined ? JSON.stringify(d) : ''); fails++ } }

await send('Page.enable'); await send('Runtime.enable')
await send('Page.navigate', { url: authUrl })
await sleep(7000)

// 进入面板
await ev(`(() => {
  const all=[...document.querySelectorAll('button,[role=button]')]
  const el=all.find(e=>((e.getAttribute('aria-label')||'')+(e.textContent||'')).includes('一体化清理'))
  if(el) el.click(); return !!el
})()`)
await sleep(2500)

// 取消"只看已归档"以列出全部，找到未分组行
await ev(`(() => {
  const cb=document.querySelector('input[type=checkbox]')
  if(cb && cb.checked) cb.click()
  return true
})()`)
await sleep(4000)

console.log('=== 选取一个未分组且非运行中的会话行 ===')
const picked = await ev(`(() => {
  const t = document.querySelector('table')
  if (!t) return null
  const rows = [...t.querySelectorAll('tbody tr')]
  for (const tr of rows) {
    const cells = [...tr.querySelectorAll('td')]
    if (cells.length < 5) continue
    const wsText = cells[1].innerText || ''
    const idText = (cells[2].innerText || '').split('\\n')[0].trim()
    const status = (cells[4].innerText || '').trim()
    const cb = tr.querySelector('input[type=checkbox]')
    if (!cb || cb.disabled) continue
    if (!/未分组|未登记工作区/.test(wsText)) continue
    if (/运行中/.test(status)) continue
    if (!/^session-/.test(idText)) continue
    cb.click()
    return { sessionId: idText, workspace: wsText.split('\\n')[0], status }
  }
  return null
})()`)
console.log('  选中:', JSON.stringify(picked))
check(Boolean(picked?.sessionId), '找到并勾选了一个未分组会话')
if (!picked?.sessionId) { ws.close(); process.exit(1) }

const sid = picked.sessionId
const beforeExists = fs.existsSync(path.join(HOME, 'sessions'))
let foundBefore = false
for (const proj of fs.readdirSync(path.join(HOME, 'sessions'), { withFileTypes: true })) {
  if (proj.isDirectory() && fs.existsSync(path.join(HOME, 'sessions', proj.name, sid))) foundBefore = true
}
check(foundBefore, `删除前磁盘存在该会话目录`)

await sleep(800)
const selState = await ev(`(() => { const m=(document.body.innerText||'').match(/已选\\s*(\\d+)\\s*个/); return m?m[1]:null })()`)
console.log('  已选数量:', selState)

console.log('\n=== 点「批量删除…」出预览 ===')
await ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='批量删除…'); if(b) b.click(); return !!b })()`)
await sleep(4000)
const prev = await ev(`(() => {
  const txt=document.body.innerText||''
  const m=txt.match(/批量预览[^\\n]*/)
  const c=[...document.querySelectorAll('button')].find(b=>b.textContent.includes('确认删除'))
  return { line:m?m[0]:null, confirm:c?c.textContent.trim():null }
})()`)
console.log('  预览:', JSON.stringify(prev))
check(Boolean(prev.line), '预览文案出现')

console.log('\n=== 点「确认删除」真实执行 ===')
await ev(`(() => {
  const c=[...document.querySelectorAll('button')].find(b=>b.textContent.includes('确认删除'))
  if(c) c.click(); return !!c
})()`)
await sleep(9000)

const after = await ev(`(() => {
  const txt=document.body.innerText||''
  const m=txt.match(/批量删除完成[^\\n]*/)
  return { result: m?m[0]:null, hasFail: txt.includes('加载失败') }
})()`)
console.log('  结果:', JSON.stringify(after))
check(Boolean(after.result), '界面显示完成提示')
check(!after.hasFail, '无加载失败')

console.log('\n=== 磁盘校验 ===')
let foundAfter = false
for (const proj of fs.readdirSync(path.join(HOME, 'sessions'), { withFileTypes: true })) {
  if (proj.isDirectory() && fs.existsSync(path.join(HOME, 'sessions', proj.name, sid))) foundAfter = true
}
const cacheAfter = fs.existsSync(path.join(HOME, 'storages', 'session_projcache', 'sessions', sid + '.json'))
check(!foundAfter, '会话日志目录已删除')
check(!cacheAfter, '投影缓存行已删除')

console.log('\n=== 异常 ===')
check(exceptions.length === 0, '无未捕获异常', exceptions.slice(0, 3))

console.log(`\n=== 结果: ${fails === 0 ? 'PASS' : `FAIL (${fails})`} ===`)
console.log('deletedSession=' + sid)
ws.close()
process.exit(fails === 0 ? 0 : 1)
