# 一体化清理 / Unified cleaner

在同一个入口处理 DeepSeek Harness 在本机留下的三类数据。删除默认走系统回收站。

> 当前状态：三个模块的 Host 端已实装并通过单元测试（假 DSH_HOME 夹具）；设置页「一体化清理」面板已注册。

## 两个入口

- **左侧栏「一体化清理」图标**：点开即主面板，含会话清理、缓存清理、工作区卫生、回收站四块。设置页里也保留同一个入口。
- **6 个 Host 工具**（也可让模型直接调用）：

| 工具 | 作用 | 是否破坏性 |
|---|---|---|
| `unified_cleaner_status` | 显示生效配置 | 只读 |
| `unified_cache_clean` | M2 磁盘缓存扫描/清理 | 默认 dry-run |
| `unified_session_list` | M1 会话清单（体积、归档、活跃、仅缓存） | 只读 |
| `unified_session_purge` | M1 会话深度清理（单条或批量） | 默认 dry-run，执行需 `confirm=true` |
| `unified_workspace_hygiene` | M3 工作区草稿夹卫生 | 默认只盘点 |
| `unified_empty_recycle_bin` | 一键清空回收站 | 默认只计数，需 `confirm=true` |

## M1 会话深度清理

一次清干净一个会话在本机的痕迹，不只是从侧边栏隐藏：

