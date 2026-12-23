# Cortico 目标版真实能力面

> 票：#71 · Wayfinder research（map #69）
> 核验日期：2026-12-23
> 结论版本：**Cortico v0.2.22**，commit `70d4be946119ba896eead05bf225c64e4948c9f6`
> 上游 `main` 与 `v0.2.22` 在核验时为同一提交；npm `cortico` 的 `latest` 也是 `0.2.22`。

**先回答版本不一致**：观察到的 `0.2.23` 与 `0.2.30` 是 **Coopanion 桌面应用**的版本号，不是 Cortico 的版本号。Cortico 上游没有 0.2.23 / 0.2.30 的 tag、release 或 npm 版本。Coopanion 通过 git submodule `vendor/cortico` 固定 Cortico 提交：`v0.2.30` 固定 `70d4be9`（Cortico 0.2.22），`v0.2.23` 固定 `cba606f`（Cortico 0.2.17）。因此**部署版契约按 Cortico 0.2.22 核**；本地源码参照 0.2.21（`ff80a1b`）是中间版本，不能当作部署版。核对方法与证据见 §2。

---

## 1. 能力表

> 版本列里的路径均为 Cortico 仓库 `src/` 下相对路径；符号行号按 v0.2.22（`70d4be9`）。人味路径均相对于本仓根。`Gx` 指向 §4 的缺口编号。

