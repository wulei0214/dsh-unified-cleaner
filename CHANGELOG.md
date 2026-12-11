# 变更记录


## 0.8.3

修复 0.8.2 引入的一个 P0 回归，并清掉一处残留死代码。

- **P0 中文/非 ASCII 路径无法移入回收站**（0.8.2 由「环境变量改 stdin」引入）：Windows PowerShell 5.1 的 `[Console]::InputEncoding` 默认是系统 ANSI 代码页（简体中文为 gb2312/CP936），而 Node 以 UTF-8 字节写入 stdin。于是 UTF-8 中文路径被按 GB2312 解码成乱码，`Test-Path` 全部返回 false，脚本既不删也不报错，JS 侧存在性校验报 `path still exists after recycle`。实测码点：期望「测」=27979，子进程实际收到 23092；`[Console]::InputEncoding` 报告 `gb2312`。现在在 `ReadToEnd()` 之前显式声明 UTF-8，实测码点与文件删除均正确。纯 ASCII 路径不受影响，这也是原测试全绿的原因。
- 新增走**真实回收站**（`permanent: false`）的中文路径回归用例：中文文件名、中文+日文混合名、中文目录名三种；专测 PowerShell stdin 编码，不可改为 `permanent: true`（那样会绕开 PowerShell，测不到该缺陷）。已实测：移除 UTF-8 声明后该用例 6 项失败、exit 1。
- 删除 `workspace-index.js` 里仍残留的 `projectKeyOfSession` 函数体（0.8.2 只移除了调用与注入，函数本身还在，与 CHANGELOG 描述不符）。

## 0.8.2

以第三方代码审查工单（13 项）为依据的整轮修复。按「先让测试可信，再修功能」的顺序进行。

### 必修

- **M3 卫生清理只删前 40 项**（实测复现）：0.8.0 为压缩响应体积把明细截断到 40 条，却把**截断后的列表**用于计数与删除，导致超过 40 个可删除文件时第 41 个起永远删不掉。现在完整列表只用于计数/字节/删除，截断列表仅用于回传展示；`review` 桶计数同样改为按完整列表统计。新增 60 文件回归测试。
- **测试不可移植，`npm test` 会崩**：6 个测试脚本硬编码 `file:///F:/DSH/plugins/...`（测的是本机已安装副本而非仓库源码），`projectkey.test.mjs` 缺 `DSH_HOME` 时直接 ENOENT 崩溃。现在全部改相对导入；projectkey 拆成「固定用例 + 仓库内 fixture」与「真实环境可选段（未设置时 SKIP）」；`npm test` 在干净 clone、无 `DSH_HOME` 环境下全绿；新增两张测试。

### 高优先级

- **三个 `enabled` 开关形同虚设**：`session/cache/hygiene.enabled` 只被解析和展示，执行入口从不检查。现在 8 个执行入口（6 个工具 + 面板路由）统一走 `assertEnabled`，禁用时返回 `module-disabled` 且不做任何删除。
- **`requireExplicitConfirm` 是死配置**：此前执行判断写死为 `dryRun===false && confirm===true`。现在该配置为 `false` 时 `dryRun:false` 即可执行；`dryRunByDefault` 的默认保护保持不变（不传 `dryRun` 永不删除）。
- **tombstone 只写不读**：`tombstoneRetentionDays` 从未生效、文件只增不减。现在墓碑带删除时间戳，读取时按保留期过滤并回写；`scanSessions` 用未过期墓碑过滤「磁盘已删但宿主仍报告」的幽灵会话（磁盘上仍有目录的不隐藏），面板新增「已隐藏 N 个残留条目」提示。
- **部分失败时误通知前端**：`notifyRemoved` 原先用全局 `deleted/failed` 判断，级联中部分成功就会把**删除失败**的会话也通知出去，前端据此移除展示、但磁盘文件还在，用户再也无法从面板清理。现在按 id 记录结果，只通知确实删掉的；失败者的投影缓存与记账也不再被动。
- **临时输出清扫前缀硬编码**：硬编码 3 个前缀、忽略配置，还漏了白名单里的 `dsh-acl-skill-`。现在白名单与保护前缀全部由 `cache.tempDirPrefixes` / `protectedTempPrefixes` 驱动，保护前缀显式跳过。
- **删除路径经环境变量传递**：Windows 环境变量上限约 32767 字符，批量删除几千项时会被截断导致失败。改为经子进程 **stdin** 传 JSON，并每 1000 条分批。新增 400 条长路径（84001 字符）回归测试。

### 完善