- 会话日志目录 `<DSH_HOME>/sessions/<projectKey>/<session-id>/`
- 投影缓存行 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`
- 工作区记账与归档/置顶集合（先走 `workspaceRegistry` 实例方法，再原子改写 `workspace.json` 兜底）
- 子代理会话级联（只纳入 `origin:'subagent'`，按 header 的 `parentSession` 关联，受 `maxCascadeDepth` 限制）
- 内容提及该会话 id 的临时输出目录

安全边界：运行中的会话整体拒绝（预检整棵级联，任何节点活跃就一个文件都不删）；会话 id 必须是 `session-<uuid>` 或裸 uuid；路径必须落在 `<DSH_HOME>/sessions` 内；符号链接拒删；目标不存在时幂等返回 `existed:false`；删除顺序为「先日志并逐一验证删净 → 再投影缓存 → 最后记账」。

枚举与级联只读 `sessionPersistence.list()` 的 header，不解压或改写 zstd 日志，唯一真源不受影响。

### 批量删除

面板支持勾选多个会话（表头可全选，默认只勾当前筛选出的可删除项），一次操作完成：

1. 点「批量删除…」先出预览，显示将删几个、跳过几个，不删任何文件；
2. 预览确认后才真正执行。

批量执行只处理本批内部形态完整的会话：**运行中/宿主仍持有 Session 的跳过**、非法 id 跳过、批内重复去重。自动级联只纳入 `origin:'subagent'` 的会话，side/rewind 不会连带删除。它**不是事务**——中途失败不回滚已删的会话，结果按「成功/失败/跳过」逐条统计返回。

工具侧同样支持：`unified_session_purge` 传 `sessionIds` 数组即为批量，传 `sessionId` 为单条。

## M2 磁盘缓存清理

带过期判断的派生数据回收：

- `cache/attachments/request-images/` 请求图片缓存：当前 DSH 按内容哈希两位分桶，插件无法可靠判定归属，只报告 `unverified`，不自动删除
- 没有对应会话日志的投影缓存行（孤儿 + 按天数）
- `%TEMP%` 下按前缀白名单的 DSH 临时目录：`dsh-subprocess-`、`dsh-workspace-changes-`、`dsh-acl-skill-`（每目录独立预算并报告截断）

`dsh-acl-locks`、`dsh-acl-recovery`、`dsh-spill-*` 永不清理；不做 `dsh-*` 通配。`dsh-spill-*` 由 DSH 自己按文件 mtime、默认 30 天清理。

## M3 工作区临时文件卫生

默认只盘点。只扫草稿夹（`draft`、`temp`、`tmp`、`.draft`），按全局规范分三类：

- 可删除：草稿夹内、文件名命中 `*.tmp` / `~$*` / `_check-*.js`；`*.bak` 默认待确认
- 待确认：草稿夹内其它文件
- 禁止删除：命中 `node_modules/**`、`.git/**` 或符号链接

成品目录不在扫描范围内。

## 删除语义

所有删除统一送入系统回收站，可从回收站还原；不再提供永久删除模式，旧配置里的 `deletion: permanent` 会被忽略。会话日志进回收站后，`DSH_HOME` 空间要等回收站清空才真正释放。

## 配置

在 profile 的 `cordis.patch.yml` 里按行覆盖，全部字段带夹取校验，超出范围会被夹到合法区间而非启动失败。

## 会话归属判定

会话列表的「工作区」列有两级判定：

1. **登记归属**（权威）：`storages/workspace.json` 的 `tables.workspaces.<id>.sessionIds` 里查得到。
2. **目录推断**（标记「推断」徽标）：查不到时，用会话日志目录名反推工作区路径——目录名形如 `--F-Desktop-django-hotel--`，正是工作区绝对路径编码后的结果。能匹配到已注册工作区就归到它名下。

仍然推断不出工作区的显示「（未登记工作区）」，其目录名（projectKey）会以等宽字体显示，便于人工判断来源。

DSH 只登记「活动时创建的会员」，历史会话、子代理会话、临时工作区创建的会话都不会被补录，因此这类未归属会话数量会很大（本机实测 500 个会话中约 179 个属于此类）。这是 DSH 的既有语义，不是数据损坏。

## 已知限制

- 会话日志与投影缓存没有公开删除 API，直接作用于磁盘布局；升级 DSH 后需重新核对目录结构。
- 设置面板未在浏览器里做点击级端到端验证（渲染与交互代码已注册且 slot 生效），实际显示效果需人工在设置页确认。
- 删除逻辑已在假 DSH_HOME 夹具与真实回收站路径上验证；真实宿主里只对「不存在的会话 ID」做过两段式调用（零删除），**未对任何真实会话执行过删除**。
- 草稿扫描与会话列表已改为异步；回收站子进程通过异步 `execFile` 调用，批量按块处理并等待结果。
- 面板已具备概览四卡、进度条、停止后续处理、清理记录区块；这些只做过静态断言与路由级验证，未做浏览器点击级验证。

## 确认策略（`session.requireExplicitConfirm` 已弃用、恒不生效）

`session.requireExplicitConfirm` 自 0.10.0 起是一枚**已弃用的兼容字段**：无论配置为
`true` 还是 `false`，三个破坏性入口（会话清理、缓存清理、工作区卫生）执行时都必须
**三件齐备**：

```text
dryRun: false  +  confirm: true  +  有效 planId（预演签发、一次性、默认 10 分钟）
```

原因：

1. 清理不可逆，三件齐备比两件更安全；
2. 面板与 AI 工具共用 `lib/safety.js` 的 `decideExecution`，允许 `false` 生效等于在配置里留一个「一句话关掉确认」的口子；
3. 字段保留是为了不让既有配置文件报错；不要把它当成可关闭确认的开关。

实现细节：`decideExecution` 调用时未传 `requireConfirm`，恒取默认 `true`；`lib/actions.js` 导出的 `wantsExecute` 已标注 `@deprecated`，仅测试引用，主路径不再调用。

**不要恢复该字段的 false 语义**（方案 A 已否决）。若确需变更确认策略，应整体评审安全设计，而不是单点放开配置。锁定测试：`test/confirm-policy.test.mjs`（4 条，一行不改）。

## 执行流程（0.10.0 起）

```text
预演（dryRun:false 或省略）
  ├─ 校验：模块开关 → 布局 → 回收站能力 → 模式
  ├─ 扫描并签发一次性 planId（默认 10 分钟）
  └─ 返回 candidates / blockers / plannedBytes

执行（dryRun:false + confirm:true + planId）
  ├─ 计划校验：缺失→plan-required；伪造→plan-mismatch；过期→plan-expired
  ├─ 逐项复核：仍在计划内、仍在允许根内、不是符号链接、命中保护规则
  ├─ 删除经 trash.js（回收站 / 永久）
  └─ 只对「删除成功 ∪ 确认仅缓存」的会话做缓存/记账/清扫/通知/墓碑
```

## 错误码

| 码 | 含义 |
|---|---|
| `module-disabled` | 模块被禁用 |
| `confirm-required` | 缺 `confirm:true` |
| `plan-required` / `plan-mismatch` / `plan-expired` | 计划缺失 / 伪造 / 过期 |
| `mode-report-only` | 工作区处于只盘点模式 |
| `layout-unverified` | DSH 布局未验证，已降级只读 |
| `trash-unavailable` | 回收站不可用，拒绝执行 |
| `unknown-existence` | 会话存在性或运行状态无法确认 |
| `session-loaded` | 会话仍被宿主加载且尚未归档（归档后即可删除） |
| `invalid-config` | 草稿目录或保护规则非法 |
| `session-active` | 会话仍在运行 |
| `path-outside-sessions` / `symlink-refused` | 越界 / 符号链接 |
| `unknown-workspace` | 未注册工作区 |
| `invalid-json` | 请求体不是合法 JSON |
| `nothing-to-do` | 计划内已无可处理项 |
