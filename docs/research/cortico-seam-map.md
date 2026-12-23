# Cortico 接缝地图：Persona、WorldHost 触发面与 0.3.0 破坏性改动

- 调研日期：2026-12-23
- 上游基线：`Pal-AI-Lab/Cortico` `70d4be946119`（tag v0.2.22，main HEAD），下文简写 `(base)`。
- 上游目标：`dev/0.3.0` `7fc7752864`，下文简写 `(dev)`。
- 本仓基线：main `ed0f385`。四交付物：根包 `cortico-world-humanlike-alont1`、壳 `packages/cortico-world-humanlike-remake`、工坊 `packages/cortico-world-humanlike-workshop`、共享规范 `packages/humanlike-playbook-schema`。
- 方法：只读上游源码、PR 正文与本仓 main 生产代码；未运行应用、构建或测试。本仓行号均对应当前 main。

---

## 一、Persona 接缝

### 1.1 `CoreApi` 全部成员与限制

`CoreApi` 是 Persona 唯一的 Core 入口（`src/core/types.ts:556-588` base；`docs/personas.md:41-44` base）。实现见 `src/core/core.ts:228-249` base。

| 成员 | 语义与限制 | 出处 |
|---|---|---|
| `injectInternal(text, kind?, blobs?)` | 向接收事件的 session 注入内部事件；立即归档。`onDelivery` 等待期间加入当前批，其余时刻进总线（内部事件默认 `flush`）。loop 已停时静默丢弃。 | `types.ts:557-558`；`loop.ts:2148-2157`；`bus.ts:64-66` base |
| `injectDeferred(kind, render)` | 投递时渲染；`render` 返回 null、抛错或超过 3 秒期限则不归档、不投递。排队项不持久化、不参与重启补投。 | `types.ts:559-560,69-73`；`loop.ts:245-248,888-908`；`loop.ts:2176-2180` base |
| `injectExternal(text, kind?, blobs?)` | 以 `source=persona`、`origin=external` 立即归档并按外部事件规则投递（默认 `debounce`）；参与重启补投。 | `types.ts:561-565`；`loop.ts:2159-2174` base |
| `requestContextHandoff()` | 在安全轮次边界请求交接；空闲时立即开始，处理批次时登记待兑现。loop 不活跃、正在截断或已有待处理交接时返回 `false`。 | `types.ts:566-567`；`loop.ts:1768-1791` base |
| `spawnFork(opts)` | 运行临时 session 工具循环；`opts.id` 必须是已声明的 session，否则抛错；创建时绑定当前端点与模型；轮数取声明；并发只计数，不设上限。 | `types.ts:568-569`；`core.ts:337-373` base；`docs/sessions.md:49-53` base |
| `sessionInfo(id)` | 返回 `running`、`snapshot`、`estTokens`、`hardTokens`、`openingTokens`；`snapshot` 只有主 session 有。 | `types.ts:570`；`core.ts:292-305` base |
| `llm` | 记录用量、支持重试的 `ResponseClient`；模型配置来自当前 provider。 | `types.ts:571-572`；`core.ts:236` base |
| `timers` | 跨重启持久定时器，落 `timers.json`；`set` 校验 ISO 时刻，非法返回 error；到期回调在 `set` 返回之后才发生；`onDue` 只有一个处理器；单条延迟按上限分段；启动 `start()` 后才布防。载荷对 Core 不透明。 | `types.ts:573-574,590-608`；`timers.ts:13-130`；`core.ts:672-674` base |
| `deliveryGate` | 安装/替换单个闸门、按 id 解除、查询是否拦。闸门只约束安装后到达的项，此前积压一次性放行；关键词为区分大小写的字面子串，只匹配外部事件正文或候选 `gateText`；溢出只计外部即时事件与候选，不计 piggyback 与延迟渲染项。操作者暂停优先；`clear(id, false)` 不立即投递积压。闸门状态不持久化。 | `types.ts:575-576,610-630`；`core.ts:238-242`；`bus.ts:135-138,180-206` base |
| `personaState()` / `savePersonaState()` | 不透明的 Persona 状态对象，放 `core-state.json`；Core 只在调用 `savePersonaState` 时原子落盘；`state.clear()` 会清掉它。 | `types.ts:577-582`；`core.ts:243-244`；`state.ts:20-21,85-102` base |
| `toolsTagged(tag)` | 当前主 session 工具表中带该标签的工具名集合（快照）。 | `types.ts:583-584`；`core.ts:245-246` base |
| `blob(handle)` | 只解析 `log:` / `mem:` 句柄；无效或不存在返回 `null`。新附件只能经事件或工具回执的 `blobs` 保存。 | `types.ts:585-586`；`core.ts:247,252-261` base |
| `log` | Persona 子日志器。 | `types.ts:587`；`core.ts:248` base |

### 1.2 Persona 必填成员与可选时机钩子

必填（`src/core/types.ts:1055-1121` base；`docs/personas.md:14-22` base）：

