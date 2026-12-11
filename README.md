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
| 状态 | 正常 / 已归档 / 运行中 / 仅缓存 |

勾选若干行（表头可全选）→ 点「批量删除…」→ **先出预览**（将删几个、跳过几个）→ 确认后才执行。

删除会同时清掉：会话日志目录、投影缓存行、工作区记账与归档/置顶引用、子代理会话（受 `maxCascadeDepth` 限制）、以及内容提及该会话 ID 的临时输出目录。

### 磁盘缓存清理

- 请求图片缓存（`cache/attachments/request-images`）
- 孤儿投影缓存行（对应会话已不存在）
- 过期的 DSH 临时目录（按前缀白名单）

`dsh-acl-locks`、`dsh-acl-recovery` 永不清理；不做 `dsh-*` 通配。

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
| `unified_session_list` | 会话清单 |
| `unified_session_purge` | 会话清理（单条 `sessionId` 或批量 `sessionIds`） |
| `unified_workspace_hygiene` | 工作区卫生 |
| `unified_empty_recycle_bin` | 清空回收站 |

破坏性工具默认都是 dry-run，必须显式 `confirm: true` 才执行。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖任何字段，全部带夹取校验（超范围会被夹到合法区间，不会启动失败）：

```yaml
- id: unified-cleaner
  name: 'dsh-unified-cleaner'
  config:
    deletion: recycle              # recycle（回收站）| permanent
    dryRunByDefault: true
    session:
      cascadeSubagents: true
      maxCascadeDepth: 8
      sweepTempOutputs: true
    cache:
      requestImagesExpireDays: 7
      orphanProjCacheExpireDays: 7
      tempDirsExpireDays: 3
```

完整字段见 [cordis.patch.yml](./cordis.patch.yml)。

## 安全边界

- 运行中的会话一律拒绝（预检整棵级联，任一节点活跃就一个文件都不删）
- 会话 ID 必须匹配 `session-<uuid>` / 裸 uuid，路径穿越直接拒绝
- 删除路径必须落在 `<DSH_HOME>/sessions` 内，符号链接拒删
- 删除顺序：先日志并逐一验证删净 → 再投影缓存 → 最后记账
- 目标不存在时幂等返回，不虚报成功
- 批量删除**不是事务**：中途失败不回滚已删的，逐条如实汇报

## 兼容性

- DSH `>=0.2.2-rc.5 <0.3.0`
- Windows（回收站依赖 `Microsoft.VisualBasic.FileIO`；`permanent` 模式下可跨平台）
- 会话/缓存清理直接作用于 DSH 的磁盘布局，升级 DSH 后建议重新核对目录结构

## 开发

```bash
npm test        # 8 套测试，全部在临时目录上跑，不碰真实数据
```

测试可在任意环境运行：**不需要** `DSH_HOME`、不需要本机装过插件。每个测试自建临时
`DSH_HOME` 夹具；`projectkey.test.mjs` 的真实工作区覆盖段在未设置 `DSH_HOME` 时输出
`SKIP` 而不中断。CI 见 `.github/workflows/ci.yml`（windows-latest × Node 20/22）。

测试清单：

| 文件 | 覆盖 |
|---|---|
| `m1.test.mjs` | 级联计算、dry-run、运行中拒绝、符号链接拒绝、幂等、通知语义 |
| `m2.test.mjs` | 缓存三类目标的过期判定、dry-run 不删、protected 前缀 |
| `m3.test.mjs` | 草稿夹分类、保护 glob、**超 40 项仍全删**（D 类回归） |
| `routes.test.mjs` | 6 条 fetch 路由注册与 dispose |
| `projectkey.test.mjs` | projectKey 编码规则 + 仓库内 fixture + 真实环境可选段 |
| `batch.test.mjs` | 批内去重、运行中/非法 id 跳过、非事务逐条结果 |
| `trash.test.mjs` | 小批量删除 + **84001 字符长路径批量**（stdin 传递回归） |
| `config.test.mjs` | enabled/confirm 门禁、墓碑过滤、前缀透传、freedBytes |

目录：

```
lib/index.js             入口：工具注册 + fetch 路由装配 + 配置门禁
lib/m1-session.js        会话深度清理管线
lib/m2-cache.js          磁盘缓存扫描/清理
lib/m3-hygiene.js        工作区草稿夹盘点
lib/workspace-index.js   工作区记账与 projectKey 推断
lib/paths.js             DSH_HOME 解析、ID 校验、体积统计
lib/trash.js             删除唯一出口（回收站 / 永久）
lib/routes.js            面板调用的 6 条 fetch 路由
client.js                左侧栏面板
test/fixtures/           测试夹具（不依赖真实环境）
```

## 配置语义补充

### `requireExplicitConfirm` 与 `dryRunByDefault`

两者共同决定「什么情况下真的删」：

| `dryRunByDefault` | `requireExplicitConfirm` | 调用方传 `dryRun:false` | 调用方再传 `confirm:true` |
|---|---|---|---|
| `true`（默认） | `true`（默认） | 仍只扫描 | **执行删除** |
| `true` | `false` | **执行删除** | 执行删除 |
| `true`/`false` | 任意 | 不传 `dryRun` → 永不删除 | — |

`dryRunByDefault` 是「默认只扫描」的兜底保护，任何配置下**不传 `dryRun:false` 都不会删除**。
`requireExplicitConfirm` 只决定「显式传了 `dryRun:false` 之后，是否还要再传一次 `confirm:true`」。

### `maxCascadeDepth` 的层数口径

含 root 计层：`1` = 只删 root（不级联子代理）、`2` = root + 直接子代理、`3` = 再含孙代理…

### `tombstoneRetentionDays`

会话删除后在本插件自己的 `storages/dsh-unified-cleaner/tombstones.json` 里留一条墓碑，
保留期内 `scanSessions` 会用它过滤掉「磁盘已删但宿主仍报告」的幽灵会话；过期条目在下次
读取时自动清除。磁盘上仍存在目录的会话**不会**被墓碑隐藏。

## 已知限制

- 投影缓存与日志没有公开删除 API，直接操作磁盘布局
- 「推断」归属只影响本插件展示，不改 `workspace.json`
- Windows 之外没有回收站实现，需要用 `deletion: permanent`

## License

MIT
