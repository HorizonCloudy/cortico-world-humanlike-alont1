# 单包运行时还有哪些选择

**阅读说明。** 本文整理 [#69](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/69) 的讨论材料。已有行为以主干 `c2d85f1` 为基线（壳、工坊 0.2.1，清单版本 1）。标为「已定」的部分链接到维护者的裁决，其他建议、示例和验收草案仍待确认。第 2 版的新增能力尚未交付。

## 先看五个例子

| 票 | 使用场景 | 裁决或建议 |
|---|---|---|
| [#76](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76) | 两个模块都要用记忆，关一个会不会把记忆也关了？ | [已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)。仍有模块需要它，就保留。 |
| [#78](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78) | 甲页预览了预设，乙页又关了其中一个模块，甲页还能直接确认吗？ | 拒绝旧预览，保留乙页的操作，展示新差异。 |
| [#80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80) | 作者想加一条备注，和把 `flows` 拼成 `flowz`，能区分吗？ | 新版只在清单顶层留出 `x-` 备注，拼错字段要指出位置。 |
| [#83](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/83) | 只想用包的人，要不要一起装制作工具？ | 保留独立工坊，两个 World 一起发版，允许分开安装。 |
| [#86](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/86) | 昨天说了先别提，今天重启会不会又来提醒？ | 保留话题暂停。恢复后等下一次合适的投递，同一次约定最多提示一次。 |

[#75](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634) 已确定[作者 SDK 的能力范围](author-sdk.md)。末尾为 #77 和 #79 准备讨论材料。这里沿用 [#70](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70) 的单包迁移方案、[#73](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/73) 的流程分工与 [#74](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/74) 的调用方限制。

## #76　关掉一个模块时，谁还需要它

**已有行为。** [壳的开关判定](../packages/cortico-world-humanlike-remake/src/world.ts)在自定义预设下先看显式值，再看面板默认值。其它预设限定可选范围。设置读不出来时停用。[每轮挂载](../packages/humanlike-playbook-schema/src/plan.ts)先裁决冲突，再反复摘掉缺少已挂载依赖的模块。即使一个开关亮着，本轮也可能没有挂载。

[#96 的合一草稿](../packages/cortico-world-humanlike-remake/packs/humanlike-unified/playbook.yaml)已写了六个不同的 `source`，全部是可选启动，强弱依赖列表都为空。这份草稿还不能加载，也没覆盖共享依赖的例子。

草稿包内的[说明](../packages/cortico-world-humanlike-remake/packs/humanlike-unified/README.md)记录起草时的进度。该草稿没有包代码，表中「等 #75」已由[维护者的裁决](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634)更新。隔离默认阻断已生效，自动流程的事前明示尚未实现。

**[已定](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/76#issuecomment-8124660434)。开关和本轮挂载分开判断。** 保留第 1 版行为。第 2 版用 `startup.mode` 区分两种启动方式。

- `required` 表示必启。显示原因，不能单关。必启也要过授权、隔离与本轮触发检查。
- `optional` 接受用户开、关、跟随默认三种意愿。`enabledBy` 指向用户操作的面板键，`startup.defaultEnabled` 给出默认值。若它与面板字段的 `default` 冲突，工坊在保存前指出两处位置。

1. **校验关联。** 硬依赖 `requires` 和弱关联 `usesIfActive` 的目标都必须在本包内存在，找不到就拒绝整包。合并两种边查环，包括自环。例如 A 依赖 B，B 又弱关联 A，两条边合起来就成了环。有环就拒绝整包并列出环上的模块。
2. **校验分组。** 同启停组共用一份意愿，启动模式或默认值不一致就报错。把每组缩成一个点，去掉组内边，再查组间环。组内互斥、强制同时挂载的链上互斥都要指出冲突双方。
3. **推导开关。** 用纯函数从声明、预设和用户意愿算出每项的开关与原因。按稳定标识排序，输入相同就给相同结果。把必启、明确开启、跟随默认且默认开启的项作为起点。沿硬依赖走到没有新增项，记录每项被谁需要。预设排除或显式关闭的项不能被悄悄打开。
4. **预览。** 用原意愿和候选意愿各算一次，返回新增、停用、保留原因和受阻路径。若要关的项仍被可选项需要，列全要连带停用的项，另行确认。若路径通向必启项，拒绝并展示完整路径。反过来，开启时遇到明确关闭的依赖，也要先征得变更同意。预览不写盘，取消无变化。
5. **确认。** 重算并一次写入意愿，不能把自动拉起记成用户保留。面板、报错、`humanlike_list` 与 `humanlike_exec` 对同一原因给出相同说明。
6. **每轮挂载。** `conflictGroup` 按优先级选择互斥项，分不出高低就整组停。硬依赖未挂载时，反复摘除需要它的模块，直到没有变化，不补选、不改意愿。弱关联只在对方本轮已挂载时才生效。对方没挂载，当前模块仍可用，工坊和调试信息给作者提示。弱关联不拉起、不挽留，也不递归。

**验收条件（T05、H04、W03）。** A 和 B 都依赖默认关闭的 D，C 只在 D 已可用时配合。关 A，D 留下并注明 B 仍在用。再关 B，D 随之关闭，C 仍可用。先手动保留 D 再关 B，D 留下。若必启项 R 依赖 A，单关 D 要展示 `R → A → D`，任何一项都不变。

**[旧档迁移](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/70#issuecomment-7996715747)。** 先把五个家族包并入默认包。升级后首次启动时，用户确认新的 `packs` 基线后再迁移状态。新键缺值时回读 `state/<旧家族包>/<模块>`，只迁移一次，写进默认包的新键，保留旧键。保存 `activePack` 时只在确认处更新配置基线，不顺带认可其他改动。

**[版本登记](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/73#issuecomment-8014111525)。** 流程 bot（`humanlike-flows`）加载时，与壳、工坊用同一张表登记包版本和共享 schema 版本。三者启用顺序不限，版本不一致时在预检或启用时拒绝并说明原因。

`startup`、同启停组的 `group`、`usesIfActive` 仍是候选字段名。最终拼写、错误码和文案留给规范阶段。

## #78　预览凭什么还有效

**已有例子。** 在基线从 `custom` 预览 `daily`，预览显示将开启 `feeling` 并增加 `feeling_now`。另一页关闭 `feeling.enabled` 后，旧预览还能保存，实际模块却是关闭的。[模板面板](../packages/cortico-world-humanlike-remake/src/packs/panel.ts)的 `previewId` 和 `previousPin` 可分别核对登记候选与原固定值，覆盖不到这次预设变更。

| RFC 形状 | 现状 | 建议与理由 |
|---|---|---|
| Package、Playbook | [词表](../GLOSSARY.md)用 Playbook / 包指交付物 | 沿用词表，谈格式时写「Playbook 协议」，避免同一词同时指协议和文件。 |
| Profile | [设置文件](../packages/cortico-world-humanlike-remake/src/ledger.ts)里有 `modules`、`panel` 和 `authorizedTools` | 用 Profile 指使用者的选择与覆盖值。按 #70 引用宿主保存的当前包，不另存同一选择。授权仍由宿主管理，不能随包或 Profile 复制。 |
| Plan | 开关和每轮挂载分别计算 | 表示给定包和设置下算出的生效结果，能重算。每轮另判触发和权限，不把上轮挂载持久化。 |
| ChangeRequest、Preview、ActivePlan | 各入口已有局部预览令牌 | 请求带 `baseRevision`，预览带原版本、一次性标识和差异，确认成功返回新版本及结果。拒绝时返回过期原因和刷新入口。 |
| ModuleView、SettingsView | 面板各读所需信息 | 模块列标识、意愿、生效值、依赖路径和不可用原因。设置列键、来源、默认值、覆盖值和可编辑性。两者只读，隐藏敏感值。 |
| Diagnostic | `code`、`file`、`field`、`message` | 保留四项，按需加 `severity`、`relatedIds`、`remedy`，让面板能跳到冲突项并给修正办法。 |

**建议。** 每个 Profile 持久保存递增版本。预览绑定操作人、作用域、包标识与内容摘要、请求和输入版本。切包、影响结果的设置或策略变更都使旧预览失效。即使开关改回原值，旧页也不能冒充刚预览过。无关的界面偏好不参与。确认时在同一写入边界内复核、消费令牌并提交，失败保留旧档。重启后不恢复未确认的令牌。授权要在使用时重查。

代价是所有相关写入口都得维护版本，恢复备份还要让旧令牌失效。只修某个预设时，可先复读该次预览的实际输入。这样能发现上面的例子，发现不了改过又改回的过程。

## #80　能保留什么，能运行什么

**现有差异。** 在[共享校验器](../packages/humanlike-playbook-schema/src/validate.ts)上，根清单的 `flowz` 和模块的 `bogusField` 可以通过。给一项状态加 `bogusNested` 则报 `E_STATE_SHAPE@state[0]`。[工坊保存](../packages/cortico-world-humanlike-workshop/src/editor.ts)会校验整包，哪怕只改版本号也会拒绝这份草稿，原文件不变。

**建议先按协议版本分级，再分别处理编辑和准入。** 下面以能读第 1、2 版的未来工坊为例。

| 输入 | 编辑与导出 | 安装与启用 |
|---|---|---|
| 较旧且支持，第 1 版 | 保留已有的无害顶层扩展，未知项警告，不自动改版 | 按第 1 版校验。依 #73、#74 拒绝第 2 版才有的语义，如根或模块的 `flows`、工具的 `callers`。 |
| 当前，第 2 版 | 根与模块清单顶层只额外接受 `x-` 备注。拼写错误提示文件和字段 | 共享校验器按位置列明合法字段，声明内部的未知键继续拒绝。 |
| 更新且未支持，或未知版本 | 只看原文、按原字节另存副本，不重签、不改写 | 拒绝安装与启用，提示需要支持该版本的壳。 |

保留整包校验后再保存的顺序。代价是含非法声明的原稿须先修正，工坊不能把它当可用草稿保存。`x-` 只接受受现有文件和结构上限约束的数据。校验器负责形状，壳只从已知字段构造执行输入。备注计入内容摘要，不授予权限、引入实现或改变隔离。用户字典里恰好叫 `flows` 的键也不应被递归拦截。

**验收草案（W04）。** 第 1 版根与模块各带一份 `x-note`，里面含 `flows`、`callers` 两个普通数据键。编辑版本号与模块优先级，保存、导出，在旧壳导入后核对四个值。再用第 2 版的 `flowz` 和状态内部的未知键分别试错，检查位置、修复建议及原稿未变。旧壳不因此获得读第 2 版的能力。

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

**建议暂不拆实例。** 私聊和工作分别开关查词功能，可以分别声明模块、开关与工具标识，共用同一个查词实现。两套记忆若要同时出现在家族面板，[现有选择逻辑](../packages/cortico-world-humanlike-remake/src/world.ts)只取首个匹配项，加一个实例名仍需改造选择入口。前者可以分开声明，后者缺少目标选择。这两个场景还不足以要求所有作者迁移。

若出现两份独立声明也无法表达的需求，再把「模块」保留给可启停的行为单元，「实现」指可复用定义，「实例」指包里引用它的一次具体配置。`ref` 和 `source` 必须恰有其一，前者要有单独的模块目录。[预审实现表](../packages/humanlike-playbook-schema/src/implementations.ts)只描述工具实现与权限，不能充当模块目录。

| 如果拆分 | 必须先解决的迁移 |
|---|---|
| 状态目录、面板键、`moduleSwitchKey` | 旧模块一对一映射到同名实例，首次读旧值写新键，旧档留作回退。一对多要求用户指定归属。 |
| 工具与授权台账 | 目标工具标识要唯一，原授权不能自动复制给第二个实例。 |
| 事件信封、家族面板 | 指向具体实例，连同 `包@版本/模块` 的选择键一起换。旧事件无法唯一定位时拒绝分派。 |

### [#79](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79)　含包代码的混搭包如何导出

**已定的边界。** #75 允许包经授权使用宿主配置的模型。这项许可只适用于包代码。工坊如何比较和生成候选、谁给混搭包签名，仍由 #79 决定。

**现有两个入口。** [展开](../packages/cortico-world-humanlike-workshop/src/derive.ts)只为纯数据派生包去掉派生记录，遇到 `code`、`scripts`、`ui` 就拒绝。[开发者签名](../packages/cortico-world-humanlike-workshop/src/world.ts)可经宿主密钥签名打包，保留原草稿里的派生记录。因此签名成功也不能证明已经独立展开。

**建议仍在工坊做。** 保留单父的派生、对比、更新与展开。多来源候选另存清单，用来源包标识、版本、摘要、类型和路径映射到目标标识。选整包可展开到模块与流程。必需依赖和可选配合分栏，前者未解决不能生成。复用[共享裁决函数](../packages/humanlike-playbook-schema/src/composition.ts)检查它能表达的冲突，再按单包整体验证。

- 同名先改标识，同实现对照参数和作用域，功能相近只列证据，互斥写入或重复发送要求明确选择。只重写结构化引用。源码里的硬编码要人工处理，不能全局替换。
- 先确认比较范围、模型和费用，再只读比较并标明证据。用户选择取舍并锁定内容，最后另行确认费用才生成隔离候选。比较只接只读输入，生成只能写候选，两者都须由宿主提供明确授权的模型入口。没有入口时用逐项差异和手工选择完成同一路径。
- 只在确认后整体替换，可整次撤销。含受审内容时阻止自动展开，待生成独立草稿并审核后由作者显式签名，不自动读密钥，不沿用来源签名或权限。移走所有来源，在干净环境重新导入、查引用、验签和核对权限，再算完成（W05、W07、W10、T07）。

## 确认之后

逐票记录取舍，再更新词表、必要的 ADR 和迁移用例。按 #70 与 #76 验证单包选择、默认包与旧家族键的映射，再重算启用结果。旧组合档保留，回退旧版会重新以有效旧档为准。以上都不要求现在让第 2 版草稿通过现行校验。
