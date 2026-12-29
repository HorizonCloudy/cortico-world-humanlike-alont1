# 单包运行时的裁决与验收示例

本文用五个例子说明[决策图 #69](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/69) 的结论。第 2 版的目标见[规格 #113](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/113)。各节的「已有行为」以主干 `5cc1ee4` 为准（当时壳与工坊均为 0.2.1、清单格式为第 1 版；#114 起主干只支持第 2 版；#80 一节注明为 `303d052`）。「已定」表示维护者已选定方案，具体实现进度见各节的任务链接。

## 先看五个例子

| 票 | 使用场景 | 裁决 |
|---|---|---|
| [#76](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76) | 两个模块都要用记忆，关一个会不会把记忆也关了？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)。仍有模块需要它，就保留。 |
| [#78](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78) | 甲页预览预设，乙页关了一个模块，甲页还能确认吗？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78#issuecomment-8134093509)。确认时重算，若切换效果不同，要求重新预览。 |
| [#80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80) | 作者加备注，和把 `flows` 拼成 `flowz`，能区分吗？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)。第 2 版根与模块清单顶层可写 `x-` 备注。`flowz` 报错并给修复建议。 |
| [#83](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/83) | 只想用包的人，要不要一起装制作工具？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/83#issuecomment-8138933950)。只装壳即可。工坊独立安装，两个 World 同版本发版，工具入口各自保留。 |
| [#86](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/86) | 昨天说了先别提，今天重启会不会又来提醒？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/86#issuecomment-8139449667)。重启不补发，解除宿主暂停也不会解除话题暂停。恢复话题后，仍须等到期且符合投递条件。 |

[#75](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634) 已确定[作者 SDK 的能力范围](author-sdk.md)。末尾记录 [#77 的模块身份](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476) 与 [#79 的工坊混搭](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79#issuecomment-8134848489)。单包迁移、流程分工与调用方限制分别见 [#70](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70#issuecomment-7996715747)、[#73](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/73#issuecomment-8014111525) 与 [#74](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/74#issuecomment-8086104982)。版本支持范围以后续 [#80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721) 为准。

## #76　关掉一个模块时，谁还需要它

**已有行为。** [壳的开关判定](../packages/cortico-world-humanlike-remake/src/world.ts)在自定义预设下先看显式值，再看面板默认值。其它预设限定可选范围。设置读不出来时停用。[每轮挂载](../packages/humanlike-playbook-schema/src/plan.ts)先裁决冲突，再反复摘掉缺少已挂载依赖的模块。即使一个开关亮着，本轮也可能没有挂载。

原内置合一草稿包 `humanlike-unified`（[#96](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/96)）已随清单格式第 1 版退役退出内置目录（[#114](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/114)）；它按目标形态写入的实例数组等字段没有随第 2 版落地。

「等 #75」「等 #76」「等 #77」「等 #80」四项已分别定下[作者能力](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634)、[启动规则](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)、[模块身份](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476)和[版本及字段规则](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)。草稿的 `{id, source}` 写法未被采纳，发布格式仍用模块文件路径。默认阻断已经生效，自动流程的事前明示尚未实现。

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)。开关和本轮挂载分开判断。** 第 2 版用 `startup.mode` 区分两种启动方式。

- `required` 表示必启。显示原因，不能单关。必启也要过授权、隔离与本轮触发检查。
- `optional` 接受用户开、关、跟随默认三种意愿。`enabledBy` 指向用户操作的面板键，`startup.defaultEnabled` 给出默认值。若它与面板字段的 `default` 冲突，工坊在保存前指出两处位置。

1. **校验关联。** 硬依赖 `requires` 和弱关联 `usesIfActive` 的目标都必须在本包内存在，找不到就拒绝整包。合并两种边查环，包括自环。例如 A 依赖 B，B 又弱关联 A，两条边合起来就成了环。有环就拒绝整包并列出环上的模块。
2. **校验分组。** 同启停组共用一份意愿，启动模式或默认值不一致就报错。把每组缩成一个点，去掉组内边，再查组间环。组内互斥、强制同时挂载的链上互斥都要指出冲突双方。
3. **推导开关。** 用纯函数从声明、预设和用户意愿算出每项的开关与原因。按稳定标识排序，输入相同就给相同结果。把必启、明确开启、跟随默认且默认开启的项作为起点。沿硬依赖走到没有新增项，记录每项被谁需要。预设排除或显式关闭的项不能被悄悄打开。
4. **预览。** 用原意愿和候选意愿各算一次，返回新增、停用、保留原因和受阻路径。若要关的项仍被可选项需要，列全要连带停用的项，另行确认。若路径通向必启项，拒绝并展示完整路径。反过来，开启时遇到明确关闭的依赖，也要先征得变更同意。预览不写盘，取消无变化。
5. **确认。** 重算并一次写入意愿，不能把自动拉起记成用户保留。面板、报错、`humanlike_list` 与 `humanlike_exec` 对同一原因给出相同说明。
6. **每轮挂载。** `conflictGroup` 按优先级选择互斥项，分不出高低就整组停。硬依赖未挂载时，反复摘除需要它的模块，直到没有变化，不补选、不改意愿。弱关联只在对方本轮已挂载时才生效。对方没挂载，当前模块仍可用，工坊和调试信息给作者提示。弱关联不拉起、不挽留，也不递归。

**验收条件（T05、H04、W03）。** A 和 B 都依赖默认关闭的 D，C 只在 D 已可用时配合。关 A，D 留下并注明 B 仍在用。再关 B，D 随之关闭，C 仍可用。先手动保留 D 再关 B，D 留下。若必启项 R 依赖 A，单关 D 要展示 `R → A → D`，任何一项都不变。

**旧档迁移（[#70](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70#issuecomment-7996715747) 交办，[#76](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434) 定顺序）。** 先把五个家族包并入默认包。升级后首次启动时，用户确认新的 `packs` 基线后再迁移状态。新键缺值时回读 `state/<旧家族包>/<模块>`，只迁移一次，写进默认包的新键，保留旧键。保存 `activePack` 时只在确认处更新配置基线，不顺带认可其他改动。

**版本登记（[#73](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/73#issuecomment-8014111525) 交办，[#76](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434) 定规则）。** 流程 bot（`humanlike-flows`）加载时，与壳、工坊用同一张表登记包版本和共享 schema 版本。三者启用顺序不限，版本不一致时在预检或启用时拒绝并说明原因。

第 2 版的启动方式用 `startup`，同启停组用 `group`，弱关联用 `usesIfActive`。字段与验收条件见 [#118](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/118)。

## #78　预览凭什么还有效

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78#issuecomment-8134093509)。确认时核对这次操作实际依赖的内容。** 各写点沿用自己的预览令牌与核对条件，不引入 `revision`、`baseRevision`、`ChangeRequest`、`Plan`、`ActivePlan` 或统一的 `Preview` 消息。

例如，甲页从 `custom` 预览 `daily`，预期会开启 `feeling`。乙页随后关闭 `feeling.enabled`。[#101](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/101) 已让[壳](../packages/cortico-world-humanlike-remake/src/world.ts)在确认时重算切换效果。若效果与预览不符，保留乙页操作并要求重新预览。若改回后效果一致，令牌仍有效且其他条件不变，就可确认。

- **写点各自复核。** 预设的一次性令牌还绑定包内容与切换效果。导入核对提案、包指纹和当前快照，再查隔离与信任。卸载核对包指纹和组合摘要。组合保存的令牌与组合文档摘要随组合档退场。
- **模板有单独的限制。** [模板登记与钉版](../packages/cortico-world-humanlike-remake/src/packs/panel.ts)的 `previewId` 与 `previousPin` 目前可省略，撤销没有防并发参数。是否改为必填、是否给撤销加参数留给规范阶段。令牌也不解决跨进程同时写入。
- **授权仍在使用时复核。** `pack.run` 用于自动流程的[事前明示](adr/0009-pack-code-in-flows-prior-consent.md)按包 id 与内容哈希保存。内容变更就要重新明示。

| RFC 用语或消息 | 采用的含义与字段 | 边界 |
|---|---|---|
| `Package`、`Playbook` | [词表](../GLOSSARY.md)沿用「Playbook / 包」指整份声明包 | 谈格式用「Playbook 协议」，不另引入 `Package` |
| `Profile` | 使用者设置，统称[壳设置档](../packages/cortico-world-humanlike-remake/src/ledger.ts)按包保存的 `modules` 开关和 `panel` 覆盖值 | 不新建文件或字段，不另存 `activePack`。不含 `authorizedTools` 授权、隔离选择、内置包替换批准或模板钉版 |
| `ModuleView` | `moduleId`、`requested`、`effective`、`reasons`、`dependents` | 展示意愿、启用结果、受阻路径和依赖方。一个模块可绑定多个实现。本轮是否挂载仍查 `humanlike_list` |
| `SettingsView` | `fieldRef`、`fieldSchema`、`defaultValue`、`effectiveValue`、`source`、`editable` | 来源只有 `user` 与 `default`。凭据只显示是否已配置 |
| `Diagnostic` | 保留 `code`、`message`、`file?`、`field?`，补可选的 `severity`、`relatedIds`、`remedy` | 默认按错误处理，按需指出关联位置并给出修复建议 |

两个视图均只读。上表采用 [#113](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/113) 的字段。[#131](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/131) 已将「使用者设置」和「实现」写入[词表](../GLOSSARY.md)。

## #80　能保留什么，能运行什么

**已有行为（截至 `303d052`、#115 实施前，清单第 2 版）。** 本节记录主干 `303d052` 在 #114 落地后、#115 实施前的行为。[共享校验器](../packages/humanlike-playbook-schema/src/validate.ts)当时允许根清单的 `flowz` 和模块的 `bogusField` 通过。给一项状态加 `bogusNested` 则报 `E_STATE_SHAPE@state[0]`。按 #115，合入后根清单的 `flowz` 与模块的 `bogusField` 都会报 `E_UNKNOWN_FIELD` 并给出修复建议（纯备注请用根/模块顶层 `x-` 前缀）；`bogusNested` 仍报 `E_STATE_SHAPE`。[工坊保存](../packages/cortico-world-humanlike-workshop/src/editor.ts)会校验整包，哪怕只改版本号也会拒绝这份含非法状态的草稿，原文件不变。

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)。编辑保留原文，安装与启用另做校验。** 第 2 版落地时只支持第 2 版，第 1 版退役。这取代了 [#70](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70#issuecomment-7996715747) 中长期接受第 1 版的安排。安装与启用先核对 `schemaVersion` 和 `hostApi`，再查字段形状。清单版本按整数分档。清单版本不受支持时报 `E_VERSION_SCHEMA`，宿主接口版本不受支持时报 `E_VERSION_HOST`。

| 输入 | 编辑与导出 | 安装与启用 |
|---|---|---|
| 已退役的第 1 版 | 只读原文，按原字节另存副本，不改写、不重签 | 拒绝安装与启用，提示先升级到第 2 版。第 1 版对 `flows`、`callers` 的特判一并退场 |
| 第 2 版 | 未编辑的字节原样保留，包括注释、键序和未知键。保存前仍须通过整包校验 | 根与模块清单顶层只额外接受 `x-` 备注。其他未知顶层键报错，指出文件、字段和修复办法 |
| 更新且未支持，或未知版本 | 只读原文，按原字节另存副本，不改写、不重签 | 拒绝安装与启用，提示需要支持该版本的壳 |

第 2 版启用时没有仍受支持的旧版。按 [#114](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/114)，内置包与测试夹具一起升级，合一草稿包 `humanlike-unified` 已移出内置目录。

- `x-` 只放受限的纯数据，计入内容摘要。壳只从已知字段构造执行输入，备注不能授权、引入实现、改变隔离或触发行为。备注值中名为 `flows`、`callers` 的数据键原样保留。
- 嵌套声明不开放 `x-`，补齐 `ToolBinding` 与面板字段对未知键的检查。保留 `tests` 的旧方言。
- `commitDraft` 写盘前仍校验整包。非法草稿须先修正。[#115](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/115) 要求普通表单至少能删除未知键，或跳到源码或节点编辑处。

**验收条件（W04）。** 在第 2 版根与模块清单各放一份 `x-note`，内含 `flows`、`callers` 两个普通数据键。改版本号和模块优先级，保存、导出、重新导入，核对四个值。另测 `flowz` 的修复建议、状态内未知键的 `E_STATE_SHAPE` 和拒绝保存后原稿未变。第 1 版包和未知版本包都应收到版本错误。

## #83　制作端是否还需要独立安装

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/83#issuecomment-8138933950)。壳与工坊保持两个独立 World。** 只用包的人可以只装壳，不必安装带有账号登录、开发者签名和导入导出功能的工坊。两套工具各自保留。

- [壳](../packages/cortico-world-humanlike-remake/describe.json)给模型 3 个入口，分别是 `humanlike_list`、`humanlike_exec`、`humanlike_debug`。包里的工具通过 `humanlike_exec` 调用，由壳按轮检查挂载和授权。
- [工坊](../packages/cortico-world-humanlike-workshop/describe.json)给做包的人 14 个 `workshop_*` 工具。

两个 World 都已有 `sensitive-data` 和 `injection-risk` 标签。合并会让只用壳的人也装上制作能力，还会造成两个 `desk` 面板重名。宿主在一个部署里只能选一个 bot，工坊改成 bot 还会和流程 bot 争用这个位置。保留现有形态，不另写 ADR。

**已有行为。** [壳的登记表](../packages/cortico-world-humanlike-remake/src/version-registry.ts)和[工坊的登记表](../packages/cortico-world-humanlike-workshop/src/version-registry.ts)目前各有一份相同源码。两个入口加载时在同进程的 `globalThis` 上登记。`preflight` 发现包版本或共享 schema 版本不一致就拒绝一起启用。宿主启动时可能不调用 `preflight`。

**后续的版本检查。** [#128](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/128) 要把登记逻辑收进共享包，壳、工坊和 `cortico-bot-humanlike-flows` 登记在同一张表中。任意两方的包版本或共享 schema 版本不一致，都须拒绝启动并说明原因。两个 World 还要在 `create()` 或 `start()` 中自查，覆盖跳过预检的启动路径。若宿主改用分进程，须在安装或启动时另做核对。

现有 [paired-worlds.test.ts](../packages/cortico-world-humanlike-workshop/test/paired-worlds.test.ts) 在同一进程加载两个真实入口。[壳](../packages/cortico-world-humanlike-remake/test/standalone-install.test.ts)和[工坊](../packages/cortico-world-humanlike-workshop/test/standalone-install.test.ts)各自的 `standalone-install.test.ts` 覆盖单装与版本冲突。发版人还须按 [RELEASING.md](../RELEASING.md) 在干净环境装入同一批包，重启确认能一起启用。流程 bot 加入后，自动检查和人工核对都要覆盖三方。

## #86　恢复后要不要再提醒一次

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/86#issuecomment-8139449667)。话题暂停由壳保存，宿主暂停只影响投递。** 用户说「先别提这件事」后，重启、改期或解除宿主暂停都不会解除话题暂停。用户自己调用 `together_recall` 仍可查阅。

**已有行为。** [共同经历](../packages/cortico-world-humanlike-remake/src/implementations/together.ts)在第 3 版 `threads.json` 中按会话与发言人保存 `pauses[]`。恢复话题时，`resume` 给原记录标记 `released`。`followAfter` 目前供回忆时展示，尚未接入定时提醒。按 [#81](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/81)，Persona 定时器能跨重启，内存里的人工暂停与投递闸门不能靠重启恢复。

**约定如何生效。** [#129](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/129) 要把 `threads.json` 升到第 4 版。壳在同一作用域保存每个话头的约定版本和已提示到的版本。Persona 的定时器只负责唤醒，携带包 id、模块 id、会话、发言人、话头 id 和约定版本。这六项一起构成去重键。

1. **改期与取消。** `revise` 修改 `followAfter` 时，版本加一并重排定时器。改回原时间也要加一。暂停、恢复、重启和重复唤醒都不换版本。`resolve` 结掉话头，关联约定随即作废。流程结束、停用、取消或被替换时也作废关联约定。旧回调不得提示或占用新版本。
2. **到期与重启。** Persona 按 #73 从 `personaState` 恢复流程计数和武装状态。即使过期定时器立即唤醒，也不在开机时补发。等下一次正常投递时，壳要确认作用域与版本相符、约定已到期且未取消、话头未结束、话题未暂停。模块须已启用，授权和关联流程仍有效，宿主暂停与投递闸门都未阻止投递。公开求助本身不触发提醒，见 [#37](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/37)。
3. **并发与崩溃。** [壳统一调度主动联系](adr/0002-shell-owns-proactive-contact.md)。壳按去重键原子领取，先落盘占位并记版本，投递前再核对一次条件。成功留回执，同一版本最多主动提一次。只有能证明尚未发出时才可重试。已交给宿主却没有结果时记为结果未知，禁止自动重发，可能漏掉一次。

**升级与回退。** 读到缺少约定版本的旧档时补默认版本，迁移一次，保留旧档，不批量重放。新增持久字段、壳与 Persona 的定时器交接、迁移和回退须随 #129 另写一份 ADR。

**验收示例。** 周一约定周二再聊，各种情况下应当看到以下结果。

| 条件 | 主动提醒 |
|---|---|
| 正常到期 | 下一次符合条件的投递提一次，重复唤醒不再提 |
| 周二提醒前暂停话题，随后重启两次 | 两次都不提。若仍是同一约定，恢复后在符合条件时可提一次 |
| 周三改约周四，再恢复话题 | 周二的旧定时器失效，不能提前提 |
| 周四仍处于宿主暂停 | 继续等。两种暂停都解除且本版本还没提过时，两次并发投递最多发一条 |
| 换了发言人，或周三已取消约定、结束关联流程 | 换人看不到这条约定。取消或结束流程后周四不再提 |

## 模块与混搭

### [#77](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77)　多个模块能否共用同一实现

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476)。多个模块可以共用一个实现，模块仍是可独立启停的行为单元。** [#131](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/131) 已在[词表](../GLOSSARY.md)中保留「模块」并补入「实现」。工具背后的可执行体称为实现，可以是 `builtin.*` 预审实现，也可以是包代码入口 `pack.run`。同一个模块也能绑定多个实现。

- 在独立包中为私聊和工作各声明一个模块，分别使用独立的模块 id、`<模块id>.enabled` 开关和工具 id，都绑定 `builtin.local_dictionary`。两者要能同时挂载，就不要放在同一个冲突组里。
- 两套记忆若要同时出现在家族面板，[现有选择逻辑](../packages/cortico-world-humanlike-remake/src/world.ts)只取首个匹配项，仍需另改选择入口。

第 2 版根清单的 `modules` 仍列模块文件路径，模块 id 取自模块文件。清单不引入 `Instance`、`ref` 或 `source`。[预审实现表](../packages/humanlike-playbook-schema/src/implementations.ts)继续记录工具实现与权限，不承担模块目录的职责。

本决定不涉及旧键迁移。[授权键](../packages/cortico-world-humanlike-remake/src/ledger.ts)按包 id、包版本、工具 id、作用域种类、作用域标识和级别生成。`moduleSwitchKey` 使用包 id 与面板键。这两种键都没有单独的模块 id 字段。#70 的家族包合并仍须按 #76 迁移旧状态。

### [#79](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79)　含包代码的混搭包如何导出

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79#issuecomment-8134848489)。工坊在现有单父派生流程上增加多来源混搭。** [#75](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634) 裁决的是包代码的能力。工坊的模型入口与签名方式由 #79 单独规定。

**选源。** 可选整包、模块或流程。选流程时要提示它所用的工具来自哪些模块。来源包 id、版本、摘要、粒度和来源到目标标识的映射留在工坊工作区。生成的是可独立使用的单包，不带来源清单或 `derived` 记录。`requires` 缺失就阻止生成，`usesIfActive` 缺失时在选源页提示。最终清单仍须通过 #76 的引用和环路检查。

**处理冲突。** 同名复用[共享裁决函数](../packages/humanlike-playbook-schema/src/composition.ts)，工坊补齐 `panelIds`，生成前须解决同名冲突。相同预审实现对照参数和作用域，`pack.run` 不算共用实现。功能相近只列证据。遇到互斥写入或重复发送，须明确选择。改名前展示受影响的引用，只自动重写结构化引用，源码硬编码和自然语言列给作者确认。

**比较与生成。** 只有第 2 步与第 4 步可以调用模型，且须使用宿主提供、明确授权的模型入口。

1. 确认范围与费用。列出拟发送的材料、模型与费用上限，排除私人数据与凭据。用户确认后才发送。
2. 只读比较。列出差异、依据、冲突和未知项，区分模型判断与实测证据，保留工作草稿。
3. 引导与锁定。作者可指定保留项、禁止新增权限，查看影响后返回或取消。
4. 生成隔离候选。用户点「开始融合」才生成，展示差异并用正式校验器核对锁定条件。违反条件就阻止采纳，不自动执行生成的代码。

没有模型时跳过费用确认，按差异和校验结果手工取舍。作者确认采纳后一次替换工作草稿，保留合并前快照，可整次撤销。失败时保留原稿与引导记录。

**导出与签名。** 纯数据混搭包可不签名导出。含 `code`、`scripts` 或 `ui` 的混搭包（含 `pack.run`）须由作者审核，在[开发者模式](../packages/cortico-world-humanlike-workshop/src/world.ts)点击「签名并打包」。密钥由宿主密钥柜提供，未配置就拒绝并提示。混搭过程不自动读密钥、不自动签名，不沿用来源签名、信任或授权。安装时重新核对信任、授权和隔离选择。

[展开](../packages/cortico-world-humanlike-workshop/src/derive.ts)（`expand`）仍只处理纯数据派生包，遇到 `code`、`scripts`、`ui` 就拒绝。混搭包不走这个入口。验收时改名检查引用、验证锁定项、取消一次再确认，移走全部来源后在干净环境重新导入（W05、W07、W10、T07）。

## 实施时如何核对

按 #70 与 #76 验证单包选择、默认包与旧家族键的映射，再重算启用结果。保留旧组合档，回退时旧版仍以有效旧档为准。清单升级、三方版本核对和话题提醒分别由 [#114](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/114)、[#128](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/128) 和 [#129](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/129) 跟进。第 2 版的整体验收见 [#132](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/132)。