- `systemSegments(ctx)`：按序返回 system 前缀段，Core 逐字拼接。
- `memoryDir`：Memory 目录绝对路径；Core 不读其内容。
- `blobs`：`BlobStore`（`put/get/list`）；Core 只调 `get`，`put`/`list` 由 Persona 自用。句柄须可打印、用 `/` 分隔、不含 `..` 与空段。
- `attach(core)`：在 `declareSessions` 之前调用。
- `declareSessions()`：必须恰好一个同时 `receivesEvents` 且 `persistent` 的声明，否则 Core 抛错（`src/core/README.md:31-32` base）。

可选钩子（`docs/personas.md:24-35` base；异常隔离见 `src/core/README.md:133-134` base）：

| 钩子/成员 | 触发时机与限制 | 出处 |
|---|---|---|
| `promptVarValues(ctx)` | WebUI 预览使用的模板变量当前值；未实现只显示占位符声明。 | `types.ts:1058-1061` base |
| `onOpening({ reason })` | session 新建、重启恢复或清空后调用；可 `injectInternal`；异常记 warn。 | `types.ts:1062-1063`；`loop.ts:970-977` base |
| `onDelivery({ events })` | 一批事件已渲染、未进上下文时调用；返回 Promise 时 Core 无期限等待，不完成则主循环不前进。完成前 `injectInternal` 加入当前批（内部行末尾、外部正文之前）；异常记 warn 后照常投递。 | `types.ts:1064-1070`；`loop.ts:717-730`；`README.md:86-87` base |
| `onBatchEnd()` | 一批处理结束；可查 `sessionInfo` 并决定是否请求交接；超 `hardTokens` 时 Core 强制交接。 | `types.ts:1071-1075`；`docs/sessions.md:38-44` base |
| `onTurnEnded(context?)` | assistant 自然结束、LLM 失败或轮数到硬上限时调用；回复截断时带 `context`。`preempt`/`interrupt` 取消的轮不调用。 | `types.ts:1076-1077`；`docs/sessions.md:30-34` base |
| `onIdle()` | 一批结束且总线没有非 piggyback 即时事件或候选时调用。 | `types.ts:1078-1079` base |
| `onStallsRecovered({ count, quietMs })` | 连续模型失败后恢复时调用；返回待注入文本或 `null`。 | `types.ts:1080-1081` base |
| `onWorldLifecycle(event)` | World 激活、停用、重启、可见性改变、启动失败或运行中卸载时调用；启动期初始挂载不通知。0.3.0 新增 `disconnected` / `reconnected`。 | `types.ts:1082-1083,1046-1049` base；`dev src/core/types.ts:1085-1092` |
| `ownToolNames()` | Persona 工具名，用于拒绝重名 World；未提供时只在组装工具表时告警并保留先加入者，也不与 `describe.tools` 对照。 | `types.ts:1084-1088`；`docs/personas.md:29-30` base |
| `sessionHead()` | 每次请求置于 system 前缀之后、持久历史之前的合成开头；不落盘、不进交接保留内容；每次不同会打穿前缀缓存。 | `types.ts:1089-1094` base |
| `memory` | 可选 Memory 实例；Core 不读内容；用于 Memory 页标题回落。 | `types.ts:1095-1096` base |
| `onHandoff(snapshot, { hardTokens })` | 稳定轮次边界、投递暂停且快照已取时调用；返回 `{ tail, trim? }`；Core 校验工具配对并按 `hardTokens` 裁剪；异常记 error 并用默认策略。 | `types.ts:1105-1110`；`README.md:117-122,133-134` base |
| `cognition` | `PersonaCognition`；未实现或 `enabled()` 为 false 时 `WorldHost.cognition` 为 `undefined`。 | `types.ts:710-718,1111-1115` base |
| `webUi(language?)` | Persona 页声明（badges、panels、invoke、promptDocs、storage、config、memory）；页面标题取 Persona 类名。 | `types.ts:1116-1120,1137-1149` base |

### 1.3 `kind: "bot"` 扩展包能继承什么、能覆盖什么

