# DSH 一体化清理插件 · 方案 B 实施文档

> **历史文档说明**：本文记录当时的设计过程。自 0.12.2 起，用户已明确要求所有删除统一进系统回收站，永久删除模式（含 P2-1 面板切换）已从产品移除；文中与 `permanent` 相关的设计仅留作历史背景。

> 文档版本：v1.0（评审稿）
> 编写日期：2026-12-14
> 适用插件：`dsh-unified-cleaner`（当前 0.9.1）
> 对应分支：`feature/unified-cleaner-phase-b`
> 文档状态：**待评审。本文只定义需求与实施计划，不含代码改动。**
> 读者：项目评审人、后续实现者、验收人

---

## 0. 阅读指引

| 你是 | 先读 | 再读 |
|---|---|---|
| 评审人（判断方案对不对） | 第 1、2、3、4 章 + 第 13 章 | 第 5 章需求逐条、第 8 章阶段划分 |
| 实现者（接手写代码） | 第 4、5、6、7 章 | 第 8 章对应阶段任务、第 9 章测试 |
| 验收人（判断做完没有） | 第 5 章验收标准、第 8 章出口条件 | 第 10、11 章 |

全文约定：

- **必须（MUST）/ 应当（SHOULD）/ 可以（MAY）** 按 RFC 2119 语义使用。
- 所有路径写成 `<DSH_HOME>/...`，本机实际值在 `~/.dsh`（Windows：`C:\Users\<user>\.dsh`）。
- 「本机实测」= 2026-12-14 在 DSH 0.3.0-rc.1 + Node 24.14.0 上复核过的结果；其余为推导，标注「待验证」。
- 需求编号 `R-xx`，安全不变量 `S-xx`，任务编号 `T-阶段.序号`，测试编号 `TC-xx`。

---

## 1. 背景与问题来源

### 1.1 插件是做什么的

DeepSeek Harness（DSH）自带的「归档」只把会话从侧边栏隐藏，日志目录、投影缓存、工作区记账都仍留在磁盘上，也没有批量删除入口。本插件补三件事：

1. **M1 会话深度清理**：一次清掉一个会话的全部本机痕迹，支持批量与子代理级联；
2. **M2 磁盘缓存清理**：带过期判断地回收可重建的派生数据；
3. **M3 工作区临时文件卫生**：只盘点草稿夹并分类，默认不动手。

删除默认进 Windows 回收站，AI 侧默认禁止清空回收站。

### 1.2 为什么要做方案 B

2026-12-14 做了一轮整体审查，结论是：**功能骨架是好的，但「安全边界」和「结果可信度」还达不到可以长期放心使用的程度。** 清理类工具的第一职责不是「删得多」，而是「不误删、可追溯、不阻塞宿主」。

审查共提出 20 条问题，其中 7 条为 P0（误删/越界/一致性），部分已在隔离环境复现，不是推测。

### 1.3 三个候选方案与选择

| 方案 | 内容 | 结论 |
|---|---|---|
| A 安全修复版 | 只修 7 条 P0 + 回归测试 | 隐患消除，但可靠性、性能、界面问题仍在 |
| **B 综合完善版（已选）** | P0 → 可靠性 → 性能 → 界面 → 恢复 → 兼容性，分 6 个阶段 | **保留现有架构与习惯，风险可控，收益完整** |
| C 全面重构版 | 重写清理引擎/任务系统/恢复系统/界面 | 改动过大，回归风险与维护成本高，不选 |

方案 B 的边界（**评审人请重点确认这条**）：不推翻现有模块划分，不引入运行时第三方依赖，不改变用户既有操作习惯，不修改 DSH 宿主源码，所有删除默认仍进回收站。

---

## 2. 现状快照（已核实事实）

### 2.1 工程事实

| 项目 | 值 | 核实方式 |
|---|---|---|
| 插件版本 | 0.9.1 | `package.json` |
| Git 分支 | `main`（工作区干净），最近提交 `5cf6b2b` | `git status` / `git log` |
| DSH 宿主 | 0.3.0-rc.1 | `cordis_inspect` → `Runtime.getVersion` |
| Node | 24.14.0 | `node -v` |
| 安装方式 | profile 下符号链接指向源码目录 | `Get-Item` LinkType=SymbolicLink |
| 源码/安装一致性 | 8 个关键文件哈希一致 | `Get-FileHash` 比对 |
| Host 路由 | 6 条，已注册 | `unified_cleaner_status` |
| AI 工具 | 6 个 | 同上 |
| 测试脚本 | 14 个 `.test.mjs`，`npm test` 全部登记 | 目录计数 + `package.json` |
| 运行时依赖 | 无（仅 Node 内置模块） | `package.json` 无 `dependencies` |
| 代码规模 | `lib/index.js` 949 行；`client.js` 约 660 行；`lib/m1-session.js` 602 行 | 行数统计 |
| 当前生效配置 | `deletion=recycle`、`dryRunByDefault=true`、`hygiene.mode=report`、`recycleBin.allowModelEmpty=false` | `unified_cleaner_status` |
| 磁盘空间 | F: 剩 547 GB，C: 充足 | `Get-PSDrive` |

### 2.2 已复现的缺陷（不是推测）

以下均在隔离环境（假 `DSH_HOME` + 内存替身 + 不触碰真实文件）复现：

| 编号 | 现象 | 复现条件 |
|---|---|---|
| R-01 | 工作区清理在 `hygiene.mode=trash` 下，**不传参数 / GET 请求 / 非法 JSON** 都会进入执行模式 | 空注册表即可复现 |
| R-02 | `unified_cache_clean` 与 `unified_workspace_hygiene` 的 `parameters` 里**没有 `confirm` 字段**，无法通过正式参数执行 | 读 schema 即确认 |
| R-03 | `draftDirs: ['../other']` 会扫到工作区外的文件 | 模拟 `lstat`/`readdir` |
| R-04 | `protectedGlobs: ['*.bak']` 对 `a.bak` **不生效**（被当作路径段比较） | 模拟扫描 |
| R-05 | 会话目录删除失败后，临时输出清扫仍用完整会话集合 | 读 `m1-session.js:291-323` |
| R-06 | 临时目录归属靠「文件内容提及会话 ID」，误伤风险不可控 | 读 `index.js:289-362` |
| R-07 | 格式合法但不存在的会话 ID 仍会触发投影缓存/记账/清扫/写墓碑 | 内存替身复现 |

### 2.3 未验证项（评审时不要当成已知结论）

- 整套 `npm test` 本轮**未执行**（其中含真实回收站操作与永久删除夹具）；
- 未对真实会话执行删除；
- 面板未做浏览器点击级端到端验证（仅确认 slot 注册与路由可用）；
- 大规模性能未压测（历史实测：641 会话扫描 467 ms；50 个会话逐条删除约 21 s，是旧实现数据）。

---

## 3. 目标、非目标、约束

### 3.1 目标（本方案要达成的）

| 编号 | 目标 |
|---|---|
| G-1 | 任何删除动作都必须是「显式、可解释、可拒绝」的；缺参数、异常请求、只读方法**永不删除** |
| G-2 | 所有删除路径都有可证明的边界：只在允许的根目录内，符号链接/联接/越界一律拒绝 |
| G-3 | 「看到什么就删什么」：预览与执行是同一份清单，执行期只做复核，不偷偷扩大范围 |
| G-4 | 失败可隔离：一个会话失败不影响其它会话，且失败项不产生任何连带副作用 |
| G-5 | 数字可信：计划量、实际移入量、实际释放量分开统计，不重复计、不虚报 |
| G-6 | 不阻塞宿主：扫描/删除改为异步，长任务可反馈进度、可停止后续项 |
| G-7 | 可追溯：每次清理留下记录，能回答「删了什么、什么时候、能不能恢复」 |
| G-8 | 兼容可判：DSH 布局变化时降级为只读，而不是猜测着删 |

### 3.2 非目标（明确不做，防止评审时范围膨胀）

- 不做跨平台回收站抽象（macOS/Linux 在 1.0 前仍只支持 `permanent`，且默认只读）。
- 不做「自动/定时清理」（不引入无人值守的删除路径）。
- 不做「一键全部清理」红色大按钮（高风险操作不聚合）。
- 不接管 DSH 自带归档/删除逻辑，不改宿主源码或宿主数据格式。
- 不引入运行时第三方依赖（保持零依赖，优先用 Node 内置能力）。
- 不做日志内容的解压/改写（会话日志仍是唯一真源，只整目录处理）。
- 不实现「把会话完整还原到删除前状态」的承诺：只做恢复检查 + 关联信息尽力恢复，并在 UI 上如实说明。