| 能力 | 版本、路径与符号 | 人味现有实现 | 拟新增封装 | 缺口与降级 |
|---|---|---|---|---|
| **版本与扩展契约** | v0.2.22 · `src/extensions/manifest.ts:23-27`（`EXTENSION_API_VERSIONS = { world: 6, provider: 6, bot: 7 }`）· `src/extensions/runtime.ts`（`cortico/*` → `src/*`）· 0.2.17 / 0.2.21 同为 `world: 6` | `packages/cortico-world-humanlike-remake/package.json`：`cortico.kind = "world"`、`cortico.api = 6`、devDependency `cortico: ^0.2.16`；入口 `src/index.ts` 默认导出 `WorldDefinition`；只导入 `cortico/core/types.ts`、`cortico/world.ts`、`cortico/core/language.ts` | 把 devDependency 钉到 `0.2.22`；`start()` 记录 `HostCapabilities` 成员探测快照（`storeAsync`、`withdrawPending`、`promotePending`、`pushCandidate`、`cognition` 等）；能力不足 fail-closed 或只读 | **G1**：`WorldContext` 没有宿主版本字段，`api: 6` 横跨 0.2.17–0.2.22，manifest 拦不住能力差异；只能靠存在性探测降级 |
| **`WorldDefinition` / `WorldContext`** | v0.2.22 · `src/world.ts:31-50`（`WorldContext<S>`）· `src/world.ts:52-72`（`WorldDefinition<S>`）· 完整签名见附录 A.1 | `src/index.ts:39-71`：`id` / `label` / `defaults()` / `preflight` / `create` / `describe`；`create` 传入 `ctx.cfg`、`botDir`、`dataDir`、`timezone`、`secret`、`storeSecret`；`packageDir` 自己用 `EXTENSION_ROOT`（`src/index.ts:24-27` 记录宿主 `packageDir` 是 bot 包目录）；不用 `ctx.persist` / `ctx.restart`；无 `configOptions` | `SettingsPort`：仅结构性变更才调 `ctx.restart()`；普通设置走 `ctx.persist` 或壳自有存档；把 `persist` 同步写回语义写进协议 | **G8**：`ctx.restart()` 走 `WorldAssembly.sync`，`cfg.enabled=false` 时会停表（`src/world.ts:531-541`）；`persist` 深合并、数组整体替换（`src/world.ts:184-191,601-609`），无变更通知 |
| **`World` 与生命周期钩子** | v0.2.22 · `src/core/types.ts:959-1008`（`World`）· 调用点：`src/core/loop.ts:418-424`（`onRunPhase`）、`635-652`（`onTurnEnded`）、`1639-1654`（`onEventsSettled`）、`1797-1833`（`onHandoffEnded`）· `src/core/core.ts:691-752`（mount / unmount） | `src/world.ts:480` `class HumanlikeRemakeWorld implements World`；只实现 `envPromptVars` / `tools` / `webUi` / `start` / `stop`；全仓未实现 `onTurnEnded` / `onEventsSettled` / `onRunPhase` / `onHandoffEnded` / `outputTap` / `shutdownVerification` | 在壳里统一挂钩子：`onTurnEnded` 清本轮暂态、`onEventsSettled` 核销回执、`onRunPhase` 只记状态、`onHandoffEnded` 补首个附注；`outputTap` 只在需要输出旁路时启用 | **G12**：`onRunPhase` / `onTurnEnded` / `onHandoffEnded` 只通知可见 World；`onEventsSettled` 只含本 World 事件；`World.outputTap` Core 不合并，由 Persona 合并（`bots/cormini/persona/persona.ts:857-872`），部署 Coo 是否合并**待核** |
| **`WorldHost` 完整签名** | v0.2.22 · `src/core/types.ts:721-789` · 运行时实现 `src/core/core.ts:508-631`（`makeHost`）· 完整签名见附录 A.2 | 实际用到：`pushEvent`（仅 `src/proactive/scheduler.ts:390`）、`pushDeferred`（`src/note-pump.ts:38`）、`store`（`src/world.ts:1139,1748,2459,4864`、`src/turn.ts:584`）、`modelFacts.model()`（`src/world.ts:1166`）、`blob`（`src/world.ts:2478`）、`log`；未用 `pushCandidate` / `drainPendingEvents` / `withdrawPending` / `promotePending` / `reportUsage` / `llmStalls` / `cognition` / `storeAsync` / `blobAsync` | `EventPort` 收口所有宿主调用（`emit` / `emitDeferred` / `withdraw` / `readSince` / `settle`）；启动时固化 `HostCapabilities`；不把 `WorldHost` 原样交给模块代码 | **G3 / G4**：`store` 只有同步查询；可选成员在 0.2.17 / 0.2.21 或引擎子进程缺失；运行时 `store` 对象还带 `append` / `onAppend`，但不在类型契约里，见 G3 |
| **工具 handler 实际上下文**（来源 / 会话键 / 发送者 / 当轮事实 / 取消） | v0.2.22 · `src/core/types.ts:237-258`（`ToolCallContext`）· 构造 `src/core/loop.ts:1233-1242`· 执行 `src/core/loop.ts:2285-2304`（`runToolHandler`）· 子进程 `src/world-engine/child.ts:340-352` | `src/world.ts:425-429` `sessionOf(ctx)` 把 `ctx.role` 当会话 id；`ctx.signal` 用于回执日志、联网、调试（`src/world.ts:2312,2326,2396,2410,2461,2476,2928`）；`src/turn.ts` 头注写明「事件信封没有 session id，`ToolCallContext.role` 是 Persona 的 session id，与事件没有公开映射」；当轮事实由 `computeTurnNote` 从 `host.store.range` 归一化后按 `sessionKeyOf` 缓存（`src/world.ts:1748`、`src/turn.ts:410-420`）；未用 `ctx.round` / `ctx.callId` / `ctx.queueExternalEvents` | `InvocationContext`：`{ sessionKey, sender?, conversationKey?, turnFacts, signal, round?, callId? }`；由壳在三个入口构造并传给模块处理逻辑；把 `ctx.signal` 转成模块取消/超时；`queueExternalEvents` 只用于流程期间取得的外部事件 | **G2**：宿主只给 `role`（Persona 的 session 声明 id，`src/core/loop.ts:1234`）、`log`、`callId`、`round`、`signal`、`queueExternalEvents`；**不给**来源、会话键、发送者、当轮事实；事件里无 session id（`src/turn.ts:9-13`）；`role` 与事件会话无公开映射，跨会话只能 fail-closed；子进程连 `signal` 都不传（`src/world-engine/child.ts:344-352`） |
| **工具声明与执行语义** | v0.2.22 · `src/core/types.ts:193-219`（`ToolSchema` / `ToolTag` / `ToolDescribe`）、`272-296`（`ToolDef`）、`299`（`ToolSpec`）· 冲突检查 `src/world.ts:549-567` · `interruptible` 合并 `src/core/loop.ts:2299` | `src/world.ts:1981-2016`：顶层只有 `humanlike_list`（read）、`humanlike_exec`（write）、`humanlike_debug`（read）；无 `barrierAfter` / `endsTurn` / `streamsOutput` / `interruptible`；`describe` 在 `src/index.ts:67-96`；模块工具是 `exec` 的内层参数，不注册到 Cortico 顶层 | 顶层工具数保持 3；流程不唤醒模型时在壳内直接调同一模块处理逻辑；只有确需「先看回执再继续」或「本轮到此结束」时才评估 `barrierAfter` / `endsTurn`；长任务标 `interruptible` 并使用 `ctx.signal` | 工具名 bot 内全局唯一，冲突或撞保留名拒绝挂载（`src/world.ts:549-567`）；`tools()` 抛错会卸载 World（`src/core/loop.ts:533-540`）；`interruptible` 只在主循环生效（`src/core/loop.ts:2299`）；`ToolDef.handler` 的 `ctx.signal` 其他调用方可省略 |
| **事件投递与撤回** | v0.2.22 · `src/core/types.ts:30-67`（`EventEnvelope`）、`646-669`（`TriggerMode` / `PushOptions`）、`721-789`（`WorldHost`）· 实现 `src/core/core.ts:515-615` · 延迟渲染 `src/core/loop.ts:889-911` | `pushDeferred`：`src/note-pump.ts:38-63`，type `humanlike-remake.turn_note`、tags `snapshot`、trigger `piggyback`，用代数守卫防重挂后重复渲染；`pushEvent`：`src/proactive/scheduler.ts:390`，type `humanlike-remake.proactive`、`origin: 'internal'`、trigger `flush`；读事件 `host.store.range`（`src/world.ts:1748`）；未用 `pushCandidate` / `drainPendingEvents` / `withdrawPending` / `promotePending` / `onEventsSettled` | `EventPort.emit` 统一填 `source` / `type` / `tags` / `trigger`；`emitDeferred` 强制 null 守卫；`withdraw(cursor)` 只针对未投递即时事件；`settle` 可选接 `onEventsSettled`；模块事件先走 `module-events.ts` 内部总线，再决定是否升级为宿主事件 | **G4**：`withdrawPending` 只撤本 World 未投递的即时事件（`src/core/core.ts:604-610`），`pushDeferred` / `pushCandidate` 无 cursor，撤不了；`drainPendingEvents` 只取外部即时事件且一次性（`src/core/core.ts:595-602`）；`pushEvent` 无目标会话参数，所有投递进主 session 由 Persona 决定；隐藏 World 的 `pushEvent` 只归档、`pushDeferred` 直接丢弃（`src/core/core.ts:523-547`）；`onEventsSettled` 只通知挂载中的 World（`src/core/loop.ts:1639-1654`） |
| **事件订阅与停用撤下** | v0.2.22 · `src/core/types.ts:28-29`（`CoreApi` 不暴露事件库注释）、`173-190`（`EventStoreReader` / `EventStore`）· `src/core/event-store.ts:203-222`（`JsonlEventStore.append` / `onAppend`）· `src/core/core.ts:508-631`（租约）、`723-752`（`unmountWorld`） | 无宿主事件订阅；靠 5 秒 ticker（`src/world.ts:316,5042`）+ `pushDeferred` 在渲染时用 `host.store.range` 拉新事件；`stop()` 停 ticker、`proactive.detach()`、`timeRules.detach()`、`detachHost()`（`src/world.ts:5049-5066`）；`note-pump.detach()` 递增 epoch 作废旧项（`src/note-pump.ts:73-78`） | 明确采用「轮询事件库 + deferred 渲染」，不承诺订阅；`EventPort` 只保留只读游标读；停止时递增 epoch，让未渲染项一律返回 `null`；协议里写明宿主不清理已排队项 | **G3**：`WorldHost` 没有 subscribe / onEvent；`EventEnvelope` 注释属实（`CoreApi` 不暴露事件库），但 `WorldHost.store` 暴露只读 `EventStoreReader`；进程内运行时对象是 `JsonlEventStore`，其 `onAppend` 无退订、类型未声明、子进程 `store` 抛错（`src/world-engine/child.ts:52-58`）；停用**不清理**已排队的 deferred / candidate，投递时仍会调用 `render`（`src/core/loop.ts:697-703`），必须由 World 自己返回 `null`；`stop()` 期限 20 秒（`src/core/core.ts:50,731`），停止后 lease 失效：`pushEvent` 抛错、`drainPendingEvents` 返回 `[]`、`withdrawPending` / `promotePending` 返回 `false`、`reportUsage` 忽略、`cognition` 变 `undefined`（`src/core/core.ts:521-627`） |
| **定时回调** | v0.2.22 · `src/core/types.ts:591-608`（`TimerEntry` / `TimersApi`，挂在 `CoreApi` `556-588` 上）· `src/core/timers.ts:1-128`（`TimerStore`）· `src/core/core.ts:178,237,672-674,773` · `src/bot.ts:286-292`（存储项 `data/timers.json`） | **无宿主定时器**；自建 `RefreshTicker`（`src/ticker.ts:20-42`，`setInterval` 5 秒，`src/world.ts:316,5042`）；`src/time-rules.ts:1-30` 只在 tick 求值并登记意图，**没有每规则定时器**；后台登记 sessionId 固定 `background`（`src/time-rules.ts:54-56`）；意图与去重由壳自有存档持久化 | `SchedulePort`：模块只声明规则/意图，由壳的 tick 求值；每条意图必须显式带 `target: { sessionKey, conversationKey? }`；无目标时不猜、不发送或只入待定队列；`start()` 从壳自有存档重放错过项；模块停用/卸载清除其条目 | **G5 / G6**：`TimersApi` 只在 Persona 的 `CoreApi`，`WorldHost` 完全没有；`TimerEntry` 只有 `id` / `atIso` / `payload`，无会话/聊天目标；到期先删条目再调唯一 `onDue`（`src/core/timers.ts:101-114`），启动时过期条目立刻触发（`src/core/timers.ts:44-46,82-85`）；World 自建 timer 不随宿主持久化/重放，必须自管；引擎子进程也拿不到 Core 定时器 |
| **环境提示模板与 `envPromptVars()`** | v0.2.22 · `src/core/types.ts:847-866`（`PromptDocDecl`）、`888-918`（`WorldWebUiDecl.promptDocs`）、`959-968`（`World.envPromptVars`）· `src/core/prefix.ts:21-135` · 调用时机 `src/core/loop.ts:560-576,1059-1077,1812,1877,1927-1937`、`src/core/core.ts:691-752` · WebUI 保存 `src/bot.ts:337-477`、`src/web/client/features/prompts/index.ts:160-220` | `src/world.ts:3112-3125` 声明 `promptDocs`：`role: 'envPrompt'`、`path: join(packageDir, 'src', 'prompts', 'env.md')`、单变量 `humanlike_static_prefix`（multiline）；`src/prompts/env.md` 只含占位符 `humanlike_static_prefix`（带空默认）；`src/world.ts:1718-1726`：只读/停用门控时返回 `null`，否则返回单变量；静态前缀按包缓存，在 `refreshPrefix` 刷新（`src/world.ts:1403-1424`），5 秒 tick 与各写点触发 | 保留单个 envPrompt 文档 + 单静态变量；新增 `PrefixSection` 契约：包/模块只贡献「静态前缀」或「当轮附注」二选一；包切换或流程变更后标前缀待重载，由操作者重载或显式重启 | **G7**：`envPromptVars()` 只在前缀重建时调用（空 session 启动/重启、上下文交接、`reloadSystemPrefix`、挂载/卸载 World），**没有文件 watcher**；WebUI 保存模板只写文件（`src/bot.ts:436-463`），不重建当前 session 前缀，需点「重载当前会话」（`POST /api/session/reload-prefix`，`src/web/client/features/prompts/index.ts:212-217`）；模板每次重建读取文件（`src/core/prefix.ts:76-87`）；`envPromptVars()` 抛错导致该 World 被卸载（`src/core/loop.ts:560-572` → `src/core/core.ts:754-767`）；返回 `null` 省略整段、`{}` 用无变量模板、未知占位符原样保留（`src/core/prefix.ts:76-87`、`src/core/template.ts`）；World 没有「请求重载前缀」API，只有 `ctx.restart()` 的副作用 |
| **配置持久化** | v0.2.22 · `src/world.ts:31-50`（`WorldContext.persist` / `secret` / `storeSecret`）、`184-204`（`assignDeep`）、`601-631` · `src/config-file.ts:1-52` · `src/core/config-schema.ts:34`（`x-hot`）· `docs/configuration.md` · `src/bot.ts:1062-1071`（配置保存） | `src/config.ts:19-80` 声明 `ConfigGroup`（`activePack` / `packsRoot` / `compositionFile` / `proactive.*` / `ffaPairing.*`，均 `'x-hot': true`）；运行期每次读 `opts.cfg` 活引用；字符串数组与组合清单放壳自有文件（`src/config.ts` 注释）；用 `ctx.secret` / `ctx.storeSecret`；不用 `ctx.persist`；`preflight` 读 `ctx.botDir` 的部署配置（`src/index.ts:44-50`） | `SettingsPort`：热改标量走 `ctx.persist`（或 `cfg` 活引用），结构性字段与数组走壳自有存档；写入后通知壳内订阅者刷新；不为热改调用 `ctx.restart()` | **G8**：`ctx.persist` 只深合并进活对象与 `config.json` 的 `worlds.<id>`，数组整体替换，无回调/事件通知（`src/world.ts:184-191,601-609`）；WebUI 保存配置不自动重启 World，靠 `x-hot` 提示；`config.json` 原子写（`src/config-file.ts:32-52`）；`ctx.storeSecret` 由宿主校验后写入并立即可读（`src/world.ts:193-204,624-627`） |
| **重挂载与扩展热加载** | v0.2.22 · `src/world.ts:206-632`（`WorldAssembly`；`addDefinition` 422-444、`removeDefinition` 396-414、`activateNow/deactivateNow/restartNow/syncNow` 478-541、`stopSlot` 543-547）· `src/bot.ts:975-977` · `src/extensions.ts:1168-1191` · `docs/extensions.md`「装完即加载」「卸载」· `docs/worlds.md`「定义与装配」 | 不调用 `ctx.restart()` / `ctx.persist()`；包切换由壳内部 `reloadMounts()` + 5 秒 tick 完成（`src/world.ts:1015-1050`）；启用/停用/重启完全交给宿主 `worlds.<id>.enabled`；包仓、组合、面板设置都在壳自有数据目录 | 单包运行时下，包切换留在壳内热切换（不重启 World）；只有需要宿主重建实例（工具表/提示结构变化）时才调用 `ctx.restart()`；若要走宿主世界热加载，只有 0.2.22 有 `addDefinition` / `removeDefinition` | **G9 / G8**：`addDefinition` / `removeDefinition` 0.2.22 才有；卸载要求 World 未挂载（`src/world.ts:398-399`），成功后写 `worlds.<id>.enabled=false`；`ctx.restart()` 在 `enabled=false` 时执行 `syncNow` → `stopSlot`（`src/world.ts:531-541`）；重启/停用会重建定义实例（`stopSlot` 543-547），预建实例复用；`mountWorld` / `unmountWorld` 都会 `reloadSystemPrefix`（`src/core/core.ts:691-752`）；隐藏（visibility）不等于停用：隐藏 World 仍运行，但前缀无段、工具撤下、事件只归档（`src/core/core.ts:426-448,523-547`；`src/core/loop.ts:543-550`） |
| **存储与数据目录** | v0.2.22 · `src/world.ts:31-50`（`dataDir` / `botDir` / `packageDir` / `repoRoot` / `persist`）· `src/core/types.ts:305-329`（`BlobStore` / `BlobInput`）、`761-775`（`blob` / `blobAsync`）· `docs/worlds.md`「`ctx.dataDir` 是部署的数据目录…」 | 壳用 `join(ctx.dataDir, 'humanlike-remake', ...)` 命名空间（`src/identity.ts:12`）；包状态在 `state/<packId>`、`collections/<packId>`（`src/packs/mounts.ts:292-293`）；不依赖宿主会话存储；`src/reviewed/isolation.ts` 的 worker / subprocess / block 是包代码执行隔离，不是宿主存储隔离 | `StoragePort`：固定路径 `<dataDir>/humanlike-remake/<pack>/<module-or-instance>/<sessionKey>`；所有写点经同一 port；实例/会话隔离由壳保证；附件只通过 `host.blob` / `blobAsync` 解析，不把宿主目录交给包代码 | **G6**：`ctx.dataDir` 部署内所有 World 共用，同名文件会互相覆盖（`docs/worlds.md`）；Core 只有 Persona 的 session 体系，`WorldHost` 无 session 存储/枚举；`WorldHost.store` 是全局事件库，不是会话库；子进程 `blob` 同步版抛错、只有 `blobAsync`（`src/world-engine/child.ts:52-58,219-225`） |
| **模型调用** | v0.2.22 · `src/core/types.ts:676-718`（`CognitionRequest` / `CognitionResult` / `CognitionHost` / `CognitionContext` / `PersonaCognition`）、`633-644`（`ModelFacts`）、`776-789`（`reportUsage` / `llmStalls` / `cognition`）· `src/core/core.ts:621-627`（`cognition` getter） | 不调用模型；不用 `cognition` / `reportUsage` / `llmStalls`；只用 `host.modelFacts.model()` 取模型名（`src/world.ts:1166`、`src/registry.ts:288`）；联网只经模块实现的 `fetch` 接口与配对请求 | `ModelPort`（可选）：流程需要分类/生成时，只经宿主 Persona 的 `cognition`（存在时）或壳自有的端点配置；必须声明无能力时返回不可用；`modelFacts` 只作能力查询 | `WorldHost` 没有通用 LLM 调用 API，只有可选的 `cognition?: CognitionHost`（Persona 未实现、关闭或未接入时为 `undefined`）；`CognitionRequest.tools` 只能引用本 World 的 `tools()`（`src/core/types.ts:676-691`）；`reportUsage` 只记账；`llmStalls` 可选；World 自带模型调用不经 Core，需自管配置与用量 |
| **停用清理** | v0.2.22 · `src/world.ts:507-547`（停用/重启/`stopSlot`）、`390-414`（`sync` / `removeDefinition`）· `src/core/core.ts:723-752`（卸载，20 秒期限）、`691-721`（挂载）· `src/world-engine/README.md`「期限」「子进程退出」 | `src/world.ts:5049-5066` `stop()`：`startGeneration++`、停 ticker、`pairing.stop()`、`proactive.detach()`、`timeRules.detach()`、`detachHost()`、`enablement.end()`、作废不跨重启的待确认请求；`start()` 对 stop 打断有代数守卫（`src/world.ts:5006-5047`）；包代码运行结果只存内存（`codeRuns`） | `LifecyclePort.stop()` 统一撤：ticker、调度意图、deferred 代数、模块订阅、受审代码运行器；停用后拒绝一切写点（宿主 lease 失效 + 壳自身门控）；把启动/停止超时写进协议（宿主给 20 秒） | 宿主在 `stop()` 超时/抛错后仍继续卸载（`src/core/core.ts:723-752`）；`World.stop()` 返回后 lease 失效，此后所有 host 写方法拒绝或忽略（`src/core/core.ts:521-627`）；已入队 deferred / candidate 不在停用时清理，见 G3；引擎子进程的 `stop` 不转 `outputTap` / `onRunPhase` / `onEventsSettled` / `onHandoffEnded`（`src/world-engine/README.md`）；子进程崩溃后 3 秒重启，`onCrash` 由 World 决定是否告知模型 |
| **`qq_draft` / `qq_confirm`** | v0.2.22 · `src/worlds/qq/world.ts:175-229`（`DRAFT_DECL` / `CONFIRM_DECL`）、`780-782`（`onTurnEnded` 清草稿）、`1636-1795`（`tools` / `draftTool` / `confirmTool`）、`345`（`pendingDraft`）· `src/worlds/qq/definition.ts:23-30`（describe）、`12-21`（`ContextEngineProxy`）· 0.2.17 同有（`world.ts:166/204`） | 不使用、不实现草稿门（本轮范围外）；主动联系只发 `pushEvent`（`src/proactive/scheduler.ts:390`） | 本轮不新增封装；若后续采纳，草稿门放壳内（单槽 + `barrierAfter` + 轮末清除 + 失败保留草稿），不依赖 `src/worlds/qq` 是否安装 | **G11**：上游 0.2.22 源码有，但部署的 Coopanion 0.2.30 便携包裁掉 `worlds/qq`（包内 `build/cortico/src/worlds` 只有 `console` 与 `index.ts`；`core/companion.ts` 只加载 `CONSOLE`、`DESKTOP_PET` + 扩展；部署内检索无 `qq_draft`）；npm `cortico-world-qq` 最新仍 `0.2.21`（`api: 6`，旧 in-process 实现）；PR #533 明确 0.2.22 暂不发布 qq / bilibili；旧包能否在 0.2.22 加载**待核** |