- **v0.2.22（当前部署）**：bot 扩展与仓内 `bots/<名>/` 使用同一 `BotDefinition`（`docs/extensions.md:296-311` base）；默认导出 `BotDefinition`，部署 `deployment.json` 的 `bot` 填包名；一个进程只加载被引用的一个 bot；`id` 不得与仓内 `bots/` 目录同名；包目录只读，未给 `deploymentPath` 的 `promptDocs` 只能看不能存。入口可写 TS 源码，由 tsx 运行。
- 入口可提供：`id`、`memoryName`、`defaults()`、`declares`、`build(loaded, worlds)`、`describe`（`src/bot.ts:68-86` base）。`build()` 返回 `BotParts { persona, worlds?, llm?, webUi?, onStart?, onStop? }`（`src/bot.ts:102-110` base）；即能覆盖 Persona 实例、预建 World、模型客户端、WebUI 贡献与启停逻辑。
- **不能继承仓内 bot 的类**：基线 `cortico/<path>` 只映射到框架 `src/<path>`（`src/extensions/runtime.ts:1-31` base），而仓内 bot 在 `bots/`；npm 的 `cortico` 只发 `src/`（`docs/extensions.md:221-231` base）。`docs/personas.md:90-91` 的 `class CortiV extends Cormini` 只适用于仓内 bot。扩展包要复用只能自带或复制代码，Persona 的所有必填成员与可选钩子均由自己实现/覆写。
- **0.3.0 新增公开继承**：`cortico/bots/cormini/<path>` 映射到仓内 `bots/cormini/<path>`，仅 `cormini` 公开，`cortiv`/`corti-soulmate` 引用会抛错（`dev src/extensions/runtime.ts:18-32`；`dev docs/extensions.md:352-361`）。`BotDefinition.basedOn?: 'cormini'`；包自身没有面板产物时，Persona 页与 Memory 页复用 Cormini 面板，自带 `webUiClient` 时只用自己的（`dev src/bot.ts:75-79`；`dev docs/extensions.md:359-361`）。
- 0.3.0 继承 Cormini 后：`build()` 可 `spread` 基础定义并替换 `persona` 为子类实例；子类可覆写 Cormini 已实现的 `attach`、`webUi`、`systemSegments`、`sessionHead`、`promptVarValues`、`onOpening`、`onWorldLifecycle`、`onDelivery`、`onBatchEnd`、`onStallsRecovered`、`onHandoff`、`declareSessions`、`ownToolNames`（`dev bots/cormini/persona/persona.ts:319,336,405,513,563,609,618,637,665,748,761,817,839`）。dev/0.3.0 的 Cormini 未见 `onTurnEnded`、`onIdle`、`cognition` 实现；需要时由子类补上。
- 不能覆盖：Core 主循环、`WorldHost` 形状、`CoreApi`、session 唯一常驻约束；Cormini 的类与文件不承诺稳定（`dev docs/extensions.md:360`）。

### 1.4 World 侧 `cognition` 的请求、结果、并发与预算

- 请求 `CognitionRequest { brief, tools?, hint?: { rounds? } }`：`brief` 必填，空白会被 Core 拒绝；`tools` 只能引用请求方 `World.tools()` 中的工具，越界请求直接以 error 返回、不交给 Persona；`hint.rounds` 仅参考、不强制（`src/core/types.ts:671-689` base；`src/core/core.ts:386-401` base）。
- 结果 `CognitionResult = { text } | { error }`；宿主失效、空 `brief`、越权工具、Persona 抛错都转成 `error`（`types.ts:691-698`；`core.ts:387-409` base）。
- Persona 拿到的 `CognitionContext { worldId, tools: ToolDef[], running }`；`tools` 是已校验定义，`running` 是该 World 包含本次在内的在途请求数（`types.ts:700-707`；`core.ts:402-411` base）。
- **并发、上下文、轮数、token 预算、超时、是否受理全部由 Persona 决定**；Core 不设并发上限、不设超时、不裁剪预算，只校验请求、转交身份、统计在途数并把异常转成 error（`types.ts:671-674,709-718`；`core.ts:375-415` base；`docs/sessions.md:49-53` base）。模型配置取当前 provider；World 自带模型的调用不经过此接口。经 `spawnFork` 产生的用量记在 fork（`core.ts:375-378` base）。
- `WorldHost.cognition` 每次读取都重新检查：未实现、`enabled()` 为 false、宿主未接入或租约失效时为 `undefined`（`types.ts:709-712,786-787`；`core.ts:380-384,620-623` base）。

---

## 二、WorldHost 触发面

### 2.1 `TriggerMode` 取值与语义

`TriggerMode` 与事件渲染时机相互独立（`src/core/types.ts:641-645` base）；主循环只在轮次边界接收新事件：工具全部返回后，或 `preempt`/`interrupt` 取消模型轮后；没有可取消的轮时在下次模型请求前送入（`types.ts:642-644`；`docs/sessions.md:30-34` base）。

| 值 | 语义 | 边界/出处 |
|---|---|---|
| `preempt` | 立即投递整批；取消尚未产生外部输出的在途模型轮，丢弃该轮输出并在同一批内带新事件重请求。正在执行工具或已有外部输出时不取消。 | `types.ts:646-651`；`loop.ts:446-457`；`bus.ts:101-106` base |
| `interrupt` | 立即投递整批；取消模型调用（已有输出保留）；执行中的 `interruptible` 工具收到 signal，本轮尚未开始的调用不执行；新事件接在本轮回执之后。 | `types.ts:652-656`；`loop.ts:459-480` base |
| `flush` | 立即投递整批积压。 | `types.ts:657-658`；`bus.ts:107-110` base |
| `debounce` | 按 `quietGapMs`、`minBatchAgeMs`、`maxBatchAgeMs`、`maxBatchSize` 合批；计数达到批大小立即投递。 | `types.ts:659-660`；`bus.ts:1-4,14-23,124-133` base |
| `piggyback` | 只入队，不触发投递、不启动计时器、不参与关键词/溢出/计数，随下一批唤醒一起投递。 | `types.ts:661-662`；`bus.ts:5-7,63-121` base |

默认：外部事件 `debounce`，内部事件 `flush`（`bus.ts:64-66` base）。`PushOptions { deliver?, trigger? }`：`deliver:false` 只归档不投递，仅 `pushEvent` 支持（`types.ts:664-669`；`core.ts:523-541` base）。

