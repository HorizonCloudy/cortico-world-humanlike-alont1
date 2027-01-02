# CHANGELOG

## Unreleased

- #129 话题暂停与约定版本（threads.json v4，ADR-0012）：每条话头新增壳持有的三个持久字段——约定版本 `version`（revise 改期即 +1，旧 Persona 定时器回调带旧版本直接丢弃）、已提示版本 `offeredVersion`（同一约定最多主动提一次）、领取占位 `claim`（壳先落盘占位再投递的原子领取，同会话并发投递最多一条；占位过期说明投递前中断，可复领）。壳在每次当轮附注渲染时扫描当前会话+发言人的到期话头并随轮投递：领取前按当轮包与数据面过与回忆路径同一份作用域授权（工作场景不读按人数据，被拒保持未领取未标记、等符合条件的那一轮再投）、重启不补发、换发言人作用域隔离、话题暂停（pauses）与宿主暂停互不混淆（宿主暂停作为外部闸注入点预留）、flows 有效性只留可选复核接口不越界实现（壳侧接线延后到 #119）。v2/v3 旧档读入链式迁移成 v4：每条话头补默认约定版本，读入时已经到期的开着话头盖已提示（不重放逾期约定），读入时还没到期的照常到期提醒一次；领取入口读到旧档即先落盘升 v4（没领到也写），让盖章只在首次迁移时决定一次，回忆路径保持只读；v1 与未知版本不迁移、不覆盖、明确失败。v4 写盘后降级到只认 v2/v3 的旧壳会明确报版本不认识、不覆盖原档，前滚即恢复。
- #159 后续修复。清除凭据或换成不同值后，立即停止该包的常驻实例，保留计时器登记。重新保存隔离级别或重启可恢复。运行中的工具返回时，回执也会隐藏本次已交付的旧值。
- #159 评审修复三件：① 常驻实例销毁来源区分——只有本次调用自己导致销毁（超时 / 取消 / 超限 / 崩溃，台账中仍登记该实例）才清计时器台账，`stop()` 与重建销毁属外部销毁，台账保留、重启按台账重建计时器；② 常驻实例内存跨会话共享写入 `docs/author-sdk.md` 与安装预览警告，包代码输出脱敏范围从「本次获准凭据」扩到该包全部已配置凭据（`credential.redactValues`），新增两会话用例钉住「A 会话写入、B 会话可读且凭据已隐藏」；③ 后台定时运行加安装警告（固定风险说明新增「常驻模块可能在后台定时运行」「常驻实例内存跨会话共享」两条），面板新增 `residentTimers` / `clearResidentTimer`（列出全部计时器与一键清除，浏览器端常驻节同步），作者文档写明「选择非阻断隔离即允许该包后台运行」。
- #159 同批清理：删 `establishResident` 的 `usedTimer` 死逻辑与 `RESIDENT_TIMER_METHODS` 死常量；计时器判定文案统一为「入口源码提到 timers 字样（含注释与字符串）」，判定收敛到 `humanlike-playbook-schema` 的 `entryReferencesTimers` 单一来源（world 与安装预览共用）；`establishResident` 阻断分支的裸 `clearModule` 改 try 版；新增已签名计时器台账篡改 fail-closed 用例；作者文档补「计时器触发不进 pack-audit」与「后台联网预算按包每进程限速、无跨周期总量」说明。
- #123 作者 SDK 状态两路：第 2 版 `pack.run` 工具可用 `runState: { name, access: "read" | "update" }` 绑定本模块一个已声明状态；包代码返回 `{op:"keep", text?}` 或 `{op:"replace", value}`，壳复核授权、范围、写权与旧值版本（CAS）后走原声明式状态写入路径保存，重复投递与重启重投不重复写。`context.data`（get / set / list / delete）提供每包互通的文本/JSON 档案空间，按当前谈话面五词作用域自动隔离、记录写入模块，读需 `session.read.<模块>`（A）、写需 `state.write.<模块>`（B）、删需 `data.delete.<模块>`（C 每次确认），受条数与字节硬上限约束；启动后写失败按结果未知处理、不重试。
- #123 受审代码子进程传输：上下文改经 stdin 传入（不再放命令行 argv），在执行环境中反序列化后递归深冻结并挂载 `context.data`；子进程协议输出与包代码 stdout 分离，避免包代码 `console.log` 干扰协议解析。模型运行包代码时每次都要单独确认。已有 C 级请求的工具只确认一次。
- #123 复核 `runState` 的数据权限、会话范围、场景和原值，防止在用户撤销权限、切换发言人或手动改值后提交旧结果。工坊可逐个修复未知键，已知字段填错时保留绑定。

- #118 清单第 2 版启停与依赖：`startup`（必启 / 可选默认开关）、`group`（同启停组，共用一份意愿）、`usesIfActive`（弱关联，与 `requires` 合并查环、支持组缩点查环，不拉起不摘除）接入共享校验器与壳的挂载判定；`ModuleView` / `SettingsView` 只读视图随 `panel` 及 `moduleViews` / `settingsViews` 方法提供。
- #118 开关预览与确认分离：可选项连带停用需 `confirm` 后才一次写入；必启链阻止单关并给出完整路径（如 `R → A → D`）；三态意愿 `requested`（`on` / `off` / `default`）落 `settings.json` 的 `modules` 段（跟随默认即删键），自动拉起不写显式设置。浏览器面板对连带停用提供「确认变更 / 取消」，取消不写盘。
- 回执正文超过 500 条后，成功写入仍保留去重保护。可在回执面板核对未决操作、查看余量并按包导出核对记录。回执账本升级到 v3，旧版壳不能读取。升级前请备份数据目录与配套签名密钥。
- 回执外部审查修复：降档或旧档存量超额时删除仍可收缩式脱敏（不新增写入、不扩大占用、保留去重与审计；放不下时预览与结果指出未清除条数并可重试）；写回执前按账本路径重读最新账本并按操作合并，重新挂载后的旧实例收尾不再覆盖新记录与核对审计；待核对列表返回不可复用的行版本，旧页面预览被拒并刷新，确认框只展示服务端绑定目标；刚好满额与存量已超额分别提示，后者要求恢复原容量倍数并重启；核对记录可按核对编号反查现存回执并标注已轮换项，导出字段不变。

- 修复清空记忆或恢复较早的备份后，新记忆可能显示已保存却读不到的问题。新记和导入时需要重新编号的记录会避开当前范围已删除的编号。

- #135 修复自定义旧组合档路径在缺少安全基线时跳过核对的问题。人工重建基线后自动重试待迁移的选择，重新检查旧档签名。
- #135 切包写入后报错时同步装订台与包列表。卸载已清空选择时提示部分完成，保留包目录和错误原因。宿主保存抛错后按磁盘配置核对是否已写入。
- #135 迁移受阻时卸载已选包会清除保存的包名，保留手选提示。切包或卸载写入后若基线核对失败，立即同步挂载快照并保留异常。

- #117 五个家族包（humanlike-memory、humanlike-social、humanlike-emotion、humanlike-corpus、humanlike-humanizer）并入默认包 `humanlike-default` 并删除原目录：模块、面板字段与用例并入默认包，panel/tests 校验继续通过第 2 版。旧状态键 `<state>/<旧家族包>/<模块>/` 仅在新键缺值且基线已确认后只读兜底。确认前不打开或解析旧文件。升级后先由用户确认新 `packs` 基线（`packs` 摘要变化触发确认入口），确认成功后才把旧状态一次性复制进默认包新键并保留旧档，旧键不删；标记文件 `state/.legacy-family-state-migrated.json` 保证只迁移一次、失败可续做且幂等；`remove` 同时清新旧两处。迁移不写 `config`、不更新基线，`config` 基线项只在确认处按磁盘更新。settings 旧包开关、旧授权键与 `activePack` 旧家族包名不做自动映射，需在面板重新选择/授权。
- #141 删除整份模块状态时，壳先清旧档再清新档，每次删除前都复核写权。若清除旧档后失去写权，新档会保留，恢复写权后可重试。只有默认包中的五个家族模块会回读旧档，名为 `constructor` 的普通模块也只读自己的状态。

- #116 运行时只挂载当前包。面板切包由宿主保存，卸载后保持空选。移除组合编辑器及旧组合接口。原组合档只读迁移一次，回退旧版时旧档仍优先。升级与回退步骤见 README。