---

## 2. 版本锁定与证据链

### 2.1 观察值是什么

| 观察值 | 实际是什么 | 固定的 Cortico 提交 | Cortico 版本 |
|---|---|---|---|
| `0.2.30` | Coopanion 桌面应用 0.2.30 | `70d4be946119ba896eead05bf225c64e4948c9f6`（`vendor/cortico`） | **0.2.22** |
| `0.2.23` | Coopanion 桌面应用 0.2.23 | `cba606f6aa9f5d56af033529cfc652fda9918709`（`vendor/cortico`） | **0.2.17** |
| 本地源码参照 | Cortico 源码仓 `main` | `ff80a1b` | 0.2.21 |
| 上游 `main` / tag `v0.2.22` | Pal-AI-Lab/Cortico | `70d4be9` | 0.2.22 |

### 2.2 怎么核的

- **上游版本面**：`Pal-AI-Lab/Cortico` 的 tag 最高到 `v0.2.22`，release 最高 `v0.2.22`（2026-12-21）；npm `cortico` 的 `latest` 是 `0.2.22`；`main` 的 `package.json` 版本 `0.2.22`，HEAD 即 `70d4be9`。没有 0.2.23 / 0.2.30 的 Cortico 发布。
- **Coopanion 固定关系**：`Pal-AI-Lab/Coopanion` 的 `.gitmodules` 声明子模块 `vendor/cortico` → `https://github.com/Pal-AI-Lab/Cortico.git`。`v0.2.30` 的 `vendor/cortico` 指针是 `70d4be9`；`v0.2.23` 是 `cba606f`。
- **部署便携包内置源码**：0.2.30 便携包的 `resources/app/package.json` 版本是 `0.2.30`；它把 Cortico 源码放在 `resources/app/build/cortico/src/`。把该目录与上游 `v0.2.22` 的 `src/` 做全量文件 diff：**内容零差异**，只有未打包的目录/文件仅存在于上游（`providers/llamacpp`、`web/shared/css.d.ts`、`worlds/{bilibili,minecraft,qq,websearch,webui-fixture}`）。同样方法核 0.2.23 便携包：与 `v0.2.17` 逐文件一致，差集同样是上述未打包目录。部署运行时加载的 World 是 `CONSOLE`、`DESKTOP_PET` + 扩展（`resources/app/core/companion.ts`）。
- **阅读面**：`https://unpkg.com/cortico@0.2.22/src/world.ts` 与 `src/core/types.ts` 可访问，且与 tag `v0.2.22` 的同名文件**逐字节一致**；`templates/extension/world/src/world.ts` 与 `docs/*.md` 取自 tag `v0.2.22`（即核验时的 `main`）。
- **二进制侧**：没有从 Coopanion 可执行文件反编译符号；符号结论全部来自内置 `build/cortico/src`（与上游 `v0.2.22` 逐文件一致）。便携包里 Coopanion 自己的 `core/` 是应用层（Persona / 启动器），不是 Cortico 契约，未计入上表。