### 2.2 `pushDeferred`

- 签名只收 `trigger?`，没有 `deliver`；隐藏 World 或已失效宿主的项直接丢弃（`types.ts:730-737`；`core.ts:543-551` base）。
- 投递时调用 `render`；返回 null、抛错或超过 3 秒期限都不归档、不投递（`types.ts:69-73`；`loop.ts:245-248,697-715,888-908` base）。
- 排队项不持久化、不参与重启补投（`types.ts:72` base）；延迟渲染项不参与关键词匹配与外部事件计数（`bus.ts:5-6,73-75` base；`src/core/README.md:52` base）。
- 缺省 `origin=external`，因此缺省 `debounce`；`trigger` 可显式指定。`promotePending`/`withdrawPending` 只匹配 `it.event`，不能操作延迟项（`core.ts:604-612` base）。

### 2.3 `pushCandidate`

- `sourceEvents` 至少一条，否则抛错；原始事件立即归档为 `archive-only`，候选加入总线；返回的是这些归档原始事件的信封（`types.ts:86-131`；`core.ts:553-586` base）。
- 隐藏 World：原始事件仍归档，候选不入队并立即标记已处理（`core.ts:570-584` base）。候选按来源、origin、`project` 函数分组，在投递时整批处理；异步投影超过 3 秒或抛错时该组只保留归档（`types.ts:116-122`；`loop.ts:772-846` base）。生成的事件以 `contextDelivery:'deliver'` 保存，`meta.sourceCursors` 记引用的原始游标，并排在当前批即时事件之后投递（`loop.ts:657-696` base）。
- 候选本身不持久化；原始归档持久化。重启时，被投影结果引用的原始归档视为已结清、不重复投递；未被引用的外部 `archive-only` 原始事件按原文补投（`loop.ts:1000-1048` base；`src/core/README.md:59-62` base）。

### 2.4 `promotePending` 的三种 trigger 与暂停/闸门行为

- 只接受 `'flush' | 'preempt' | 'interrupt'`；只匹配本 World 一条尚未投递、且以 `event` 项排队的事件（此过滤器不匹配延迟项或候选）；已进入投递或不在队列返回 `false`（`types.ts:761-766`；`core.ts:611-612` base）。
- 生效边界：`flush` 立即投递；`preempt` 只取消尚未产生外部输出的模型轮；`interrupt` 取消模型调用或停止 `interruptible` 工具、跳过尚未开始的调用；到达时没有可取消的模型轮/工具时，事件在下一次模型请求前送入（`types.ts:642-656`；`loop.ts:446-480` base）。
- 人工暂停或投递闸门未放行时：`promote` 只把该项的 `piggyback` 置 false；若有闸门且未获整批许可，直接返回 `true`、不投递；若仅人工暂停，则 `blocked()` 使 `ready=true` 但不投递，也不触发 `preempt` 指令。放行/恢复后随整批投递，不按 trigger 取消模型轮或工具（`bus.ts:135-161,270-292` base；`types.ts:761-766` base；`src/core/README.md:55` base）。

### 2.5 队列状态跨重启保留与否

| 状态 | 跨重启 | 依据 |
|---|---|---|
| 事件库记录（`deliver`、`archive-only`、撤回记录） | 保留 | `state.ts:10-14`；`loop.ts:943-966`；`loop.ts:1621-1635` base |
| `lastDeliveredCursor`、Persona 状态、LLM 失败记录、World 可见性 | 保留（`core-state.json`） | `state.ts:7-24,58-103` base |
| 外部即时事件（水位之后、session 未见、未撤回、未被投影引用） | 重启后以 `piggyback` 重新入队；上限 `MAX_REQUEUE=200`，更早的跳过并推进水位 | `loop.ts:229-230,979-1048` base |
| 内部即时事件 | 不跨重启投递 | `loop.ts:980,1017` base |
| 撤回事件 | 不补投；`core.withdrawal` 记录让水位越过 | `loop.ts:1003-1015,1621-1635` base |
| `pushDeferred` 排队项 | 不保留；未渲染即丢失；渲染后成为普通已归档事件 | `types.ts:72`；`loop.ts:697-715` base |
| `pushCandidate` 候选排队项/投影 | 候选不保留；原始 `archive-only` 保留；未引用原始项按原文补投 | `loop.ts:999-1048` base |
| 总线队列、`paused`、`bypassGateOnce`、debounce 计时器、`ready`、`piggyback` 标志 | 不保留 | `bus.ts:33-50`；`README.md:59` base |
| `DeliveryGate` | 不保留；Persona 须重新安装（参数可放 `personaState`） | `bus.ts:37`；`core.ts:238-242`；`state.ts:7-24` base |
| Persona `timers` | 保留（`timers.json`） | `timers.ts:21-26,124-129` base |
| 0.3.0 Link 断线期间 World 侧待发事件 | 仅内存 outbox；World 进程重启即丢；重连按运行 id+序号去重 | `dev src/link/body.ts:187,327-335,352,381-392`；`dev src/link/README.md:46` |