- 带代码或脚本的包首次安装及内容变更时默认阻断代码。预览只显示本次安装的隔离选项，同一份包保留原选择。保存隔离级别时核对包 id 与内容哈希，旧页面需刷新后重新读取。
- 阻断时只显示包界面的静态内容。取消预览、更换来源或确认安装后清空本次对首次公钥和替换内置包的勾选。安装时公钥或隔离选择写入失败会回滚。改为阻断后，已启动的调用可能完成，尚未启动的模块不再执行。
- 自定义模块可以自带工具后端：工具写 `implementation: pack.run`，实现就是本模块 `code` 入口的 `run` 导出。此前 `tool.implementation` 只认共享预审表里的 52 条内置实现，包想加一个带后端的工具必须改扩展源码再发版。
- 一份 `code` 带多个工具：包代码按 `context.tool` 分派，`context.args` 是本次入参，`context.panel` 仍是 `reads` 声明的只读面板值。三个键都深冻结，仍然没有宿主对象、密钥、环境变量与网络。
- 沿用受审代码原有的全部闸：作者签名与 TOFU、入口路径守卫、整张模块图 sha256 复核、worker 与子进程与阻断三级隔离。没确认隔离级别不运行，选阻断就拒绝。
- 包自带工具判 C 级：预审表里没有它的权限，所以每次调用都要用户在面板确认。写状态仍由同一条工具声明的声明式动作与规则负责，不开第二条写路径。
- 失败语义分两种：跑之前就拒（隔离级别、参数、入口、清单）是确定失败，允许换新 operationId；代码启动后失败（超时、抛错、超限）按结果未知收尾，落 `unknown` 不重跑。worker 与壳同进程，被终止的代码可能已经写过文件。

## 0.2.1 (2026-12-23)

- 装订台卸载时摘掉内嵌包界面的帧监听：`ensurePanel` 留下每个内嵌面板交回的 dispose，`mountDesk` 汇总后交回宿主。此前返回值被丢弃，`window` 上每挂一次留一个 `message` 监听。
- 换包后旧按钮不再生效（PR #68）：家族面板按冲突裁决后真正挂载的模块定位（`requireFamily`），快照下发 `families` 与 `mountKey`。`call` 收第四个参数核对模块归属，归属变了就拒并要求刷新；旧版三参数调用仍可用。
- 等你卡按真实授权渲染（PR #68）：级别、工具、包身份、范围与时长都取自待确认请求本身，`activePending` 只取 `pending`。此前卡面写死，拒绝按钮也没有真正拒绝。
- 审核队列读档失败不再静默（PR #68）：逐家族上报错因，其它队列与管理入口保留。社交候选用释义与已脱敏语境组正文，不再显示「没有给正文」。无效时间戳只略去时间、保留候选，记忆行同样。
- 卸载与导入核对操作对象（PR #68）：`importApply` / `uninstallApply` 收 `packId` 并与预览比对；包不可读时拒绝卸载，不再当成「内容相同」；删目录前再核一次指纹，期间变化就保留文件。
- 模板版柜加乐观并发（PR #68）：`templateRegister` 收 `previewId`，`templatePin` 收 `previousPin`，预览只绑定该版号的声明、已有版与钉版，别的模板变化不让当前预览作废。
- 网址导入、语料与学习工具的 DNS 解析经网络守卫注入（PR #68）：`resolveHost` 从 World 选项穿到实现上下文，生产由守卫解析，不来自包或输入。
- `verify:install` 增核 `cortico.webUiStyle`，CI 对两个 World 各跑一次 `verify:install`（PR #68）。
- 删死码：共享规范包去掉 3 个零调用者的导出与 2 个没人读的档位字段，两份 `desk.css` 去掉 5 处死样式，模板版柜去掉一处多余分支与没人传的测试选项。净删 68 行，行为不变。
- 版本号升到 0.2.1：产物地址带版本号，同版本重打包时浏览器按 `immutable` 一直用旧产物。两个 World 的包版本还必须完全相同才能同时启用，所以壳与工坊一起升。

## 0.2.0 (2026-12-22)

- 装订台按设计原件重做：墨绿把手条（描线图标 + 琥珀角标 + 右端计数）、状态行只放灯与一句话、亮位一张纸卡、右栏解说、其余压暗成两列、底栏两端对齐。回执行、包卡、白话词典四列网格、墨绿预算刻度带同批改。原分区按内容地图进四个抽屉（`DESK_SECTION_HOME`）。宿主只声明一个面板 `desk`，抽屉由台面把手条切换，上次那格记在 `ctx.memo`；五个旧抽屉 id 仍不许当转发目标。台面钉一份宿主浅色方案并设 `color-scheme: light`，宿主切深色主题时纸岛里的标题与下拉仍读得清。三级墨与两种绿比原件取样各深一档，纸卡里的状态句左对齐收紧。两份 `webui/desk.css` 逐字节相同。
- 审查台账逐条修复，每条带回归测试。网址超时的判据改成错因：整次预算报超时，每跳一份预算报跳转超过；墙钟与精确跳数在全量并发下会假红。
- 版本号升到 0.2.0：产物地址带版本号，同版本重打包时浏览器按 `immutable` 一直用旧产物。升一档让地址改变。
- 包管理面板（#67）：新增 `packs` 面板与浏览器端 mount（`src/packs/panel.ts`、`webui/client.js`）。`list` 分页列出内置/用户包、当前组合槽位、版本、来源、挂载状态、最近错误与每包摘要（模块数、工具数、面板项、占用字节、保留期、停用的模块）；`select` / `setExtension` 改主包与扩展槽位；组合编辑先 `previewComposition`（列出新增/移除的包、模块、权限新增/移除/扩大/缩小与工具增删）再凭一次性令牌 `saveComposition`，`resetComposition` 回退 `activePack` 单包。四源导入复用 `PackManager.planImport`：预览含包身份/版本/动作、权限差异、授权迁移、代码文件、签名与信任、隔离级别；提案只留在服务端内存，`importApply` 凭一次性令牌执行。网址导入先用授权服务与台账登记 B 级请求（面板不自绘「已授权」），确认后再做私人原话核对（按本进程各会话最近一批来信逐会话核对，缺上下文 fail-closed），最后经注入的网络端口出网。同 id 内置包必须 `replaceBuiltin: true` 才能预览替换。`uninstallPlan` / `uninstallApply` 只卸用户包：先移出组合并 refresh 回收运行态，再删包目录；state/collections、授权、待确认、回执、替换台账一律不删，预览逐项写明。所有写方法在每个写点前复读写权，只读时拒绝并说明。

- 行为调试器（#56）：新增只读工具 `humanlike_debug`，解释一次判定为什么触发或没触发，并给可执行的下一步。共享包新增 `debug.ts`：`explainWhen` 与 `evaluateWhen` 共用 `walkWhen` 遍历（空数组按数学语义）、`explainPlan` 复用 `planTurn` 给出挂载/跳过原因、依赖缺失与冲突组、`explainScope` 与 `decideScope` 共用 `scopeSteps`（判定顺序原样可见）、`explainRules` 与 `evaluateRules` 同一解释器给出逐原子条件与动作计划、`explainTime` 只调用纯的 `evaluateTimeRules`（不 tick、不写 occurrence）、`explainAuthorization` 把只读授权事实排成检查链并给下一步。输出有上限：`DEBUG_LIMITS`（项数 / 原子 / 文本）与 `toolLimits` 的新键 `maxDebugChars`（硬上限 4096，不超过 `maxReceiptChars`，包只能降低），超限分段截断并显式标 truncated。脱敏统一走 `redactText` / `redactValue` / `redactId` / `redactScope`：字符串默认只给长度与哈希，标识截断并附哈希。壳侧 `src/debug.ts` 只经只读端口取数（planTurn / factsFor / DeclarativeStateStore.derive+read / TimeRulesEngine.snapshot / 授权台账查询），不调用 tick、executeRules、事件 dispatch 或授权的 grant/confirm/register；调试历史是 World 实例字段（内存，不落盘），每步查 `ToolCallContext.signal`。

- 多 Playbook 组合（#61）：共享包新增 `composition.ts`（组合文档 `{formatVersion, primary, extensions:[{id, enabled}], overrides}` 的静态校验 `parseComposition`、旧 `activePack` 迁移 `legacyComposition`、七类冲突的确定规则表 `COMPOSITION_CONFLICT_POLICIES` 与跨包裁决 `resolveComposition`：包 id 重复拒绝、模块 id / 面板 id 先到先得、工具 id / 事件名 / 状态名 / 提示词键按包命名空间隔离，覆盖记录包 id + 版本，版本一变即陈旧失效；`COMPOSITION_LIMITS` 是壳的硬上限，包只能降低）。壳新增 `src/packs/composition.ts`：组合档在壳自有设置里（`<dataDir>/humanlike-remake/composition.json`，可经 `worlds.humanlike-remake.compositionFile` 换路径），整份 HMAC 签名、原子写入；坏档/缺签名/签名不符一律 fail-closed 退回 `activePack` 单包并给出修法与回退办法，`activePack` 至少一个发布周期内仍是 primary 的迁移来源与回滚路径，空串语义不变。新增 `src/packs/mounts.ts`：逐槽位 `locatePack` + 静态校验 + 资源上限，一个包缺失/校验失败/停用/卸载只影响它自己；生效包按裁决过滤模块，所有入口继续读 `pack.modules`。壳的改动：`humanlike_exec` 新增可选 `packId`（多包时必填，模块 id 重名时必须显式），包版本按选中的包核对；授权台账的 `syncPack`、待确认列表与确认按整个挂载集合核对（扩展包的请求不再看不见），迁移跟踪、前缀缓存、当轮事实、时间规则的状态与缓存键、主动联系意图逐包隔离，卸载一个包不删也不作废另一个包的数据与授权；静态前缀按槽位拼接，瞬时失败沿用该包上一份好前缀。组合经授权面板的 `composition` / `saveComposition` / `resetComposition` 读取、保存与回退。

