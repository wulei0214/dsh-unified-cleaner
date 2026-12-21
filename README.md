# dsh-unified-cleaner

DeepSeek Harness 的一体化清理插件：把会话、缓存、临时文件三类本机数据收进一个入口。**删除默认进系统回收站，可还原。**

English | 简体中文

---

## 为什么需要它

DSH 自带「归档」只把会话从侧边栏隐藏，日志、投影缓存、工作区记账都还留在磁盘上，而且没有批量删除入口。这个插件补上三件事：

1. **会话深度清理**：一次清干净一个会话的全部本机痕迹，支持批量；
2. **磁盘缓存清理**：带过期判断地回收可重建的派生数据；
3. **工作区临时文件卫生**：只盘点草稿夹，默认不动手。

## 安装

```bash
dsh plugin --profile desktop add github:wulei0214/dsh-unified-cleaner
```

桌面版也可在 **插件市场 / Plugins → Add plugin** 里粘贴上面的 GitHub 地址。

装完**刷新页面**才能加载面板。

## 用法

左侧栏会出现「一体化清理」图标，点开是一个面板，分四块：

### 会话清理

| 列 | 含义 |
|---|---|
| 工作区 | 会话归属。`登记`= workspace.json 里登记过；带「推断」徽标=按日志目录反推；`（未登记工作区）`=两者都推不出 |
| 会话 | 会话 ID |
| 大小 | 该会话日志目录占用 |
| 状态 | 正常 / 已归档 / 运行中 / 已加载 / 状态未知 / 仅缓存 |

勾选若干行（表头可全选）→ 点「批量删除…」→ **先出预览**（将删几个、跳过几个）→ 确认后才执行。

删除会同时清掉：会话日志目录、投影缓存行、工作区记账与归档/置顶引用、子代理会话（受 `maxCascadeDepth` 限制）、以及内容提及该会话 ID 的临时输出目录。

### 磁盘缓存清理

- 请求图片缓存（`cache/attachments/request-images`）：当前 DSH 使用内容哈希前两位分桶，
  插件拿不到可靠的会话归属，因此扫描只标记 `unverified`、**不自动删除**（由宿主维护）。
  持久附件在 `~/.dsh/attachments/v1/<sha256>`，不在清理范围内
- 孤儿投影缓存行（对应会话已不存在）
- 过期的 DSH 临时目录（按前缀白名单，每目录独立预算并报告截断）

`dsh-acl-locks`、`dsh-acl-recovery`、`dsh-spill-*` 永不清理；不做 `dsh-*` 通配。
`dsh-spill-*` 由 DSH 自己按**文件 mtime、默认 30 天**清理，插件不接管。

### 工作区临时文件卫生

默认**只盘点不删除**，把草稿夹（`draft`/`temp`/`tmp`/`.draft`）内的文件分成「可删除 / 待确认 / 禁止删除」三类。成品目录不在扫描范围内。

### 回收站

查看当前回收站条目数；可一键清空（不可撤销，需二次确认）。因为删除先进回收站，**磁盘空间要等清空回收站才真正释放**。

## 模型工具

除面板外还注册 6 个工具，可以直接让 agent 操作：

| 工具 | 作用 |
|---|---|
| `unified_cleaner_status` | 显示生效配置与路由注册状态 |
| `unified_cache_clean` | M2 缓存扫描/清理 |
| `unified_session_list` | 会话清单（含会话标题，来自投影缓存） |
| `unified_session_purge` | 会话清理（单条 `sessionId` 或批量 `sessionIds`；模型默认只能预演） |
| `unified_workspace_hygiene` | 工作区卫生 |
| `unified_empty_recycle_bin` | 清空回收站 |

破坏性工具统一为**两段式**：先预演拿 `planId`，再带 `planId` + `dryRun: false` + `confirm: true` 执行
（会话清理、缓存清理、工作区卫生一致）。

```text
1) { dryRun: false }                          → 预演，返回 planId / candidates / blockers
2) { dryRun: false, confirm: true, planId }   → 执行，只处理预演时那份清单
```

缺 `planId` 返回 `plan-required`；计划过期返回 `plan-expired`；同一 `planId` 用一次即作废
（默认 10 分钟有效，`plan.ttlMinutes` 可调）。执行期间新增的文件不纳入本次清理。