### 2.3 0.2.17 / 0.2.21 / 0.2.22 对能力面的差异

| 能力 | 0.2.17（Coopanion 0.2.23） | 0.2.21（本地参照） | 0.2.22（Coopanion 0.2.30 / 上游 main） |
|---|---|---|---|
| `WorldHost.storeAsync` / `blobAsync` | 无 | 无 | 有（可选） |
| `CandidateProjector` 可返回 Promise | 否 | 否 | 是 |
| `WorldAssembly.addDefinition` / `removeDefinition` | 无 | 无 | 有 |
| `world-engine` 子进程（`ContextEngineProxy` 等） | 无；`qq` 在进程内 | 无 | 有；`qq` 走子进程 |
| `TimersApi`（`CoreApi.timers`） | 有 | 有 | 有 |
| 扩展契约 `world / provider / bot` | `6 / 6 / 7` | `6 / 6 / 7` | `6 / 6 / 7` |
| `EventEnvelope`「CoreApi 不暴露事件库」注释 | 有 | 有 | 有 |

0.2.17 → 0.2.21 对 World 契约没有改动（`src/world.ts` 无 diff；`types.ts` 增量集中在用量来源、`openingTokens`、`hardHint`、重试参数等，不是 World 能力）。也就是说：**0.2.21 参照里「没有」的东西，要在 0.2.22 部署里确认；0.2.22 新增的 `storeAsync` / `addDefinition` / `world-engine` 在 0.2.21 参照里必然看不到。**

### 2.4 风险与待核

- 若还要兼容 Coopanion 0.2.23（Cortico 0.2.17）：**没有** `storeAsync` / `blobAsync` / `addDefinition` / `removeDefinition` / `world-engine`；依赖这些的封装必须探测降级。
- `cortico-world-qq@0.2.21`（npm 最新）在 Cortico 0.2.22 宿主的实际加载结果**待核**（包 `api: 6`，构建早于 world-engine；PR #533 只说 0.2.22 不再发布新包）。
- `World.outputTap` 由 Persona 合并；部署 Coopanion 的 Coo Persona 是否合并**待核**（参考 bot `cormini` 在 `bots/cormini/persona/persona.ts:857-872` 合并；Coo 包基于 cormini，但未逐行核）。
- 0.2.22 上游 `src/worlds/index.ts` 仍列着 `qq` 等仓内 World，但 Coopanion 便携包把对应目录裁掉；`loadBuiltinWorlds()` 全量调用会失败，Coopanion 走自己的 `bundled = [CONSOLE, DESKTOP_PET]`，与本仓扩展无关。

---

## 3. 关键能力说明（补充表外事实）

### 3.1 工具 handler 到底能拿到什么

以 v0.2.22 为准（`src/core/types.ts:237-258`、`src/core/loop.ts:1233-1242`）：

- `args`：模型给的工具参数（`Record<string, unknown>`）。
- `ctx.role`：Persona 定义的 session 声明 id（`loop.ts:1234` `role: decl.id`），Core 只用于查询、用量、日志关联；**不是消息来源，也不是事件会话键**。
- `ctx.log`：带调用关联字段的 Logger。
- `ctx.signal`：主循环提供；关机、循环换代、跨进程代理超时触发；`interruptible` 工具还会在 `interrupt` 事件到达时合入；非主循环调用方可省略。
- `ctx.callId` / `ctx.round`：session 内 tool_call id、主循环轮次（仅主循环提供）。
- `ctx.queueExternalEvents?`：把工具执行期间取得的外部事件交回主循环；仅主循环提供。
- **没有**：`source`（世界 id 由 handler 闭包自知）、`senderKey` / 发送者、会话键、当轮事实、批次号、模型轮原文。要拿这些只能读 `host.store`（事件信封）或自己从事件归一化；事件信封本身**没有 session id**（`turn.ts` 头注），`ctx.role` 与事件没有公开映射。
- 若 World 跑在引擎子进程（`ContextEngineProxy` / `EngineProxy`）：`child.ts:340-352` 构造 handler 的 ctx 只有 `role`、`log`、`queueExternalEvents`、`callId`、`round`，**没有 `signal`**；`interruptible` 也不生效。

### 3.2 事件投递与「订阅 / 撤下」

- `EventEnvelope` 注释（`src/core/types.ts:28-29`）：「CoreApi 不暴露事件库；Persona 通过 World 历史工具查询外部事件。」**属实**：Persona 的 `CoreApi`（`types.ts:556-588`）没有事件库读写。
- 但 `WorldHost` 有 `store: EventStoreReader`（只读查询 `get` / `latestCursor` / `range` / `around` / `grep`）与 `storeAsync?`；这是 World 侧能合法读事件历史的正式接口。
- **没有**订阅接口：`WorldHost` 与 `World` 都没有 `subscribe` / `onEvent`。World 能收到的宿主回调只有：`onEventsSettled(events, outcome)`（仅本 World 事件，仅挂载中的 World）、`onTurnEnded(context?)`、`onRunPhase(phase)`、`onHandoffEnded()`（隐藏 World 不收到后三者）。
- 进程内运行时，`makeHost` 把 `this.store`（实际类 `JsonlEventStore`）直接赋给 `host.store`（`core.ts:587`）。这个对象在运行时带有 `.append()` 与 `.onAppend(cb)`（`core/event-store.ts:203-222`），但：不在 `EventStoreReader` 类型里、`onAppend` **没有取消接口**（`appendListeners` 只增不减，回调数组会活到进程结束）、如果 World 跑了子进程则 `store` 各方法直接抛错（`child.ts:52-58`）。**不要把它当契约用。**
- 撤回：`withdrawPending(cursor)` 只匹配队列里的**即时事件**且 `source === 本 World`（`core.ts:604-610`）；`pushDeferred` / `pushCandidate` 没有 cursor，撤不了。`drainPendingEvents(filter)` 只取未投递的外部即时事件，一次性（`core.ts:595-602`）。
- 停用：`unmountWorld` 先 `stop()`（20 秒期限），再作废 lease、移出挂载表、重建前缀（`core.ts:723-752`）。**不会清掉总线上已排队的本 World 项**；投递时 `renderDeferred` 仍会调用 `render`（`loop.ts:697-703`），所以 World 必须在 `stop` 后让 `render` 返回 `null`（人味用 `note-pump.ts` 的 epoch）。
- 停用后 lease 失效的具体表现（`core.ts:521-627`）：`pushEvent` 抛 `HOST_LIFECYCLE_ENDED`、`pushDeferred` 静默丢弃、`pushCandidate` 抛错、`drainPendingEvents` 返回 `[]`、`withdrawPending` / `promotePending` 返回 `false`、`reportUsage` 忽略、`cognition` 变 `undefined`；`blob` / `modelFacts` 仍可读。

### 3.3 定时回调归属