### 2.6 一个 flow 的步骤能否只靠 World 侧成员驱动

结论：**只够「事件触发 + 工具回调」的即时推进，不够完整的定时/闸门/跨重启流程**；若流程由 World 自己的工具调用推进且每步都能立即推送，World 侧够用。缺口如下：

1. **没有定时/延迟唤醒**：`WorldHost` 无 timers、无 scheduler；`pushDeferred`/`piggyback` 只是投递时机，不是未来的定时。跨重启的定时器只在 Persona `CoreApi.timers`（`types.ts:721-789,573-608` base；`timers.ts:21-26` base）。World 自己的 `setTimeout` 只活在进程内，Link 断线/重启会丢（`dev src/link/body.ts:187,381-392`）。
2. **没有投递闸门与暂停控制**：只有 Persona 可安装 `deliveryGate`；World 既不能扣留、关键词放行或按溢出放行，也不能暂停。0.3.0 只给 World 只读的 `paused?()`，不是控制口（`types.ts:575-576,614-630`；`dev src/core/types.ts:800-801`）。
3. **队列干预范围有限**：`promotePending`/`withdrawPending` 只认 `it.event` 的即时事件，不能改延迟项或候选；`drainPendingEvents` 只取外部即时事件且取走即结清、不补投；`pushEvent({deliver:false})` 只是归档，重启时未引用外部归档会按原文补投，不能当作「暂存待发」（`core.ts:595-612,523-541`；`loop.ts:1017-1048` base）。
4. **没有流程状态/上下文接口**：`WorldHost` 没有通用键值状态、session/transcript 读取；只有只读事件库与只读 blob（Link 下同步 `store`/`blob` 还不可用，须异步）。World 只能自行落盘，无法与 Core 水位/队列原子协调（`types.ts:746-788` base；`dev src/link/body.ts:144-153,730,757`）。
5. **没有独立的「新事件到达」回调**：`World` 合同只有 `onTurnEnded`、`onHandoffEnded`、`onEventsSettled`、`onRunPhase`；没有 onEvent 订阅。要等新来信或下一步输入，只能轮询事件库（因此又依赖定时器）或用自身渠道/工具回调（`types.ts:958-1008`；`loop.ts:1638-1649` base）。
6. **步骤结果反馈不足**：`onEventsSettled` 只报本 World 事件 `delivered`/`discarded`，`onRunPhase` 只报阶段与运行中的工具名；没有 assistant 正文、工具结果或 session 状态。按模型结果续步，必须让模型调用 World 工具作为回调，或把策略放回 Persona（`types.ts:992-1002` base；`ToolCallContext` `types.ts:237-258` base）。
7. **调度/取消语义不保证**：`preempt` 仅在没有外部输出时取消模型轮；`interrupt` 保留已外化输出并跳过尚未开始的工具；暂停或闸门未放行时 `promotePending` 降为随批投递、不取消；Link 重连补发把 `preempt`/`interrupt` 降为 `flush`（`loop.ts:446-480`；`bus.ts:135-161` base；`dev src/link/linked-world.ts:75-78`；`dev src/link/README.md:46`）。
8. **`cognition` 不是流程引擎**：它是 Persona 可选实现，预算/轮数/超时/并发/受理全由 Persona 定，`hint.rounds` 仅参考；不能承担定时、闸门或状态推进（`types.ts:671-718`；`core.ts:375-415` base）。

---

## 三、dev/0.3.0 四个破坏性 PR 的影响清单

### 3.1 PR 545：扩展样式作用域、页头插槽、明暗、居中弹窗

**上游行为**（PR 545 正文；`dev docs/webui.md:114-143`；`dev src/web/client/core/scope-css.ts:20-38`；`dev src/web/client/webui-pages/loader.ts:105-134`）：`webUiStyle` 取文本包进 `@scope`，只作用于本页 `ctx.root` 与 `ctx.ui` 浮层，离开页面撤下；`slot:'header'` 挂标题行右侧；宿主页签由宿主命名（World 提示词页签固定「环境提示词」，文档 `title` 只在页内显示）；新增可选 `ctx.colorMode` 与 `ui.dialog`；叠层弹窗 Esc 只关最上层。