- 时间规则（#59）：共享包新增 `time.ts`（模块可声明 `timeRules`：每天 / 每周 / 间隔 / 冷却 / 进入状态后多久，每条带文本与只用于分类的动作词；`timeLimits` 可降低规则数、每 tick 检查数、意图数、occurrence 保留数、文本长度与最大间隔，六项硬上限 `TIME_HARD_LIMITS`，包只能降；纯解释器 `evaluateTimeRules` 用注入的本地部件与绝对毫秒算出到期规则、意图、去重键与上限顺序，回拨不触发、前跳只补最近一次、DST 缺口延后 / 重复去重）。壳新增 `src/time-rules.ts`：occurrence 落模块命名空间 `time-occurrences`（固定小写名、写前过写权、坏档/坏 HMAC 整份拒绝、删除级联按作用域清理）；只在现有 5 秒 tick 里求值，无到期规则时不读盘；意图只经 `ProactiveScheduler.enqueue` 登记，授权身份是声明 proactive 权限的工具 + B 级启用期授权（后台 `sessionId=background`，无授权由调度器复核丢弃，不登记新请求、不提升级别）；after-state 的 `armedAt` 持久化，重启不重新计时、停机错过的夹到当前不补发。

- 数据集合（#60）：共享包新增 `collections.ts`（模块可声明 `collections`：字段名与 boolean/string/number/enum 类型、必填、min/max、maxLength、enum values、允许的操作子集、面板可见性、保留期与 `limits`；六项硬上限 `maxRows` / `maxRowBytes` / `maxTotalBytes` / `maxIndexEntries` / `maxPageSize` / `maxExportBytes`，包只能降低；行值未知字段、类型/范围/枚举/长度不符一律拒绝；动作里的值可写 `input` / `state` / `template` 规格并静态核对引用）。#53 动作新增 `collection`（add/get/update/remove/list），权限按操作分档：`collection.read.<模块>`（A）/ `collection.write.<模块>`（B）/ `collection.delete.<模块>`（C）。壳新增 `src/declarative-collections.ts`：行键是集合名与行 id 的 sha256 前缀（文件名不拼作用域 id 或行内容），行 id 由壳生成；每集合一份索引、每行一份值，读写删导出全走 `decideScope`，坏索引/坏行/坏 HMAC 整份拒绝；所有列表分页（cursor + limit），单条读不读整份索引；六项上限逐项执行；保留期只在读/导出时判定、只有显式 `sweep` 才真删；删除先记墓碑、再删索引、最后删值（最坏孤儿值，不悬空索引）；导出先 `buildScopeExportManifest` 再写 `export-audit`（只元数据），包级导出二次确认；新增 `collections` 面板（目录/搜索/分页/单条/增改/删除/导出/清除/清理，写操作过写权与模块停用判据，包级范围默认只读）与浏览器端 mount。文档见 `docs/security/collections.md`（恢复顺序：密钥 → 数据）。

- 模块事件总线（#57）：共享包新增 `events.ts`（模块可声明 `events.emit` / `events.on` 与 `eventLimits`：事件名带模块命名空间且跨模块唯一、禁宿主保留名；负载是封闭字段集，只允许 boolean/string/number/enum/有界数组，未知字段、嵌套对象、函数、BigInt、循环引用与越界值拒绝；`EVENT_HARD_LIMITS` 七项硬常量，包只能降低；信封由链盖章，链上记 (事件名, 来源模块, 作用域哈希) 做循环检测，深度/事件数/链长/处理器数到上限即截断停链；投递前对接收方范围跑 `decideScope` + `scopeWithin`，负载来源范围逐字段再判；回执逐条记 emit/handle/drop/truncate 与确定原因码）。壳新增 `src/module-events.ts`：World 实例级总线（非模块级单例），处理器动作走 #53 执行器，有效权限 = 本次工具调用权限 ∩ 处理器模块权限（交集）、级别不提升、不登记新请求、包级状态只读；`emit` 成为 #53 的第七种动作（发本模块声明的事件，权限 `event.emit.<模块>`，负载支持字面量 / `{state}` 来源标记 / `{template}` 派生交集）；处理器表达可读 `{{event.<字段>}}`。事件队列只在当轮内存里，不落盘、重启即丢。
- 声明式界面（#55）：共享包新增 `ui.ts`（模块可声明 `uiView` + `uiLimits`：布局/数据/交互三组封闭组件词表，未知组件与未知属性静态拒绝；绑定一次解析——面板键须存在且在模块 `reads` 内、状态名须属本模块（跨模块歧义名拒绝）、动作名须是本模块规则 id，`: / @` 明确按跨包拒绝；`UI_HARD_LIMITS` 覆盖节点数/深度/列表行数/分页/文本与渲染预算，包只能降低；`buildUiRenderModel` 产出只含文本与有上限行的模型，壳与工坊共用）。壳的 `pack-ui` 面板新增 `view` / `uiAction`：`view` 复用 `requireCurrent` 与停用判据回传模型；`uiAction` 只执行视图里声明的动作，按规则权限并集定级、以覆盖权限的工具为授权载体，无常驻授权只回 `needs-authorization`（不登记请求、不伪造确认）。#53 执行器新增手动触发（`manualRuleEvaluation`：不判条件、不传播，动作仍逐项过权限/级别/写权/`decideScope`）。浏览器端产物新增声明式渲染器：只建元素与文本节点、无 `innerHTML`、未知组件降级、分页与搜索/过滤、`confirmDialog` 明确标注为包内容。工坊预览加入同一份渲染模型并展示组件树。