- 唯一持久定时器在 **Core**：`TimerStore`（`core/timers.ts`），文件 `data/timers.json`，跨重启恢复；由 `Core` 构造、`start()` 布防、`stop()` 清定时；通过 `CoreApi.timers`（`types.ts:574`）只交给 **Persona**。
- `TimerEntry` 只有 `id`、`atIso`、`payload`（`Record<string, unknown>`，对 Core 不透明）。**没有任何会话、聊天目标、来源字段。**
- `TimersApi`：`set(atIso, payload?)`、`cancel(id)`、`list()`、`clearAll()`、`onDue(handler)`（唯一处理器）；到期时条目先删再回调，丢失也不会自动重试；启动时已过期条目立刻触发；超长延迟按 `setTimeout` 上限分段（`timers.ts:81-114`）。
- **`WorldHost` 没有任何定时接口**，引擎子进程也没有。World 要么自己在进程里 `setInterval` / `setTimeout`（人味 5 秒 ticker、Coopanion 的 `cortico-world-desktop-pet` 也是自己以每秒定时器轮询唤醒器存档），要么由人味壳自己持久化调度表并在 `start()` 重放。没有聊天目标时，回调只能拿到自己写进存档的目标；不应猜当前会话（`proactive/` 的意图与 `time-rules.ts` 的 `background` sessionId 就是壳侧显式建模）。
- 参考 bot `corti-soulmate` 用 `CoreApi.timers` 做节律（`bots/corti-soulmate/persona/rhythm.ts:39,73,106`）——这是 **Persona** 的用法，不能平移到 World。

### 3.4 环境提示模板与重载时机

- 模板声明：`World.webUi(language).promptDocs` 里 `role: 'envPrompt'`，带 `path`、可选 `deploymentPath`、`vars`（`types.ts:847-866,888-918`）。渲染文本来自模板文件，占位符值来自 `envPromptVars()`；不是把任意字符串直接塞进系统提示（官方模板示例与 `docs/worlds.md`「环境提示词」一致）。
- 模板查找顺序：模块自带 `doc.path` ← `<packageDir>/worlds/<id>/ENV_PROMPT.md` ← `<deploymentDir>/worlds/<id>/ENV_PROMPT.md`，后者整份替换（`prefix.ts:41-60`）。注意 `WorldContext.packageDir` 在 `loadDeployment` 里是 **bot 代码包目录**（缺省等于部署根），不是扩展包根；扩展要把模块内模板路径写成绝对路径（人味用 `EXTENSION_ROOT`）。
- `envPromptVars()` 调用时机 = 每次前缀构建：空 session 启动/重启（`loop.ts:1067`）、上下文交接（`loop.ts:1812`）、清空 session（`loop.ts:1877`）、`reloadSystemPrefix()`（WebUI 重载前缀 / `mountWorld` / `unmountWorld`，`loop.ts:1891-1937`、`core.ts:706,746`）。`collectWorldContexts` 对每个可见 World `await envPromptVars()` 后读取模板文本并 `renderTemplate`（`prefix.ts:76-87,107-130`、`template.ts`）。
- 语义：返回 `null` → 省略整段且不读模板；返回 `{}` → 使用无变量模板；返回对象缺某占位符 → 原样保留；未声明占位符原样保留；`{{name | 缺省}}` 在值为空串时用缺省（`template.ts`）。
- 抛错：`envPromptVars()` 抛错（或返回非对象）→ 该 World 被 `failWorld` 卸载并 `stop()`，其余 World 照常（`loop.ts:560-572`、`core.ts:754-767`）。
- **重载**：没有文件 watcher。WebUI 保存提示词只做 revision 校验后写文件（写部署覆盖或 `deploymentPath`），不重建当前 session 前缀（`bot.ts:436-463`）；界面另设「重载当前会话」按钮调用 `POST /api/session/reload-prefix`（`web/client/features/prompts/index.ts:212-217`，`web/server.ts:2279`）。`modulePrefixDrift()` 只检测 World 可见性与工具名变化，不检测提示词文件内容（`loop.ts` 中 `modulePrefixDrift`）。World 自身没有请求重载前缀的 API；调用 `ctx.restart()` 会经卸载/挂载间接触发 `reloadSystemPrefix`。

### 3.5 配置持久化与重挂载

- 配置合并顺序：`CORE_DEFAULTS` + bot `defaults()` + World `defaults()` ← 包内 `bots/<名>/worlds/<id>/config.json` ← 部署 `config.json`；数组整体替换（`docs/configuration.md`、`core/config.ts` `deepMerge`）。
- `ctx.cfg` 是 `worlds.<id>` 的活引用；WebUI 热改先改共享对象再写回部署 `config.json`（`docs/configuration.md`）。World 读到的值分两类：每次现读 → 立即生效；构造时保存 → 要实例重建（`x-hot: false`，`config-schema.ts:34`）。
- `WorldContext.persist(patch)`：`assignDeep` 进活对象 + 原子写 `config.json`（带 `.bak`；解析失败拒绝写回）（`world.ts:184-191,601-609`、`config-file.ts:32-52`）。**无回调通知**，不会自动重启。
- `WorldContext.storeSecret(name, value)`：宿主校验名称与值后写入并更新进程环境，供 `secret()` 立即读取（`src/world.ts:193-204,624-627`）。
- `ctx.restart()` → `WorldAssembly.sync`（按 id 排队）→ 若 `cfg.enabled` 为真：已挂载走 `restartNow`（`stopSlot` → 重新 `create()` → `mount`），未挂载走 `activateNow`；若 `cfg.enabled` 为假且已挂载 → `stopSlot`（`world.ts:390-444,478-547`）。**在 `enabled=false` 时调 `restart()` 是停表，不是重启。**
- 扩展热加载（0.2.22）：`addDefinition` 可登记启动后加载的定义并按 `enabled` 立即激活；`removeDefinition` 拒绝已挂载的 World，先写 `enabled:false` 再删包，失败恢复；`POST /api/extensions/install` 对 `kind: 'world'` 且本进程未加载过的包可当场加载（`restartRequired: false`）；卸载要求先停用（隐藏不算停用），`extensions/world-owners.json` 记录 World id 归属（`docs/extensions.md`、`src/extensions.ts:1168-1191`、`bot.ts:975-977`）。0.2.17 / 0.2.21 没有 `addDefinition` / `removeDefinition`，安装 World 扩展需重启进程。

### 3.6 停用清理

- `World.stop()` 由 Core 在 20 秒期限内等待（`MODULE_STOP_MS = 20_000`，`core.ts:50,731`）；超时/抛错只记 warn，仍继续卸载（`core.ts:723-752`）。卸载后重建前缀；停用写回 `worlds.<id>.enabled=false`。
- 停止后 lease 失效，宿主侧所有写入/查询按 §3.2 降级；析构前不会自动调用 `World` 的其它钩子。
- 引擎子进程：关机等 15 秒回执再等 5 秒退出，不退则终止；子进程不理会 SIGINT/SIGTERM 等，由主进程关机请求发起；未捕获异常先 `stop()` 再退出；子进程崩溃后 3 秒重启并调用 `onCrash()`（`world-engine/README.md`）。子进程里**只有 `onTurnEnded` 转过去**，`outputTap` / `onRunPhase` / `onEventsSettled` / `onHandoffEnded` 都不转；延迟事件 render 只回正文不带附件；`webUi().stream` 不转。

### 3.7 `qq_draft` / `qq_confirm` 事实记录

- **上游 0.2.22 源码存在**：
  - 工具声明 `DRAFT_DECL`（`src/worlds/qq/world.ts:175`）：`name: 'qq_draft'`、`tags: ['speak']`、`barrierAfter: true`；`CONFIRM_DECL`（`:213`）：`name: 'qq_confirm'`、`tags: ['speak']`，参数 `decision: 'send' | 'cancel'`。
  - 描述在 `src/worlds/qq/definition.ts:23-30`，`describe.tools` 包含两者。
  - 行为要点（只记事实）：单槽 `pendingDraft`（`world.ts:345`）；`qq_draft` 暂存目标/正文/引用/图片/语音，消费尚未投递的本源外部事件并经 `ctx.queueExternalEvents` 交回主循环（`:1711-1736`）；`qq_confirm` 的 `cancel` 丢弃；`send` 成功才清草稿，失败保留草稿可重试（`:1745-1795`）；`onTurnEnded` 作废未确认草稿（`:780-782`）。
- **0.2.17 也有**（`src/worlds/qq/world.ts:166`、`:204`），且当时 qq 在进程内；0.2.22 的 qq 改走 `ContextEngineProxy` 子进程（`definition.ts:15`、`engine-child.ts`）。
- **部署的 Coopanion 0.2.30 里不存在**：便携包 `build/cortico/src/worlds/` 只有 `console` 与 `index.ts`（`qq` 目录被裁），运行时只加载 `CONSOLE`、`DESKTOP_PET` + 扩展；在包内检索 `qq_draft` 无命中。
- **npm**：`cortico-world-qq` 最新 `0.2.21`，`cortico.api: 6`；PR #533 说明 0.2.22 暂不发布 qq / bilibili（minecraft 自带引擎代码）；该旧包能否在 Cortico 0.2.22 正常加载**待核**。
- 本轮范围：草稿门本身不在本票；以上只作后续设计的参考事实。

---

## 4. 缺口汇总（12 条）

