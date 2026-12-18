# CHANGELOG

## Unreleased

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
- 替换/升级成功后按包 id 让旧授权失效、旧待确认请求作废；拒绝或取消不改任何文件。`AuthorizationLedger.revokeWhere` 一次撤销一组授权。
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