例外与补充：
- `unified_empty_recycle_bin` 只认 `confirm: true`，且**默认禁止模型调用**（见下）。
- **模型会话删除默认只允许预演**：`session.allowModelPurge` 默认 `false`；未显式开启时，
  模型带 `dryRun:false + confirm:true + planId` 也会得到 `model-confirm-required`，需在面板确认或改配置。
- **`session.requireExplicitConfirm` 目前不生效**：无论它设成什么，主路径都要求 `dryRun:false` + `confirm:true` + `planId` 三件齐备。字段保留是为了将来可恢复语义，详见文末「`requireExplicitConfirm` 为何不生效」。
- `dryRunByDefault` 依然独立生效：不传 `dryRun` 时任何工具都不会删除。
- 预演后目标或关联缓存变化返回 `plan-changed`，需重新预演，不会烧掉未执行成功的计划。
- **删除固定进系统回收站**：面板不再提供永久删除切换，旧配置里的 `deletion: permanent` 也会被忽略。回收站不可用时拒绝执行。

### 清空回收站需要用户在场

`recycleBin.allowModelEmpty`（默认 `false`）为 `false` 时，模型工具只会回报回收站的
条目数并提示去面板操作，**不会**清空。原因是该操作会删掉整个系统回收站的内容——
包括用户手动删除的、与本插件完全无关的文件，且不可撤销。面板上的「清空回收站」
入口不受此限制（由用户亲手触发，并带二次确认）。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖任何字段，全部带夹取校验（超范围会被夹到合法区间，不会启动失败）：

```yaml
- id: unified-cleaner
  name: 'dsh-unified-cleaner'
  config:
    dryRunByDefault: true
    session:
      allowModelPurge: false         # 模型默认只能预演会话清理
      cascadeSubagents: true
      maxCascadeDepth: 8
      sweepTempOutputs: true
    cache:
      requestImagesExpireDays: 7     # 仍保留配置兼容；请求图片分组当前仅报告 unverified
      orphanProjCacheExpireDays: 7
      tempDirsExpireDays: 3
      tempDirsMaxFiles: 2000
      tempDirsMaxBytes: 268435456
    recycleBin:
      allowModelEmpty: false         # 模型能否自行清空整个系统回收站（默认否）
```

完整字段见 [cordis.patch.yml](./cordis.patch.yml)。

## 安全边界

- 运行中的会话一律拒绝；活跃判定读取宿主 `workspace/session-activity`（turn/job/subagent/schedule）。宿主仍加载但没在运行的会话单列「已加载」：已归档的可直接删除，未归档的（通常就是当前正开着的）保持禁用；只有真正读不到宿主状态才算「状态未知」并拒绝
- 活跃状态**无法确认**同样拒绝（`agents.get` 抛错 → `unknown`），不当作不活跃
- 会话 ID 必须匹配 `session-<uuid>` / 裸 uuid，路径穿越直接拒绝；两者目录、投影缓存、工作区登记和 Agent 查询均按宿主真实 ID 处理
- 自动级联只纳入明确 `origin:'subagent'` 的会话；side、rewind、普通 fork 绝不连带删除
- 删除路径必须落在 `<DSH_HOME>/sessions` 内，符号链接拒删
- 删除顺序：先日志并逐一验证删净 → 再投影缓存 → 最后记账
- 目录删除失败的会话**不碰**它的缓存/记账/临时目录/通知/墓碑（失败隔离）
- 目标不存在时幂等返回（计入 `skipped`，不虚报成功）
- 批量删除**不是事务**：中途失败不回滚已删的，逐条如实汇报
- 工作区卫生只接受**已注册工作区**的路径，其他路径返回 `unknown-workspace` 且不动任何文件
- 草稿目录只接受单段目录名；越界、盘符、符号链接/目录联接一律拒绝
- 草稿夹内的 `node_modules` / `.git` 在任意层级都受保护（不参与盘点，更不会被删）
- 清空回收站默认不允许模型触发，须用户从面板操作
- 所有删除统一进系统回收站；回收站不可用时**拒绝执行**
- DSH 布局探测不通过时全局只读（`layout-unverified`）

## 兼容性