| 交付物/文件:行 | 受影响点与改法 |
|---|---|
| `packages/cortico-world-humanlike-remake/package.json:20-21`；`packages/cortico-world-humanlike-workshop/package.json:26-27` | 两包声明 `webUiStyle`，会走 `@scope`。无改法要求（见下一行）。 |
| `packages/cortico-world-humanlike-remake/webui/desk.css:11-114,649-657`（与 workshop 副本逐字节相同，`packages/cortico-world-humanlike-workshop/test/desk.test.ts:178-183` 钉住） | 规则全部是 `.bd-desk` 后代（变量也在 `.bd-desk`），无 `:root`/`html`/`body`/`header`、`data-color-mode` 选择器或 `document.body` 依赖；`@media` 规则经 `@scope` 后仍包在本页根内。**兼容，无需改**。若以后加暗色，按 `:scope` / `light-dark()` 写并同时改两份与测试。 |
| `packages/cortico-world-humanlike-remake/webui/client.js:4861-4868,5079`；`packages/cortico-world-humanlike-workshop/webui/client.js:2232-2239,2321` | 用宿主 `ctx.ui.sheet`/`confirm`/`drawer`，`sheet.el` 挂进 `ctx.root`，未直接向 `document.body` 追加弹窗；兼容，无需改。 |
| `packages/cortico-world-humanlike-remake/src/world.ts:3101-3109`；`packages/cortico-world-humanlike-workshop/src/world.ts:1411-1419`；根 `src/world.ts:890-898` | 面板均未声明 `slot`，仍作普通页签；不因页头插槽破坏。若要页头状态摘要，再加 `slot:'header'`（可选，非必需）。 |
| `packages/cortico-world-humanlike-remake/src/world.ts:3112-3127`；根 `src/world.ts:926-935` | 各只有一份 `envPrompt` 文档：单个提示词页的页签名由宿主定「环境提示词」，原 `TEXT.envTitle` /「人味 · 环境提示词」只在页内显示。改法：若测试/文档断言页签名，改为页内标题；工坊无 `promptDocs`（`packages/cortico-world-humanlike-workshop/src/world.ts:1378-1423`），无影响。 |
| `src/console/client.ts:6,21-31,163-171`；`src/console/ui-helpers.ts:35-124,109-111`；`src/console/scene-style.ts:69` | 根包无 `webUiStyle`（`package.json:24-29`），样式由 JS 注入 `document.head`；暗色用 `prefers-color-scheme`，与宿主手动明暗（`data-color-mode`）可能不一致。改法：`ConsolePanelContext` 加可选 `colorMode`，按其值在根节点写属性并订阅切换；主题色改用根作用域变量。 |
| `src/console/ui-helpers.ts:171-176,288-292`；`src/console/client.ts:288-292` | 自定义下拉列表直接追加到 `document.body`，Escape 用 `stopPropagation`；原生 `window.confirm` 回落。0.3.0 面板契约要求不碰 `document.body`（`dev docs/webui.md:143`；`dev src/web/shared/client-panel.ts:51-58`）。改法：把样式移入 `webUiStyle`/改挂本页根，列表在根内或改用宿主浮层；确认改走 `ctx.ui.confirm`（`ui.dialog` 可选）。 |
| 三个 World 包 `package.json`：根 `:69`、remake `:49`、workshop `:52`（`cortico` devDependency） | 要用 0.3.0 新可选类型（`colorMode`、`ui.dialog`）须把 `cortico` 从 `^0.2.16` 升到 0.3.x；不用新成员可不升。 |

### 3.2 PR 543：Cortico Link（World 本体离开 Core 进程或换设备）

**上游行为**（PR 543 正文；`dev docs/extensions.md:213-227`；`dev src/link/README.md:41-59`）：清单写 `cortico.link` 才脱离 Core 进程；`cortico.secrets` 列出 `ctx.secret` 全部密钥名；Core 不加载 World 代码；断线时 World 仍挂着、调用回失败、事件攒在内存、重连按运行 id+序号去重且 `preempt`/`interrupt` 降为 `flush`；Hub 给 World 的 `botDir`/`packageDir` 是 Hub 目录、`dataDir` 是 Hub 的 `data/`（`dev src/link/hub.ts:240-244`）。同机子进程沿用 Core 的目录（`dev src/link/linked-world.ts:342-345`）。