- **G1 宿主版本不可见**：`WorldContext` 无版本字段；`api: 6` 横跨 0.2.17 / 0.2.21 / 0.2.22；0.2.22 新增成员只能靠存在性探测。
- **G2 工具上下文缺关键事实**：只有 `role`（Persona session 声明 id）、`callId`、`round`、`signal`、`log`、`queueExternalEvents`；没有来源、会话键、发送者、当轮事实；事件的 session id 与 `role` 无公开映射；子进程还没有 `signal`。
- **G3 无类型化事件订阅/退订**：`WorldHost` / `World` 没有 subscribe；进程内 `store` 运行时带 `onAppend` 但无退订、不在契约、子进程不可用；停用不清理已排队的 deferred / candidate，投递时仍会调 `render`。
- **G4 事件定向与撤回能力有限**：`pushEvent` 没有目标会话参数，全进主 session；`withdrawPending` 只撤未投递即时事件；`drainPendingEvents` 只取外部即时事件；`onEventsSettled` 只通知挂载中的 World。
- **G5 定时回调不归 World**：`TimersApi` 只在 Persona 的 `CoreApi`；`TimerEntry` 无会话/目标；World 自建 timer 需自管持久化、重启重放与撤销。
- **G6 没有 per-session 存储 / per-Bot 隔离**：`ctx.dataDir` 是部署级共享；Core 只有 Persona 的 session 体系；World 没有 session 枚举或隔离存储接口；项目方前提「存储和定时回调随会话走」在 0.2.22 不成立为 World 契约。
- **G7 前缀更新不自动重载**：`envPromptVars()` 只在前缀重建时调用；模板无 watcher；WebUI 保存提示词不重建当前 session；World 没有「请求重载前缀」API。
- **G8 配置改动不自动重挂载**：`ctx.persist` 深合并 + 写盘，无变更通知；`ctx.restart()` 与 `cfg.enabled` 绑定（禁用时会停表）；数组整体替换。
- **G9 0.2.17 / 0.2.21 缺 0.2.22 新能力**：`storeAsync` / `blobAsync`、`addDefinition` / `removeDefinition`、`world-engine`、`CandidateProjector` 返回 Promise 都只在 0.2.22 有。
- **G10 引擎子进程能力降级**：无同步 `store` / `blob`（调用抛错）；无 `withdrawPending` / `promotePending` / `llmStalls`；`ToolCallContext.signal` 不传；`outputTap` / `onRunPhase` / `onEventsSettled` / `onHandoffEnded` 不转；`webUi().stream` 不转；`ctx.persist` / `storeSecret` 变成单向通知。
- **G11 `qq_draft` / `qq_confirm` 部署不可用**：上游 0.2.22 源码有，部署 Coopanion 0.2.30 未打包；npm 停在 0.2.21；旧包兼容性待核。
- **G12 单主 session 的全局声明**：`envPromptVars()` / `tools()` / 静态前缀是 World 级一份，没有 per-session 工具表或提示段；多会话区分只能放在 `turn_note` 与壳内路由。

**最关键的三条**：G2（工具上下文缺会话/发送者/当轮事实，且 `role` 与事件无映射）、G5 + G6（定时回调与存储都不随 Session 走，项目方前提在 World 层不成立）、G3（没有事件订阅/退订；停用后已排队的 deferred 仍会被渲染）。这三条直接决定「每个 Bot 一个会话、存储和定时回调随会话走」是由人味壳自建，还是改协议/催上游。

---

## 5. 会影响协议定稿的未决问题

1. **会话模型归属**：项目方前提「每个 Bot 由 Cortico 提供隔离会话，存储和定时回调随会话走」在 0.2.22 的 World 层无直接接点（G2 / G5 / G6 / G12）。协议要把 `sessionKey` 定义为「人味由 `ToolCallContext.role` + 事件 `senderKey`/`meta` 归一化」还是「要求上游提供事件 session id / session 存储 / 定时回调」？前者必须接受跨会话 fail-closed 与自建调度表；后者是上游依赖。
2. **事件读取范围**：`WorldHost.store` 可读全部署事件库（含其他来源/World 的事件）。作者 SDK 是否允许模块经壳读全历史，还是只能处理本轮获准事件？如果只允许本轮，协议要给出「本轮」的判定（`turn.ts` 的 `lastNotedCursor` 只是壳的自定水位，宿主没有「已投递批次」水位）。
3. **定时回调没有聊天目标**：`TimerEntry.payload` 是唯一可带信息；人味调度意图是否强制要求 `target: { sessionKey, conversationKey? }`？无目标时是拒绝登记、入待确认队列，还是只允许不发送的只读动作？跨重启错过的意图按什么口径重放（原定时间还是补发一次）？
4. **前缀切换时机**：静态前缀只在启动 / 交接 / 重载前缀 / 挂载变化时重建；包切换或模块启停后，模型看到的仍是旧前缀。协议要定：包/模块变化是否立刻触发前缀重载（人味调 `ctx.restart()` 的代价是停表 + 重建实例 + 新启用期），还是只在下次交接/操作者点击时生效，动态内容一律走当轮附注？
5. **配置写路径与重挂载分级**：哪些字段必须走 `ctx.persist`（宿主 `worlds.<id>`，标量/深合并），哪些必须留壳自有文件（数组、名单、组合清单）？`ctx.restart()` 在 `enabled=false` 时会停表，协议是否禁止由模块/流程直接调用它，只允许操作者显式重启？
6. **兼容目标**：是否要求同时支持 Coopanion 0.2.23（Cortico 0.2.17）？若要，需明确 `storeAsync` / `addDefinition` / `world-engine` 缺失时的降级；若只认 Coopanion 0.2.30（Cortico 0.2.22），是否把它写进 README / 安装检查？
7. **草稿门先例是否引用**：`qq_draft` / `qq_confirm` 的「单槽 + `barrierAfter` + 轮末清除 + 失败保留草稿」来自上游源码，但部署 0.2.30 无该 World；后续设计是引用其行为模式，还是要求人味壳自实现并独立测试？
8. **流程不唤醒模型的执行路径**：顶层工具固定 3 个后，流程执行器直接调用模块处理逻辑；协议需要明确它与模型调用共享同一份校验/授权/去重/回执（现有 `world.ts` 的 exec 走 `journal` + 授权 + 作用域），不经过 `ToolCallContext` 时 `sessionKey`、取消信号与配额从哪来。
9. **`outputTap` 依赖 Persona**：Core 不合并 `World.outputTap`（只有 `cormini` 这类 Persona 自己合）；如果后续需要输出旁路，必须确认部署 Coopanion 的 Coo Persona 是否合并，否则只能作为未接入能力标注。

---

## 附录 A：完整签名（v0.2.22，`70d4be9`）

> 签名逐字取自 tag `v0.2.22`；`WorldContext` 中两处涉及环境变量写入细节的注释按本票交付约束略作删节，字段与类型不变。

### A.1 `WorldContext` 与 `WorldDefinition`（`src/world.ts:31-72`）

```ts
export interface WorldSection {
  enabled: boolean;
}

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** 装配层提供给 World 构造函数的上下文。 */
export interface WorldContext<S extends WorldSection = WorldSection> {
  readonly id: string;
  /** worlds.<id> 的共享引用；每次读取的配置立即生效，构造时保存的值需重启实例。 */
  readonly cfg: S;
  readonly timezone: string;
  readonly botName: string;
  /** 部署目录，保存部署配置与部署资产覆盖。 */
  readonly botDir: string;
  /** bot 代码包目录，供包内模板与资产使用，可由多个部署共享。 */
  readonly packageDir: string;
  readonly dataDir: string;
  readonly repoRoot: string;
  secret(name: string): string;
  /** 写入部署环境并更新进程环境，供 secret() 立即读取；名称与值由宿主校验（完整注释见原文件）。 */
  storeSecret(name: string, value: string): void;
  /** 深合并进 `worlds.<id>` 段:活对象与 config.json 同步。数组整体替换。 */
  persist(patch: DeepPartial<S>): void;
  /** 按 cfg.enabled 同步状态：启用时激活或重启，禁用时停止。排在同一 World 之前的激活、停用、重启之后执行。 */
  restart(): Promise<void>;
}

export interface WorldDefinition<S extends WorldSection = WorldSection> {
  id: string;
  label: string;
  /** World 配置默认值，每次返回新对象；enabled=false，由 bot 声明或部署配置启用。 */
  defaults(): S;
  /** 激活前置检查。抛错 = 不能激活,错误信息原样给操作者。 */
  preflight?(ctx: WorldContext<S>): void;
  /**
   * 返回 x-options 的完整选项表，包含按请求语言生成的固定项。
   * 未知 kind 返回空数组，框架继续查询其他 World；当前值不在表中时由 WebUI 补入。
   * Persona 的选项由 Bot WebUiContribution 提供。
   */
  configOptions?(kind: string, language: Language): Array<{ value: string; label: string }>;
  create(ctx: WorldContext<S>): World;
  /**
   * 自描述:全部工具与会推出的事件,给人和扩展市场看,不进提示词。实例的 `tools()` 返回其中的子集;
   * 挂载时有不在这里的工具、推出不在这里的事件,照常生效,记进运行日志并在 World 页标出。
   * `pnpm describe:extension` 把它导出成包里的 describe.json。
   */
  describe?: WorldDescribe;
}
```