### 3.3 约束

| 编号 | 约束 |
|---|---|
| C-1 | 删除唯一出口仍是 `lib/trash.js`；不允许任何模块直接 `fs.rm`/`fs.unlink` 业务数据 |
| C-2 | 默认 `deletion=recycle`；`permanent` 只能由配置显式开启，且 UI 要持续显示当前模式 |
| C-3 | 回收站能力不可用时**拒绝执行**，绝不静默降级为永久删除 |
| C-4 | 所有配置项保持「夹取校验、坏值不致命」的现有风格，但**安全类取值坏掉时按最严格处理** |
| C-5 | 测试不得依赖真实 `DSH_HOME`；除已知的 `trash.test.mjs` 中文路径用例外，不得触碰用户真实文件 |
| C-6 | Node ≥ 20（CI 覆盖 20/22，新增 24）；Windows 为主要目标平台 |
| C-7 | 兼容性声明只写**验证过**的版本区间；未验证版本一律只读 |
| C-8 | 每个阶段可独立发布、可独立回滚；阶段间不共享未完成代码 |

---

## 4. 安全不变量（实现与评审的硬底线）

这些是「无论怎么改代码都不能破」的规则。每条都有对应测试（见第 9 章）。

| 编号 | 不变量 | 违反后果 |
|---|---|---|
| S-1 | 执行删除必须同时满足：`dryRun===false` **且** `confirm===true`（默认配置下）**且** 模块未禁用 **且** 模式允许 | 静默误删 |
| S-2 | `GET` 请求永远只读；参数缺失/非法 JSON/类型错误一律按预演处理 | 网页刷新即删除 |
| S-3 | `hygiene.mode='report'` 时任何参数都不能触发删除 | 配置语义失效 |
| S-4 | 删除目标必须在白名单根目录内（会话：`<DSH_HOME>/sessions`；草稿：已注册工作区下的草稿夹；临时：`os.tmpdir()` + 前缀白名单） | 越界删除 |
| S-5 | 任何层级出现符号链接/目录联接/重解析点 → 该项拒绝删除（不是跳过，是拒绝并报告） | 穿透到任意位置 |
| S-6 | 保护规则（`protectedGlobs`）**优先于**可删除规则；规则无法解析 → 拒绝执行 | 保护形同虚设 |
| S-7 | 「无法确认」不等于「不存在」：仅 `absent` 可作孤儿判定依据；`unknown` 禁止连带清理 | 清理仍在用的数据 |
| S-8 | 失败项不产生任何连带副作用（缓存、记账、临时目录、通知、墓碑全部跳过） | 半删状态无法恢复 |
| S-9 | 回收站不可用 → 拒绝执行，不降级为永久删除 | 不可逆数据丢失 |
| S-10 | 执行只处理「确认时那份清单」；执行期新增文件不纳入，消失/变化的项跳过并报告 | 删了用户没看到的东西 |
| S-11 | 宿主布局未通过校验 → 只读模式，删除入口返回 `layout-unverified` | 版本升级后误删 |
| S-12 | 清理记录只追加不改写；记录中不得写入文件内容、不得写入密钥 | 隐私泄露 |

---

## 5. 需求规格（逐条，含验收标准）

> 编号沿用审查报告 01–20，便于和评审意见对照。优先级：P0 必须本方案首个版本完成；P1 本方案内完成；P2 视情况。
> 「阶段」列指向第 8 章的实施批次。

### 5.1 P0：安全与正确性

#### R-01 统一执行判定（对应审查 01）

- **问题**：工作区清理用 `typeof args.dryRun === 'boolean' ? args.dryRun : resolved.hygiene.mode !== 'trash'` 判定，`trash` 模式下缺参数即执行。
- **要求（MUST）**：
  1. 新增唯一判定函数 `decideExecution({ args, method, mode, requireConfirm })`，返回 `{ execute, reason }`；
  2. 三个模块（会话/缓存/工作区）全部改用它，不允许各自实现；
  3. 判定顺序固定为：只读方法 → 模式门 → `dryRun` 门 → `confirm` 门 → 模块开关；
  4. `reason` 必须是可枚举字符串（`get-request`、`dry-run-default`、`confirm-required`、`mode-report-only`、`module-disabled`），前端与工具共用同一套文案。
- **验收标准**：
  - `method='GET'` → `execute=false`，任意参数组合都成立；
  - `args={}` / `args.dryRun` 非布尔 / JSON 解析失败 → `execute=false`；
  - `mode='report'` → `execute=false`，即使 `dryRun:false, confirm:true`；
  - `requireConfirm=true` 且缺 `confirm:true` → `execute=false`；
  - 只有四项全部满足才 `execute=true`；
  - 上述 5 组各写一条单测，且**在旧实现上必须失败**（回归有效性）。

#### R-02 工具与后端确认参数一致（对应审查 02）

- **要求（MUST）**：
  1. `unified_cache_clean`、`unified_workspace_hygiene` 的 `parameters.properties` 增加 `confirm: boolean`，描述与 `unified_session_purge` 保持一致；
  2. 三个破坏性工具的参数结构完全同构：`{ dryRun?, confirm?, ...业务参数 }`；
  3. **模型自填 `confirm:true` 不等于用户确认**：高风险动作（会话批量清理、清空回收站）保留「模型默认禁止」策略；缓存与草稿清理允许模型在显式 `confirm` 下执行，但产出必须回显「已执行/已预演 + 判定原因」。
- **验收标准**：
  - `wiring.test.mjs` 增加结构校验：三个工具的 `confirm` 字段存在且为 boolean；
  - 工具调用 `{dryRun:false}`（无 confirm）返回预演，且 `reason='confirm-required'`；
  - README/`docs/DETAIL.md` 的说明与实际一致（由 T-1.4 统一改写）。

#### R-03 草稿目录边界校验（对应审查 03）