| 交付物/文件:行 | 受影响点与改法 |
|---|---|
| 根 `package.json:24-41`；remake `:15-26`；workshop `:21-32`；schema `:1-13` | 三者都未写 `link` 与 `secrets`，0.3.0 下仍跑在 Core 进程；要启用 Link 才需加 `"link":"1.0"` 并把实际经 `ctx.secret` 读取的名字列进 `cortico.secrets`：remake 的 `HUMANLIKE_INTEGRITY_KEY`（`packages/cortico-world-humanlike-remake/src/integrity.ts:23`）、`HUMANLIKE_REMAKE_FFA_INSTALLATION`（`packages/cortico-world-humanlike-remake/src/ffa-pairing/types.ts:22`）；workshop 的 `FFA_CLIENT_SECRET`（`packages/cortico-world-humanlike-workshop/src/login/ffa.ts:29`）、`HUMANLIKE_WORKSHOP_SIGNING_KEY`（`packages/cortico-world-humanlike-workshop/src/developer.ts:773`）。未列出的名字在 Link 下 `ctx.secret` 直接抛错（`dev src/link/body.ts:669-672`）。schema 是私有库，不是 World。 |
| `packages/cortico-world-humanlike-remake/src/turn.ts:582-588`；`packages/cortico-world-humanlike-remake/src/world.ts:1128-1147,1739-1753,2454-2460,2478,4859-4876` | Link 下同步 `host.store`、`host.blob` 会抛「改用异步的那一个」（`dev src/link/body.ts:144-153,730,757`）。`latestCursorOf` 捕获后返回 undefined（附注/守卫退化）；humanizer、当轮附注、模块上下文、`privateLeakOf` 都同步读 store；`host.blob` 同步解析附件。改法：统一经 `host.storeAsync`/`host.blobAsync`（`dev docs/extensions.md:269`；`src/core/host-async.ts`），只在无异步接口时回退同步。 |
| `src/chat-events.ts:40-64`；`src/cross-world.ts:175`；`src/modules/affinity/world.ts:393,439-442,814-819`；`src/modules/life/world.ts:600-603`；`src/modules/voice/world.ts:367`；`src/style-cue.ts:157,171,187,244`；`src/world.ts:669` | 根包大量同步 `host.store`；style-cue 的 `render` 回调里还同步 `range`。Link 下这些路径会抛错/退化。改法：抽出异步事件读取层，用 `storeAsync`；`configureStyleCue` 的门槛改为检查异步能力；这是根包接入 Link 的主要改造量。 |
| `packages/cortico-world-humanlike-remake/src/world.ts:607-624`；`packages/cortico-world-humanlike-remake/src/integrity.ts:73-84` | Link 声明探针以空目录、空 secret 调 `create()`（`dev src/link/child.ts:35-44`；`dev src/link/declare.ts:58-85`）。构造函数会走 `resolveIntegrityKey`，在相对路径 `humanlike-remake/` 下创建密钥文件并继续初始化多个文件型 store。改法：构造函数不落盘；密钥/stores 延到 `start()` 懒初始化；空 `dataDir` 的声明探针只返回声明。 |
| 根 `src/world.ts:182-234` | 同理，根包构造函数初始化 `CustomStore`、节律、agency 等文件状态；若根包启用 Link，先改无副作用构造或声明模式。 |
| `packages/cortico-world-humanlike-remake/src/world.ts:826,1355,3061,4161`；`packages/cortico-world-humanlike-remake/src/index.ts:46` | 直接读 `botDir/config.json` 或 `botDir` 的部署文件；Link 在 Hub 上 `botDir` 是 Hub 根，不是 Core 部署目录（`dev src/link/hub.ts:240-244`），会读错/读空。改法：配置以 `ctx.cfg` 为准，部署风险文件由配置传入或仅在同机模式读取。`packageDir` 已由 `packages/cortico-world-humanlike-remake/src/index.ts:20-26,57` 固定为包根，提示词与内置 Playbook 不依赖 Hub 目录。 |
| `packages/cortico-world-humanlike-workshop/src/world.ts:609-648,689,1719`；`packages/cortico-world-humanlike-workshop/src/identity.ts:295-310` | 草稿根、`allowedRoots`、登录态与身份推导依赖 World 机器：Link 换设备后 `ctx.dataDir` 变成 Hub 的 `data/`（`dev src/link/README.md:58-59`），既有草稿/路径不在；身份回落读 `process.cwd()` 与 `process.env`，在 Hub/子进程里取到的是那台机器的上下文。改法：迁移/导出草稿；`allowedRoots` 按 World 机器路径重配；身份优先显式配置或登录账户，禁用或标注本机推导。`ctx.secrets` 须列入清单。 |
| `src/definition.ts:84-89`；`src/world.ts:216-234`；`src/doctor.ts:82`；`src/modules/real/world.ts:210-213,256-260,346-363` | 根包数据全在 `dataDir`，换设备后旧数据与 `usage.jsonl` 不可见；`real` 模块按 `process.platform`、`DISPLAY`/`WAYLAND_DISPLAY` 和本机 shell 读前台窗口，Link 后读的是 Hub 机器的桌面而不是 Core 机器。改法：迁移数据；`real` 明确以 World 主机语义运行或在 Link 下禁用/改由 Core 侧工具提供。 |
| `packages/cortico-world-humanlike-remake/src/reviewed/entry.ts:46-93,330-380,388-420`；`packages/cortico-world-humanlike-remake/src/reviewed/isolation.ts:57-59,122-143,241-269,331-348` | 入口守卫用本地 `realpath`、`lstat`、模块图和清单哈希；Link 下包目录在 World 机器，路径守卫仍成立，但远程已有包/信任锚/隔离表（都在原 Core `dataDir`）不会自动出现在 Hub，需备份迁移。隔离子进程用 `spawn(process.execPath, ['--permission','--allow-fs-read=packDir',…])`、worker 用 `new Worker(data URL,{execArgv:[],env:sanitizedEnv()})`：同机子进程与 Hub（Node）可照常跑；若手机 App 自己当本体、没有 Node 的 `child_process`/`worker_threads` 或 `process.execPath` 指向 App，隔离会失败，属**未核验**。改法：启动时探测运行时能力，失败 fail-closed 并给出明确原因；补充 App 运行时验证。凭据不传包代码的边界保持不变（`reviewedContext` 无 secret/env，`sanitizedEnv` 清洗）。 |
| `packages/cortico-world-humanlike-remake/src/index.ts:28-33,49`；`packages/cortico-world-humanlike-workshop/src/world.ts:186,1711-1715` | 版本冲突检查依赖 `globalThis` 同进程登记（`packages/cortico-world-humanlike-remake/src/version-registry.ts:1-9,19-35`，workshop 同构）。Link 下每个 World 独立进程，`versionConflict` 永远看不到另一个包，检查形同虚设。改法：把包版本/schema 版本写进可由 Core 或面板读取的共享面（配置、状态或同机数据目录），或在 Link 下接受限制并在面板提示。 |
| `packages/cortico-world-humanlike-remake/src/proactive/scheduler.ts:387-411`；`packages/cortico-world-humanlike-remake/src/note-pump.ts:38-60`；根 `src/style-cue.ts:213-255` | 重连补发会把 `preempt`/`interrupt` 降成 `flush`（`dev src/link/linked-world.ts:75-78`）。当前 remake 只发 `flush`/`piggyback`，根包只发 `flush`/`piggyback`，不受降级影响；未来流程若依赖 `preempt`/`interrupt` 需按降级设计。 |

