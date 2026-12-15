/**
 * dsh-unified-cleaner — 客户端面板。
 *
 * 挂在 settings.section 上：设置里多一个「一体化清理」页面。
 * 数据全部经 Host fetch 路由拿取；本文件只做渲染与交互，不直接删任何东西。
 * 样式全部使用宿主主题 token（--dsw-alias-*），跟随深浅色。
 */

window.__ModuleLoader__.load({
  id: 'dsh-unified-cleaner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const API = {
      status: () => fetch('/api/unified-cleaner/status').then((r) => r.json()),
      // D6：默认只取前 300 行用于初始加载；需要全部时显式传 limit（见 SessionSection
// 的「加载全部」）。后端返回 truncated 字段，面板据此提示。
      sessions: (onlyArchived, limit = 300) =>
        fetch(`/api/unified-cleaner/sessions?onlyArchived=${onlyArchived ? 1 : 0}&limit=${limit}`).then((r) => r.json()),
      preview: (kind, body) =>
        fetch(`/api/unified-cleaner/${kind}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then((r) => r.json()),
      purge: (payload) =>
        fetch('/api/unified-cleaner/session/purge', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then((r) => r.json()),
      cache: (payload) =>
        fetch('/api/unified-cleaner/cache', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then((r) => r.json()),
      hygiene: (payload) =>
        fetch('/api/unified-cleaner/hygiene', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then((r) => r.json()),
      recycleBin: (payload) =>
        fetch('/api/unified-cleaner/recycle-bin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then((r) => r.json()),
      // R-13/R-17：后台任务轮询与停止
      job: (jobId) =>
        fetch(`/api/unified-cleaner/status?jobId=${encodeURIComponent(jobId)}`).then((r) => r.json()),
      cancelJob: (jobId) =>
        fetch('/api/unified-cleaner/session/purge', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cancel: jobId }),
        }).then((r) => r.json()),
      // R-08：清理记录与恢复检查（共用状态通道）
      history: (limit = 20) =>
        fetch(`/api/unified-cleaner/status?history=1&limit=${limit}`).then((r) => r.json()),
      restore: (opId) =>
        fetch(`/api/unified-cleaner/status?restore=${encodeURIComponent(opId)}`).then((r) => r.json()),
      overview: () => fetch('/api/unified-cleaner/status?overview=1').then((r) => r.json()),
      mode: (payload) =>
        fetch('/api/unified-cleaner/mode', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then((r) => r.json()),
      lastPreview: () => fetch('/api/unified-cleaner/status?preview=last').then((r) => r.json()),
    }

    const S = {
      wrap: {
        padding: '4px 0',
        color: 'var(--dsw-alias-text-primary, #222)',
        // 面板内容自成滚动容器：内容再高也只在面板内滚，绝不撑破宿主页面布局
        // （此前 628 行表格会把整页撑到无响应、无法上下滚动）
        height: '100%',
        maxHeight: '100%',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
      },
      title: { fontSize: 16, fontWeight: 600, margin: '0 0 4px' },
      desc: { fontSize: 13, color: 'var(--dsw-alias-text-secondary, #666)', margin: '0 0 16px' },
      section: {
        border: '1px solid var(--dsw-alias-border-subtle, #e5e5e5)',
        borderRadius: 10,
        padding: 14,
        margin: '0 0 14px',
      },
      sectionTitle: { fontSize: 14, fontWeight: 600, margin: '0 0 8px' },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' },
      btn: {
        fontSize: 13,
        padding: '5px 12px',
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-subtle, #d0d0d0)',
        background: 'var(--dsw-alias-bg-elevated, #fff)',
        color: 'var(--dsw-alias-text-primary, #222)',
        cursor: 'pointer',
      },
      btnDanger: {
        fontSize: 13,
        padding: '5px 12px',
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-danger, #d9534f)',
        background: 'var(--dsw-alias-bg-danger, #fbeeee)',
        color: 'var(--dsw-alias-text-danger, #b3261e)',
        cursor: 'pointer',
      },
      btnDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      mono: { fontFamily: 'ui-monospace, monospace', fontSize: 12 },
      pre: {
        fontFamily: 'ui-monospace, monospace',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
        background: 'var(--dsw-alias-bg-subtle, #f6f6f6)',
        borderRadius: 8,
        padding: 10,
        maxHeight: 260,
        overflow: 'auto',
      },
      note: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #777)' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
      th: { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-subtle, #e5e5e5)', fontWeight: 600 },
      td: { padding: '5px 8px', borderBottom: '1px solid var(--dsw-alias-border-subtle, #f0f0f0)' },
    }

    function bytes(n) {
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      const u = ['B', 'KB', 'MB', 'GB', 'TB']
      let i = 0
      let v = n
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1 }
      return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`
    }

    function Btn({ children, onClick, danger, disabled }) {
      return h('button', {
        style: { ...(danger ? S.btnDanger : S.btn), ...(disabled ? S.btnDisabled : null) },
        disabled,
        onClick,
      }, children)
    }

    // ---- 会话清理 ----
    // R-15/R-16：搜索、筛选、排序都只影响当前视图；选择集与视图是两件事，
    // 所以「全选」必须说清选的是哪一种范围。
    // P2-4：摘要类会话筛选预设（纯前端；未来加模式只改数组）
    const SESSION_PRESETS = [
      { id: 'note-taker', label: '摘要类', prefixes: ['You are a third-person note-taker.'] },
    ]
    const ROW_LIMIT = 80
    function confirmPayload(plan, input) {
      if (!plan?.planId || plan.ok === false || plan.blockers?.length || plan.dryRun === false || plan.mode === 'report') throw Error('检查未通过，请重新预演')
      if (plan.planExpiresAt && !(Date.parse(plan.planExpiresAt)>Date.now())) throw Error('计划已过期，请重新预演')
      return {...input,dryRun:false,confirm:true,planId:plan.planId}
    }

    function describeResult(r) {
      if (!r || r.ok===false || r.dryRun) return `未执行：${r?.hint || r?.error || r?.reason || '请重新预演'}`
      // P0-b：仅缓存会话（磁盘本无目录）但确实清掉了投影缓存/工作区记账时，
      // 不能再显示「0 项 · 0 B」的回收站文案，否则用户会以为没有执行。
      if (r.existed===false && ((r.projRows??0)>0 || (r.wsRefs??0)>0)) {
        return `已清理关联缓存（磁盘本无目录）projRows=${r.projRows??0} · wsRefs=${r.wsRefs??0}`
      }
      const mode=r.deletion==='permanent'?'已永久删除（不可恢复）':'已移入回收站（仍占用磁盘）'
      const errors=[...(r.failed??[]),...(r.tempSweepErrors??[]),...(r.registryErrors??[])]
      const skipped=(r.skipped?.length??0)+(r.missingFromScan?.length??0)+(r.skippedByPlan?.length??0)
      const reason=errors.map(f=>f.error).filter(Boolean).slice(0,3).join('；')
      return [r.cancelled?'已停止后续处理':'',`${mode} ${r.deletedSessions??r.deleted?.length??0} 项 · ${r.humanFreedBytes??r.humanBytes??'0 B'}`,
        `失败 ${r.failedSessions??errors.length} · 跳过 ${skipped}`,reason,...(r.warnings??[])].filter(Boolean).join('；')
    }

    function filterSessions(source,{needle='',workspace,days,minMiB,onlyUnowned,onlyCacheOnly,sortBy,preset}) {
      const time=value=>typeof value==='number'?value:Date.parse(value)||0
      const since=days?Date.now()-Number(days)*86400000:0
      const presetDef=preset?(typeof preset==='string'?SESSION_PRESETS.find(p=>p.id===preset):preset):null
      const presetPrefixes=presetDef?.prefixes?.map(p=>p.toLowerCase())??null
      return source.filter(r=>(!needle || `${r.title??''} ${r.sessionId}`.toLowerCase().includes(needle)) &&
        (!presetPrefixes || presetPrefixes.some(p=>String(r.title??'').toLowerCase().startsWith(p))) &&
        (!workspace || r.workspaceId===workspace) && (!onlyUnowned || !r.workspaceId) && (!onlyCacheOnly || !r.onDisk) &&
        (!minMiB || r.bytes>=Number(minMiB)*1048576) && (!since || time(r.updatedAt)>=since))
        .sort((a,b)=>{
          if(sortBy==='time') return time(b.updatedAt)-time(a.updatedAt)
          if(sortBy==='archive') return time(b.archivedAt)-time(a.archivedAt)
          if(sortBy==='title') return (a.title||a.sessionId).localeCompare(b.title||b.sessionId,'zh')
          return (b.bytes??0)-(a.bytes??0)
        })
    }

    function modeText(plan) {
      return plan?.deletion==='permanent'?'永久删除，不可撤销':'移入系统回收站，关联信息需另行核对'
    }

    function Checks({report}) {
      if (!report) return null
      const problems=(report.blockers??[]).map(b=>b.message||b.code)
      if(report.ok===false) problems.push(report.hint||report.error)
      return h('div',{role:'status',style:S.note},
        problems.length?`执行前检查未通过：${problems.join('；')}`:null,
        report.mode==='report'?'当前为只盘点模式，不会删除文件。':null,
        report.related?.length?h('details',null,h('summary',null,`还涉及 ${report.related.length} 个关联路径`),h('pre',{style:S.pre},report.related.join('\n'))):null)
    }

    function SessionSection() {
      const [onlyArchived, setOnlyArchived] = useState(true)
      const [data, setData] = useState(null)
      const [plan, setPlan] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [job, setJob] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [showAllRows, setShowAllRows] = useState(false)
      // D6：后端默认只回 300 行。这里记录是否已请求过「全部」（limit 放宽到极大值），
      // 以便在截断时给用户明确的提示与「加载全部」入口。
      const [loadAll, setLoadAll] = useState(false)
      // P2-2：重启后可从上次预演参数一键重新预演（拿新 planId，不沿用旧 planId）
      const [lastPreview, setLastPreview] = useState(null)
      useEffect(() => {
        API.lastPreview().then((r) => setLastPreview(r?.preview ?? null)).catch(() => {})
      }, [])

      const load = useCallback(async () => {
        setBusy(true)
        setMsg('')
        try {
          // 加载全部时把 limit 放大（100000 远大于任何真实会话数）
          const d = await API.sessions(onlyArchived, loadAll ? 100000 : 300)
          if(d.ok===false || d.summary?.snapshotsUnavailable) throw Error(d.hint||'会话服务不可用')
          setPlan(null)
          setData(d)
          // 载入后清掉已不存在于当前视图的勾选
          setSelected((prev) => {
            const alive = new Set((d.rows || []).map((r) => r.sessionId))
            const next = new Set([...prev].filter((id) => alive.has(id)))
            return next
          })
        } catch (e) {
          setMsg('加载失败: ' + e.message)
        } finally {
          setBusy(false)
        }
      }, [onlyArchived, loadAll])

      useEffect(() => { load() }, [load])

      // R-15/R-16：搜索、筛选、排序都只影响当前视图；选择集与视图是两件事，
      // 所以「全选」必须说清选的是哪一种范围。
      const [query, setQuery] = useState('')
      const [sortBy, setSortBy] = useState('size')
      const [onlyUnowned, setOnlyUnowned] = useState(false)
      const [onlyCacheOnly, setOnlyCacheOnly] = useState(false)
      const [needle,setNeedle]=useState('')
      const [workspace,setWorkspace]=useState('')
      const [days,setDays]=useState('')
      const [minMiB,setMinMiB]=useState('')
      const [presetId,setPresetId]=useState('')
      const activePreset=SESSION_PRESETS.find(p=>p.id===presetId)??null
      useEffect(()=>{
        const timer=setTimeout(()=>setNeedle(query.trim().toLowerCase()),200)
        return ()=>clearTimeout(timer)
      },[query])
      useEffect(()=>{setPlan(null)},[query,workspace,days,minMiB,onlyUnowned,onlyCacheOnly,sortBy,selected,presetId])
      const loaded=data?.rows??[]
      const rows=React.useMemo(()=>filterSessions(loaded,{needle,workspace,days,minMiB,onlyUnowned,onlyCacheOnly,sortBy,preset:activePreset}),[data,needle,workspace,days,minMiB,onlyUnowned,onlyCacheOnly,sortBy,presetId])
      const deletableRows = rows.filter((r) => !r.active)
      const toggleOne = (sessionId) => {
        setSelected((prev) => {
          const next = new Set(prev)
          if (next.has(sessionId)) next.delete(sessionId)
          else next.add(sessionId)
          return next
        })
      }
      const allSelected = deletableRows.length > 0 && deletableRows.every((r) => selected.has(r.sessionId))
      const selectedInView = (showAllRows?rows:rows.slice(0,ROW_LIMIT)).filter((r) => selected.has(r.sessionId)).length
      const selectedOutsideView = selected.size - selectedInView
      const toggleAll = () => {
        setSelected(allSelected ? new Set() : new Set(deletableRows.map((r) => r.sessionId)))
      }
      // R-16：三种全选语义分开，「全选」永远不是含糊的一句话
      const visibleRows = showAllRows ? rows : rows.slice(0, ROW_LIMIT)
      const selectScope = scope => setSelected(new Set(scope.filter(r=>!r.active).map(r=>r.sessionId)))
      const selectVisible = () => selectScope(visibleRows)
      const selectFiltered = () => selectScope(deletableRows)
      const selectLoaded = () => selectScope(loaded)

      async function doPlan(sessionId) {
        setBusy(true)
        setMsg('')
        try {
          const r = await API.purge({ sessionId, dryRun: true })
          setPlan(r)
        } catch (e) {
          setMsg('预览失败: ' + e.message)
        } finally { setBusy(false) }
      }
      async function doDelete(sessionId) {
        setBusy(true)
        setMsg('')
        let result = ''
        try {
          const r = await API.purge(confirmPayload(plan,{sessionId}))
          result = describeResult(r)
          setPlan(null)
        } catch (e) {
          result = '删除失败: ' + e.message
        } finally { setBusy(false) }
        // 先刷新，再写提示：load() 会清空 msg，提示必须放在它之后
        await load()
        setMsg(result)
      }

      // 批量：先 dry-run 出清单，再一次确认后执行
      const batchIds = [...selected]
      async function doBatchPlan() {
        if (batchIds.length === 0) return
        setBusy(true)
        setMsg('')
        try {
          const r = await API.purge({ sessionIds: batchIds, dryRun: true })
          setPlan({ ...r, batch: true, batchIds })
        } catch (e) {
          setMsg('批量预览失败: ' + e.message)
        } finally { setBusy(false) }
      }
      async function doBatchDelete() {
        setBusy(true)
        setMsg('')
        let result = ''
        let skippedDetail = []
        try {
          // R-13/R-17：批量转后台执行，面板轮询进度并可请求停止
          const started = await API.purge(confirmPayload(plan,{sessionIds:plan.batchIds, async: true}))
          if (started.ok === false) {
            result = `批量删除被拒绝：${started.error}${started.hint ? `（${started.hint}）` : ''}`
            setBusy(false)
            await load()
            setMsg(result)
            return
          }
          let final = null
          if (started.jobId) {
            setJob({ jobId: started.jobId, processed: 0, total: batchIds.length, phase: 'start' })
            for (;;) {
              const st = await API.job(started.jobId)
              if(st.ok===false || st.state==='error') throw Error(st.error||'后台任务异常，请查看记录')
              setJob({
                jobId: started.jobId,
                processed: st.progress?.processed ?? 0,
                total: st.progress?.total ?? batchIds.length,
                phase: st.progress?.phase ?? 'execute',
              })
              if (st.done) { final = st; break }
              await new Promise((r) => setTimeout(r, 400))
            }
            setJob(null)
          }
          const r = final?.result ?? started
          const skipped = r.skipped?.length ?? 0
          skippedDetail = r.skipped ?? []
          result = describeResult(r)
          setPlan(null)
          setSelected(new Set())
        } catch (e) {
          result = '批量删除失败: ' + e.message
        } finally { setBusy(false); setJob(null) }
        if (skippedDetail.length > 0) {
          const byReason = {}
          for (const s of skippedDetail) byReason[s.reason] = (byReason[s.reason] ?? 0) + 1
          result += '（跳过原因：' + Object.entries(byReason).map(([k, v]) => `${k} ×${v}`).join('，') + '）'
        }
        // 先刷新，再写提示：load() 会清空 msg
        await load()
        setMsg(result)
      }

      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, '会话清理'),
        h('div', { style: S.note }, '删除会话的日志、投影缓存与工作区记账。运行中的会话会被拒绝。'),
        h('div', { style: S.row },
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
            h('input', {
              type: 'checkbox',
              checked: onlyArchived,
              onChange: (e) => setOnlyArchived(e.target.checked),
            }),
            '只看已归档'),
          // N5：过滤前统计，常驻提示还有多少个未归档会话未显示（N=0 时隐藏）
          data?.summary?.archivedHidden > 0
            ? h('span', { style: S.note },
                `已按「只看已归档」过滤，另有 ${data.summary.archivedHidden} 个未归档会话未显示`)
            : null,
          h(Btn, { onClick: load, disabled: busy }, busy ? '加载中…' : '刷新'),
          // D6：明确显示「仅显示前 N 个（共 M 个）」并提供加载全部
          data && data.truncated
            ? h('span', { style: { ...S.note, color: 'var(--dsw-alias-text-danger,#b3261e)' } },
                `仅显示前 ${data.rows.length} 个（共 ${data.summary.count} 个，另有 ${data.summary.count - data.rows.length} 个未加载）`)
            : null,
          data && data.truncated
            ? h(Btn, { onClick: () => setLoadAll(true), disabled: busy }, '加载全部')
            : null,
        ),
        h('div', { style: S.row },
          h('select',{'aria-label':'工作区',value:workspace,onChange:e=>setWorkspace(e.target.value)},
            h('option',{value:''},'所有工作区'),
            [...new Map(loaded.filter(r=>r.workspaceId).map(r=>[r.workspaceId,r.workspaceTitle||r.workspaceId]))].map(([id,label])=>h('option',{key:id,value:id},label))),
          h('label',{style:S.note},'最近天数 ',h('input',{type:'number',min:1,value:days,onChange:e=>setDays(e.target.value),style:{width:68}})),
          h('label',{style:S.note},'至少 MiB ',h('input',{type:'number',min:0,step:'any',value:minMiB,onChange:e=>setMinMiB(e.target.value),style:{width:68}})),
          h('input', {
            'aria-label':'搜索标题或会话 ID', value: query,
            placeholder: '搜索标题或会话 ID',
            onChange: (e) => setQuery(e.target.value),
            style: { ...S.note, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, #d0d0d0)', minWidth: 200 },
          }),
          h('select', {
            'aria-label':'排序方式', value: sortBy,
            onChange: (e) => setSortBy(e.target.value),
            style: { ...S.note, padding: '4px 6px', borderRadius: 6 },
          },
            h('option', { value: 'size' }, '按大小'),
            h('option', { value: 'time' }, '按最近使用'),
            h('option', { value: 'archive' }, '按归档时间'),
            h('option', { value: 'title' }, '按标题'),
          ),
          h('label', { style: { ...S.note, display: 'flex', gap: 4, alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: onlyUnowned, onChange: (e) => setOnlyUnowned(e.target.checked) }),
            '只看未归属'),
          h('label', { style: { ...S.note, display: 'flex', gap: 4, alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: onlyCacheOnly, onChange: (e) => setOnlyCacheOnly(e.target.checked) }),
            '只看仅缓存'),
          h('span', { style: S.note }, `当前视图 ${rows.length} 个`),
          // P2-4：摘要类会话筛选预设 chips（单选互斥，再点取消）
          ...SESSION_PRESETS.map((p) => {
            const active = presetId === p.id
            return h('button', {
              key: p.id,
              type: 'button',
              'aria-pressed': active,
              onClick: () => setPresetId(active ? '' : p.id),
              style: {
                fontSize: 12, padding: '3px 10px', borderRadius: 999, cursor: 'pointer',
                border: '1px solid ' + (active ? 'var(--dsw-alias-text-primary, #333)' : 'var(--dsw-alias-border-subtle, #d0d0d0)'),
                background: active ? 'var(--dsw-alias-bg-elevated, #fff)' : 'transparent',
                color: active ? 'var(--dsw-alias-text-primary, #333)' : 'var(--dsw-alias-text-secondary, #666)',
              },
            }, active ? `${p.label} ×` : p.label)
          }),
        ),
        // P2-4：预设命中且列表未全量加载时，明确提示只在已加载子集里筛选（绝不假装 0 命中）
        activePreset && !loadAll && data
          ? h('div', { role: 'status', style: { ...S.note, color: 'var(--dsw-alias-text-danger, #b3261e)' } },
              `当前仅加载 ${data.rows.length} 条，筛选可能不完整，请点击「加载全部」；在已加载 ${data.rows.length} 条中筛出 ${rows.length} 条`)
          : null,
        h('div', { style: S.row },
          data ? h('span', { style: S.note }, `共 ${data.summary.count} 个 · ${data.summary.humanBytes}`) : null,
          // P2-2：上次预演参数可用时，显示「一键重新预演」入口（不沿用旧 planId）
          lastPreview?.params?.sessionIds?.length > 0 && lastPreview.params.planScope === 'batch'
            ? h(Btn, {
                disabled: busy,
                onClick: async () => {
                  setBusy(true); setMsg('')
                  try {
                    const r = await API.purge({ sessionIds: lastPreview.params.sessionIds, dryRun: true })
                    setPlan({ ...r, batch: true, batchIds: lastPreview.params.sessionIds })
                  } catch (e) { setMsg('重新预演失败: ' + e.message) } finally { setBusy(false) }
                },
              }, `沿用上次预演参数重新预演（${lastPreview.params.sessionIds.length} 个）`)
            : (lastPreview?.params?.sessionId
                ? h(Btn, {
                    disabled: busy,
                    onClick: async () => {
                      setBusy(true); setMsg('')
                      try { setPlan(await API.purge({ sessionId: lastPreview.params.sessionId, dryRun: true })) }
                      catch (e) { setMsg('重新预演失败: ' + e.message) } finally { setBusy(false) }
                    },
                  }, '沿用上次预演参数重新预演')
                : null),
          data && data.summary
            ? h('span', { style: S.note },
                `未归属 ${data.summary.ungrouped ?? 0} · 其中按目录推断 ${data.summary.inferred ?? 0}（这些会话未在工作区记录里登记归属，是按日志目录名反推的）`)
            : null,
          data?.summary?.filteredByTombstone > 0
            ? h('span', { style: S.note },
                `· 已隐藏 ${data.summary.filteredByTombstone} 个已删除的残留条目`)
            : null,
        ),
        msg ? h('div', { style: { ...S.note, color: 'var(--dsw-alias-text-danger,#b3261e)' } }, msg) : null,
        // R-17：进度条 + 停止后续处理（不中断当前文件操作）
        job
          ? h('div', { style: { marginTop: 8 } },
              h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                h('span', { style: S.note },
                  `正在处理：${job.processed}/${job.total}（${job.phase === 'plan' ? '预检' : '执行'}）`),
                h(Btn, {
                  onClick: () => API.cancelJob(job.jobId).catch(() => {}),
                  disabled: busy === false,
                }, '停止后续处理'),
              ),
              h('div', {
                style: {
                  height: 6,
                  borderRadius: 3,
                  background: 'var(--dsw-alias-bg-subtle, #eee)',
                  overflow: 'hidden',
                },
              },
                h('div', {
                  style: {
                    height: '100%',
                    width: `${job.total > 0 ? Math.min(100, Math.round((job.processed / job.total) * 100)) : 0}%`,
                    background: 'var(--dsw-alias-text-primary, #333)',
                    transition: 'width .2s',
                  },
                }),
              ),
            )
          : null,
        selected.size > 0
          ? h('div', {
              style: {
                ...S.row,
                marginTop: 8, padding: '8px 10px', borderRadius: 8,
                background: 'var(--dsw-alias-bg-subtle, #f6f6f6)',
                border: '1px solid var(--dsw-alias-border-subtle, #e5e5e5)',
              },
            },
              h('span', { style: S.note },
                `已选 ${selected.size} 个（当前视图内 ${selectedInView} 个`
                + (selectedOutsideView > 0 ? `，视图外 ${selectedOutsideView} 个` : '') + '）'),
              h(Btn, { onClick: doBatchPlan, disabled: busy }, '批量删除'),
              h(Btn, { onClick: () => setSelected(new Set()), disabled: busy }, '清空选择'),
            )
          : null,
        // R-16：选择范围显式控制，避免「只看到一部分却全选了全部」
        h('div', { style: S.row },
          h(Btn, { onClick: selectVisible, disabled: busy || visibleRows.length === 0 },
            `全选当前显示（${visibleRows.filter((r) => !r.active).length}）`),
          h(Btn, { onClick: selectLoaded, disabled: busy || !loaded.length }, '全选所有已加载（'+loaded.filter(r=>!r.active).length+'）'),
          h(Btn, { onClick: selectFiltered, disabled: busy || deletableRows.length === 0 },
            `全选筛选结果（${deletableRows.length}）`),
          h(Btn, { onClick: () => setSelected(new Set()), disabled: busy || selected.size === 0 }, '清空选择'),
        ),
        data && !rows.length ? h('div',{role:'status',style:S.note},'没有符合条件的会话') : null,
        h(Checks,{report:plan}),
        plan && plan.ok !== false
          ? h('div', { style: { marginTop: 8 } },
              h('div',{style:S.note},modeText(plan),plan.batch?' · 当前显示之外已选 '+selectedOutsideView+' 项':''),
              plan.batch
                ? h('div', { style: S.note },
                    `批量预览：将删除 ${plan.results?.length ?? 0} 个会话，` +
                    `跳过 ${plan.skipped?.length ?? 0} 个（运行中/非法/重复）`)
                : h('div', { style: S.note },
                    `将删除 ${plan.cascade?.length || 0} 个会话，涉及 ${plan.humanBytes || bytes(plan.freedBytes)}`),
              h('div', { style: S.row },
                h(Btn, {
                  danger: true,
                  onClick: () => (plan.batch ? doBatchDelete() : doDelete(plan.sessionId)),
                  disabled: busy || !plan.planId || !!plan.blockers?.length || plan.absent || (plan.batch && !plan.results?.length),
                }, plan.batch ? `确认删除 ${plan.results?.length ?? 0} 个` : '确认删除'),
                h(Btn, { onClick: () => setPlan(null), disabled: busy }, '取消'),
              ),
            )
          : null,
        data
          ? h('div', { style: { maxHeight: 320, overflow: 'auto', marginTop: 8 } },
              h('table', { style: S.table },
                h('thead', null, h('tr', null,
                  h('th', { style: S.th },
                    h('input', {
                      type: 'checkbox',
                      checked: allSelected,
                      disabled: busy || deletableRows.length === 0,
                      onChange: toggleAll,
                      'aria-label': '全选可删除会话',
                    })),
                  h('th', { style: S.th }, '工作区'),
                  h('th', { style: S.th }, '会话'),
                  h('th', { style: S.th }, '会话标题'),
                  h('th', { style: S.th }, '大小'),
                  h('th', { style: S.th }, '状态'),
                  h('th', { style: S.th }, ''),
                )),
                h('tbody', null, (showAllRows ? rows : rows.slice(0, ROW_LIMIT)).map((r) =>
                  h('tr', { key: r.sessionId },
                    h('td', { style: S.td },
                      h('input', {
                        type: 'checkbox',
                        checked: selected.has(r.sessionId),
                        disabled: busy || r.active,
                        onChange: () => toggleOne(r.sessionId),
                        'aria-label': `选择 ${r.sessionId}`,
                      })),
                    h('td', { style: { ...S.td, maxWidth: 180 } },
                      h('div', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        r.workspaceTitle || (r.projectKey ? '（未登记工作区）' : '未分组'),
                        // 「推断」= 该会话未在 workspace.json 记录归属，是按日志目录名反推的，
                        // 不等于官方登记。用 title 属性说明，避免用户困惑。
                        r.inferred
                          ? h('span', {
                              title: '该会话没有在工作区记录里登记归属，这里是按日志目录名反推的',
                              style: {
                                marginLeft: 6, fontSize: 10, padding: '1px 5px', borderRadius: 4,
                                border: '1px solid var(--dsw-alias-border-subtle, #d0d0d0)',
                                color: 'var(--dsw-alias-text-secondary, #777)',
                                cursor: 'help',
                              },
                            }, '按目录推断')
                          : null),
                      r.workspacePath
                        ? h('div', { style: { ...S.note, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.workspacePath)
                        : r.projectKey
                          ? h('div', { style: { ...S.note, ...S.mono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.projectKey)
                          : null),
                    // 会话标题（来自投影缓存的 title）：方便用户辨认是哪个会话，
                    // 比只显示一长串 session id 有用得多
                    h('td', { style: { ...S.td, maxWidth: 260 } },
                      h('div', {
                        style: {
                          fontWeight: 600,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        },
                        title: r.title || '',
                      }, r.title || '（无标题）'),
                      h('div', {
                        style: {
                          ...S.note,
                          ...S.mono,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontSize: 11,
                        },
                        title: r.sessionId,
                      }, r.sessionId),
                      r.parent ? h('div', { style: S.note }, '子代理 · ' + r.parent) : null),
                    h('td', { style: S.td }, bytes(r.bytes)),
                    h('td', { style: S.td }, r.active ? '运行中' : r.archived ? '已归档' : (r.onDisk ? '正常' : '仅缓存')),
                    h('td', { style: S.td },
                      // 按钮文字就是动作本身，不加省略号（避免看起来还有别的内容）
                      h(Btn, { onClick: () => doPlan(r.sessionId), disabled: busy || r.active }, r.active ? '运行中' : '删除')),
                  ),
                )),
              ),
              !showAllRows && rows.length > ROW_LIMIT
                ? h('div', { style: { ...S.row, justifyContent: 'center' } },
                    h(Btn, { onClick: () => setShowAllRows(true) },
                      `显示全部 ${rows.length} 行（当前仅前 ${ROW_LIMIT} 行）`))
                : null,
            )
          : null,
      )
    }

    // ---- 缓存清理 ----
    function CacheSection() {
      const [report, setReport] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      // S2：缓存清理与其余破坏性入口统一为二次确认（原先点一次即执行）
      const [confirmClean, setConfirmClean] = useState(false)
      // P1-1：缓存分组独立展示。孤儿投影缓存行是最高频垃圾源，单独计数+清理；
      // 其余类别折叠进「更多缓存」，request-images 默认不选。
      const [orphanReport, setOrphanReport] = useState(null)
      const [moreOpen, setMoreOpen] = useState(false)
      const [includeMore, setIncludeMore] = useState({ requestImages: false, tempDirs: true })
      async function scanOrphans() {
        setBusy(true); setMsg('')
        try {
          const r = await API.cache({ dryRun: true, include: ['projCache'] })
          setOrphanReport(r)
          setConfirmClean(false)
        } catch (e) {
          setMsg('扫描失败: ' + e.message)
        } finally { setBusy(false) }
      }
      async function scanMore() {
        setBusy(true); setMsg('')
        try {
          const include = Object.keys(includeMore).filter((k) => includeMore[k])
          const r = await API.cache({ dryRun: true, include })
          setReport(r)
          setConfirmClean(false)
        } catch (e) {
          setMsg('扫描失败: ' + e.message)
        } finally { setBusy(false) }
      }
      async function cleanOrphans() {
        setBusy(true); setMsg('')
        try {
          const r = await API.cache(confirmPayload(orphanReport, { include: ['projCache'] }))
          setMsg(describeResult(r))
          setOrphanReport(r)
        } catch (e) { setMsg('清理失败: ' + e.message) } finally {
          setBusy(false)
          setConfirmClean(false)
        }
      }
      async function clean() {
        setBusy(true); setMsg('')
        try {
          const include = Object.keys(includeMore).filter((k) => includeMore[k])
          const r = await API.cache(confirmPayload(report, { include }))
          setMsg(describeResult(r))
          setReport(r)
        } catch (e) { setMsg('清理失败: ' + e.message) } finally {
          setBusy(false)
          setConfirmClean(false)
        }
      }
      const orphanCount = orphanReport?.summary?.items ?? 0
      const orphanBlockers = orphanReport?.blockers?.length ?? 0
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, '磁盘缓存清理'),
        h('div', { style: S.note }, '孤儿投影缓存行（对应会话已不存在）可单独清理；请求图片与过期 DSH 临时目录折叠在「更多缓存」。'),
        // P1-1：孤儿投影缓存行独立计数 + 独立清理按钮
        h('div', { style: S.row },
          h(Btn, { onClick: scanOrphans, disabled: busy }, busy ? '扫描中…' : '扫描孤儿投影缓存行'),
          orphanReport?.planId && !orphanBlockers && orphanCount > 0 && !confirmClean
            ? h(Btn, {
                danger: true,
                onClick: () => setConfirmClean(true),
                disabled: busy,
              }, `清理 ${orphanCount} 项 · ${orphanReport.summary.humanBytes}`)
            : null,
          orphanReport
            ? h('span', { style: S.note }, `孤儿投影缓存行：${orphanCount} 项 · ${orphanReport?.summary?.humanBytes ?? '0 B'}`)
            : null,
        ),
        h(Checks, { report: orphanReport }),
        confirmClean && orphanReport?.planId && !orphanBlockers && orphanReport?.mode !== 'report'
          ? h('div', { style: S.row },
              h('span', { style: S.note },
                `确认清理 ${orphanCount} 项孤儿投影缓存行（约 ${orphanReport?.summary?.humanBytes ?? '0 B'}）？${modeText(orphanReport)}。`),
              h(Btn, { danger: true, onClick: cleanOrphans, disabled: busy }, busy ? '清理中…' : '确认清理'),
              h(Btn, { onClick: () => setConfirmClean(false), disabled: busy }, '取消'),
            )
          : null,
        // 更多缓存：请求图片 / 过期临时目录
        h('div', { style: S.row },
          h(Btn, { onClick: () => setMoreOpen(!moreOpen), disabled: busy }, moreOpen ? '收起更多缓存' : '更多缓存'),
        ),
        moreOpen
          ? h('div', { style: { marginTop: 6 } },
              h('div', { style: S.row },
                h('label', { style: { ...S.note, display: 'flex', gap: 4, alignItems: 'center' } },
                  h('input', { type: 'checkbox', checked: includeMore.requestImages, onChange: (e) => setIncludeMore({ ...includeMore, requestImages: e.target.checked }) }),
                  '请求图片缓存'),
                h('label', { style: { ...S.note, display: 'flex', gap: 4, alignItems: 'center' } },
                  h('input', { type: 'checkbox', checked: includeMore.tempDirs, onChange: (e) => setIncludeMore({ ...includeMore, tempDirs: e.target.checked }) }),
                  '过期 DSH 临时目录'),
                h(Btn, { onClick: scanMore, disabled: busy }, busy ? '扫描中…' : '扫描所选项'),
              ),
              h(Checks, { report }),
              report?.planId && !report.blockers?.length && report.summary?.items > 0 && !confirmClean
                ? h('div', { style: S.row }, h(Btn, {
                    danger: true,
                    onClick: () => setConfirmClean(true),
                    disabled: busy,
                  }, `清理 ${report.summary.items} 项 · ${report.summary.humanBytes}`))
                : null,
              confirmClean && report?.planId && !report.blockers?.length && report?.mode !== 'report' && (report.groups ?? []).length
                ? h('div', { style: S.row },
                    h('span', { style: S.note },
                      `确认清理 ${report?.summary?.items ?? '?'} 项缓存（约 ${report?.summary?.humanBytes ?? '0 B'}）？${modeText(report)}。`),
                    h(Btn, { danger: true, onClick: clean, disabled: busy }, busy ? '清理中…' : '确认清理'),
                    h(Btn, { onClick: () => setConfirmClean(false), disabled: busy }, '取消'),
                  )
                : null,
              report
                ? h('div', null,
                    (report.groups || []).map((g) => h('div', { key: g.key, style: S.row },
                      h('span', { style: { ...S.note, minWidth: 200 } }, `${g.label}: ${g.items?.length || 0} 项`),
                    )),
                  )
                : null,
            )
          : null,
        msg ? h('div', { style: S.note }, msg) : null,
      )
    }

    // ---- 工作区卫生 ----
    function HygieneSection() {
      const [report, setReport] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      // P1-2：明细默认 40 条；点「展开全部明细」后带 detailLimit=200（后端上限）。
      const [detailLimit, setDetailLimit] = useState(40)
      // S2：补面板入口，与工具能力对齐（原先只能通过模型工具触发）
      const [confirmClean, setConfirmClean] = useState(false)
      async function scan(limit = detailLimit) {
        setBusy(true); setMsg('')
        try {
          setReport(await API.hygiene({ dryRun: true, detailLimit: limit }))
          setConfirmClean(false)
        } catch (e) {
          setMsg('扫描失败: ' + e.message)
        } finally { setBusy(false) }
      }
      async function clean() {
        setBusy(true); setMsg('')
        try {
          const r = await API.hygiene(confirmPayload(report,{ detailLimit }))
          setMsg(describeResult(r))
          setReport(r)
        } catch (e) { setMsg('清理失败: ' + e.message) } finally {
          setBusy(false)
          setConfirmClean(false)
        }
      }
      const totalDeletable = report?.summary?.deletable?.count ?? 0
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, '工作区临时文件卫生'),
        h('div', { style: S.note }, '只盘点草稿夹内的临时文件，分「可删除 / 待确认 / 禁止删除」。默认只盘点。'),
        h('div', { style: S.row },
          h(Btn, { onClick: () => scan(detailLimit), disabled: busy }, busy ? '扫描中…' : '扫描工作区'),
          report?.planId && !report.blockers?.length && report.mode === 'trash' && totalDeletable > 0 && report?.dryRun === true && !confirmClean
            ? h(Btn, { danger: true, onClick: () => setConfirmClean(true), disabled: busy },
                `清理 ${totalDeletable} 项 · ${report.summary.humanBytes}`)
            : null,
        ),
        h(Checks,{report}),
        confirmClean && report?.planId && !report.blockers?.length
          ? h('div', { style: S.row },
              h('span', { style: S.note },
                `确认清理 ${totalDeletable} 项草稿临文件？${modeText(report)}。`),
              h(Btn, { danger: true, onClick: clean, disabled: busy }, busy ? '清理中…' : '确认清理'),
              h(Btn, { onClick: () => setConfirmClean(false), disabled: busy }, '取消'),
            )
          : null,
        msg ? h('div', { style: S.note }, msg) : null,
        report
          ? h('div', null,
              detailLimit < 200
                ? h('div', { style: S.row },
                    h(Btn, { onClick: () => { setDetailLimit(200); scan(200) }, disabled: busy }, '展开全部明细（最多 200 条）'),
                  )
                : h('div', { style: S.row },
                    h('span', { style: S.note }, '明细已展开到上限 200 条；计数与清理仍基于完整列表。'),
                    h(Btn, { onClick: () => { setDetailLimit(40); scan(40) }, disabled: busy }, '收起明细'),
                  ),
              (report.workspaces || []).map((w) => h('div', { key: w.path, style: { margin: '8px 0' } },
                h('div', { style: S.mono }, w.path),
                h('div', { style: S.note },
                  `可删除 ${w.summary.deletable.count} · 待确认 ${w.summary.review.count} · 禁止 ${w.summary.protected}`),
                (w.truncated?.deletable > 0 || w.truncated?.review > 0)
                  ? h('div', { style: S.note },
                      `明细仅显示前 ${detailLimit} 条（另有可删除 ${w.truncated.deletable} 条、待确认 ${w.truncated.review} 条未列出）`)
                  : null,
                // P1-2：已展开时展示明细列表（默认 40 / 展开最多 200）
                detailLimit >= 200
                  ? h('div', { style: { margin: '4px 0', maxHeight: 240, overflow: 'auto' } },
                      (w.deletable || []).map((f) => h('div', { key: f.path, style: { ...S.note, ...S.mono } }, `可删除 · ${f.rel ?? f.path}`)),
                      (w.review || []).map((f) => h('div', { key: f.path, style: { ...S.note, ...S.mono } }, `待确认 · ${f.rel ?? f.path}`)),
                    )
                  : null,
              )))
          : null,
      )
    }

    // ---- 回收站 ----
    // R-08：清理记录 —— 删了什么、什么时候、能不能恢复
    function HistorySection() {
      const [details,setDetails]=useState([])
      const [retry,setRetry]=useState(null)
      async function retryFailed(record,execute=false) {
        setBusy(true);setMsg('')
        try {
          const method=record.kind==='session'?API.purge:record.kind==='cache'?API.cache:API.hygiene
          const input=record.kind==='session'?{sessionIds:record.failedIds}:{retryOpId:record.opId}
          const result=await method(execute?confirmPayload(retry,input):{...input,dryRun:true})
          if(execute || result.ok===false){setRetry(null);setMsg(describeResult(result))}
          else setRetry({...result,record})
        } catch(e){setMsg(e.message);setRetry(null)} finally{setBusy(false)}
      }
      const [records, setRecords] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      async function load() {
        setBusy(true); setMsg('')
        try {
          const r = await API.history(20)
          setRecords(r.records ?? [])
        } catch (e) { setMsg('读取记录失败: ' + e.message) } finally { setBusy(false) }
      }
      async function check(opId) {
        setBusy(true); setMsg('')
        try {
          const r = await API.restore(opId)
          setDetails([...r.restored.map(p=>'已存在：'+p),...r.missing.map(p=>'缺失：'+p),...r.manual])
          const restored = r.restored?.length ?? 0
          const missing = r.missing?.length ?? 0
          const manual = r.manual?.length ?? 0
          setMsg(
            `恢复检查：已回到原位 ${restored} 项，仍缺失 ${missing} 项`
            + (manual > 0 ? `；${manual} 条关联信息需人工核对（见提示）` : '')
            + (missing > 0 ? '。可从系统回收站还原后再检查。' : ''),
          )
        } catch (e) { setMsg('恢复检查失败: ' + e.message) } finally { setBusy(false) }
      }
      const kindLabel = { session: '会话', cache: '缓存', hygiene: '草稿', recycle: '回收站' }
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, '清理记录'),
        h('div', { style: S.note },
          '记录只追加、不写文件内容。文件可从系统回收站还原；工作区归属与归档/置顶需按记录人工核对。'),
        h('div', { style: S.row },
          h(Btn, { onClick: load, disabled: busy }, busy ? '读取中…' : '读取最近记录'),
        ),
        msg ? h('div', { style: S.note }, msg) : null,
        details.length?h('pre',{style:S.pre},details.join('\n')):null,
        retry?h('div',{style:S.row},h(Checks,{report:retry}),modeText(retry),
          h(Btn,{danger:true,disabled:busy||!!retry.blockers?.length||!(retry.candidateCount||retry.results?.length)||retry.mode==='report',onClick:()=>retryFailed(retry.record,true)},'确认重试 '+(retry.candidateCount??retry.results?.length??0)+' 项'),
          h(Btn,{onClick:()=>setRetry(null)},'取消')):null,
        records
          ? (records.length === 0
              ? h('div', { style: S.note }, '还没有清理记录。')
              : h('div', { style: { maxHeight: 240, overflow: 'auto', marginTop: 8 } },
                  h('table', { style: S.table },
                    h('thead', null, h('tr', null,
                      h('th', { style: S.th }, '时间'),
                      h('th', { style: S.th }, '类型'),
                      h('th', { style: S.th }, '条目'),
                      h('th', { style: S.th }, '结果'),
                      h('th', { style: S.th }, ''),
                    )),
                    h('tbody', null, records.map((r) => h('tr', { key: r.opId },
                      h('td', { style: S.td }, String(r.at ?? '').replace('T', ' ').slice(0, 19)),
                      h('td', { style: S.td }, kindLabel[r.kind] ?? r.kind ?? '-'),
                      h('td', { style: S.td }, `${r.paths?.length ?? 0} 项`),
                      h('td', { style: S.td },
                        r.result === 'ok' ? '成功' : r.result === 'partial' ? '部分失败' : (r.result ?? '-')),
                      h('td', { style: S.td },
                        h(Btn,{onClick:()=>setDetails([r.opId,r.mode==='permanent'?'永久删除':'移入回收站',bytes(r.bytes),...r.paths,...(r.failedPaths??[]),...(r.failedIds??[]),...(r.workspaceSnapshot??[]).map(x=>JSON.stringify(x))])},'详情'),
                        (r.failedIds?.length||r.failedPaths?.length)?h(Btn,{disabled:busy,onClick:()=>retryFailed(r)},'预演失败项'):null,
                        h(Btn, { onClick: () => check(r.opId), disabled: busy }, '恢复检查')),
                    ))),
                  )))
          : null,
      )
    }

    // ---- 回收站 ----
    function RecycleSection() {
      const [count, setCount] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      // 二次确认：清空的是整个系统回收站（含用户手动删除的无关文件），不可撤销
      const [confirmEmpty, setConfirmEmpty] = useState(false)
      // R-12：清空整个系统回收站是全局不可逆操作，必须手输确认词才放开
      const [confirmText, setConfirmText] = useState('')
      const [showDanger, setShowDanger] = useState(false)
      async function probe() {
        setBusy(true)
        try { const r = await API.recycleBin({}); setCount(r.items) }
        catch (e) { setMsg('查询失败: ' + e.message) }
        finally { setBusy(false) }
      }
      async function empty() {
        setBusy(true); setMsg('')
        try {
          const r = await API.recycleBin({ confirm: true, confirmText: '清空' })
          if (r.ok) {
            setMsg(`回收站已清空（${r.items ?? '?'} 项）`)
            setCount(0)
          } else {
            setMsg('清空失败: ' + r.error)
          }
        } catch (e) {
          setMsg('清空失败: ' + e.message)
        } finally {
          setBusy(false)
          setConfirmEmpty(false);setShowDanger(false);setConfirmText('')
        }
      }
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, '回收站'),
        h('div', { style: S.note },
          '仅回收站模式下成功移动的文件可在这里查找。'),
        h('div', {
          style: {
            ...S.note,
            margin: '6px 0',
            padding: '8px 10px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-danger, #d9534f)',
            color: 'var(--dsw-alias-text-danger, #b3261e)',
          },
        },
          '⚠ 清空回收站会删除「整个系统回收站」的全部内容——包括你手动删除的其他文件，不只是本插件删的；且不可撤销。'),
        h('div', { style: S.row },
          h(Btn, { onClick: probe, disabled: busy }, busy ? '…' : '查看回收站'),
          h(Btn, { onClick: () => API.recycleBin({ open: true }).then(r=>setMsg(r.ok?'已请求打开回收站':r.error)).catch(e=>setMsg(e.message)) }, '打开系统回收站'),
          count == null ? null : h('span', { style: S.note }, `当前 ${count} 项`),
          count > 0 && !showDanger && !confirmEmpty
            ? h(Btn, { onClick: () => setShowDanger(true), disabled: busy }, '高风险操作…')
            : null,
        ),
        showDanger && !confirmEmpty
          ? h('div', { style: { ...S.row, flexDirection: 'column', alignItems: 'flex-start' } },
              h('span', { style: S.note }, '清空会永久删除系统回收站的全部内容。确认请输入「清空」：'),
              h('input', {
                value: confirmText,
                placeholder: '清空',
                onChange: (e) => setConfirmText(e.target.value),
                style: { ...S.note, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, #d0d0d0)' },
              }),
              h('div', { style: S.row },
                h(Btn, {
                  danger: true,
                  disabled: busy || confirmText.trim() !== '清空',
                  onClick: () => setConfirmEmpty(true),
                }, '继续'),
                h(Btn, { onClick: () => { setShowDanger(false); setConfirmText('') }, disabled: busy }, '取消'),
              ),
            )
            : null,
        confirmEmpty
          ? h('div', { style: S.row },
              h('span', { style: S.note }, `确认清空全部 ${count ?? '?'} 项？此操作不可撤销。`),
              h(Btn, { danger: true, onClick: empty, disabled: busy }, busy ? '清空中…' : '确认清空'),
              h(Btn, { onClick: () => setConfirmEmpty(false), disabled: busy }, '取消'),
            )
          : null,
        msg ? h('div', { style: S.note }, msg) : null,
      )
    }

    // R-11：当前模式常驻可见 —— 用户必须随时知道「删除去了哪」「草稿夹会不会真删」。
    // P2-1：面板删除方式开关（方案 C，内存态，重启回落配置默认）。切换 permanent 需输入确认词。
    function ModeBanner() {
      const [meta, setMeta] = useState(null)
      const [busy, setBusy] = useState(false)
      const [confirmMode, setConfirmMode] = useState(false)
      const [confirmText, setConfirmText] = useState('')
      const refresh = useCallback(() => API.status().then(setMeta).catch(() => setMeta(null)), [])
      useEffect(() => { refresh() }, [refresh])
      async function switchMode(deletion) {
        setBusy(true)
        try {
          const payload = deletion === 'permanent' ? { deletion, confirmText } : { deletion }
          const r = await API.mode(payload)
          if (r.ok) { setConfirmMode(false); setConfirmText(''); await refresh(); setMeta((m) => ({ ...(m ?? {}), deletion: r.deletion })) }
        } catch (e) { /* ignore */ } finally { setBusy(false) }
      }
      if (!meta) return null
      const permanent = meta.deletion === 'permanent'
      const readOnly = meta.layout && meta.layout.ok === false
      const trashDown = !permanent && meta.trashCapability && meta.trashCapability.mode === 'unavailable'
      const chips = [
        permanent ? '⚠ 永久删除（不可撤销）' : '删除进系统回收站（可还原）',
        meta.hygieneMode === 'trash' ? '草稿夹：可清理' : '草稿夹：只盘点',
      ]
      if (readOnly) chips.push('只读模式（DSH 布局未验证）')
      if (trashDown) chips.push('回收站不可用，已禁止删除')
      return h('div', { style: { ...S.row, gap: 6, alignItems: 'center' } },
        chips.map((text, i) => h('span', {
          key: i,
          style: {
            fontSize: 11,
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid ' + (permanent || readOnly || trashDown
              ? 'var(--dsw-alias-border-danger, #d9534f)'
              : 'var(--dsw-alias-border-subtle, #d0d0d0)'),
            color: permanent || readOnly || trashDown
              ? 'var(--dsw-alias-text-danger, #b3261e)'
              : 'var(--dsw-alias-text-secondary, #666)',
          },
        }, text)),
        // P2-1：删除方式切换（内存态，重启回落配置默认）
        h('span', { style: { marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' } },
          h('span', { style: { ...S.note, fontSize: 11 } }, '仅本次运行生效（重启回落配置默认）'),
          permanent
            ? h(Btn, { onClick: () => switchMode('recycle'), disabled: busy }, '切回回收站')
            : h(Btn, { onClick: () => setConfirmMode(true), disabled: busy }, '切换到永久删除…'),
        ),
        confirmMode && !permanent
          ? h('div', { style: { ...S.row, width: '100%' } },
              h('span', { style: S.note }, '永久删除不可恢复。请输入「永久删除」确认：'),
              h('input', {
                value: confirmText, placeholder: '永久删除',
                onChange: (e) => setConfirmText(e.target.value),
                style: { ...S.note, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, #d0d0d0)' },
              }),
              h(Btn, { danger: true, disabled: busy || confirmText.trim() !== '永久删除', onClick: () => switchMode('permanent') }, '确认切换'),
              h(Btn, { onClick: () => { setConfirmMode(false); setConfirmText('') }, disabled: busy }, '取消'),
            )
          : null,
      )
    }

    function Panel() {
      const [ov, setOv] = useState(null)
      const [ovBusy, setOvBusy] = useState(false)
      async function refreshOverview() {
        setOvBusy(true)
        try { setOv(await API.overview()) } catch { setOv({ ok: false }) } finally { setOvBusy(false) }
      }
      const card = (label, data) => h('div', {
        key: label,
        style: {
          flex: '1 1 140px',
          border: '1px solid var(--dsw-alias-border-subtle, #e5e5e5)',
          borderRadius: 8,
          padding: '8px 10px',
        },
      },
        h('div', { style: S.note }, label),
        h('div', { style: { fontSize: 16, fontWeight: 600 } },
          !data || data.error ? '无法读取' : data.count + ' 个'),
        h('div', { style: S.note }, data?.humanBytes ?? '—'))
      return h('div', { style: S.wrap },
        h('h2', { style: S.title }, '一体化清理'),
        h('p', { style: S.desc }, '会话深度清理、磁盘缓存清理、工作区临时文件卫生。'),
        h(ModeBanner),
        h('div', { style: S.section },
          h('div', { style: S.sectionTitle }, '清理概览'),
          h('div', { style: S.row },
            h(Btn, { onClick: refreshOverview, disabled: ovBusy }, ovBusy ? '统计中…' : '刷新概览'),
            ov?.scannedAt
              ? h('span', { style: S.note }, `统计于 ${new Date(ov.scannedAt).toLocaleTimeString()}`)
              : h('span', { style: S.note }, '点一下统计各区块可清理的数据量'),
          ),
          ov
            ? h('div', { style: { ...S.row, alignItems: 'stretch' } },
                card('会话数据', ov.sessions),
                card('可清缓存', ov.cache),
                card('草稿文件', ov.drafts),
                card('系统回收站', ov.recycle),
              )
            : null,
        ),
        h(SessionSection),
        h(CacheSection),
        h(HygieneSection),
        h(HistorySection),
        h(RecycleSection),
      )
    }

    // 左侧栏面板图标：用 currentColor，跟随宿主选中/未选中着色
    function PanelIcon({ size, active }) {
      const s = typeof size === 'number' ? size : 20
      return h('svg', {
        viewBox: '0 0 64 64', width: s, height: s,
        fill: 'none', stroke: 'currentColor', strokeWidth: 4,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.85 },
      },
        // 垃圾桶主体的简化轮廓
        h('path', { d: 'M20 22h24l-2 30a5 5 0 0 1-5 4.5H27a5 5 0 0 1-5-4.5z', fill: 'currentColor', stroke: 'none', opacity: 0.9 }),
        h('rect', { x: 16, y: 14, width: 32, height: 6, rx: 3, fill: 'currentColor', stroke: 'none' }),
        h('rect', { x: 27, y: 9, width: 10, height: 5, rx: 2.5, fill: 'currentColor', stroke: 'none' }),
        h('g', { stroke: 'var(--dsw-alias-bg-elevated, #fff)', strokeWidth: 3.5 },
          h('line', { x1: 26, y1: 30, x2: 27, y2: 48 }),
          h('line', { x1: 32, y1: 30, x2: 32, y2: 48 }),
          h('line', { x1: 38, y1: 30, x2: 37, y2: 48 }),
        ),
      )
    }

    const PANEL_ID = 'unified-cleaner'

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 左侧栏入口：面板图标 + 对应主面板
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 25, label: () => '一体化清理' },
            PanelIcon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel),
        )
        // 设置页里也保留一个入口
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: PANEL_ID, order: 60, label: () => '一体化清理' },
            Panel,
          ),
        )
      },
    }
  },
})
