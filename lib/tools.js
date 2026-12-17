import {humanBytes,dshHome} from './paths.js'
import {classifyPurgeResult} from './m1-session.js'
import {emptyRecycleBin, emptyRecycleBinCount} from './trash.js'
import {describeLayout, probeLayout} from './compat.js'
export function registerTools(ctx,resolved,actions,routeState,context={}){
  const layout = context.layout ?? { ok: true, readOnly: false, checks: [] }
  const registerTool = (name, label, def) =>
    ctx.effect(() => ctx.tools.register({ name, ...def }), label)

  // 自检
  registerTool('unified_cleaner_status', 'unified-cleaner.status-tool', {
    description:
      'Show the effective configuration of the unified cleaner plugin. Read-only; performs no scan and deletes nothing.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          stage: { type: 'string' },
          deletion: { type: 'string' },
          dryRunByDefault: { type: 'boolean' },
          dshHome: { type: 'string' },
          modules: { type: 'object' },
          config: { type: 'object' },
        },
        additionalProperties: true,
      },
      render(_a, v) {
        return [{ type: 'text', text: JSON.stringify(v, null, 2) }]
      },
    },
    async execute() {
      let current = layout
      try { current = probeLayout() } catch { current = { ok: false, readOnly: true, checks: [] } }
      return {
        stage: 'p6',
        version:context.version,
        deletion: resolved.deletion,
        dryRunByDefault: resolved.dryRunByDefault,
        dshHome: dshHome(),
        layout: {
          ok: current.ok,
          readOnly: current.readOnly,
          detail: describeLayout(current),
          checks: current.checks ?? [],
        },
        // 路由注册真实状态：面板能否取数完全取决于它
        routes: {
          registered: routeState.registered,
          count: routeState.count ?? 0,
          reason: routeState.reason ?? null,
        },
        modules: {
          session: resolved.session.enabled,
          cache: resolved.cache.enabled,
          hygiene: resolved.hygiene.enabled,
        },
        config: resolved,
      }
    },
  })

  // M2 缓存清理
  registerTool('unified_cache_clean', 'unified-cleaner.cache-tool', {
    description:
      'Scan or clean rebuildable disk caches: request image cache, orphan projection-cache rows, and expired DSH temp directories. Two-step: preview returns a planId, then call again with dryRun=false + confirm=true + planId to delete (Recycle Bin by default).',
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Preview by default.' },
        confirm: { type:'boolean' },
        // 参数表必须声明 planId：additionalProperties 为 false，描述里要求的 planId
        // 不在参数表里时，宿主的参数校验会直接拒绝执行调用
        planId: { type: 'string', description: 'Returned by the preview call; required together with confirm to delete.' },
        include: {
          type: 'array',
          items: { type: 'string', enum: ['requestImages', 'projCache', 'tempDirs'] },
          description: 'Restrict to these groups; omit for all.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        if (v.ok === false) {
          return [{ type: 'text', text: `REFUSED ${v.error ?? 'error'}\n${v.hint ?? ''}`.trim() }]
        }
        const lines = [
          `mode=${v.mode ?? '-'} dryRun=${v.dryRun} items=${v.summary?.items ?? 0} size=${v.summary?.humanBytes ?? '0 B'}`,
        ]
        for (const g of v.groups ?? []) {
          if (g.missing) { lines.push(`- ${g.label}: (not found)`); continue }
          if (g.unverified) {
            lines.push(`- ${g.label}: (unverified: ${g.detail ?? 'ownership unavailable'})`)
            continue
          }
          const bytes = g.items.reduce((s, i) => s + i.bytes, 0)
          lines.push(`- ${g.label}: ${g.items.length} items, ${humanBytes(bytes)} @ ${g.root}`)
          for (const item of g.items.slice(0, 10)) lines.push(`    ${item.reason} | ${item.path}`)
          if (g.items.length > 10) lines.push(`    … +${g.items.length - 10} more`)
        }
        if (v.dryRun === false) {
          lines.push(`deleted=${v.deleted?.length ?? 0} failed=${v.failed?.length ?? 0}`)
          for (const f of (v.failed ?? []).slice(0, 10)) lines.push(`    FAILED ${f.path}: ${f.error}`)
        } else if (v.planId) {
          // 预演必须交出执行凭据，否则模型无法完成两段式
          lines.push(`planId=${v.planId} (expires ${v.planExpiresAt ?? '-'})`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.cache(args ?? {}),
  })

  // M1 会话列表
  registerTool('unified_session_list', 'unified-cleaner.session-list-tool', {
    description:
      'List stored sessions with size, workspace and active/archived flags, to choose what to purge. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        onlyArchived: { type: 'boolean', description: 'Only archived sessions.' },
        limit: { type: 'number', description: 'Max rows (default 50).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        if (v.ok === false) {
          return [{ type: 'text', text: `REFUSED ${v.error ?? 'error'}\n${v.hint ?? ''}`.trim() }]
        }
        if (v.summary?.snapshotsUnavailable) {
          return [{ type: 'text', text: 'UNAVAILABLE session service unavailable; no session was listed.' }]
        }
        const lines = [`sessions=${v.summary?.count ?? 0} total=${v.summary?.humanBytes ?? '0 B'}`]
        for (const r of v.rows ?? []) {
          const flags = [r.active ? 'ACTIVE' : '', r.archived ? 'archived' : '', r.onDisk ? '' : 'cache-only']
            .filter(Boolean)
            .join(',')
          const ws = r.workspaceTitle || r.workspacePath || '未分组'
          // 有标题就显示标题（用户一眼能认出是哪个会话），没有才退回 session id
          const label = r.title || r.sessionId
          lines.push(`  ${label}  [${ws}]  ${humanBytes(r.bytes)}  ${flags}`.trimEnd())
          if (r.title) lines.push(`    ${r.sessionId}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.listSessions(args ?? {}),
  })

  // M1 会话清理
  registerTool('unified_session_purge', 'unified-cleaner.session-purge-tool', {
    description:
      'Purge one session or a batch and (optionally) their subagent cascade: disk logs, projection-cache rows, workspace accounting, and name-attributed temp outputs. Two-step: preview returns a planId, then call again with dryRun=false + confirm=true + planId. Deletions go to the Recycle Bin by default; running or unverifiable sessions are refused.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'session-<uuid> or bare uuid (single).' },
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Batch of session ids; omit sessionId to use this.',
        },
        dryRun: { type: 'boolean', description: 'true (default) plan only; false requires confirm.' },
        confirm: { type: 'boolean', description: 'Must be true together with dryRun=false to delete.' },
        planId: { type: 'string', description: 'Returned by the preview call; required together with confirm to delete.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        const lines = []
        if (v.ok === false) {
          if (v.error === 'module-disabled') {
            return [{ type: 'text', text: `DISABLED module=${v.module}\n${v.hint ?? ''}` }]
          }
          return [{ type: 'text', text: `REFUSED ${v.error ?? ''}\n${JSON.stringify(v, null, 2)}` }]
        }
        // 后台任务：结果不在本次返回里，提前返回，别落到下面按「没有可删除目录」渲染
        if (v.jobId) {
          return [{
            type: 'text',
            text: `BACKGROUND jobId=${v.jobId} — 已转入后台执行，轮询 /api/unified-cleaner/status?jobId=${v.jobId} 取结果`,
          }]
        }
        // 批量结果
        if (Array.isArray(v.results) || Array.isArray(v.skipped)) {
          lines.push(
            `BATCH dryRun=${v.dryRun} requested=${v.requested ?? 0} deleted=${v.deletedSessions ?? 0} failed=${v.failedSessions ?? 0} skipped=${v.skipped?.length ?? 0} freed=${v.humanBytes ?? '0 B'}`,
          )
          if (v.dryRun) {
            for (const r of v.results ?? []) {
              lines.push(`  PLAN ${r.sessionId} cascade=${r.cascade?.length ?? 0} size=${r.humanBytes ?? '0 B'}`)
            }
          } else {
            for (const r of v.results ?? []) {
              // D2：批量里每条也要区分成功/部分/失败，不能一律 DONE
              const kind = classifyPurgeResult(r)
              if (kind === 'success') {
                lines.push(
                  `  DONE ${r.sessionId} files=${r.deleted?.length ?? 0} freed=${r.humanBytes ?? '0 B'} projRows=${r.projRows ?? 0} wsRefs=${r.wsRefs ?? 0}`,
                )
              } else if (kind === 'partial') {
                lines.push(
                  `  PARTIAL ${r.sessionId} files=${r.deleted?.length ?? 0} failed=${r.failed?.length ?? 0} — 部分目录未能删除`,
                )
              } else if (kind === 'failed') {
                lines.push(`  FAILED ${r.sessionId} deleted=0 failed=${r.failed?.length ?? 0} — 文件仍在磁盘上`)
                for (const f of r.failed ?? []) lines.push(`    FAILED ${f.path}: ${f.error}`)
              } else {
                lines.push(`  NOTHING ${r.sessionId} — 没有可删除的目录`)
              }
            }
          }
          for (const s of v.skipped ?? []) lines.push(`  SKIP ${s.sessionId}: ${s.reason}`)
          if (v.dryRun) {
            // 模型靠这一行拿到执行凭据；不打印等于两段式走不通
            if (v.planId) lines.push(`planId=${v.planId} (expires ${v.planExpiresAt ?? '-'})`)
            lines.push('dry run — set confirm=true, dryRun=false and this planId to delete')
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }
        // 单条结果
        if (v.dryRun) {
          lines.push(`PLAN session=${v.sessionId} cascade=${v.cascade?.length ?? 0} size=${v.humanBytes ?? '0 B'}`)
          for (const p of v.plan ?? []) lines.push(`  ${humanBytes(p.bytes)} ${p.dir}`)
          if (v.cascadeTruncated) lines.push('  (cascade truncated at max depth)')
          if (v.planId) lines.push(`planId=${v.planId} (expires ${v.planExpiresAt ?? '-'})`)
          lines.push('dry run — set confirm=true, dryRun=false and this planId to delete')
        } else {
          // P0-b：noop 必须按三类拆分：目标不存在(abscent) / 仅缓存但本次清理了关联数据(CLEANED) / 真无事可做(NOTHING)
          if (v.absent || v.existed === false) {
            if ((v.projRows ?? 0) > 0 || (v.wsRefs ?? 0) > 0) {
              lines.push(`CLEANED session=${v.sessionId} 磁盘本无目录，已清理关联缓存 projRows=${v.projRows ?? 0} wsRefs=${v.wsRefs ?? 0}`)
            } else if (v.absent) {
              lines.push(`NOTHING session=${v.sessionId} — 目标不存在，没有可删除的目录`)
            } else {
              lines.push(`NOTHING session=${v.sessionId} — 没有可删除的目录（目标不存在或仅剩缓存）`)
            }
            return [{ type: 'text', text: lines.join('\n') }]
          }
          const kind = classifyPurgeResult(v)
          if (kind === 'success') {
            lines.push(
              `DONE session=${v.sessionId} deleted=${v.deleted?.length ?? 0} freed=${v.humanBytes ?? '0 B'} projRows=${v.projRows ?? 0} wsRefs=${v.wsRefs ?? 0} failed=0`,
            )
          } else if (kind === 'partial') {
            lines.push(
              `PARTIAL session=${v.sessionId} deleted=${v.deleted?.length ?? 0} freed=${v.humanBytes ?? '0 B'} failed=${v.failed?.length ?? 0} — 部分目录未能删除，磁盘上仍有残留`,
            )
            for (const f of v.failed ?? []) lines.push(`  FAILED ${f.path}: ${f.error}`)
          } else if (kind === 'failed') {
            lines.push(
              `FAILED session=${v.sessionId} deleted=0 failed=${v.failed?.length ?? 0} — 删除失败，文件仍在磁盘上`,
            )
            for (const f of v.failed ?? []) lines.push(`  FAILED ${f.path}: ${f.error}`)
          } else {
            lines.push(`NOTHING session=${v.sessionId} — 没有可删除的目录（目标不存在或仅剩缓存）`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => {
      const input = args ?? {}
      if (input.dryRun === false && input.confirm === true && input.planId
        && resolved.session.allowModelPurge !== true) {
        return Promise.resolve({
          ok: false,
          error: 'model-confirm-required',
          dryRun: true,
          hint: '模型工具默认只允许预演会话清理；请由用户在面板确认，或在插件配置中显式设置 session.allowModelPurge: true。',
        })
      }
      return actions.purgeSession(input)
    },
  })

  // M3 工作区卫生
  registerTool('unified_workspace_hygiene', 'unified-cleaner.hygiene-tool', {
    description:
      'Report or clean temp files inside workspace draft folders (draft/temp/tmp/.draft). Preview classifies candidates as deletable/review/protected and returns a planId; to delete, call again with dryRun=false + confirm=true + planId, and only when hygiene.mode is trash.',
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Preview by default.' },
        confirm: { type:'boolean' },
        planId: { type: 'string', description: 'Returned by the preview call; required together with confirm to delete.' },
        workspacePath: { type: 'string', description: 'Limit to one workspace path.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        if (v.ok === false) {
          return [{ type: 'text', text: `REFUSED ${v.error ?? 'error'}\n${v.hint ?? ''}`.trim() }]
        }
        const lines = [`mode=${v.mode} dryRun=${v.dryRun} deletable=${v.summary?.deletable?.count ?? 0} (${v.summary?.humanBytes ?? '0 B'})`]
        for (const w of v.workspaces ?? []) {
          lines.push(`- ${w.path}: deletable=${w.summary.deletable.count} review=${w.summary.review.count} protected=${w.summary.protected}`)
          for (const f of w.deletable.slice(0, 10)) lines.push(`    [del] ${f.rel} (${humanBytes(f.bytes)})`)
          for (const f of w.review.slice(0, 5)) lines.push(`    [review] ${f.rel}`)
        }
        if (v.dryRun === false) lines.push(`deleted=${v.deleted?.length ?? 0} failed=${v.failed?.length ?? 0}`)
        else if (v.planId) lines.push(`planId=${v.planId} (expires ${v.planExpiresAt ?? '-'})`)
        if ((v.blockers ?? []).length > 0) {
          for (const b of v.blockers) lines.push(`BLOCKED ${b.code}: ${b.message ?? ''}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: (args) => actions.hygiene(args ?? {}),
  })

  // 回收站：一键清空（破坏性，需 confirm）
  // S3：模型默认不能自行清空整个系统回收站（配置 recycleBin.allowModelEmpty，
  // 默认 false）。该操作会删掉用户手动删除的、与本插件无关的文件，不可逆，
  // 必须由用户在面板上亲手触发；模型侧只回报条目数并提示去面板操作。
  registerTool('unified_empty_recycle_bin', 'unified-cleaner.empty-bin-tool', {
    description:
      'Count items in the Windows Recycle Bin. IMPORTANT: emptying is disabled for the model by default (config recycleBin.allowModelEmpty=false), because it clears the ENTIRE system Recycle Bin — including files you deleted manually and files unrelated to this plugin — and is irreversible. Empty it from the plugin panel instead. When the config is enabled, set confirm=true to empty.',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true to actually empty the Recycle Bin.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_a, v) {
        if (v.ok === false) return [{ type: 'text', text: `REFUSED ${v.error}\n${v.hint ?? ''}` }]
        if (v.blocked) {
          return [{
            type: 'text',
            text: `Recycle Bin holds ${v.items ?? '?'} items. Emptying is disabled for the model `
              + '(recycleBin.allowModelEmpty=false). Use the plugin panel to empty it — it clears '
              + 'the entire system Recycle Bin, including files unrelated to this plugin.',
          }]
        }
        if (v.dryRun) return [{ type: 'text', text: `Recycle Bin holds ${v.items ?? '?'} items. Set confirm=true to empty it (irreversible).` }]
        return [{ type: 'text', text: `Recycle Bin emptied (${v.items ?? '?'} items removed).` }]
      },
    },
    async execute(args) {
      const probe = await emptyRecycleBinCount()
      if (probe.ok === false) {
        return { ok: false, error: 'recycle-bin-unavailable', hint: probe.error ?? '无法读取系统回收站。' }
      }
      // 未获授权：只回报数量，绝不调用清空
      if (!resolved.recycleBin.allowModelEmpty) {
        return { ok: true, blocked: true, dryRun: true, items: probe.items }
      }
      if (args?.confirm !== true) {
        return { ok: true, dryRun: true, items: probe.items }
      }
      return { ...await emptyRecycleBin(), dryRun: false }
    },
  })

}