### A.2 `WorldHost`（`src/core/types.ts:721-789`）

```ts
/** Core 提供给 World 的宿主接口；事件写入、队列消费和认知请求支持跨进程异步实现。 */
export interface WorldHost {
  /**
   * 保存事件并分配游标，按 opts 投递；返回已保存记录。origin 缺省为 external。
   * internal 仅用于内部机制或已认证操作员通道，不得用于来源未经认证的外部内容。
   */
  pushEvent(
    e: Omit<EventEnvelope, 'cursor' | 'origin' | 'contextDelivery' | 'blobs'> & { origin?: EventOrigin; blobs?: BlobInput[] },
    opts?: PushOptions,
  ): Promise<EventEnvelope>;
  /**
   * 渲染与持久化规则见 DeferredEventSpec；origin 缺省为 external。
   * 隐藏 World 或已失效宿主的项直接丢弃；其他项按 trigger 入队。
   */
  pushDeferred(
    e: Pick<DeferredEventSpec, 'type' | 'senderKey' | 'meta' | 'tags' | 'render'> & { origin?: EventOrigin },
    opts?: { trigger?: TriggerMode },
  ): void;
  /**
   * 立即归档原始事件，将候选加入总线。project 在投递时处理同来源、同函数的整批候选。
   * 生成的事件在当前批的即时事件之后保存并投递。
   */
  pushCandidate?(
    spec: CandidatePushSpec,
    opts?: { trigger?: TriggerMode },
  ): Promise<readonly EventEnvelope[]>;
  store: EventStoreReader;
  /**
   * `store` 的异步形式。World 本体跑在引擎子进程里时,宿主只提供这一种;未接入的宿主可省略。
   */
  storeAsync?: AsyncEventStoreReader;
  /**
   * 按 filter 取走尚未投递的外部即时事件，保持原序且不等待。
   * 取走后不会在后续批次重复投递。
   */
  drainPendingEvents(filter: (e: EventEnvelope) => boolean): Promise<EventEnvelope[]>;
  /**
   * 撤回本 World 一条尚未投递的事件：移出队列，事件库追加撤回记录，重启不再补投。
   * 事件已进入投递或不在队列中时返回 false。
   */
  withdrawPending?(cursor: number): Promise<boolean>;
  /**
   * 让本 World 一条尚未投递的事件按 flush、preempt 或 interrupt 立即触发投递。人工暂停或投递闸门
   * 未放行时只取消它的 piggyback，放行后随整批投递，不按 trigger 取消模型轮或工具。事件已进入投递
   * 或不在队列中时返回 false。
   */
  promotePending?(cursor: number, trigger: 'flush' | 'preempt' | 'interrupt'): Promise<boolean>;
  /** 当前模型的能力；渲染层据 MIME 支持决定是否附加二进制内容。 */
  modelFacts: ModelFacts;
  /**
   * 解析 log:/mem: 句柄；无效或内容不存在时返回 null。
   * 保存新附件须通过事件或工具回执的 blobs 字段。
   */
  blob(handle: string): { bytes: Uint8Array; mime: string } | null;
  /** `blob` 的异步形式,与 `storeAsync` 同样的适用范围。 */
  blobAsync?(handle: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  /**
   * 记录 World 自有模型的用量，写入 session 统计和 usage.jsonl。
   * 仅记录主动上报的用量；Core 不管理 World 自有模型的运行时。`label` 是 session 列表里的显示名,缺省为 World id。
   */
  reportUsage(usage: LLMUsage, opts?: { model?: string; label?: string; charges?: import('./generation.ts').Charge[] }): void;
  /**
   * 最近 withinMs 毫秒内 Core 模型调用失败或流中断的次数。
   * 未接入此查询的宿主可省略。
   */
  llmStalls?(withinMs: number): Promise<number>;
  /** Persona 未实现、全局关闭或宿主未接入时为 undefined。 */
  cognition?: CognitionHost;
  log: Logger;
}
```

配套类型：`EventStoreReader`（`types.ts:173-180`）只有 `get` / `latestCursor` / `range` / `around` / `grep`；`AsyncEventStoreReader`（`:182-186`）是它的 Promise 版本；`TriggerMode`（`:646-662`）= `preempt | interrupt | flush | debounce | piggyback`；`PushOptions`（`:664-669`）= `{ deliver?: boolean; trigger?: TriggerMode }`。

### A.3 `ToolDef` 与 `ToolCallContext`（`src/core/types.ts:193-299`）

```ts
export interface ToolSchema {
  name: string;
  description: string;
  /** JSON Schema 对象 */
  parameters: Record<string, unknown>;
}

/** 工具分类标签，供装配和上下文处理使用，不发送给模型。 */
export type ToolTag = 'read' | 'write' | 'speak' | 'act' | 'flow' | 'snapshot';

export interface ToolCallContext {
  /** Persona 定义的 session id；Core 仅用于查询、用量统计和日志关联。 */
  role: string;
  log: Logger;
  /**
   * 将工具执行期间取得的外部事件交给主循环，在本轮工具结果之后投递。
   * 仅主循环提供；其他调用方可省略。
   */
  queueExternalEvents?: (events: EventEnvelope[]) => void;
  /** session 内的 tool_call id，用于关联输出流和后续结果事件。直接调用工具时可省略。 */
  callId?: string;
  /**
   * 主循环轮次，进程内递增；同轮工具调用共用此值。
   * 仅主循环提供；缺省时消费方不能施加基于轮次的限制。
   */
  round?: number;
  /**
   * 宿主放弃本次调用时触发：关机、循环换代、跨进程代理超时；ToolDef.interruptible 的工具
   * 还会在 interrupt 事件到达时触发。耗时工具必须在提交外部副作用前检查此信号。
   */
  signal?: AbortSignal;
}

export interface ToolOutcome {
  text: string;
  blobs?: BlobInput[];
  /** 执行失败；工具调用记录据此标记 failed。 */
  failed?: true;
}

/** handler 抛错，或返回值既不是字符串也不是带字符串 text 的对象，Core 都转为失败回执。 */
export interface ToolDef extends ToolSchema {
  /** 装配层按标签筛选。空数组表示不分类，组装主工具表时会告警。 */
  tags: readonly ToolTag[];
  /**
   * 模型读取本工具结果后才可继续执行动作。
   * 同一条 assistant 输出中排在它后面的工具调用会被跳过，streamsOutput 的工具除外。
   */
  barrierAfter?: boolean;
  /**
   * 输出接收器在模型还在输出时就对外执行本工具；主循环的屏障不跳过它，照常按顺序执行。
   * 只标说话、字幕这类不必先看前面结果的输出，会改外部状态的操作不能标。
   */
  streamsOutput?: boolean;
  /**
   * 工具完成后结束本次唤醒，不再调用下一轮模型；期间到达的事件退回总线。
   * 通常同时设置 barrierAfter，使同一条输出中的后续调用得到未执行回执。
   */
  endsTurn?: boolean;
  /**
   * interrupt 事件到达时 ctx.signal 触发，handler 停止并返回已完成部分的回执；Core 等它返回，
   * 并在回执末尾注明执行期间发出过打断信号。缺省时工具执行到结束，interrupt 只跳过本轮尚未开始的调用。
   */
  interruptible?: boolean;
  handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolOutcome>;
}

/** 供 Persona 绑定 handler 的工具声明。 */
export type ToolSpec = ToolSchema & { usage?: string; tags: readonly ToolTag[] };
```

### A.4 `World`（`src/core/types.ts:959-1008`）