- **要求（MUST）**：
  1. `draftDirs` 每项必须是**单段相对目录名**：不含 `/`、`\`、`..`、盘符、UNC、`~`、控制字符；不合法项在配置归一化阶段被**丢弃并记录警告**；
  2. 扫描前对每个草稿夹做 `realpath`，必须落在 `realpath(workspacePath)` 之内；
  3. 草稿夹本身是符号链接/联接 → 整个工作区该项跳过并在结果中标记 `protected`；
  4. 执行删除前对每个候选文件**再校验一次**真实路径在允许根内（防止扫描后被替换）。
- **验收标准**：
  - 配置 `['draft','../other']` 时，`../other` 不参与扫描，`warnings` 含 `invalid-draft-dir`；
  - 构造「草稿夹指向外部目录」的联接 → 结果为 `protected` 且零删除；
  - 扫描与执行之间的路径复核有单测（把候选路径替换为外部路径，执行被拒）。

#### R-04 保护规则语义修正（对应审查 04）

- **要求（MUST）**：
  1. 保护匹配器支持三类写法：纯文件名模式（`*.bak`，匹配 basename）、目录段序列（`node_modules/**`，任意层级命中）、完整相对路径模式（`a/b/*.log`）；
  2. Windows 下匹配**大小写不敏感**；POSIX 下大小写敏感；
  3. 保护优先于可删除：同一文件既命中 `patterns` 又命中 `protectedGlobs` → 归入 `protected`；
  4. 规则无法解析（如空的 `**`、非法字符）→ **整体拒绝执行**并返回 `invalid-config`，列出问题规则；
  5. 默认配置中 `*.bak` 从「可删除」下调为「待确认」（备份可能是唯一恢复手段）。
- **验收标准**：
  - `protectedGlobs:['*.bak']` 时 `a.bak` 归入 `protected`；
  - `A.BAK` 在 Windows 下同样被保护；
  - `temp/node_modules/x/y.tmp` 被保护（任意层级）；
  - 非法规则触发 `invalid-config` 且零删除；
  - 默认配置快照测试：`*.bak` 出现在 `review` 而非 `deletable`。

#### R-05 失败隔离（对应审查 05）

- **要求（MUST）**：
  1. 定义本次「可继续处理集合」`eligible = 目录删除成功的 id ∪ 确认仅缓存的 id`；
  2. 投影缓存、工作区记账、临时清扫、前端通知、墓碑写入**全部只遍历 `eligible`**；
  3. 失败项返回 `retryable: true` 与失败原因，前端提供「重试失败项」入口（P4 实现 UI，P0 先提供数据）。
- **验收标准**：
  - 构造「一个成功 + 一个删除失败」的批量，断言失败项：`projRows` 未减、`wsRefs` 未减、`tempSweep` 未含其 id、无通知、无墓碑；
  - 成功项上述五项均正常发生。

#### R-06 临时目录归属分级（对应审查 06）

- **要求（MUST）**：
  1. 引入归属证据等级：`metadata`（宿主元数据明确标记）> `name`（目录名可证明归属）> `content-only`（仅内容提及）> `conflict`（同时被活跃会话引用）> `unknown`；
  2. 只有 `metadata` 与 `name` 允许自动删除；
  3. `content-only` 只进入「待确认」桶，不自动删除；
  4. 目录内出现**其它活跃会话 ID** → `conflict`，禁止删除；
  5. 无法读取内容（权限/编码/超限）→ `unknown`，禁止删除。
- **验收标准**：
  - 目录内容同时含目标 ID 与活跃 ID → `conflict`，零删除；
  - 仅内容命中 → 出现在 `review` 桶；
  - 目录名命中（现有 `dsh-spill-<id>` 形式）→ 可自动删除；
  - 5 种等级各一条用例。

#### R-07 存在性三态（对应审查 07）

- **要求（MUST）**：
  1. 新增 `probeSessionIndex()` 返回 `{ state: 'exists'|'absent'|'unknown', index: Map, errors: [] }`；
  2. 读取根目录失败、某 project 目录 `EACCES`/`EPERM`、快照列表抛错 → 整体（或对应条目）判 `unknown`；
  3. 未知会话 ID：先查 `index`；`absent` 才进入「仅缓存/孤儿」路径；`unknown` 直接拒绝；
  4. 孤儿投影缓存判定：只有 `state==='exists'` 时才允许认定「该行无主」，否则一律保留。
- **验收标准**：
  - 模拟 `readdirSync` 抛 `EACCES` → 返回 `unknown`，缓存清理零删除；
  - 合法但不存在的 ID → 返回 `absent`，但**不写墓碑、不通知、不清临时目录**；
  - 存在 ID → `exists`，行为与现在一致。

### 5.2 P1：可靠性与性能

#### R-08 清理记录与恢复辅助（对应审查 08）

- **要求（MUST）**：
  1. 每次执行清理写一条记录到 `<DSH_HOME>/storages/dsh-unified-cleaner/history.jsonl`（追加、不覆盖）；
  2. 记录字段：`opId`、`at`、`kind`（session/cache/hygiene/recycle）、`ids[]`、`paths[]`（相对 `DSH_HOME` 或绝对，敏感路径脱敏为相对）、`bytes`、`mode`（recycle/permanent）、`result`（ok/partial/failed）、`skipped[]`、`workspaceSnapshot`（仅会话清理：归属工作区 id、归档、置顶）；
  3. 记录文件按大小滚动（默认 5 MB），保留最近 20 个文件；
  4. 提供 `restoreCheck(opId)`：检查记录中的路径是否已回到原位、关联工作区是否仍存在，返回可恢复项/需手工项；
  5. 不使用宿主未公开接口时，只报告「需手工恢复」，不假装能自动恢复；
  6. UI 文案必须写「回收站可还原文件；关联信息需按记录核对」，不得承诺完整还原。
- **验收标准**：
  - 执行一次批量清理后 `history.jsonl` 追加 1 行且字段齐全；
  - 手工把目录放回原位后 `restoreCheck` 报告 `restored:true`；
  - 记录超 5 MB 触发滚动，旧文件保留；
  - 断言记录中不含任何文件内容字符串。

#### R-09 清理计划（Preview → Execute 一致性）（对应审查 09）

- **要求（MUST）**：
  1. 预演返回 `planId`（随机、服务端内存保存，TTL 默认 10 分钟）；
  2. 执行必须带 `planId` + `confirm:true`；缺失或过期 → `plan-expired`；
  3. 执行只处理计划中的候选：逐项复核存在性/类型/边界/保护规则；
  4. 新增项不纳入；消失项计入 `skipped` 并报告；变化的项（如体积变化）按当前值统计并标记 `changed:true`；
  5. 计划内条目全部失效 → 返回 `nothing-to-do`，不报错。
- **验收标准**：
  - 预演后新增 3 个临时文件，执行只删原 N 个，`skipped` 含新增项说明（或明确不计入）；
  - 预演后删除 1 个候选文件，执行返回该路径 `skipped`；
  - 过期 `planId` 被拒且零删除；
  - 伪造 `planId` 被拒。

#### R-10 统计口径（对应审查 10）

- **要求（MUST）**：
  1. 批量结果按**唯一路径**汇总：`uniqueDirs`、`plannedBytes`、`movedBytes`（实际移入回收站的字节）；
  2. 顶层统计在预演分支也要正确累计（当前预演返回 `freedBytes=0`）；
  3. 报告字段固定：`requested`、`plannedSessions`、`cascadedSessions`、`uniqueDirs`、`plannedBytes`、`movedBytes`、`deletedSessions`、`failedSessions`、`skippedSessions`；
  4. 「释放空间」在 `recycle` 模式下统一表述为「移入回收站（仍占用磁盘）」。
- **验收标准**：
  - 父子会话同时勾选（父 100 MB 含子 50 MB）→ `uniqueDirs=2`、`plannedBytes=150 MB` 而非 200 MB；
  - 预演 `plannedBytes` 与执行 `movedBytes` 在该场景下相等（无失败时）。

#### R-11 面板文案与状态准确性（对应审查 11）

- **要求（MUST）**：
  1. `recycle` 模式禁止出现「释放 X GB」；改为「已移入回收站：N 项 / X MB（仍占用磁盘，可从回收站还原）」；
  2. `hygiene.mode='report'` 时不渲染可执行清理按钮，改为提示「当前为只盘点模式」；
  3. 清理结果必须同时显示成功/失败/跳过三项计数，失败展开原因；
  4. 顶部常驻当前模式横幅：删除方式（回收站/永久）+ 是否为只盘点。
- **验收标准**：
  - 快照测试：`recycle` 模式下渲染文本不含「释放」二字（除「释放磁盘」需明确的说明句）；
  - `report` 模式下按钮不存在；
  - 失败结果渲染包含至少一条失败原因。

#### R-12 回收站入口降权（对应审查 12）

- **要求（MUST）**：
  1. 面板「回收站」区块改名「回收站与清理记录」，顺序移到页面最后一个区块；
  2. 默认只提供：查看条目数、打开系统回收站（`shell` 打开，只读）、查看本插件清理记录；
  3. 「清空整个系统回收站」降级为折叠的「高风险操作」，需输入确认文本（如输入「清空」）才可点击，且提示会删除与本插件无关的文件；
  4. 模型工具保持不变（`allowModelEmpty` 默认 false 继续有效）。
- **验收标准**：
  - 默认展开视图包含清空按钮 → 测试失败（按钮必须折叠隐藏）；
  - 输入文本不匹配时点击无效；
  - 模型工具仍返回 `blocked:true`。

#### R-13 异步化与性能（对应审查 13）

- **要求（MUST）**：
  1. 扫描类主流程改用 `fs.promises`（`readdir`/`stat`/`lstat`/`realpath`），限制并发（默认 8）；
  2. 回收站调用改 `spawn`（异步），保留 `spawnSync` 仅用于测试注入；单次调用批量提交（不逐项起进程）；
  3. 工作区归属、projectKey 映射、projection 行在**每轮扫描内只算一次**，通过参数传递；
  4. 正则/通配符匹配器**每轮编译一次**；
  5. 删除结果用 `Set`/`Map` 归因，不使用 `Array.includes`；
  6. 大目录统计走一次遍历，不重复 `stat`。
- **验收标准**：
  - 1000 会话 / 5000 草稿文件的合成夹具：扫描主线程阻塞 < 200 ms（用 `process.hrtime` 断言总耗时与同步段）；
  - 批量 50 会话删除只启动 1 次回收站进程（沿用现有 `trashCalls` 断言）；
  - 基准脚本 `test/bench/` 记录前后数据（不纳入 CI 门槛，只做记录）。

#### R-14 入口拆分（对应审查 14）

- **要求（MUST）**：
  1. 拆为：`index.js`（生命周期与装配，≤ 200 行）、`config.js`（归一化+校验+警告）、`safety.js`（执行判定+边界校验+保护匹配）、`actions.js`（面板与工具共享动作）、`tools.js`（6 个工具定义与渲染）、`temp-sweep.js`（临时目录归属分级与清扫）、`tombstone.js`、`history.js`；`routes.js` 保持；
  2. 拆分**不改变**任何对外行为（路由路径、工具名、返回字段保持兼容，新增字段只加不改）；
  3. 现有测试必须全部继续通过（作为行为不变的证据）。
- **验收标准**：
  - `npm test` 全绿，且 6 工具 6 路由名称不变；
  - 导出表对比测试：拆分前后 `apply` 产出的工具名/路由路径集合一致。

### 5.3 P2：界面与体验

#### R-15 搜索、筛选、排序（对应审查 15）

- **要求（MUST）**：标题/ID 搜索（防抖 200 ms）、工作区筛选、时间范围筛选、大小阈值筛选、按大小/时间排序、「只看未归属」「只看仅缓存」开关。
- **验收标准**：搜索「插件」只保留标题命中行；排序切换后首行符合预期；筛选与搜索可叠加；空结果有明确提示。

#### R-16 选择语义（对应审查 15 续）

- **要求（MUST）**：三种全选语义明确区分并显式标注：全选当前显示 / 全选当前筛选结果 / 全选所有已加载；执行前必须回显「本次将处理 N 个（其中 X 个不在当前视图）」。
- **验收标准**：筛选后全选，提示数字等于筛选后数量；切回全部后选中集不意外扩大；有跨视图选择时执行前有额外提示。

#### R-17 概览与进度（对应审查 16、17）

- **要求（MUST）**：
  1. 顶部四卡：会话数据、可清缓存、草稿文件、回收站（各自数量+体积，来自一次扫描）；
  2. 批量执行显示进度：已处理/总数、成功/跳过/失败、当前步骤；提供「停止后续处理」（不中断当前文件操作）；
  3. 概览数字必须标注数据时间（「扫描于 HH:mm」）。
- **验收标准**：扫描后四卡有值且与各区块一致；执行中进度递增；点停止后未开始项计入 `skipped:cancelled`。

#### R-18 清理前安全检查面板（对应审查 18）

- **要求（MUST）**：执行前统一跑检查清单：运行中会话、活跃状态未知、文件占用、路径越界、符号链接、多工作区归属、缓存归属不明、计划过期、回收站不可用、布局未验证。任一「禁止」项存在时阻断并列出原因。
- **验收标准**：每类检查各一条用例；阻断时零删除且返回结构化 `blockers[]`。

### 5.4 P2：兼容与发布

#### R-19 版本兼容声明（对应审查 19）

- **要求（MUST）**：
  1. 新增 `compat.js`：`probeLayout()` 校验会话根/投影缓存/workspace.json 结构，返回 `{ ok, checks[] }`；
  2. `ok=false` → 全局只读，删除入口返回 `layout-unverified`；
  3. `engines.dsh` 只在实测通过后扩大：先加 `0.3.0-rc.1`，正式版验证后再加 `^0.3.0`；
  4. CI 增加 Node 24。
- **验收标准**：伪造布局缺失/字段改名 → 只读且入口被拒；`engines` 变更与兼容矩阵文档同步。

#### R-20 宿主接口优先级（对应审查 20）

- **要求（MUST）**：调用顺序固定为「宿主服务 → 已验证磁盘适配 → 只读 + 提示不兼容 → 禁止删除」；活跃状态查询失败按「未知」处理（禁止删除）。
- **验收标准**：`agents.get` 抛错 → `isActive` 返回 `unknown` 且删除被拒；服务缺失但磁盘布局正常 → 走适配且结果正确。

### 5.5 需求—问题—阶段对照表

| 需求 | 审查编号 | 优先级 | 阶段 | 主要文件 |
|---|---|---|---|---|
| R-01 | 01 | P0 | 0.9.2 | `safety.js`、`actions.js` |
| R-02 | 02 | P0 | 0.9.2 | `tools.js` |
| R-03 | 03 | P0 | 0.9.2 | `config.js`、`m3-hygiene.js` |
| R-04 | 04 | P0 | 0.9.2 | `safety.js`、`m3-hygiene.js` |
| R-05 | 05 | P0 | 0.9.2 | `m1-session.js` |
| R-06 | 06 | P0 | 0.9.2 | `temp-sweep.js` |
| R-07 | 07 | P0 | 0.9.3 | `paths.js`、`m1-session.js`、`m2-cache.js` |
| R-08 | 08 | P1 | 0.11.0 | `history.js`、`client.js` |
| R-09 | 09 | P1 | 0.9.3 | `safety.js`、`actions.js` |
| R-10 | 10 | P1 | 0.9.3 | `m1-session.js` |
| R-11 | 11 | P1 | 0.9.4 | `client.js` |
| R-12 | 12 | P1 | 0.9.4 | `client.js`、`routes.js` |
| R-13 | 13 | P1 | 0.9.4 | 全模块 |
| R-14 | 14 | P1 | 0.9.2（骨架）/ 0.10.0（收尾） | `lib/*` |
| R-15 | 15 | P2 | 0.10.0 | `client.js` |
| R-16 | 15 | P2 | 0.10.0 | `client.js` |
| R-17 | 16/17 | P2 | 0.10.0 | `client.js`、`routes.js` |
| R-18 | 18 | P2 | 0.10.0 | `safety.js`、`client.js` |
| R-19 | 19 | P2 | 1.0.0 | `compat.js`、`package.json`、CI |
| R-20 | 20 | P2 | 0.9.3 | `paths.js`、`index.js` |

---

## 6. 架构与文件结构

### 6.1 目标结构（1.0.0 时）

```text
dsh-unified-cleaner/
├── lib/
│   ├── index.js          插件生命周期与装配（≤200 行）
│   ├── config.js         配置归一化、校验、默认值、warnings
│   ├── safety.js         执行判定、边界校验、保护匹配、检查清单
│   ├── actions.js        面板与工具共享的业务动作
│   ├── tools.js          6 个 AI 工具定义与文本渲染
│   ├── routes.js         6 条 fetch 路由
│   ├── m1-session.js     会话清理（规划/执行/批量）
│   ├── m2-cache.js       磁盘缓存扫描/清理
│   ├── m3-hygiene.js     工作区草稿夹扫描/清理
│   ├── temp-sweep.js     临时目录归属分级与清扫
│   ├── paths.js          路径解析、ID 校验、体积统计、存在性探测
│   ├── trash.js          删除唯一出口（回收站/永久）+ 能力探测
│   ├── workspace-index.js 工作区读写与归属推断
│   ├── tombstone.js      删除记录（墓碑）
│   ├── history.js        清理历史与恢复检查
│   └── compat.js         宿主布局探测与兼容降级
├── client.js             面板（拆分为 client/ 目录可选项，见 T-4.x）
├── locale/{zh,en}.json
├── docs/（DETAIL.md、本文档、兼容矩阵）
├── test/（单元 + 装配 + 合成夹具 + bench）
└── .github/workflows/ci.yml
```

### 6.2 数据流

```text
面板 / AI 工具
      │
      ▼
actions.js ──► safety.decideExecution()  ← 唯一执行判定
      │                 │
      │                 └─（拒绝）→ 返回 reason + 预演结果
      ▼
safety.validateTargets()  ← 边界/符号链接/保护规则/存在性
      │
      ▼
m1 / m2 / m3 / temp-sweep  ← 纯规划，产出 plan（候选清单 + planId）
      │
      ▼（confirm + planId）
safety.recheck(plan)      ← 逐项复核，只处理计划内项
      │
      ▼
trash.js                  ← 唯一删除出口（异步，带能力探测）
      │
      ▼
history.js（追加记录）+ tombstone.js（会话墓碑）
      │
      ▼
结果（统计分离：计划量 / 移入量 / 失败 / 跳过）
```

### 6.3 依赖方向约束

- `index.js` 只依赖 `actions/tools/routes/config/compat`；
- 业务模块不得反向依赖 `index.js`；
- `trash.js` 不依赖任何业务模块；
- `safety.js` 不依赖业务模块（只依赖 `paths.js` 与配置）；
- 禁止循环依赖（用一个脚本做静态检查，见 T-6.x）。

---

## 7. 接口契约

### 7.1 HTTP 路由（路径保持不变）

| 路径 | 方法 | 变更 |
|---|---|---|
| `/api/unified-cleaner/status` | GET | 新增 `hygieneMode`、`trashCapability`、`layout.ok`、`version` |
| `/api/unified-cleaner/sessions` | GET | 新增 `q`、`workspaceId`、`minBytes`、`sinceDays`、`sort`、`onlyUnowned`、`onlyCacheOnly` |
| `/api/unified-cleaner/session/purge` | POST | 新增 `planId`；返回新增字段见 7.3 |
| `/api/unified-cleaner/cache` | POST | 新增 `planId`；`include` 保留 |
| `/api/unified-cleaner/hygiene` | POST | 新增 `planId`；**GET 永远只读** |
| `/api/unified-cleaner/recycle-bin` | GET/POST | GET 只计数；POST 需 `confirm:true` + `confirmText:'清空'` |

统一响应包络（新增，兼容旧字段）：

```json
{
  "ok": true,
  "dryRun": true,
  "reason": "confirm-required",
  "planId": "ucp_xxx",
  "planExpiresAt": "2026-12-14T12:10:00.000Z",
  "blockers": [],
  "warnings": []
}
```

### 7.2 工具（名称保持不变）

| 工具 | 参数变更 |
|---|---|
| `unified_cleaner_status` | 无 |
| `unified_session_list` | 新增筛选参数（与路由一致） |
| `unified_session_purge` | 新增 `planId`；语义不变 |
| `unified_cache_clean` | **新增 `confirm`**；新增 `planId` |
| `unified_workspace_hygiene` | **新增 `confirm`**；新增 `planId` |
| `unified_empty_recycle_bin` | 不变（仍受 `allowModelEmpty`） |

### 7.3 内部模块接口（实现者对号入座）

```js
// safety.js
export function decideExecution({ args, method, mode, requireConfirm, moduleEnabled })
  // → { execute: boolean, reason: string }

export function validateTargets({ targets, roots, protectedMatchers })
  // → { ok: boolean, accepted: [], rejected: [{path, code, detail}] }

export function compileProtection(globs)
  // → { ok, matchers: [], invalid: [glob] }

export function checkBlockers(ctxSnapshot)
  // → { blocked: boolean, blockers: [{code, message}] }

// paths.js
export function probeSessionIndex()
  // → { state: 'exists'|'absent'|'unknown', index: Map<string,string>, errors: [] }

// trash.js
export function trashCapability()
  // → { mode: 'recycle'|'unavailable', detail: string }
export async function trashPathsAsync(paths, { permanent })
  // → { deleted: [], skipped: [], failed: [{path,error}], mode }

// history.js
export function appendRecord(record)         // 追加一行 jsonl，带滚动
export function listRecords({ limit })       // → 记录数组（新→旧）
export function restoreCheck(opId)           // → { restored: [], manual: [], missing: [] }

// compat.js
export function probeLayout()
  // → { ok: boolean, checks: [{name, ok, detail}] }
```

### 7.4 错误码表

| 码 | 含义 | 处理建议 |
|---|---|---|
| `module-disabled` | 模块被禁用 | 提示开启 |
| `confirm-required` | 缺 confirm | 走确认流程 |
| `mode-report-only` | 工作区处于只盘点 | 切模式 |
| `plan-expired` / `plan-mismatch` | 计划过期/伪造 | 重新扫描 |
| `invalid-session-id` | ID 格式非法 | 跳过 |
| `session-active` | 会话运行中 | 跳过 |
| `path-outside-sessions` | 越界 | 拒绝并记录 |
| `symlink-refused` | 符号链接/联接 | 拒绝 |
| `unknown-workspace` | 未注册工作区 | 拒绝 |
| `invalid-config` | 保护规则/草稿目录非法 | 修配置 |
| `trash-unavailable` | 回收站不可用 | 禁止删除 |
| `layout-unverified` | 布局未验证 | 只读 |
| `unknown-existence` | 存在性无法确认 | 禁止连带清理 |
| `nothing-to-do` | 计划内无可处理项 | 正常返回 |

---

## 8. 分阶段实施计划

> 每个阶段独立可发布、可回滚。阶段内任务按顺序执行；每个任务结束必须 `git commit`（Conventional Commits + 中文），并且 `npm test` 全绿才进入下一任务。
> 版本号：0.9.2 → 0.9.3 → 0.9.4 → 0.10.0 → 0.11.0 → 1.0.0（语义化：修复/小功能用 patch 与 minor 区分）。

### 阶段 0：准备（0.5 天）

- **T-0.1** 建分支 `feature/unified-cleaner-phase-b`（已完成）。
- **T-0.2** 建立测试基线：在干净环境跑一次 `npm test`，记录结果与耗时（含 Windows 回收站用例），写进 `docs/测试基线.md`。
  - 若 `trash.test.mjs` 造成回收站残留，记录并在验收时说明（不主动清空用户回收站）。
- **T-0.3** 建立 `test/bench/` 基准脚本（会话扫描、草稿扫描、批量删除耗时），输出 JSON，供 0.9.4 对比。
- **出口条件**：基线有据可查；任何后续阶段都能回答「比基线快还是慢」。

### 阶段 1：0.9.2 —— 安全修复（P0 前半，约 4–6 天）

**目标**：把 01–06 六条误删/越界风险关掉，且不改变正常路径行为。

| 任务 | 内容 | 文件 | 验收 |
|---|---|---|---|
| T-1.1 | 新建 `safety.js`，实现 `decideExecution` | `lib/safety.js`（新） | R-01 五组用例通过 |
| T-1.2 | 三模块改用统一判定；`actions.js` 抽出共享动作 | `lib/actions.js`（新）、`lib/index.js` | 旧路径行为不变；新用例通过 |
| T-1.3 | 工具补 `confirm` 参数，三工具同构 | `lib/tools.js`（新） | R-02 结构校验通过 |
| T-1.4 | 配置校验：`draftDirs` 单段限制 + `warnings` | `lib/config.js`（新） | R-03 前两条通过 |
| T-1.5 | 草稿夹 realpath + 符号链接拒绝 + 执行期复核 | `lib/m3-hygiene.js` | R-03 后两条通过 |
| T-1.6 | 保护匹配器重写（三类写法、大小写、fail-closed） | `lib/safety.js` | R-04 五条通过 |
| T-1.7 | 默认配置 `*.bak` 降级为 review | `lib/config.js`、`cordis.patch.yml` | 快照测试通过 |
| T-1.8 | 失败隔离：`eligible` 集合贯穿五处副作用 | `lib/m1-session.js` | R-05 用例通过 |
| T-1.9 | 临时目录归属分级（迁移出自 `index.js`） | `lib/temp-sweep.js`（新） | R-06 五条通过 |
| T-1.10 | 文档同步：README、DETAIL、CHANGELOG 0.9.2 | `README.md`、`docs/DETAIL.md`、`CHANGELOG.md` | 评审人按文档能复现行为 |

**实现要点（避免实现者自由发挥）**：

1. `decideExecution` 的判定顺序不可交换，`reason` 必须稳定（测试断言字符串）。
2. 保护匹配器对不可解析规则返回 `ok:false`，调用方必须把 `invalid-config` 原样抛给用户，**不得**「跳过坏规则继续执行」。
3. 归属分级函数返回 `{ level, evidence }`，`evidence` 只放可展示的证据（如命中的会话 ID），不放文件内容。
4. 失败隔离改动要保留现有 `notifiableIds` 语义，不引入新的通知时机。

**阶段出口条件**：

- 新增测试 ≥ 18 条，覆盖 R-01～R-06 全部验收标准；
- `npm test` 全绿，且**在 0.9.1 上运行新测试会失败**（证明测试有效，需要至少对 3 条做反向验证并记录）；
- 面板无功能回归：6 个工具、6 条路由、四块 UI 均可用；
- 发布 0.9.2，CHANGELOG 写清「行为变更：缓存/工作区清理现在必须带 confirm」。

### 阶段 2：0.9.3 —— 可靠性（P0 后半 + P1 核心，约 4–6 天）

**目标**：解决「不知道数据在不在」「预览与执行不一致」「数字不对」。

| 任务 | 内容 | 文件 | 验收 |
|---|---|---|---|
| T-2.1 | `probeSessionIndex()` 三态；替换 `existingSessionIds` 用法 | `lib/paths.js`、`lib/m1-session.js`、`lib/m2-cache.js` | R-07 三条通过 |
| T-2.2 | 孤儿判定只在 `exists` 下进行；`unknown` 全部保留 | `lib/m2-cache.js` | R-07 第 4 条 |
| T-2.3 | 未知/不存在会话不写墓碑、不通知、不清临时 | `lib/m1-session.js` | R-07 第 2 条 |
| T-2.4 | 清理计划：`planId`、TTL、复核、`plan-expired` | `lib/safety.js`、`lib/actions.js` | R-09 四条通过 |
| T-2.5 | 统计口径重构（唯一路径、计划量/移入量分离、预演累计） | `lib/m1-session.js` | R-10 两条通过 |
| T-2.6 | 宿主接口优先级与活跃状态三态（`active` 支持 `unknown`） | `lib/index.js`、`lib/paths.js` | R-20 两条通过 |
| T-2.7 | `trashCapability()` 探测；不可用即拒绝 | `lib/trash.js` | S-9 用例通过 |

**阶段出口条件**：

- R-07、R-09、R-10、R-20 全部验收通过；
- 批量场景统计与逐条场景一致（脚本比对）；
- 发布 0.9.3，CHANGELOG 标注「执行需带 planId（面板与工具均自动处理）」。

### 阶段 3：0.9.4 —— 性能、异步、取消（约 4–6 天）

**目标**：不阻塞宿主；长任务可看进度、可停。

| 任务 | 内容 | 文件 | 验收 |
|---|---|---|---|
| T-3.1 | `fs.promises` + 并发上限改造（扫描链路） | `paths.js`、`m2-cache.js`、`m3-hygiene.js` | R-13 第 1 条基准 |
| T-3.2 | 回收站异步化（`spawn`）+ 单批提交 | `trash.js` | R-13 第 2 条 |
| T-3.3 | 每轮扫描的索引/正则只算一次 | `m1-session.js`、`workspace-index.js` | 基准对比 |
| T-3.4 | 取消机制：`cancelToken`，未开始项计 `skipped:cancelled` | `actions.js`、`client.js` | R-17 第 2 条 |
| T-3.5 | 进度事件（分批回调，节流 100 ms） | `actions.js`、`routes.js` | 进度递增用例 |
| T-3.6 | 面板文案与模式横幅（R-11）；回收站降权（R-12） | `client.js` | R-11、R-12 验收 |
| T-3.7 | 基准复跑，写 `docs/性能对比.md` | `test/bench/` | 有前/后数据 |

**阶段出口条件**：

- 合成夹具基准：扫描不阻塞主线程（用异步链路证明），批量 50 会话只 1 次子进程；
- R-11、R-12、R-13 验收通过；
- 发布 0.9.4。

### 阶段 4：0.10.0 —— 界面与检查清单（约 5–7 天）

**目标**：会话多了也能用；执行前能看懂会发生什么。

| 任务 | 内容 | 文件 | 验收 |
|---|---|---|---|
| T-4.1 | 顶部四卡概览 + 扫描时间 | `client.js` | R-17 第 1、3 条 |
| T-4.2 | 搜索/筛选/排序 | `client.js`、`routes.js` | R-15 验收 |
| T-4.3 | 三种全选语义 + 跨视图提示 | `client.js` | R-16 验收 |
| T-4.4 | 执行前检查清单面板（阻断项） | `safety.js`、`client.js` | R-18 验收 |
| T-4.5 | 进度条与明细（成功/跳过/失败） | `client.js`、`routes.js` | R-17 第 2 条 |
| T-4.6 | `index.js` 收尾（≤200 行）+ 循环依赖检查脚本 | `lib/*` | R-14 验收 |

**阶段出口条件**：

- 面板在 600 会话 / 5000 草稿文件夹具下可用（滚动、筛选、选择不卡）；
- 所有文案与真实语义一致（评审人逐条对照 R-11）；
- 发布 0.10.0（首个界面大版本）。

### 阶段 5：0.11.0 —— 清理记录与恢复辅助（约 4–6 天）

**目标**：删了能查、能核、能重试。

| 任务 | 内容 | 文件 | 验收 |
|---|---|---|---|
| T-5.1 | `history.jsonl` 追加写入 + 滚动 | `history.js`（新） | R-08 第 1、3、4 条 |
| T-5.2 | 记录字段与脱敏 | `history.js` | R-08 第 2 条、S-12 |
| T-5.3 | `restoreCheck(opId)` | `history.js` | R-08 第 5 条 |
| T-5.4 | 面板「清理记录」区块 + 恢复检查入口 | `client.js`、`routes.js` | R-08 第 6 条（文案不夸大） |
| T-5.5 | 失败项重试入口（复用 R-05 的 `retryable`） | `client.js`、`actions.js` | 重试只处理失败项 |

**阶段出口条件**：

- 记录可用、可读、不含敏感内容；
- 恢复检查对「已复原/未复原/关联缺失」三种情况判断正确；
- 发布 0.11.0。

### 阶段 6：1.0.0 —— 兼容验证与发布准备（约 3–5 天）

| 任务 | 内容 | 文件 | 验收 |
|---|---|---|---|
| T-6.1 | `compat.js` 布局探测 + 只读降级 | `compat.js`（新） | R-19 第 1、2 条 |
| T-6.2 | 兼容矩阵文档（DSH 版本 × 平台 × Node） | `docs/兼容矩阵.md` | 与实测一致 |
| T-6.3 | `engines.dsh` 更新（仅验证通过版本） | `package.json` | 安装/激活正常 |
| T-6.4 | CI：Node 20/22/24，Windows；新增 lint/循环依赖检查 | `.github/workflows/ci.yml` | CI 绿 |
| T-6.5 | 全量回归 + 端到端手工验收单 | `docs/验收清单.md` | 每项有证据 |
| T-6.6 | 文档终稿（README/DETAIL/CHANGELOG/本文档状态改「已实施」） | `docs/*` | 评审人复核 |

**阶段出口条件**：

- 所有 R-xx 验收标准有对应测试或手工证据；
- 兼容矩阵中每个组合都有「已验证/只读」明确标注；
- 发布 1.0.0（tag + Release Notes）。

### 8.1 里程碑与依赖

```text
0.9.2 安全 ──► 0.9.3 可靠性 ──► 0.9.4 性能/取消 ──► 0.10.0 界面 ──► 0.11.0 记录/恢复 ──► 1.0.0
   │              │                  │                  │                  │
   └ 必须完成 ────┴──────────────────┴──────────────────┴──────────────────┘
      （前一阶段出口条件不满足，不进入下一阶段）
```

### 8.2 任务模板（实现者按此提交）

```text
feat(safety): 统一执行判定，缺 confirm 一律预演
fix(hygiene): 草稿目录限制为单段相对路径并做 realpath 校验
test(safety): 覆盖 GET/缺参/非法 JSON/report 模式四种拒绝路径
docs: 更新 0.9.2 行为变更说明
```

每个任务提交前自检：新增测试失败于旧代码、通过于新代码；`npm test` 全绿；无无关文件改动。

### 8.3 总体工作量与排期估算

> 估算基于单人、熟悉本仓库、无阻塞的假设；评审时可按团队实际人力折算。

| 阶段 | 版本 | 工作量 | 关键产出 | 可否先发 |
|---|---|---|---|---|
| 0 准备 | — | 0.5 天 | 测试基线、基准脚本 | 不发 |
| 1 安全 | 0.9.2 | 4–6 天 | 6 条 P0 关闭 + ≥18 条新测试 | **可单独先发**（收益最大） |
| 2 可靠性 | 0.9.3 | 4–6 天 | 三态、planId、统计口径 | 可 |
| 3 性能 | 0.9.4 | 4–6 天 | 异步、取消、进度、文案 | 可 |
| 4 界面 | 0.10.0 | 5–7 天 | 搜索筛选、概览、检查清单 | 可 |
| 5 记录恢复 | 0.11.0 | 4–6 天 | 历史、恢复检查、重试 | 可 |
| 6 发布准备 | 1.0.0 | 3–5 天 | 兼容矩阵、CI、验收单 | 终版 |
| **合计** | | **25–37 天** | 20 条需求全部闭环 | |

排期建议：

- 若只需「能放心用」：完成阶段 1（0.9.2）即可先发布，这是投入产出比最高的一步；
- 若要「长期维护」：至少走到阶段 3（0.9.4），把阻塞宿主与结果不可信一并解决；
- 阶段 4、5 是体验与可追溯性，可按用户反馈决定是否合并发布。

---

## 9. 测试策略

### 9.1 现有基础

14 个测试文件、零外部依赖、每个测试自建临时 `DSH_HOME`。这部分保留并扩展，不推倒重来。

### 9.2 新增测试（按需求编号）

| 测试编号 | 覆盖需求 | 要点 |
|---|---|---|
| TC-01a~e | R-01 | GET / 空参 / 非布尔 / 非法 JSON / report 模式 |
| TC-02a~b | R-02 | 三工具参数同构；缺 confirm 返回 `confirm-required` |
| TC-03a~c | R-03 | 非法 `draftDirs` 被丢弃；联接被拒；执行期路径复核 |
| TC-04a~e | R-04 | basename / 任意层级 / 大小写 / 非法规则 fail-closed / 默认配置快照 |
| TC-05a~b | R-05 | 一成功一失败：失败项五项副作用全无 |
| TC-06a~e | R-06 | 5 种归属等级 |
| TC-07a~c | R-07 | EACCES→unknown；不存在→absent 不写墓碑；存在→exists |
| TC-08a~d | R-08 | 追加/字段/滚动/脱敏；恢复检查三态 |
| TC-09a~d | R-09 | 新增不纳入；消失跳过；过期拒绝；伪造拒绝 |
| TC-10a~b | R-10 | 父子去重；预演累计 |
| TC-11a~c | R-11 | 文案无「释放」；report 无按钮；失败显示原因 |
| TC-12a~c | R-12 | 清空按钮折叠；确认文本；工具仍 blocked |
| TC-13a~b | R-13 | 基准记录；单次子进程 |
| TC-14a | R-14 | 拆分前后工具/路由集合一致 |
| TC-15a~c | R-15 | 搜索/筛选/排序 |
| TC-16a~b | R-16 | 全选语义；跨视图提示 |
| TC-17a~c | R-17 | 四卡一致；进度递增；取消计 skipped |
| TC-18a~j | R-18 | 10 类阻断检查各一条 |
| TC-19a~b | R-19 | 布局缺失→只读；字段改名→只读 |
| TC-20a~b | R-20 | `agents.get` 抛错→unknown 拒绝；服务缺失走适配 |

### 9.3 测试纪律

1. **反向验证**：每个 P0 修复至少挑 1 条在旧实现上跑一次，确认会失败并记录在 PR 说明里。
2. **不碰真实数据**：除 `trash.test.mjs` 已知中文路径用例外，一律临时目录；新增测试禁止调用插件自身清空回收站。
3. **不削弱断言**：不允许为了绿灯改断言、加 `skip`、把 `dryRun:false` 改成 `permanent:true` 来绕过回收站编码测试。
4. **合成夹具**：大数量场景用生成器（如 1000 会话 / 5000 文件），生成函数放 `test/fixtures/`。
5. **手工验收单**：UI 类需求（R-11～R-18）必须有人在浏览器里逐项勾选，附截图或文字记录。

### 9.4 回归门槛

| 门槛 | 要求 |
|---|---|
| 单测 | 全绿，且新增用例数 ≥ 需求验收条数 |
| 装配 | 6 工具 6 路由不变；禁用行为不变 |
| 性能 | 基线对比不劣化；0.9.4 起扫描异步可见 |
| 手工 | 验收单 100% 勾选，未勾选要写明原因 |

### 9.5 与现有测试的冲突及处置（重要）

本方案**会故意改变部分既有行为**，因此有几条现有断言必须修改。这不属于「为了让测试变绿而削弱测试」，而是需求变更；处置规则：**改断言的同时必须新增一条覆盖新行为的用例**，并在提交说明里引用需求编号。

| 现有位置 | 现断言 | 新行为 | 处置 |
|---|---|---|---|
| `test/m3.test.mjs` 中 `old.bak deletable` | `*.bak` 属于可删除 | R-04：`*.bak` 降为「待确认」 | 改为断言归入 `review`，并新增「显式加入 `patterns` 后才是 deletable」用例 |
| `test/s123-safety.test.mjs` 中「registered path allowed」 | `{workspacePath, dryRun:false}` 即执行 | R-01：还需 `confirm:true` | 调用改为 `{dryRun:false, confirm:true}`，并新增「缺 confirm 时零删除」用例 |
| `test/config.test.mjs` 中 `loose executes on dryRun=false alone` | `requireExplicitConfirm:false` 时单靠 `dryRun:false` 执行 | 语义保留，但 `mode='report'` 时仍拒绝 | 保留原断言；新增「loose + report 模式 → 仍不执行」用例 |
| `test/m1.test.mjs` 的 `isActive` 替身 | 返回布尔 | R-07/R-20 引入 `unknown` | 替身返回三态；旧断言保留，新增 `unknown` 拒绝用例 |
| `test/wiring.test.mjs` 工具参数结构 | 只校验工具存在 | R-02 三工具需同构含 `confirm` | 追加结构断言（纯新增） |
| `test/d5d6p3.test.mjs` 临时清扫用例 | 内容命中即清扫 | R-06：`content-only` 不再自动删 | 用例改为断言「进入 review 桶」，并新增「目录名命中可删」用例 |

评审人请特别确认：上表 6 条是否都是「需求驱动的合理变更」，有没有哪一条其实是把测试改弱了。实现者不得在本表之外修改任何既有断言。

---

## 10. 兼容性矩阵

| 维度 | 0.9.1（现状） | 目标（1.0.0） | 策略 |
|---|---|---|---|
| DSH 0.2.x | 可用（声明区间） | 可用 | 保留已验证据 |
| DSH 0.3.0-rc.1 | 实测加载正常 | 正式纳入声明 | 集成验证后加区间 |
| DSH 0.3.0 正式版 | 未验证 | 验证后纳入 | 先只读再删除 |
| 更高未知版本 | 直接尝试删除 | **只读 + `layout-unverified`** | `compat.probeLayout` 门禁 |
| Windows 10/11 | 完整功能 | 完整功能 | 主要目标 |
| macOS / Linux | 仅 `permanent` | 仅 `permanent`，默认只读 | 不做回收站抽象 |
| Node 20 / 22 | CI 覆盖 | CI 覆盖 | 保持 |
| Node 24 | 本机运行、无 CI | CI 覆盖 | 新增 |
| 零依赖 | 是 | 是 | 硬约束 C-5 |

---

## 11. 文档与发布

### 11.1 每个阶段必须更新的文档

| 文档 | 内容 |
|---|---|
| `CHANGELOG.md` | 版本、行为变更、修复、已知限制 |
| `README.md` | 工具参数变化、配置语义、安全边界 |
| `docs/DETAIL.md` | 模块行为、错误码、恢复说明 |
| 本文档 | 阶段状态（未开始/进行中/已完成）、偏差记录 |
| `docs/兼容矩阵.md`（0.9.3 起） | 版本 × 平台 × 结论 |
| `docs/性能对比.md`（0.9.4 起） | 基准前后数据 |
| `docs/验收清单.md`（1.0.0 前） | 逐项证据 |

### 11.2 发布流程

1. `npm test` 全绿 + 手工验收单完成；
2. 版本号按语义化递增；`CHANGELOG` 写清行为变更（尤其「必须带 confirm / planId」）；
3. 本地提交（Conventional Commits，中文）；
4. **推送与发布需用户明确批准**（本方案不包含自动推送）；
5. 发布后 7 天内观察：默认配置下不出现「意料之外的删除」；出现即回滚到上一版本。

### 11.3 回滚

- 每个阶段独立 tag（`v0.9.2` 等），回滚 = 切回上一 tag 并重装（`plugin_manager` 关/开 `include:unified-cleaner` 重载）；
- 配置层回滚：`deletion` 保持 `recycle`、`hygiene.mode` 保持 `report` 即回到最保守状态；
- 数据层无需回滚（删除进回收站，可从系统回收站取回）。

---

## 12. 风险与对策

| 风险 | 影响 | 概率 | 对策 |
|---|---|---|---|
| 加 `confirm`/`planId` 破坏外部脚本 | 调用方报错 | 中 | 兼容期：无 `planId` 时按旧语义预演并提示；CHANGELOG 明确；面板自动带 |
| 异步化引入竞态 | 删除结果不一致 | 中 | 保留同步纯函数核心，异步只包裹 IO；新增并发用例 |
| 保护规则 fail-closed 导致误报 | 用户无法清理 | 低 | 错误信息给出具体规则与修法；提供「仅查看受影响文件」不删除 |
| 布局探测过严 | 新版 DSH 下只读 | 中 | 探测失败只禁删除、不禁查看；文档给出升级核对步骤 |
| UI 改动引入渲染性能问题 | 面板卡顿 | 中 | 合成大夹具 + 虚拟化/分页；保留现有 80 行首屏策略 |
| 统计口径变更与旧记录不一致 | 历史记录不可比 | 低 | 记录带 `schemaVersion`，旧记录照常展示并标注口径 |
| 测试依赖 Windows 回收站 | CI 波动 | 中 | 已有 `permanent` 注入路径；回收站相关用例集中并可单独跑 |

---

## 13. 评审要点（请评审人逐条给结论）

1. **范围**：6 个阶段、20 条需求，是否有多余或缺失？是否应砍掉某阶段先发布？
2. **安全不变量 S-1～S-12**：是否有遗漏的越界/误删场景？（欢迎举反例）
3. **确认模型**：「模型自填 confirm 不等于用户确认」这条，是否同意再加一层宿主侧用户确认？如果不加，接受当前策略吗？
4. **planId 机制**：内存态 + TTL 10 分钟是否够？是否需要持久化以支持重启后续做？
5. **归属分级**：`content-only` 一律不自动删，会不会导致临时目录长期堆积？接受吗？
6. **历史记录**：只追加、5 MB 滚动、不存内容——是否满足排障与隐私要求？要不要支持导出？
7. **回收站降权**：把「清空整个系统回收站」折叠 + 输入确认，是否足够？是否干脆移除？
8. **兼容策略**：未验证版本只读，是否可接受（意味着新版 DSH 出来要等验证）？
9. **拆分 `index.js`**：是否同意在 0.9.2 就拆，还是等 0.10.0 一次拆完（拆早会放大 diff）？
10. **版本节奏**：6 个阶段是否太长？能否合并 0.9.3 与 0.9.4？
11. **验收证据**：现有「手工验收单」是否足够，还是要求每个 UI 需求配截图？
12. **不做的事**（3.2）：是否有你认为必须做但被排除的？（例如跨平台回收站、自动清理）

---

## 14. 附录

### 14.1 配置项全表（目标态）

| 键 | 默认 | 取值 | 变更 |
|---|---|---|---|
| `deletion` | `recycle` | `recycle`/`permanent` | 不变 |
| `dryRunByDefault` | `true` | bool | 不变 |
| `tombstoneRetentionDays` | 30 | 1–365 | 不变 |
| `session.enabled` | `true` | bool | 不变 |
| `session.requireExplicitConfirm` | `true` | bool | 不变（语义与 R-01 统一） |
| `session.cascadeSubagents` | `true` | bool | 不变 |
| `session.maxCascadeDepth` | 8 | 1–16 | 不变 |
| `session.purgeProjectionCache` | `true` | bool | 不变 |
| `session.purgeWorkspaceAccounting` | `true` | bool | 不变 |
| `session.sweepTempOutputs` | `true` | bool | 受 R-06 分级约束 |
| `session.tempSweepMaxFiles` | 2000 | 1–100000 | 不变 |
| `session.tempSweepMaxBytes` | 268435456 | 1 MB–10 GB | 不变 |
| `cache.enabled` | `true` | bool | 不变 |
| `cache.requestImagesExpireDays` | 7 | 1–3650 | 不变 |
| `cache.orphanProjCacheExpireDays` | 7 | 1–3650 | 不变 |
| `cache.tempDirsExpireDays` | 3 | 1–3650 | 不变 |
| `cache.tempDirPrefixes` | 4 项 | 字符串数组 | 不变 |
| `cache.protectedTempPrefixes` | 2 项 | 字符串数组 | 不变 |
| `hygiene.enabled` | `true` | bool | 不变 |
| `hygiene.mode` | `report` | `report`/`trash` | 不变 |
| `hygiene.draftDirs` | 4 项 | **单段目录名** | 收紧（R-03） |
| `hygiene.patterns` | 4 项 | glob | `*.bak` 移出（R-04） |
| `hygiene.protectedGlobs` | 2 项 | glob（三类写法） | 语义扩展 |
| `recycleBin.allowModelEmpty` | `false` | bool | 不变 |
| `plan.ttlMinutes`（新增） | 10 | 1–60 | 新增 R-09 |
| `history.maxBytes`（新增） | 5 MB | 1–100 MB | 新增 R-08 |
| `history.keepFiles`（新增） | 20 | 1–100 | 新增 R-08 |

### 14.2 术语

| 术语 | 含义 |
|---|---|
| 预演（dry run） | 只扫描与规划，不删除任何文件 |
| 清理计划（plan） | 一次预演产出的固定候选清单，执行只处理它 |
| 墓碑（tombstone） | 本插件记录的「已删会话 ID」，用于隐藏宿主的幽灵条目 |
| 仅缓存会话 | 磁盘上无日志目录，只剩投影缓存/记账的会话 |
| 归属等级 | 判断临时目录属于哪个会话的证据强度 |
| 三态 | 存在 / 不存在 / 无法确认 |
| eligible | 本次允许继续做连带清理的会话集合 |

### 14.3 本文档与代码的关系

- 本文档**不含**任何代码改动；
- 实现时的任何偏差（不得不改接口、砍需求、加需求）必须回写本文档的「偏差记录」小节，并说明原因；
- 评审通过后，按第 8 章顺序执行；每个阶段结束更新本文档状态表。

### 14.4 偏差记录（实施期填写）

> 本表记录各阶段实施时的历史偏差；后续版本对行为的修正以对应版本的 CHANGELOG、README 与 DETAIL 为准。

| 日期 | 阶段 | 偏差内容 | 原因 | 影响 |
|---|---|---|---|---|
| 2026-12-14 | 0–6 | 实际一次性交付到 0.10.0，而非按 0.9.2→1.0.0 六个独立发布 | 单会话连续开发，拆成六个版本发布不划算；每个阶段已独立提交、独立回归 | 版本号跨度变大；CHANGELOG 已列破坏性变更 |
| 2026-12-14 | 1 | R-06 冲突判定用「其它已知会话」而非「其它活跃会话」 | 逐会话查活跃要 O(N) 次宿主调用，且「活跃」本身可能是 unknown | 更保守：会多留一些临时目录，但不会误删 |
| 2026-12-14 | 2 | `planId` 存内存、进程重启即失效 | 计划是一次性凭据，持久化后拿到过期清单反而更危险 | 重启后需重新扫描；已在 DETAIL 写明 |
| 2026-12-14 | 1 | 默认配置移除 `*.bak`，改为需显式加回 `hygiene.patterns` | 备份文件可能是用户唯一恢复手段 | 属于行为变更，已在 CHANGELOG 与验收清单登记 |
| 2026-12-14 | 3 | R-13（异步/进度/取消）未实施 | 时间与风险权衡：同步实现已通过全部安全测试，异步改造会同时触碰三个模块 | 大目录扫描仍会短暂占主线程；列为 0.11.0 待办 |
| 2026-12-14 | 4 | R-17（概览/进度）、R-16（三种全选按钮）、R-12（打开回收站按钮）、R-08 面板区块未实施 | 面板改动无法在当前环境做浏览器点击级验证，先交付可静态断言且高风险的部分 | 已列入验收清单缺口与后续阶段 |
| 2026-12-14 | 6 | `engines.dsh` 未放宽，仍是 `>=0.2.2-rc.5 <0.3.0` | 本分支未在运行中的 DSH 0.3.0 上加载，放宽等于未验证承诺 | DSH 0.3.0 正式版需先人工验证；见兼容矩阵 |
| 2026-12-14 | 3 | 回收站子进程仍用同步调用（批量已合并为一次） | 异步子进程会引入「进程未退出时结果不可用」的竞态，安全优先 | 单次批量删除仍是同步等待；已在性能对比里记录 |
| 2026-12-14 | 4 | 面板改动只做静态断言，未做浏览器点击级验证 | 当前环境无法安全驱动宿主页面 | 已列入「需要人工完成的验收」 |

---

**文档结束。**