### 3.3 PR 542：去掉「保留历史思维链」开关

- **受影响文件：无。** 三个 World 包均为 `kind:"world"`（根 `package.json:24-26`、remake `:15-17`、workshop `:21-23`），schema 是私有库（`packages/humanlike-playbook-schema/package.json:1-13`），均非 provider 扩展；全仓生产代码与四包 `package.json` 无 `keepPastThinking` / `keepThinking` / `dropPastThinking` 引用。
- **改法：无。** 仅用户可见变化：设置里少一项、上下文用量副标题去掉该状态（PR 542 正文「用户看得见的变化」）。旧配置保留该键照常启动、值不再读（PR 542 正文）；本仓配置无需迁移。

### 3.4 PR 544：已存密钥只发往存它时的地址

- **受影响文件：无。** 本仓无 provider 扩展或端点编辑面板，不在代码里调用 `/api/providers`、`/api/provider-modules/preview`，也不提交 `copyFrom`/`secretValue`/`moveSecret`。注意：`packages/cortico-world-humanlike-workshop/src/login/manager.ts:203-212,332` 的 `secretValue` 是工坊读自有 FFA 客户端密钥的内部方法，不是 PR 544 的 HTTP 字段；工坊的「provider」是登录方式（`login/provider`），不是模型供应商端点。
- 本仓自管的密钥走 World `ctx.secret`/`ctx.storeSecret`（`packages/cortico-world-humanlike-remake/src/index.ts:60-62`；`packages/cortico-world-humanlike-workshop/src/world.ts:1721-1725`），不属于 Core 端点 `.env` 的模型 Key 迁移规则。
- **改法：无。** 若未来在扩展面板里编辑 Core 端点，须按 PR 544：改协议/主机/端口时提交 `secretValue` 或 `moveSecret: true`，否则接口回 409；本仓当前没有该代码。PR 544 自己列出的 Coopanion 方高级设置跟进项（`console/advanced/features/providers/`）不在本仓四交付物内。

---

## 四、未核验与原因

| 事项 | 原因 |
|---|---|
| `@scope` 在 Firefox/Safari 的实际效果、真实宿主中 `desk.css` 的渲染 | 未运行应用；PR 545 正文只验 Chrome 及两个宿主，未验 Firefox/Safari。本文兼容性结论来自 CSS 选择器与 `scope-css.ts` 源码，不是运行结果。 |
| Link 的 App-as-body 运行时（`process.execPath`、`worker_threads`、`child_process` 是否可用；`reviewed/isolation.ts` 的 worker/subprocess 能否运行） | 未在手机 App/非 Node 本体中运行；PR 543 正文只列了本机与 Hub 路径，且声明未验物理双机。 |
| 真实 Hub/换设备后的数据、包、草稿与 `reviewed/` 信任/隔离表迁移 | 未搭真实 Hub；结论基于 Link 的目录装配代码（`dev src/link/hub.ts:240-244`、`dev src/link/README.md:58-59`）与本仓路径读取点。 |
| 0.3.0 宿主是否运行时拦截对 `document.body`/`document.head` 的 JS 操作 | 未运行宿主；文档只给出面板契约（`dev docs/webui.md:129-143`），未核验是否有运行时检查。 |
| 真实模型负载下 `preempt`/`interrupt`、`onDelivery` 无期限等待与重启补投的时序 | 未跑应用/测试；均为 Core 源码读出的确定性规则，未做端到端实测。 |

---

## 参考

- 上游基线 `70d4be946119`：`src/core/types.ts`、`src/core/core.ts`、`src/core/loop.ts`、`src/core/bus.ts`、`src/core/state.ts`、`src/core/timers.ts`、`src/core/README.md`、`src/bot.ts`、`src/extensions/runtime.ts`、`docs/personas.md`、`docs/extensions.md`、`docs/sessions.md`。
- 上游 `dev/0.3.0` `7fc7752864`：`src/core/types.ts`、`src/bot.ts`、`src/extensions/runtime.ts`、`src/web/shared/client-panel.ts`、`src/web/client/core/scope-css.ts`、`src/web/client/webui-pages/loader.ts`、`src/link/{README.md,body.ts,linked-world.ts,hub.ts,child.ts,declare.ts}`、`docs/{webui.md,extensions.md}`、`bots/cormini/persona/persona.ts`。
- PR 正文：Pal-AI-Lab/Cortico #545、#543、#542、#544。