- 声明式工具（#54）：共享包新增 `tools.ts`（模块 `tools` 条目是判别联合：实现绑定或声明式工具；id 与实现绑定共用 pack 级集合、禁 `humanlike_` 前缀；`input` 只收 `checkArgs` 子集，子集外关键字与未知 type 名静态拒绝；`actions` 复用 #53 动作校验；`result` 只引用已声明状态与输入；`toolLimits` 只能降低九项硬上限；`validate.ts` 的两处「有工具」判据同时认声明式工具）。壳新增 `src/declarative-tools.ts`：`humanlike_exec` 按内层工具 id 派发，入口一次授权、每步核对权限与级别、每步查中止信号；动作走 #53 执行器与 #52 存储；模板与逐步汇总同时返回；有副作用未跑完按结果未知收尾（不回 `failed:true`、不换 operationId），同一 operationId 走回执重放。
- 声明式动作与规则（#53）：共享包新增 `rules.ts`（模块清单可声明 `rules`：唯一 id、`when`/`unless` 复用复合条件树并可比较状态、有序动作 `set`/`increase`/`decrease`/`append`/`tag`/`expression`；动作与条件只能引用本模块声明的状态且类型匹配；`append` 只对 string 且总长 ≤4096，`tag` 只对 string 集合或 enum；expression 有长度上限；`ruleLimits` 只能低于硬上限；非法声明按 `E_RULE_*` 拒绝）。纯解释器 `evaluateRules` 逐轮求值、支持传播、循环检测与步数/动作数/轮数上限，壳与工坊共用。
- 壳新增 `src/declarative-actions.ts`：在模块工具成功返回后执行本模块规则。整条序列共用工具的一次授权；每步只核对 `binding.permissions` 覆盖与 `levelOfPermission` 级别（`prompt.inject` 入表为 B），不新造权限表、不登记新请求。写路径沿用 #52（索引后写、坏档整份拒绝、`sources` 标 `rule:<id>`/`action:<type>`）；包级范围一律跳过；每步前查中止信号、写权与模块停用；缺轴/未声明/未授权/停用/超预算各给确定回执，部分成功如实列出。规则未跑完时操作日志按结果未知收尾，不重试。
- 声明式状态（#52）：共享包新增 `state.ts`（模块清单可声明 `state`：类型 boolean/string/number/enum、默认值、min/max 或 values、五词作用域子集（缺省全部五词 = 最窄）、可选 label/description/panel/retentionDays；非法声明 fail-closed，按 `E_STATE_*` 错误码拒绝；读取沿用 reads 规则，写入不猜）。壳新增 `src/declarative-state.ts`：每个声明名一份索引、每个作用域一份值，文件名只含声明名与作用域哈希（不拼作用域 id）；读/写/删/导出全走 `decideScope`（经 DataPlanePort，带保留期、墓碑、工作场景与发言人收窄），删除先记墓碑再删值，导出写 `export-audit.json`，坏索引/坏封装/坏 HMAC 整份拒绝；新增 `state` 面板（list/set/reset/delete/export/sweep），写操作过写权与模块停用判据，包级范围默认只读。模型入口本票不开放任意写入（动作在 #53）。
- 数据作用域定稿（#48）：共享包新增 `scope.ts`（五词 pack/group/private/session/person 的解析、正规格式、组合规则、按顺序判定 `decideScope`、派生交集 `intersectScopes`、覆盖判定 `scopeWithin`、导出清单 `build/parseScopeExportManifest`），表驱动测试；壳新增 `src/scope.ts`（当轮事实归一化、旧口径映射、管理面显式范围）、`src/scoped-state.ts`（按声明的作用域状态视图）、`src/tombstones.ts`（分包 HMAC 墓碑与抑制表）、`src/deletion.ts`（删除级联）、`src/export-audit.ts`（导出审计）与 `src/data-plane.ts`（实现与壳之间的端口）。
- 记忆模块端到端走新模型（#48）：记录可带作用域轴，旧档按 `sessionKey`/`personId`/`groupId` 映射（未知口径只留 session，不猜）；读、写、删、导出、统计、附注都过同一份判定，工作场景只给群级无主体。`senderKey` 的 `group:` / `private:` 前缀只当产生方约定，解析失败回退为仅 session、无 subject。
- 删除与导出（#48）：删除先落记忆再记墓碑并级联脱敏回执与主动联系历史（正文换占位符，id/状态/结局保留；命中的待发意图作废）。墓碑用分包 HMAC 子密钥，不存明文 id、正文或范围；抑制表 `suppression.json` 不随包导出，只随删除凭据走。换机/丢密钥/被篡改/截断时恢复闸 fail-closed，拒绝导入旧备份（恢复顺序：先密钥、后数据）。导出默认当前范围，`person` 是上限不自动扩权，包级导出需 `confirmPack` 二次确认，每次导出写 `export-audit.json`。面板新增 `deletePreview` / `exportAudit` / `suppression`，`export` 支持显式范围对象。
- 文档写明删除的真实边界：只覆盖壳自有文件；宿主事件库、模型上下文与已发消息不可撤回。
- 独立安装与分发（#40）：入口改为预构建产物 `dist/index.js`（`main` 指它，`files` 带 `dist`，`prepack` 先构建）。共享 `humanlike-playbook-schema` 由 esbuild 内联进产物，出包不再带 `workspace:` 依赖，装包时不需要本仓的其它包。新增 `verify:install`：打包 → 解包到空临时目录 → 只靠 tarball import → 用宿主的 `dryMountWorld` 干装载。新增同进程版本登记：另一个 World 的包版本或共享 schema 版本不一致时，`preflight` 拒绝，并写清两个包版本、schema 版本与升级到同一版本的下一步。
- 移植上游 0.9.13（#37，只重做语义，不 import 根 src）。
- learn 写盘保护：`learn_note` / `learn_forget` 先成功写盘再回成功；写失败返回确定失败（`[storage] ... 没有改动`，附底层原因），旧笔记原样保留并可重试。保存写回整份档（`{...data, notes}`），不丢以后加的顶层字段。补写盘故障测试（更新与删除两条路径）。
- 共同经历按会话分区：`threads.json` 的记录、待续话头与暂停话题都在 `byScope[JSON([会话 id, 发言人 id])]` 内；`together_note` 新增 `pause` / `resume`，回忆标出暂停的话题。一次调用只做一件事（pause/resume、resolve、revise、记经历参数互斥）；话题匹配精确优先、其次最长、短于两字不猜；暂停上限是硬上限，满了按 `at` 淘汰已恢复项或明确拒绝。together 的状态版本升到 3（只影响这个模块的档案）：版本 2 一次性导入，版本 1、未知版本与坏档明确不迁移且不覆盖原档。补跨会话/跨发言人隔离、暂停/恢复、上限与旧档测试。
- 群聊接话提醒：默认包新增零工具模块 `group`（`group.enabled` 默认开，只在群聊挂载），当轮附注给一句「接话/旁听」建议；「点到你」优先用信封的 `atMe` / `mentioned`，当前场合按最后一封来信判定；私聊不触发、不单独唤醒、不拦发送、不写状态。补正例、反例、piggyback、混合批次与多人批次测试。
- `selectModules` 新增可选的 `exemptOf`：零工具模块不占预设名额（roleplay 除外，与上游一致），其余预设仍按独立开关判定（显式关闭优先）；壳、预设预览与旧档导入预览同一判据。面板 payload 单列 `exempt` 并给出每项的 `cappedByPreset`，浏览器端不再自己比对矩阵。
- 子模块注册表（架构深化 #1）：壳内新增 `src/modules/`（类型、注册表、按模块 id 的实现/附注/面板键/reads/requires 查询与加载期对账）。包侧 `ModuleManifest` 仍是数据；壳内 `ModuleRegistration` 静态登记实现绑定、附注提供者与面板键，`RegisteredModule` 是两者的运行期视图。`humanlike-memory/memory` 与 `humanlike-default/learn` 已迁入，其余模块保持旧路径。加载期对账覆盖缺实现、附注提供者不指向本模块实现、重复模块 id / 面板 id / 面板键 / 附注提供者；memory 的面板 id、开关键与附注绑定改由注册表查询，行为与迁移前一致。
- FFA 安装配对与内容分发（#33）：World 内置配对客户端（begin/prove/poll/confirm/release/status）与 `ffa-pairing` 面板。Hub 基址可配且先规范化（主机小写、默认端口与末尾斜杠去掉）；`issuer` 永远严格等于 `https://ffahub.net`；`expiresIn` 按协议封顶五分钟；`deviceId = sha256(十六进制 adminKey)` 与参考实现一致，adminKey 不保留、不上送。
- 安装凭据只在面板显式确认后经 `ctx.storeSecret` 写入宿主密钥（明文 `.env` 0600），值是恰好六字段的紧凑 JSON；主体先 trim 并拒绝空白；保存前复核当前 serviceId/audience；解除配对先中止在途请求、递增代次，再写墓碑值。浏览器端在解除或终态失败后清空本地短码/待保存授权，联网同意改为复选框并在每次动作后复位。
- 联网守卫与语料导入共用 `src/net/`：地址分类按字节（含 IPv6 内嵌 IPv4）、DNS 解析也在超时赛跑内、请求前后各核对一次、禁重定向、超时、字节上限、不重试。`serviceFetch` 先过总开关，非 2xx 作为 `ok=false` 返回；`hub_not_found` 改名为 `not_found`。
- `corpus_import_ffa` 新增 `service` 入口：用安装凭据请求配置的内容服务基址下的相对路径（`network.fetch`）。
- 授权升级按权限差异逐条迁移（#32、ADR 0005）：包升级/替换时，A 级授权在工具仍存在、范围仍是同一会话、未过期且所需权限没有新增或扩大时迁到新版本键下，`expiresAt`、级别、范围与单调锚点原样保留；新增/扩大权限只让相关工具重问，权限缩小或只改口风全部保留。B 级在新启用期重新确认，C 级单次令牌不继承，旧待确认请求一律作废。
- 同版本替换内置包不再整体绕过判定：目标版本键上的记录也逐条重判，B/C 与扩权的 A 作废，未变的 A 原地保留并更新模块身份。降级、用户包退回内置包（即使版本相同）一律不迁移、旧授权全部作废。
- 迁移只认当前已安装版本的键：更旧版本的遗留记录直接作废，不拿 `moves` 里的旧键把旧授权复活到新版本下；目标键已有等价授权时跳过并计入 `skipped`，不覆盖用户后来授予的记录。
- 一次原子落盘（迁移与批量撤销共用写入口），失败时文件与内存都不变；运行中迁移失败会在下一次刷新重试，重启期间完成的升级不会凭空补迁（fail-closed）。
- 确认令牌的绑定摘要纳入迁移模式与 kept 的旧键/模块身份：拿提案与令牌也不能把应重问的授权塞进保留。
- 授权面板的迁移报告改由壳下发逐行文案（保留/重问/原因/不迁移），浏览器端不再自己重拼条数；void 模式显示真实文案而不是 0/0。
- 模块扩展（#36）：`when` 支持 `{all, any, none}` 布尔树（可嵌套，空数组按数学语义），`unless` 仍是数组；模块可声明 `reads`（面板值进 `{{panel.key}}` 与只读 `ctx.panel`）与 `requires`（依赖未挂载则本模块不加载，成环校验失败）。共享校验器、规划器、壳与工坊同一份实现。
- 受审代码与清单（#36）：包内文件分为数据/代码/脚本/沙箱 UI，二进制与程序拒绝；bundle 的 `manifest.files` 记录每文件类型、sha256 与大小并逐项核对；代码/脚本必须显式声明。
- 作者签名与 TOFU：Ed25519 签名覆盖规范化清单，未签名代码包默认拒绝；公钥首次确认后固定在 `reviewed-trust.json`，变键醒目重确认；验证后复核哈希。
- 受审代码入口守卫：realpath 前缀、拒符号链接越界与二进制、模块说明符不得经 node_modules 或 URL 逃出包目录、每次 import 前复核哈希、只传只读 panel 上下文（不含 secret 与 env）、失败 fail-closed。
- 隔离级别：脚本包安装时选 worker（默认）/ 子进程 + Node 权限模型 / 阻断，按「包 id + 内容哈希」保存；worker 措辞逐字写明「不隔离文件、网络、密钥」，子进程只宣称实际挡住的且不挡网络，env 白名单清洗。
- UI 沙箱：浏览器端提供 `createFrame`（真 iframe：`sandbox="allow-scripts"` + `srcdoc` + CSP，消息按 `event.source` 与 schema 校验，不按 origin 白名单）；当前没有包 UI 的执行点，任何接入都必须用它。规则与共享 `sandbox.ts` 由测试逐项对照，防两份实现漂移。
- 修复测试夹具：旧档导入回滚用例的设置授权记录与台账使用同一个手动时钟，不再因真实时钟写出的 `expiresAt` 超过 A 级 TTL 上限而被丢弃。