- DSH `>=0.2.2-rc.5 <0.3.1`（本轮针对 0.3.0-rc.2 的真实磁盘布局做了只读核验与离线契约测试）
- Windows（回收站依赖 `Microsoft.VisualBasic.FileIO`；其它平台暂不支持删除）
- 会话/缓存清理直接作用于 DSH 的磁盘布局，升级 DSH 后建议重新核对目录结构

## 开发

```bash
npm test        # 48 个测试文件；使用独立临时目录并在结束后清理
```

测试可在任意环境运行：**不需要** `DSH_HOME`、不需要本机装过插件。每个测试自建临时
`DSH_HOME` 夹具；`projectkey.test.mjs` 的真实工作区覆盖段在未设置 `DSH_HOME` 时输出
`SKIP` 而不中断。CI 见 `.github/workflows/ci.yml`（windows-latest × Node 20/22）。

> 真实回收站用例：`trash.test.mjs` 的中文路径用例默认 **SKIP**，不会让日常 `npm test`
> 往系统回收站放文件；需要真机验证时显式设置 `DSH_CLEANER_REAL_TRASH_TEST=1` 再运行。
> 测试**不会**调用插件的 `emptyRecycleBin()`（那会清空用户整个回收站）。

测试清单：

| 文件 | 覆盖 |
|---|---|
| `m1.test.mjs` | 级联计算、dry-run、运行中拒绝、符号链接拒绝、幂等、通知语义（P1-4） |
| `m2.test.mjs` | 缓存三类目标的过期判定、dry-run 不删、protected 前缀、freedBytes |
| `m3.test.mjs` | 草稿夹分类、**保护 glob 任意层级**（D1）、超 40 项仍全删、深度跳过计数 |
| `routes.test.mjs` | 7 条 fetch 路由注册与 dispose |
| `projectkey.test.mjs` | projectKey 编码规则 + 仓库内 fixture + 真实环境可选段 |
| `batch.test.mjs` | 批内去重、运行中/非法 id 跳过、**批量只调用一次删除**（P-1） |
| `trash.test.mjs` | 异步/同步永久删除、缺失路径 skipped；中文路径真实回收站用例默认门控 |
| `config.test.mjs` | enabled/confirm 门禁、墓碑过滤、前缀透传、freedBytes |
| `wiring.test.mjs` | 入口装配：6 工具 + 6 路由 + 工具/路由一致性 + 禁用 + 工作区解析（T1） |
| `d2-report.test.mjs` | 删除失败不显示「已删除」：分类契约 + render 文本（D2） |
| `d34-tombstone.test.mjs` | 仅缓存会话清理后消失（D3）、旧删除记录补时间戳（D4） |
| `s123-safety.test.mjs` | 工作区路径校验（S1）、缓存清理需确认（S2）、模型禁止清空回收站（S3） |
| `d5d6p3.test.mjs` | 不存在路径进 skipped（D5）、列表截断与加载全部（D6）、清扫只读文件头+递归（P-3） |
| `dsh-0.3-contract.test.mjs` | 裸 UUID 子代理、side/rewind 隔离、spill 保护、宿主 waterfall 活跃判定 |
| `review-hardening.test.mjs` | 计划删除方式绑定、删除前指纹、级联跳过、历史重试路径、模型闸门、工具 render |

目录：

```
lib/index.js             入口：工具注册 + fetch 路由装配 + 配置门禁
lib/m1-session.js        会话深度清理管线（规划/执行分离，批量一次删除）
lib/m2-cache.js          磁盘缓存扫描/清理
lib/m3-hygiene.js        工作区草稿夹盘点
lib/workspace-index.js   工作区记账与 projectKey 推断
lib/paths.js             DSH_HOME 解析、ID 校验、体积统计
lib/trash.js             删除唯一出口（回收站 / 永久）
lib/routes.js            面板调用的 7 条 fetch 路由
client.js                左侧栏面板
test/fixtures/           测试夹具（不依赖真实环境）
```

`unified_session_list` 与面板列表在名义上是只读的，但扫描时会**按保留期回写删除记录
文件**（`storages/dsh-unified-cleaner/tombstones.json`，清理过期条目并给旧格式条目补
时间戳）。只影响这个插件自己的小文件，不触碰会话或缓存数据。

