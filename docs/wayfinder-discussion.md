# 单包运行时还有哪些选择

**阅读说明。** 本文整理 [#69](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/69) 的讨论材料。已有行为以主干 `4bd9ada` 为基线（壳、工坊 0.2.1，清单版本 1）。标为「已定」的部分链接到维护者的裁决，其他建议、示例和验收草案仍待确认。第 2 版的新增能力尚未交付。

## 先看五个例子

| 票 | 使用场景 | 裁决或建议 |
|---|---|---|
| [#76](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76) | 两个模块都要用记忆，关一个会不会把记忆也关了？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)。仍有模块需要它，就保留。 |
| [#78](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78) | 甲页预览预设，乙页关了一个模块，甲页还能确认吗？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78#issuecomment-8134093509)。确认时重算，若切换效果不同，要求重新预览。 |
| [#80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80) | 作者加备注，和把 `flows` 拼成 `flowz`，能区分吗？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)。第 2 版根与模块清单顶层可写 `x-` 备注。`flowz` 报错并给修复建议。 |
| [#83](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/83) | 只想用包的人，要不要一起装制作工具？ | **待确认。** 建议保留独立工坊，两个 World 一起发版，允许分开安装。 |
| [#86](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/86) | 昨天说了先别提，今天重启会不会又来提醒？ | **待确认。** 建议保留话题暂停。恢复后等下一次合适的投递，同一次约定最多提示一次。 |

[#75](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634) 已确定[作者 SDK 的能力范围](author-sdk.md)。末尾记录 [#77 的模块身份](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476) 与 [#79 的工坊混搭](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79#issuecomment-8134848489)。单包迁移、流程分工与调用方限制分别见 [#70](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70#issuecomment-7996715747)、[#73](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/73#issuecomment-8014111525) 与 [#74](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/74#issuecomment-8086104982)。版本支持范围以后续 [#80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721) 为准。

## #76　关掉一个模块时，谁还需要它

**已有行为。** [壳的开关判定](../packages/cortico-world-humanlike-remake/src/world.ts)在自定义预设下先看显式值，再看面板默认值。其它预设限定可选范围。设置读不出来时停用。[每轮挂载](../packages/humanlike-playbook-schema/src/plan.ts)先裁决冲突，再反复摘掉缺少已挂载依赖的模块。即使一个开关亮着，本轮也可能没有挂载。

[#96 的合一草稿](../packages/cortico-world-humanlike-remake/packs/humanlike-unified/playbook.yaml)已写了六个不同的 `source`，全部是可选启动，强弱依赖列表都为空。这份草稿还不能加载，也没覆盖共享依赖的例子。

草稿包内的[说明](../packages/cortico-world-humanlike-remake/packs/humanlike-unified/README.md)保留了起草时的进度。「等 #75」「等 #76」「等 #77」「等 #80」四项已分别定下[作者能力](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634)、[启动规则](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)、[模块身份](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476)和[版本及字段规则](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)。草稿的 `{id, source}` 写法未被采纳，发布格式仍用模块文件路径。草稿本身没有包代码。默认阻断已经生效，自动流程的事前明示尚未实现。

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

`startup`、同启停组的 `group`、`usesIfActive` 仍是候选字段名。最终拼写、错误码和文案留给规范阶段。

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

两个视图只读。消息的最终字段名与取值、词表措辞留给规范阶段。

## #80　能保留什么，能运行什么

**现行第 1 版。** [共享校验器](../packages/humanlike-playbook-schema/src/validate.ts)目前允许根清单的 `flowz` 和模块的 `bogusField` 通过。给一项状态加 `bogusNested` 则报 `E_STATE_SHAPE@state[0]`。[工坊保存](../packages/cortico-world-humanlike-workshop/src/editor.ts)会校验整包，哪怕只改版本号也会拒绝这份含非法状态的草稿，原文件不变。

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)。编辑保留原文，安装与启用另做校验。** 第 2 版落地时只支持第 2 版，第 1 版退役。这取代了 [#70](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70#issuecomment-7996715747) 中长期接受第 1 版的安排。先查 `schemaVersion` 和 `hostApi`，再查字段形状。不支持的版本报版本错误。

| 输入 | 编辑与导出 | 安装与启用 |
|---|---|---|
| 已退役的第 1 版 | 只读原文，按原字节另存副本，不改写、不重签 | 拒绝安装与启用，提示先升级到第 2 版。第 1 版对 `flows`、`callers` 的特判一并退场 |
| 第 2 版 | 未编辑的字节原样保留，包括注释、键序和未知键。保存前仍须通过整包校验 | 根与模块清单顶层只额外接受 `x-` 备注。其他未知顶层键报错，指出文件、字段和修复办法 |
| 更新且未支持，或未知版本 | 只读原文，按原字节另存副本，不改写、不重签 | 拒绝安装与启用，提示需要支持该版本的壳 |

较旧且仍受支持的版本目前为空。内置包和测试夹具随第 2 版一起升级。

- `x-` 只放受限的纯数据，计入内容摘要。壳只从已知字段构造执行输入，备注不能授权、引入实现、改变隔离或触发行为。备注值中名为 `flows`、`callers` 的数据键原样保留。
- 嵌套声明不开放 `x-`，补齐 `ToolBinding` 与面板字段对未知键的检查。保留 `tests` 的旧方言。
- `commitDraft` 写盘前仍校验整包。非法草稿须先修正，普通表单应允许删除未知键或跳到源码、节点编辑。具体入口与数据上限留给规范阶段。

**验收条件（W04）。** 在第 2 版根与模块清单各放一份 `x-note`，内含 `flows`、`callers` 两个普通数据键。改版本号和模块优先级，保存、导出、重新导入，核对四个值。另测 `flowz` 的修复建议、状态内未知键的 `E_STATE_SHAPE` 和拒绝保存后原稿未变。第 1 版包和未知版本包都应收到版本错误。

## #83　制作端是否还需要独立安装

**建议保留两个 World。** [工坊](../packages/cortico-world-humanlike-workshop/package.json)有 `sensitive-data` 和 `injection-risk` 两个标签，14 个 `workshop_*` 工具直接供制作使用。壳只公开 `humanlike_list`、`humanlike_exec`、`humanlike_debug`。保留这些入口和既有调用方式，使用包的人可以不装工坊。

合并能省去一份登记和配对发版，但会把制作端的依赖与风险标签带给只用壳的人。改成 bot 还要逐项安排工具、面板和密钥入口。#73 为流程选择 Persona，理由是持久定时与投递，工坊的编辑工作没有这个需求。

**代价与核对。** [登记表](../packages/cortico-world-humanlike-remake/src/version-registry.ts)依赖同进程的全局槽。发版人应从同一次构建取两份包，核对包版本和登记的 schema 版本，分别单装，再交换加载顺序看双方 `preflight`。只改一方的任一版本，两边都应拒绝共同启用。能读旧清单不等于两份程序能混版运行。若宿主改为分进程，须在安装或启动边界另做版本核验。

## #86　恢复后要不要再提醒一次

**已有行为。** [共同经历](../packages/cortico-world-humanlike-remake/src/implementations/together.ts)按会话与发言人保存暂停记录。主动提起与用户自己查阅要分开，现有查阅结果会标出暂停。改期会修改同一个话头的 `followAfter`。按 [#81](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/81)，Persona 的定时器能跨重启，待投递队列、宿主暂停和投递闸门不能靠重启恢复。

**建议由壳保存话题暂停和约定版本。** 它们跟随同一作用域的记录，能与改期、取消一起更新。包配置不承担逐条用户状态，定时器只负责唤醒。宿主暂停只影响当次投递，解除宿主暂停不会解除话题暂停。Persona 按 #73 保存流程进度，重启后先读当前包、模块与约定，再决定要不要重设定时器。

- **身份。** 用包、模块、会话、发言人、稳定话头标识和持久递增的约定版本共同去重。定时器只携带原身份与版本。暂停、恢复、重启和同一约定的重复唤醒不换版本。改期即使改回原时间也换版本。修改时间不能绕过已暂停的话题。取消和流程结束作废关联约定，旧回调不得消费新约定。
- **时机。** 到期后等下一次符合条件的投递，不在开机时补发。核对所属作用域、流程仍有效、模块已启用、授权、暂停、截止时间和宿主闸门。未知状态不投递。按 [#37](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/37) 的更正，公开求助本身不会触发提醒。
- **并发和崩溃。** 让壳按同一个键原子领取，投递前再次核对有效性。成功就留回执。能证明还没发出的才可重试。若已交给宿主却没有结果，记为结果未知，禁止自动重发，代价是可能漏掉一次。旧记录没有稳定身份或版本时，先迁移核对，不能批量重放。

**验收草案。** 周一约周二再聊，周二暂停后重启两次，主动提示为零。周三改约周四，周二的旧定时器失效。恢复话题也不能提前发。周四仍处于宿主暂停时继续等，恢复后两次并发投递最多一条。换发言人不得看到这条约定。若周三已取消或结束流程，周四为零。建议在增加持久字段前另记 ADR，明确壳与 Persona 交接、迁移和回退。

## 实例与混搭

### [#77](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77)　模块是否要分成实现与实例

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476)。不拆分，继续用模块表示可独立启停的行为单元。** 规范阶段更新词表时保留「模块」原定义，新增「实现」，不新增「实例」。工具背后的可执行体称为实现，可以是 `builtin.*` 预审实现，也可以是包代码入口 `pack.run`。一个模块能绑定多个实现，多个模块也能共用一个实现。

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

## 确认之后

等 #83、#86 定稿后，统一核对各节，再更新词表、必要的 ADR 和迁移用例。按 #70 与 #76 验证单包选择、默认包与旧家族键的映射，再重算启用结果。旧组合档保留，回退旧版会重新以有效旧档为准。以上都不要求现在让第 2 版草稿通过现行校验。