- 删除死代码 `projectKeyOfSession` 及其注入（`scanSessions` 用的是自己的索引）。
- 级联深度语义统一并锁定：`maxDepth` 含 root 计层（1=仅 root，2=root+子代理），补 4 条边界测试。
- 回收站清空：工具描述与面板文案明确「清空的是整个系统回收站，含非本插件删除的文件」，面板改为**二次确认**（原先点一次即执行）。
- 缓存清理的「释放空间」改用后端按实际删除项累加的 `freedBytes`，不再用清理前的扫描总量（失败项会虚高）。
- 新增 GitHub Actions CI（windows-latest × Node 20/22），不设 `DSH_HOME` 以验证干净环境全绿。

## 0.8.1

- 0.8.0 版本号在本地修复推送 GitHub（tag v0.8.0）时已被占用，但 npm 上的 0.8.0 是 2026-12-07 发布的旧包（不含本次修复）。以 0.8.1 重新发布完整修复内容，代码与 GitHub v0.8.0 tag 一致。

## 0.8.0

面板「扫描」卡死与回收站清空体验修复（真机实测定位）：

- **会话扫描 O(N²) 同步阻塞宿主**：每个会话都重新遍历整个 sessions 根目录定位日志目录，625 会话 × 106 项目 = 13 万次同步 lstat，实测 5.8s 全部阻塞宿主事件循环，GUI 整页冻结。新增 `buildSessionDirIndex()` 单遍索引（含目录联接，保住 symlink 拒绝预检），实测降至 174ms。
- **卫生扫描响应体积失控**：草稿夹有数万文件时把全部明细塞进 JSON（数 MB），客户端解析冻结。现在每桶只回传前 40 条明细，完整数量仍在 `summary.count` 中如实统计，新增 `truncated` 字段。
- **清空回收站逐项弹确认框**：旧实现 `Shell.Application InvokeVerb("delete")` 对每一项弹系统确认对话框，两千项要逐个点。改用 `Clear-RecycleBin -Force` 一次清空零弹窗；空回收站上报 "cannot find the file" 是 Windows 已知误报，改为以清后实际计数 = 0 作为成功判据，清后仍有残留则如实报错。
- **客户端请求缺错误处理**：缓存扫描、卫生扫描、删除预览、回收站查询/清空全部补上 catch，失败显示提示、不再卡在「扫描中…」；回收站清空失败不再错误归零计数。
- **长表格与布局撑爆**：628 行会话表格折叠为先渲染前 80 行 +「显示全部」按钮；面板根容器 `height:100%/overflowY:auto/overscroll-behavior:contain`，内容再高也只在面板内滚动，不会撑破宿主页面布局导致整页无法滚动。

## 0.7.0

真机自测（重启 DSH 后）发现并修复的问题：

- **状态工具显示过期信息**：`unified_cleaner_status` 的 `stage` 停留在 `p2`，且不报告路由注册状态。现在报告 `p6` 并附带 `routes.registered/count/reason`——这是判断「面板能否取数」的唯一可靠信号。
- **临时输出清扫的字节预算失效**：原实现用「目录计数」与 `maxBytes + maxFiles` 比较，`maxBytes` 完全没起作用。现在按真实字节与目录数分别判定，任一超限即停止且不删当前项。
- **工作区记账摘除存在竞态**：`workspaceRegistry.detachSession/unpin/unarchive` 原为 fire-and-forget，注册表的异步回写可能与落盘兜底竞争，把刚摘掉的 id 写回来。现在逐个 `await`，注册表异常记入 `registryErrors` 并继续走文件兜底。
- **批量删除有 O(N²) 开销**：每个会话都重新列举一次全部 header。现在整批只列举一次并复用快照。

## 0.6.0

- 会话清理支持批量删除：面板勾选/全选 + 两段式确认，工具接受 `sessionIds` 数组。
- 批内去重、运行中跳过、非法 id 跳过；非事务，逐条汇报。
- 修正批量层把「目标本就不存在」计入"已删除"的问题（幂等场景应报 0）。

## 0.5.0

- 未登记归属的会话按日志目录 `projectKey` 反推工作区，带「推断」徽标。
- 编码规则经真实数据反推并验证（`projectkey.test.mjs`）。

## 0.4.0

- 会话列表增加工作区列（标题 + 路径）。

## 0.3.0

- 新增左侧栏入口（`sidebar.panellist` + `main`），设置页保留同一面板。
- 新增 6 条 `/api/unified-cleaner/*` 路由。

## 0.2.0

- M1/M2/M3 三个模块实装。

## 0.1.0

- 骨架：配置归一化、状态工具。