- Playbook 导入四源（#29）：`PackManager.planImport` 支持本地目录/文件、粘贴文本、网址与 FFA 信封，四源之后走同一条管线（共享 `parseBundle` → `validatePack` → 包身份与元信息一致 → 同 id 覆盖策略 → 预览令牌 → `apply` 安装）。`plan(目录)` 保持同步与原行为。
- 网址导入复用 corpus 的网址守卫（只 http/https、拒内网与 localhost、解析后再核、逐跳复核、超时、字节上限、不重试），并要求入口注入 `fetch` 端口、B 级授权端口与私人原话核对端口；缺省一律 fail-closed，零请求，不摸全局 fetch。
- 包根元信息 `author` / `credits` / `license` / `homepage` 进共享 `Playbook` 类型与校验器（字符串或字符串数组、长度与项数上限、去重保序）；随壳分发的七个包声明 `author: HorizonCloudy`、`credits: [HorizonCloudy, ALonT1]`。
- 单文件 bundle 的构建、解析与核验移到共享包 `humanlike-playbook-schema`：壳导入与工坊导出用同一份实现（含纯 TS sha256，不依赖 node:crypto）。

- 度量与验收脚本（#26）：`scripts/metrics.ts`（CLI）在固定合成场景矩阵（私聊、群聊多发送者、工作、引用、闲聊、无关技术请求、长会话、包切换、写权只读窗口）上驱动壳，先打印命令、最后打印退出码，每项指标旁给口径。`scripts/` 不随 npm 包发布，命令只在仓库检出里跑。
- 指标口径：误触发率与漏挂率分开（误挂/期望、漏挂/期望）；总 token 含每轮工具目录与首轮冷启动；缓存命中每期首轮不计，并按 ADR 0004 进闸门；P95 只计 push+render+list+exec；越权读取必须为 0；只读写入尝试必须为 0，附注续挂逐条核对渲染为 null。
- 越权探针包住整个运行期的 `host.store`（壳自己的读取与实现的 `ctx.store` 是同一个入口），grep 的 `senderKey` 也检查；既无发送者键也无会话键的事件单独报数、不算越权。负例覆盖越权读、返回事件会话越界与只读期真实写入。
- 写权场景进日常测试：B 级写工具经真实「请求 → 面板确认」授权；可写时写工具真的落盘，只读窗口里 exec 被拒、不落盘、附注渲染为 null。
- 结构：度量库拆为 `scripts/metrics/{metrics,baseline,report,scenarios,harness,probe}.ts`，`test/metrics.test.ts` 只导入库模块；挂载行渲染/解析收进 `src/world.ts` 的唯一实现，解析复用共享 `PACK_ID_PATTERN`。
- 旧版对照：有基线才逐项对照并给结论（不改变退出码）；文件不存在、JSON 解析失败与格式无效分别报告。