```ts
export interface World {
  id: string;
  /**
   * 环境模板的当前变量值；文本来自 role=envPrompt 的 promptDocs 模板。
   * 返回 null 时省略该 World 的环境段；返回空对象时保留无变量的模板全文。
   * 每次前缀重建（包括上下文交接）时重新调用。
   */
  envPromptVars(): Record<string, string> | null | Promise<Record<string, string> | null>;
  /** 工具定义和用法由 World 提供；使用时机与跨工具指导写入环境提示词。 */
  tools(): ToolDef[];
  /**
   * 每次 WebUI 请求按浏览器 language 生成声明和响应文案，省略时为中文。
   * 语言不缓存，不影响发给模型的文本；未实现时仅显示通用信息。
   */
  webUi?(language?: Language): WorldWebUiDecl;
  /**
   * 主 session 的输出流接收器；装配层合并已挂载 World 的接收器，随挂载变化更新。
   * 这一刻没有接收器（未连接、模式关着）时返回 undefined，合并侧跳过。
   */
  outputTap?(): OutputTap | undefined;
  /** 挂载时接收宿主并开始连接平台、推送事件。 */
  start(host: WorldHost): Promise<void>;
  stop(): Promise<void>;
  /**
   * 新前缀和保留上下文已装入 session，总线尚未恢复投递时调用。
   * 此时推送的事件进入新 session 的第一批；隐藏 World 不接收通知。
   */
  onHandoffEnded?(): void;
  /**
   * assistant 自然结束、LLM 失败或轮数达到硬上限时调用，用于清理本轮暂态;因回复截断而结束时带
   * `context`。隐藏 World 不接收通知。
   */
  onTurnEnded?(context?: IncompleteTurnContext): void;
  /**
   * 本 World 产生的事件离开队列时调用：delivered 表示已写入主 session，discarded 表示被操作者
   * 清空队列丢弃。经 withdrawPending 撤回的事件不通知；drainPendingEvents 取走的事件只在
   * 之后经 queueExternalEvents 写入 session 时通知。
   */
  onEventsSettled?(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void;
  /**
   * 主循环的 RunPhase 变化时同步调用:state 或 round 改变、工具开始或结束。在主循环的调用栈上执行,
   * 只记录状态,不做耗时操作。隐藏 World 不接收通知。
   */
  onRunPhase?(phase: RunPhase): void;
  /**
   * stop() 完成后返回外部状态检查的同步只读快照。
   * 网络检查须在 stop() 的既有期限内完成并缓存。label、detail 与 manualAction 按 `language` 给。
   */
  shutdownVerification?(language: Language): readonly ShutdownExternalCheck[];
}
```

### A.5 事件与取消/定时相关补充

- `EventEnvelope`（`src/core/types.ts:30-67`）：`cursor`、`run?`、`type`、`ts`、`source`、`origin`、`tags?`、`contextDelivery?`、`text`、`senderKey?`、`meta?`、`blobs?`、`ephemeral?`；注释 `:28-29` 为「CoreApi 不暴露事件库；Persona 通过 World 历史工具查询外部事件」。
- `CoreApi.timers: TimersApi`（`:574`，接口 `:556-588`）；`TimersApi` / `TimerEntry`（`:591-608`）：`set(atIso, payload?)`、`cancel(id)`、`list()`、`clearAll()`、`onDue(handler)`；`TimerEntry = { id, atIso, payload }`。
- `WorldHost.cognition?: CognitionHost`（`:787`）；`CognitionRequest`（`:677-691`）只允许 `tools` 引用本 World `tools()` 的名字；`CognitionResult = { text } | { error }`。
- `PromptDocDecl`（`:847-866`）：`key`、`title`、`description`、`path`、`deploymentPath?`、`role?: 'envPrompt' | 'prefix'`、`vars?`；`WorldWebUiDecl.promptDocs?`（`:908-909`）。

---

## 附录 B：引擎子进程能力对照（v0.2.22）

依据 `src/world-engine/README.md`、`src/world-engine/child.ts`、`src/world-engine/proxy.ts`、`src/world-engine/context-proxy.ts`：

| 能力 | 进程内 World（扩展默认） | 引擎子进程 World（`ContextEngineProxy` / `EngineProxy`） |
|---|---|---|
| `pushEvent` / `pushDeferred` / `pushCandidate` | 同步实现 | 经 IPC；附件 base64 |
| `store`（同步读） | 可用 | **抛错**（只有 `storeAsync`） |
| `blob`（同步） | 可用 | **抛错**（只有 `blobAsync`） |
| `drainPendingEvents(filter)` | 任意 filter | proxy 强制 `e.source === 本 World`（child 的 filter 参数不生效） |
| `withdrawPending` / `promotePending` | 可用（可选方法） | **不提供** |
| `llmStalls` | 可选 | **不提供** |
| `modelFacts` | 实时 | 主进程每秒推送的快照；未声明的 MIME 询问抛错 |
| `ToolCallContext.signal` | 主循环提供 | **不传** |
| `onTurnEnded` | 调用 | 转发 |
| `onEventsSettled` / `onRunPhase` / `onHandoffEnded` / `outputTap` | 调用（可见性规则） | **不转** |
| `webUi().stream` | 支持 | **不转** |
| `ctx.persist` / `ctx.storeSecret` | 同步写，失败抛错 | 发通知给主进程；子进程收不到写失败 |
| 延迟 render 附件 | 支持 `blobs` | 只带回正文 |
| `stop()` 期限 | Core 给 20 秒 | 子进程关机等 15 秒 + 5 秒退出 |

人味扩展走进程内 `World`（不是 `ContextEngineProxy`），因此拿得到进程内的同步 `store` / `blob` 与 `ctx.signal`；但**不能**据此假设宿主会把稳定订阅、定时或会话隔离聚合成 API——那是 G2 / G3 / G5 / G6 的缺口。

---

## 引用

- Cortico 仓库：`Pal-AI-Lab/Cortico`（fork 上游；本票未向该仓写入）
  - tag `v0.2.22` / commit [`70d4be9`](https://github.com/Pal-AI-Lab/Cortico/commit/70d4be946119ba896eead05bf225c64e4948c9f6)：[`src/world.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/world.ts)、[`src/core/types.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/types.ts)、[`src/core/core.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/core.ts)、[`src/core/loop.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/loop.ts)、[`src/core/prefix.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/prefix.ts)、[`src/core/bus.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/bus.ts)、[`src/core/timers.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/timers.ts)、[`src/core/event-store.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/core/event-store.ts)、[`src/config-file.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/config-file.ts)、[`src/bot.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/bot.ts)、[`src/extensions.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/extensions.ts)、[`src/extensions/manifest.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/extensions/manifest.ts)、[`src/extensions/runtime.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/extensions/runtime.ts)、[`src/world-engine/README.md`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/world-engine/README.md)、[`src/worlds/qq/world.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/worlds/qq/world.ts)、[`src/worlds/qq/definition.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/src/worlds/qq/definition.ts)
  - 文档：[`docs/worlds.md`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/docs/worlds.md)、[`docs/extensions.md`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/docs/extensions.md)、[`docs/configuration.md`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/docs/configuration.md)、[`docs/webui.md`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/docs/webui.md)、[`docs/world-compatibility.md`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/docs/world-compatibility.md)
  - 模板：[`templates/extension/world/src/world.ts`](https://github.com/Pal-AI-Lab/Cortico/blob/v0.2.22/templates/extension/world/src/world.ts)
  - 版本面：[tags](https://github.com/Pal-AI-Lab/Cortico/tags)、[releases](https://github.com/Pal-AI-Lab/Cortico/releases)、npm [`cortico`](https://registry.npmjs.org/cortico)
  - 历史参照：`v0.2.17` = [`cba606f`](https://github.com/Pal-AI-Lab/Cortico/commit/cba606f6aa9f5d56af033529cfc652fda9918709)；`v0.2.21` = [`ff80a1b`](https://github.com/Pal-AI-Lab/Cortico/commit/ff80a1b)；[PR #533](https://github.com/Pal-AI-Lab/Cortico/pull/533)（0.2.22 暂不发布 qq / bilibili）
  - CDN 快照（可下载复核）：[`unpkg.com/cortico@0.2.22/src/world.ts`](https://unpkg.com/cortico@0.2.22/src/world.ts)、[`unpkg.com/cortico@0.2.22/src/core/types.ts`](https://unpkg.com/cortico@0.2.22/src/core/types.ts)
- Coopanion 仓库：`Pal-AI-Lab/Coopanion`
  - tag [`v0.2.30`](https://github.com/Pal-AI-Lab/Coopanion/releases/tag/v0.2.30)（2026-12-22）：[`package.json`](https://github.com/Pal-AI-Lab/Coopanion/blob/v0.2.30/package.json)、[`.gitmodules`](https://github.com/Pal-AI-Lab/Coopanion/blob/v0.2.30/.gitmodules)、[`vendor/cortico`](https://github.com/Pal-AI-Lab/Coopanion/tree/v0.2.30/vendor/cortico)（→ `70d4be9`）
  - tag `v0.2.23`：[`vendor/cortico`](https://github.com/Pal-AI-Lab/Coopanion/tree/v0.2.23/vendor/cortico)（→ `cba606f`）
  - 便携包内置源码相对路径：`resources/app/package.json`、`resources/app/build/cortico/src/`、`resources/app/core/companion.ts`（只写相对路径，不记本机绝对路径）
- 本仓：
  - `packages/cortico-world-humanlike-remake/package.json`、`src/index.ts`、`src/world.ts`、`src/turn.ts`、`src/module-events.ts`、`src/time-rules.ts`、`src/ticker.ts`、`src/note-pump.ts`、`src/proactive/scheduler.ts`、`src/config.ts`、`src/prompts/env.md`、`src/reviewed/isolation.ts`
  - issue #71（本票）、#69（wayfinder map）、#61（composition，单包决定后拆）
