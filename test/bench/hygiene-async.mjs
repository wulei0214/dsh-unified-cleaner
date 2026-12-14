import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { runHygiene, runHygieneAsync } from '../../lib/m3-hygiene.js'
import { normalizeConfig } from '../../lib/index.js'

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-bench3-'))
const draft = path.join(ws, 'draft')
fs.mkdirSync(draft, { recursive: true })
for (let i = 0; i < 5000; i += 1) {
  const sub = path.join(draft, `d${i % 50}`)
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, `${i}.tmp`), 'x')
}
const cfg = normalizeConfig({})

async function lag(fn) {
  let maxLag = 0
  let last = performance.now()
  const tick = setInterval(() => {
    const now = performance.now()
    maxLag = Math.max(maxLag, now - last - 10)
    last = now
  }, 10)
  const start = performance.now()
  const result = await fn()
  const elapsed = performance.now() - start
  await new Promise((r) => setTimeout(r, 20))
  clearInterval(tick)
  return { elapsed: Math.round(elapsed), maxLag: Math.round(maxLag), count: result.summary.deletable.count }
}

const sync = await lag(async () => runHygiene([ws], cfg, {}))
const asyncRun = await lag(() => runHygieneAsync([ws], cfg, {}))
console.log(JSON.stringify({ sync, async: asyncRun }))
fs.rmSync(ws, { recursive: true, force: true })