- 家族包 humanlike-humanizer（#21）：16 类 AI 腔特征统计、按「谈话 × 模型家族」的口风档案与一行校准附注。零工具（纯提示词模块）、零模型调用、零联网；面板 `humanizer` 与浏览器端 mount（snapshot/setScene/setRetention/setMinSamples/setMaxTells/setBudget/reset/prune）；数据在 `state/humanlike-humanizer/humanizer/profile.json`，只存统计值、谈话键与模型名，不存原文。
- 正确性：原生 QQ 的 `qq.self` 并入 `isSelfAuthored`（单一来源，口风只保留附注排除与主动联系限定）；谈话键从目标会话（`conv`/`target` 对象或字符串、入站发送者键）派生，出站的 bot 账号不再当谈话键；`sessionKeyOf` 解析对象形式的 `conv`；有界窗口循环消化积压，游标不再跳到末尾；分句支持英文句点（小数与省略号不误断）；模型家族按事件取，不整批套当前值。
- 隐私与档案：维护读全库新事件但只采自己的回复；档案中认不出的条目原样保留并报告、超长谈话键不再被截断丢弃；面板快照过滤超期档案但不写回；保留期、容量淘汰、按谈话/家族/全部删除同一份实现；面板文案改成真实范围（档案含谈话键与模型名，不含原文）。
- 结构：`humanizer/profile.ts` 拆成 `family.ts`/`archive.ts`/`hint.ts`（`profile.ts` 只做出口）；句长节奏、单行清洗（移入 `util.ts`）、计数/权重清洗、删除、夹取各只有一份；`HintOptions` 五件套收成 `HintSettings`；EMA 魔数具名；`describeAnalysis` 删除（无消费者）。
- 附注提供者独立成概念：`RegisteredTurnNoteProvider` 不要求 `run`，不进工具实现表；共享包新增 `BUILTIN_TURN_NOTE_PROVIDERS`，工坊因此无法把它绑成永远失败的工具。模块级附注只在模块零工具时回退；启用模块即同意，写进 `module.yaml`/`fields.yaml`。
- 面板与壳：五个家族面板环境抽 `familyPanelEnv` 共用；`panelPortOf` 直接赋值，删掉 `as never`；包/模块身份收进 `HUMANIZER_DESCRIPTOR` 与 `humanizerModuleKey()`；加载期对账循环合并；`refreshHumanizer` 复用 `planFor` 的挂载计划；口风面板进 `webUi` 声明与 `client.js`。
- 家族包 humanlike-corpus（#20）：语料导入（本地、网址、粘贴、FFA）、BM25 段落召回、口风统计与梗词候选。九个工具、面板 `corpus` 与浏览器端 mount；数据在 `state/humanlike-corpus/corpus/index.json`；零模型。
- 安全：内网判定按解析后的字节做（IPv4 映射/兼容 IPv6、NAT64、6to4、Teredo 内嵌 IPv4 与 `fec0::/10` 都不放过，`HOSTED_DEVICES` 改名 `LOCAL_HOSTNAMES`）；私人原话核对前先百分号解码（最多三层）；FFA 信封的 title/origin 按上限截断；单次导入上限对四种来源统一执行；请求前检查中止信号，`text()` 与 abort 赛跑；拿到响应后再解析核对一次（TOCTOU 残余风险写进文档）。
- 正确性与隐私：版本不符时保留原档并拒绝写入；`corpus_terms` 区分空库与查询无匹配；先清理保留期再核容量；四种导入统一声明 `state.write.corpus`；每条来源记导入者，导出/删除只作用于自己导入的部分（召回仍共享，README 写明折中理由）；面板 RPC（snapshot/setScene/setRetention/setBudget/maintain）补齐场景、保留期与预算的写入面。
- 结构：`corpus/import.ts` 拆成 `text/local/url/ffa.ts`；口风统计与梗词挖掘拆成 `style.ts`/`terms.ts`，香农熵移进 `shared.ts`；四种导入收进 `runImport`，读写路径分别有 `openForRead`/`openForWrite`；保留期过滤抽 `pruneTo`，附注窗口用 `scanWindowOf`；`CorpusDoc` 改名 `CorpusParagraph`（字段 `paragraphs`，状态版本 2），墓碑改判别联合；来源/段落 id 由 `sourceIdOf`/`sequenceOf` 一对函数管理；`RetentionWindow` 收拢保留期参数；场景判定由 `sceneMatchOf` 一次给出；测试夹具改用 `familyPackHarness`。
- 家族包 humanlike-emotion（#19）：八轴情绪、事件归因、按人衰减与情绪记忆。四个工具（`emotion_now` / `emotion_feel` / `emotion_recall` / `emotion_forget`）、面板 `emotion` 与浏览器端 mount；数据在 `state/humanlike-emotion/emotion/index.json`；零模型调用、零联网。
- 隐私与作用域：`emotion_forget {all}` 只删当前作用域可见的记录（含无 `personId` 的会话记忆），工作场景只清群级，身份不明时给明确回执而不是抛错；按人感受只在本人私聊、非工作场景、且是当前唯一发言人时读写，不自动把情绪算到对方头上。
- 正确性：保留期清理不写墓碑；写路径按最近活跃/样本数裁剪按人上限；导出上限 200 条并说明；检索有最低相关度，空查询与不相干查询不再凑数；delta 0 不刷新衰减起点、不加样本、文案如实；场景预设同时裁静态正文；坏档时附注跳过并标记，工具路径仍报错。
- 结构：八轴规格/衰减/档位/活性与 feeling 共用 `implementations/axes.ts`；作用域、场景、按人可见、预算/保留期夹取、按行截断与 social 共用 `shared.ts`；家族包测试夹具参数化为 `familyPackHarness`；`compareId` 改用 `util.compareCodePoints`；`AXIS_KEYS` 由规格派生；导出类型命名 `EmotionExportBundle` / `EmotionRetentionReport`；`emotion_recall` 删掉未使用的 `person` 参数。
- 家族包 humanlike-social（#18）：社交画像、梗/黑话与审核队列。九个工具、面板 `social` 与浏览器端 mount；数据在 `state/humanlike-social/social/index.json`，单装 social（没有 memory 包）也能用，检索走共享层的 BM25 关键词模式，零模型调用、零联网。
- 隐私与正确性：按人的画像/词条/审核项只在本人私聊可见，工作场景与群聊（哪怕只有一个发言人）都不列；工作私聊的 `social_recall` 不再带出本人画像；群内部梗只收群作用域条目。
- 删除彻底：群聚合从按人分开的成员贡献重算（词频、风格、消息数、摘要），上限淘汰与保留期清理走同一条删除路径；保留期覆盖风格卡与词统计；按人导出不再截断 JSON。
- 作用域与预算：`social_stats` 只报当前作用域的计数；注入预算把标题与首行一起算进硬上限；保留期上下限在工具与面板之间共用同一对常量。
- 面板：`social` 面板新增浏览器端 mount；面板键收成 `SocialPanelKey` 联合类型，模块开关（`social.enabled`）只能走 `setModule`；工具参数越界改为拒绝（不再静默夹取）。
- 风格卡由统计写入（人/群各一张）；谈话键与 `channelKind` 改名，`ScopeKey` 判别联合统一解析/格式化；BM25 移到共享层 `implementations/bm25.ts`；面板参数校验与 memory 面板共用 `panel-args.ts`。
- learn（默认包）：满额改为拒绝新条目（回执 N/M、按 `at` 的最早 5 条、相近条目与合并/删除指引），不再静默丢最旧；`force` 不越过满额，同 kind 同 key 的更新不受影响。`Note` 新增可选 `canonical`/`source`：recall 显示，更新省略时保留，`null` 显式清空（空串与超长直接拒绝）。同主题 key 归一化（NFKC、小写、去空白、保留标点）：完全相等硬拦且 `force` 可越过，互相包含只提示；同 kind 同 key 原文仍是覆盖，不同 kind/写法时文案明说不会覆盖。person 笔记对照同包 affinity 档案（`ImplementationContext.personProfile` 只读端口，`personId` 归一化）：档案已有字段硬拦且 `force` 不越过。新增 `learn_forget`：同 key 跨 kind 必须给 kind，非法 kind 报错，key 归一化比较。
- 家族包 humanlike-memory（#17）：图片模式与文本记录同一条索引。有字节时内容哈希是 sha256 前缀，没有解码器/字节时退回上下文哈希；标签来自显式 tags、表情与旁边文字，不做 OCR、不做 CLIP，不存像素本体。`ImplementationContext` 新增只读 `blob` 端口（只解析已有附件句柄，不提供保存入口），自动选图只认当轮来信的附件。
- 关系向量：人物整体质心与分面质心（style/topics/emotion/humor/stickers）、关系边（同群、回复链、@、共同梗，只存可解释计数与证据）、ISO 周快照与 drift 提示（最近关系变冷/变热、互动变多/变少、话题漂移）。记录先按 id 排序再累加，重建幂等。
- 审核队列：新提取的画像/梗/关系候选先入队，面板批准后才进当轮附注，拒绝的不进；同 key 不因新证据重排，已处理的不能再改口。注入按作用域过滤：工作场景整段不注入，群聊不带别人的私聊印象。
- 维护面板 `memory`（`webui/client.js` + 面板 RPC）：后端状态、语义搜索与过滤、详情/固定/删除/邻域、人物向量表、关系边列表、审核、重建/压缩/导出/导入/清空；参数逐项校验，写方法过写权闸。
- 按人导出带图片、人物元数据、关系边与审核候选；导出/导入共用一份带 format 与版本的 `MemoryBundle`，导入恢复 records/review/tombstones 并从记录重建派生索引；按人删除把它们一起清掉，删除后不可检索。面板固定项不参与上限淘汰。
- 家族包 humanlike-memory（#16）：文本记忆闭环（写入、检索、注入同源）。默认 hash 嵌入（纯 JS、零模型调用、零网络），向量模型 id 带特征版本（`hash-v2-384`）：算法升级后旧档不混用，并按版本/维度/模型不符说明丢弃原因。
- 两个键分开口径：宿主会话键（`ToolCallContext.role` / 附注 `sessionKey`）只用于授权与回执；记录归档与作用域用发送者键派生的谈话键（群 `group:<id>`、私聊 `private:<人>`），工具写入的会话与附注读取的会话一致。当轮附注的读取按本批来信所属会话判定授权，不借用别的会话的常驻授权。
- 作用域：私聊按人跨会话；群聊群级 + 本群内当前发言人；工作场景只给群级，附注与 `recall`/`stats`/`inspect`/`forget all` 同一规则。`ImplementationContext` 新增当轮触发事实 `triggers`。
- 隐私与正确性：入库正文压成单行并脱敏（密钥、邮箱、链接、证件号、手机号、长数字），注入、导出与状态文件都不含原文；墓碑带作用域字段并按作用域统计；上限淘汰后确认新记录仍在，不在就如实回「没留下」；保留期在写入与面板维护时清理（记录、审核、人物向量、关系边、周快照）；`memory_inspect` 按 id 回正文（带长度上限）；`memory_forget all` 明确为「私聊按人跨会话」。
- 记忆实现拆成 `src/implementations/memory/{embedding,store,scope,retrieve,note,tools}.ts`，`memory.ts` 只做出口；本地词典与主动联系实现移出 `registry.ts`。

- 旧配置与旧档一次性导入（#15）：`LegacyImporter` 只读 `<botDir>/config.json` 的 `worlds.humanlike` 段与 `<dataDir>/humanlike/` 旧档，只写新命名空间（设置文件的 panel/modules 段与 `humanlike-remake/import/humanlike/` 副本），旧目录与旧配置段一字节不动。
- 三步流程：`previewLegacyImport` 只读列出映射项、模块选择、文件摘要、冲突与不导入项（real/learn 敏感数据单列）并发一次性令牌；`importLegacy(token)` 核对来源指纹后先写快照再逐项写，每个写点复读写权；`rollbackLegacy` 按快照恢复原字节。
- 显式关闭项（false）原样导入、不被预设矩阵覆盖；缺失的模块键不写；preset/rpBoost/customPrompt 按旧世界口径映射（养成台提示词优先，布尔 rpBoost 有提示词时映射 append）。
- 中途失去写权或写盘失败：停止、保留现场（已写部分 + 快照）、可回滚，不自动重试；同一来源重复导入幂等，来源或导入后设置变化则明确拒绝，先回滚再导入。