## 配置语义补充

### `dryRunByDefault`：唯一的「默认不删」开关

`dryRunByDefault` 仍然有效，语义是「调用方没明确要求执行时，一律只扫描」：

| 调用方传了什么 | 结果 |
|---|---|
| 什么都不传 | 预演 |
| 只传 `confirm:true` | 预演（缺 `dryRun:false`） |
| `dryRun:false` | 预演（缺 `confirm:true` 与 `planId`） |
| `dryRun:false` + `confirm:true` | 预演（缺 `planId`）→ 返回 `plan-required` |
| `dryRun:false` + `confirm:true` + 有效 `planId` | **执行** |

### `requireExplicitConfirm` 已弃用、为何不生效（0.10.0 起）

**结论：这个字段只是被解析和回显，不改变任何行为；已弃用，请勿使用。主路径恒要求「三件齐备」。**

| 你把它设成 | 实际行为 |
|---|---|
| `true`（默认） | 需要 `dryRun:false` + `confirm:true` + `planId` |
| `false` | **完全一样**，仍然需要三件齐备 |

为什么保留这个字段却不实现它：

1. **三件齐备比「两件」更安全**，而清理是破坏性操作，误删不可逆；
2. 面板与 AI 工具走的都是同一条 `decideExecution` 路径，一旦允许 `false` 生效，就等于在配置里留一个「一句话就能关掉确认」的口子；
3. 字段保留是为了兼容既有配置文件，不至于因为删字段而让老配置报错。

对照实现：`lib/safety.js` 的 `decideExecution` 在调用时没有传 `requireConfirm`，因此恒为默认的 `true`。`lib/actions.js` 里导出的 `wantsExecute` 保留了旧语义，但**主路径已不再调用它**，只有测试引用。

如果将来要让它重新生效，需要改的只有一处：在 `lib/actions.js` 的三个动作里把
`decideExecution({ args })` 改成
`decideExecution({ args, requireConfirm: resolved.session.requireExplicitConfirm })`。

**注意（0.10.0 起方案 B 已定）：`requireExplicitConfirm:false` 不再放开确认，字段已弃用、恒不生效。** 不要再恢复 false 语义；`wantsExecute` 已标 `@deprecated` 且主路径不再调用。调用方一律按「恒要求三件」编写。

锁定这一行为的测试：`test/confirm-policy.test.mjs`（4 条，含「设为 false 仍要求 confirm」）。

### `maxCascadeDepth` 的层数口径

含 root 计层：`1` = 只删 root（不级联子代理）、`2` = root + 直接子代理、`3` = 再含孙代理…

### `tombstoneRetentionDays`

会话删除后在本插件自己的 `storages/dsh-unified-cleaner/tombstones.json` 里留一条墓碑，
保留期内 `scanSessions` 会用它过滤掉「磁盘已删但宿主仍报告」的幽灵会话；过期条目在下次
读取时自动清除。磁盘上仍存在目录的会话**不会**被墓碑隐藏。

### `plan` / `history`

```yaml
plan:
  ttlMinutes: 10        # 预演签发的计划有效期，过期需重新扫描
history:
  maxBytes: 5242880     # history.jsonl 超过即滚动归档（不删除，保留最近 keepFiles 份）
  keepFiles: 20
```

清理记录写在 `storages/dsh-unified-cleaner/history.jsonl`：只追加、按 DSH_HOME 相对化路径、
不写文件内容。面板经 `GET /api/unified-cleaner/status?history=1` 读取，
`?restore=<opId>` 做恢复检查（文件是否回到原位、关联信息是否需人工核对）。

## 已知限制

- 投影缓存与日志没有公开删除 API，直接操作磁盘布局
- `request-images` 归属信息不足时只报告不删除；`dsh-spill-*` 由 DSH 自己按 30 天策略清理
- 当前 DSH 会话头没有 `updatedAt`/`archivedAt`：最近使用时间以最新日志文件 mtime 补齐，归档时间暂不可用
- 旧版无 `origin` 的父子会话不会自动级联；只按显式 `origin:'subagent'` 级联
- 「推断」归属只影响本插件展示，不改 `workspace.json`
- Windows 之外没有回收站实现，插件拒绝执行删除

## License

MIT