- 八预设与面板（#14）：`src/presets.ts` 是矩阵与策略的运行时唯一实现，声明式副本见 `packs/humanlike-default/panel/fields.yaml`。light_chat 无子模块；roleplay 为 voice、feeling；daily 为 affinity、life、together、pulse、feeling；autonomous 再加 mind、clock；custom 初始五项；companion、strong_model 同 custom 初始（strong_model 关闭内置语感）；group 为 affinity、learn、life、pulse。
- 预设只改变有效选择，不写回独立开关：`modules` 段的显式值一个都不改，切回 custom 原样生效；显式关闭永远优先（矩阵选中的模块被明确关过也不挂载），显式开启不能加回矩阵之外的模块。旧档的 preset 值与布尔 `rpBoost`（true → use；有自定义提示词时 → append，不静默丢弃；false → off）原样映射，未知预设按 custom、未知 rpBoost 按 off。
- 面板非开关值存进壳设置文件的 `panel` 段（按包分层，ADR 0003）：preset、rpBoost（use/append/replace/off）、customPrompt（≤3000 字）、migrateLegacyData（只记录选择）、compactTools（旧配置兼容）、costPreview（成本预览开关）。首次启用且无旧配置时：custom、rpBoost=use、compactTools=true、migrateLegacyData=false、customPrompt 为空。
- 切换预设必须「预览 → 确认」：预览列出模块与工具的增减、数据留存、网络与后台行为变化并发出一次性令牌；确认后只保存预设；撤销回到上一次预设。成本预览按有效选择统计模块/工具与近似 token。
- 新预设的隐私策略：light_chat/roleplay/daily/autonomous 不提供联网查词、本机观察与口风采集；light_chat/roleplay/daily 还不提供主动联系与闲置唤醒。被策略拦下的工具不进 list、不进授权面板、不登记待确认；已登记的主动联系意图在安静预设下不再发送。
- 默认包面板默认值改为 custom 初始五项：voice、feeling、clock、learn 与 real 默认关闭，由预设或手动打开；面板新增 preset、rpBoost、customPrompt、migrateLegacyData、compactTools 字段。
- 共享 schema 的包根新增可选 `style` 引用（基础语感文件）；壳按 rpBoost 模式决定用不用它、以及自定义提示词怎么并进去。默认包 `style/base.md` 是基础语感，`always.md` 只留常驻硬规则。

- 默认包 humanlike-default（#13）：voice、feeling、clock、learn、real 五个模块绑定预审实现并写明提示词；每模块正例与反例都有测试。
- 模块开关按面板默认值：壳按「设置文件显式值 → 包面板 `default` → 启用」判定，`real.enabled` 的 `default: false` 真正生效（此前只写在 fields.yaml 里）。
- `time_related` 进共享触发词表：当轮归一化识别时间词，clock 改为 `when: [direct_request, time_related]`，技术请求与纯陈述不再注入时间。
- learn 联网走壳注入的网络端口（生产全局 `fetch`）：https 允许清单、8s 超时、不重试、不跟随重定向、64 KiB 响应上限；私人内容核对在无法核对时 fail-closed，不跳过。
- real_env 给出最小真实观察（系统/架构/内核）；real_desk 在没有窗口/进程入口时明确说读不到；real 用 `unless: [scene_group]` 硬性排除群聊。
- feeling 闲置唤醒检查最近来信时间：不足 30 分钟拒绝登记；上下文新增 `lastActivityAt`（来自当轮信封时刻）。
- voice 采集回执只报真正新增的句数；voice/learn 的状态明确写成跨会话长期资料（按包共用，不按会话分区）。
- feeling/pulse 仲裁规则收进 always.md 一处；feeling 的 why 真的在 `feeling_now` 里读出来；轴键改为封闭类型并过滤旧档里的未知轴；wake 先去空白再算事件键。
- learn 的 `why` 参数删掉（没有读取方）；`learn_recall` 区分「没有记录」与「这个类别没有记录」；按会话读事件库的边界校验收敛到 `scanSessionEvents`。
- clock 的日期/钟点改从共享 `localParts` 取，不再重复一套 Intl。
- 默认包 humanlike-default（#12）：affinity、life、together、mind、pulse 五个模块绑定预审实现并写明提示词；custom 初始五项、逐项停用、群聊/工作场景裁剪都有正反例。
- 模块状态改存 `<dataDir>/humanlike-remake/state/<包 id>/<模块 id>/`（`moduleNamespace` 构造，段名复用 `PACK_ID_PATTERN`）；包升级沿用、卸载不删档。
- 面板新增 `modules` / `setModule`：模块开关按包分层（`moduleSwitchKey`），切包不沿用上一包；`setModule` 只改 `modules` 段，授权记录原样保留；台账读不了时面板报错，不显示成全部启用。
- 交情身份收紧：person/group 只认当前会话实际发言人与当前群（`ctx.speakerIds` / `ctx.senderKeys`），引用者、同名者、别处的人不误记；读路径按会话隔离。时间取 `ctx.now`，删掉永远为 0 的「聊过 N 句」。
- 共同经历：作用域键改结构化 `[会话, 发言人]`（不再用 `|` 拼接）；记录区分陈述/承诺/猜测；话头可 `revise` 改期修订，不只追加或结案；提醒里带出已结话头的结果。
- 心力：回执不再报精力百分比与剩余分钟；重要日子带编号并可按编号删除；「不替代长期关系」写进提示词。
- 作息：绑定 `builtin.proactive_intent`（`life_contact`），主动联系只登记、由壳调度；提示词写明不猜别人在线。
- 惦记：`kind` 区分自己的念头与受托提醒；同一件事不重复登记；到期只在正常对话里提，不绕过权限。
- 五个默认模块的权限统一进共享 `BUILTIN_IMPLEMENTATIONS`，壳与工坊同表同结果；删掉壳内第二张权限表。
- 默认包面板只留真正生效的 `enabled` 五项；`tests/cases.yaml` 去掉壳里不存在的 `preset: custom`。
- `isWorkRequest` 的英文标记加词边界：sci-fi、different、commitment 不再误命中；补直接单测。
- 默认包实现共用 `loadState`/`saveState` 与字段清洗；交情档位不再每次排序；清掉只写不读的字段（共同经历的 who/at、惦记的 createdAt、作息的 updatedAt、心力的剩余分钟）。
- 浏览器端产物修掉一行两语句的格式事故，并补上面板 `modules` / `setModule` 的说明。
- 主动联系调度（#11）：壳统一实现静默时段、间隔、每日额度、婉拒退避与去重，包只经 `builtin.proactive_intent` 登记意图；`ProactiveScheduler` 是唯一持有 `pushEvent` 的地方。
- 意图记下登记时的启用期、授权级别与会话；发送前复核，撤销、过期、宿主重启、包升级/卸载后旧意图一律不再发送。没有当前挂载包时 fail-closed。
- 预留、推送与回执落盘前后都复读写权；推送前失去写权就不推送（保留 `unknown` 预留记录防重发），推送后失去写权则保留 `unknown` 回执。
- 意图登记被拒（重复、队列满、台账不可写）按失败回执返回，不再伪装成功；婉拒也占事件键并留下 `declined` 记录；已提醒键不再按上限淘汰最旧项。
- 配置读取拒绝显式 `null` 与未知键；台账里解析不出的时间/日期字段拒绝整份；`defaults()` 深拷贝嵌套的 proactive 段。
- 启用期代次绑定 pump：`stop`/`start` 期间旧代次不再推送；同一时间只跑一次 pump，不排队。`active` 默认 `false`，由 `start` 显式进入启用期。
- 面板 `feedback` / `cancel` 统一返回 `{ok, text}`，浏览器端按 `ok` 显示成功或错误；主动联系面板不再重复取 `state`/`pending`/`history`。
- 主动联系事件类型改由 `WORLD_ID` 拼出；proactive 模块拆成 types/config/state/declaration（另有 view），面板方法改为带写标记的方法表。

- 写超时与回执查询（#10）：回执账本 v2（状态 `running`/`succeeded`/`failed`/`unknown`、创建/更新时间、摘要、结果正文），工具身份改用 `ToolRef`，面板列表从回执派生。
- 执行前先落「执行中」，成功/确定失败/结果未知各有终态；超时、中止、失去写权时按结果未知中止，不重发副作用。
- 去重不只看 `operationId`：同一去重键（同内容）换新 id 也会查回执，成功直接复用，未完成/未知拒绝并让人工核对。去重键改用会话 id，不再用展示用的范围标签。
- 回执重放移到挂载、授权与中止检查之后：撤销授权或卸载后不返回旧结果。
- 回执账本先写盘、成功后才改内存（写盘失败不留幽灵 running）；读错误不再永久缓存（修好文件即恢复）；上限只淘汰终态，`running`/`unknown` 永不淘汰。
- 失去写权时持久化回执记成 `unknown`（不是停在 `running`），面板与重启后语义一致。
- 并发重复投递共用一次执行，每个调用仍与自己的中止信号赛跑。
- C 级令牌在「执行中」回执落盘、最后一次写权复读之后才焚毁；前面的检查失败时令牌保留。
- 回执生命周期从 `world.ts` 收进 `operation-journal.ts`：`world.ts` 只编排入口；状态策略表（标签、可否重试、重放文案）在 `receipts.ts` 单一来源。
- 回执面板 `receipts`：`state` / `recent` / `get`；`get` 的结果正文与错误可展开。面板与授权面板共用状态行/RPC 包装。
- 本地词典删掉不可达的中止分支：中止由壳统一处理，实现不再返回成功形状。

- 包覆盖与升级（#9）：内置包（`<packageDir>/packs`）与用户包（数据目录）分开；同 id 默认内置优先，只有 `overrides.json` 里显式批准且内容指纹一致的用户包才替换。
- `PackManager` 两步式服务：`plan` 只读预览权限/工具差异（新增、移除、扩大、缩小与工具变化）并返回确认令牌；`apply` 核对令牌与包快照后才写盘。同 id 覆盖内置包默认拒绝，版本相同不算升级。
- 替换/升级成功后按包 id 让旧授权失效、旧待确认请求作废；拒绝或取消不改任何文件。`AuthorizationLedger.revokeWhere` 一次撤销一组授权。（#32 后改为按权限差异逐条迁移 A 级，`revokeWhere` 已删除；见 Unreleased。）
- 包覆盖审查修复：`apply` 改为可回滚提交（先 staging 并复核，再备份、按「旧授权/待确认 → 替换台账 → 包目录 → 清理」提交；失败反向恢复）。`ok:false` 不带 `partial` 时保证无文件改动；回滚失败才返回 `partial` 与恢复步骤。
- 确认令牌改为服务端一次性 nonce（内存、5 分钟过期、消费一次即作废），重算/伪造的令牌被拒；`plan`/`apply` 明确只供面板 RPC，不给模型。
- `PackManager` 的写权守卫、授权台账与待确认队列改为必填依赖；每个写点前复读写权；先 realpath 守卫再建目录。
- 替换台账记录内置包版本与指纹：内置包升级后旧批准失效，必须重新预览；`overrides.json` 改用 `formatVersion`/`packVersion` 并校验 semver 与指纹格式。
- 版本比较改为严格 semver（预发布、数字段按规范，不再 `parseInt||0`）；`plan`/`apply` 校验工具 id 字符集；当前包清单 id 必须与请求 id 一致。
- 同 id 用户包被内置包挡住时，`list` 与面板状态灯显示原因与替换入口；已批准的用户包校验失败时不静默回退内置包，报错并给出恢复办法。
- `loader` 路径守卫与「内置胜出」返回块收拢；`diff` 删掉无用字段与中间人；`tryVoidWhere` 返回 `{removed,error?}`，需要作废必须成功的调用方据此中止。

- 三级授权（#8）：A 会话级、B 启用级、C 逐次。级别策略只有一张表（`src/authorization/levels.ts`）：排名、TTL、待确认寿命、范围种类、是否免重问、用途文案。权限 → 级别的映射也在这张表里，未知权限最严；`maxLevel([])` 返回 C，不再 fail-open 成 A。
- 授权范围改为判别联合 `{kind:'session'|'enablement', …}`；授权键改为结构化 JSON 编码，替代可碰撞的 `|` 拼接；工具 id 的字符集在加载期与建键时检查。
- 包与工具身份统一为 `PackIdentity` / `ToolRef`，台账、待确认队列、授权目标共用，不再各拼一份字段。
- 启用期（enablement）在 `start` 生成、`stop` 失效；B 级范围与 B/C 的单调过期锚点都绑它，同一进程 stop→start 也是新启用期。
- A 级有生产授权入口：待确认队列可确认 A 请求，面板 `grant` 可直接授予（显式会话范围 + TTL，按 A 级封顶，只接受 A 级工具）；`exec` 无授权时返回待授权回执，不是永久拒绝。
- 授权面板可达：`webUi()` 声明 `authorization` 面板，随包提供预构建的 `webui/client.js`（待确认、确认/拒绝、授权列表、撤销、A 级授予、导出备份），manifest 声明 `webUiClient` 并带进 `files`。
- 未授权模块不再挂载或注入提示词；`list` 把未授权项单独标为「待授权」，不当作可用能力。
- C 级令牌移到最终写权检查之后、执行之前焚毁：写权被切走时令牌保留，恢复后仍可用。
- 待确认队列每次操作重读文件；过期同时看墙上时钟与单调锚点；确认/拒绝/执行共用同一套状态检查。`markConfirmed` / `deny` 落盘前补写权守卫。
- 授权台账契约统一：读方法只看快照，写方法各自 refresh → 守卫 → 落盘成功后才更新内存；`isGrantLive` 只判时间，身份匹配由键查找或谓词完成。
- 面板方法分派收敛到 `AuthorizationService.invoke`（含 `grants`、`grant`、`export`）；`authorization.ts` 拆成 `authorization/{levels,scope,panel,service}.ts`。
- 测试夹具合并到 `test/helpers/grants.ts`（包 id/版本、工具、级别、范围、时间参数化）；新增只读 confirm/deny、A 级 RPC 授予、队列外部改动、待确认单调过期、C 令牌保留、B 启用期、未授权不注入、面板产物等用例。
- 写权互斥（#7）：`writerBlocked()` 统一判定，`preflight`、`start` 与每个写点前（`exec` 入口、实现调用前、回执、授权台账、事件推送）都复读 `worlds.humanlike.enabled`；只读时同时停写、停注入（`envPromptVars()` 返回 null、静态前缀不更新）、停推事件。
- 在途写：检查通过后写权被转走时，未执行副作用就拒绝；已执行则回「结果未知」，不回滚、不重试、不落回执，并记内存去重标记（operationId + 去重键），同一 id 重试只回人工核对。
- 写权面板：徽标显示持有者（重制版/旧世界/未知），状态灯给切换方式与只读原因。
- 写权判定、文案与面板映射收敛到 `src/writer.ts`（原 `legacy.ts` 并入）；`world.ts` 只调用。
- 测试补齐两种启用顺序、切换瞬间的在途写、阶段注入复读、带回执完成、只读停注入/停附注、授权台账 grant/revoke 守卫与面板持有者映射；`LegacyGate` 三态口径不变（段缺失=未启用，段存在但形状不对=未知并 fail-closed），README 写明这是对契约的解释。
- 当轮事实按会话分区（`TurnContext`）：`list` / `exec` 只取当前会话的那一份，多会话不再串用；切包、游标回退、无来信批次、断开宿主都会清空。
- 引用与本人正文：去掉引用的全部出现；引用被截断/找不到/只剩括号时不把整段当本人正文。`direct_request` 不再因私聊放行，也不再认裸的「呢」「吗」「什么」。
- 本地词典：按当前会话的发送者键过滤，排除早先的提问与 bot 自己的事件；历史上界为开区间，缺省时拒绝读取；先过滤历史窗口再截断。
- 样包改为 `packs/idiom-session/`（与共享样例 `idiom-local` 明确区分）：去掉不可达的 `unless: [quoted_only]`、没有解释器的 `tests/cases.yaml`，输出声明改为真实的 `{text: string}`。
- 测试脚手架抽到 `test/helpers/world.ts`：包根、工具调用与附注消费只有一份；授权台账夹具从 `ShellSettingsFile` 派生。
- 初版壳：`humanlike_list` / `humanlike_exec` 两个工具。
- 从数据目录加载 Playbook 包，realpath 前缀守卫，静态校验后挂载。
- A 级授权台账（设置文件 + 内存）与最小回执去重。
- 双写权最小检查：旧世界启用位读不到即 fail-closed。
- `turn_event` 通道：随轮投递的延迟附注（piggyback），零工具调用的一轮也能拿到触发模块正文；没有新来信或没有命中时不投递。
- `tool_receipt` 通道：模块详细正文随 `humanlike_exec` 回执按需返回。
- 极简纯提示词包夹具（无工具、只声明 `turn_event`）。
- 引用了当轮无法评估的触发词（如 `history_only`）的模块不再挂载，并在目录里说明原因；此前 `unless` 永不命中等于放行。
- 当轮附注：一批多封来信合并事实；游标不越过尚未投递的事件；重挂后旧队列项不重复投递；长积压从末尾按 limit 读取。
- 随包分发的只读样包 `packs/idiom-session/`：本地查梗模块（`direct_request`、`turn_event` + `tool_receipt`、`builtin.local_dictionary`、面板开关 `lookup.enabled`）。
- 来信归一化补上引用与本人正文：`direct_request` 只认带问句/请求标记或 @ 的正文，`quoted_only` 在整批只有引用时成立。
- 工具入口按会话取当轮触发事实；没有该会话的上下文时用无上下文词表（fail-closed）。
- 本地词典只查当前会话、本批来信之前且不是早先提问的内容；未命中明确回「本地没查到」，不推断词义不存在。
- 壳内往返测试（导入、启用、授权、触发、执行、返回、重装后档案仍在）与反例（只引用、普通闲聊、模块关闭、包未启用、未授权、跨会话）全部走假宿主与合成词典。

## 0.1.0

- 首个开发版本，内容见上；发版时整体归入 0.1.0。
