# cortico-world-humanlike-remake

人味·重制的执行壳：一个通用 World，对模型只暴露 `humanlike_list`、`humanlike_exec` 与只读的 `humanlike_debug`。

- World id：`humanlike-remake`（npm 包名 `cortico-world-humanlike-remake`）
- World API：6
- 数据命名空间：`<dataDir>/humanlike-remake/`
  - `packs/<包 id>/`：用户导入的 Playbook 包（只读，不进程序目录）
  - `overrides.json`：**内置包替换台账**（`formatVersion` + 每条记录：包 id、用户包版本 `packVersion`、内容指纹、批准时间、批准时的内置包版本与指纹）；只有显式批准、指纹一致且内置包未变时，用户包才盖过同 id 内置包
  - `settings.json`：**授权台账**（`authorizedTools`：A/B/C 授权记录）、**模块开关**（`modules`：含包 id 的存储键 → 是否启用，见 `moduleSwitchKey`）与**包面板值**（`panel`：包 id → 面板键 → 原值，预设/rpBoost/customPrompt 等，见 ADR 0003）。壳读它判定，面板确认/撤销/授予或改面板时写它；只改其中一段时其它段原样保留。
  - `pending.json`：**待确认队列**（A/B/C 请求、状态、决定时间、确认后对应的授权键）。面板确认/拒绝时写它；执行 C 级后作废对应请求。
  - `receipts.json`：**回执账本 v2**：每条含会话 + operationId、去重键、工具身份（包 id/版本、模块、工具）、状态（`running` / `succeeded` / `failed` / `unknown`）、创建与更新时间、摘要和结果正文。
  - `proactive.json`：**主动联系台账**：待发意图（含登记时的包身份、启用期与授权级别/会话）、已提醒或婉拒的事件键、发送历史、最后一次发送/婉拒时刻、连续婉拒次数与当日额度。读失败或任一条坏记录（含解析不出的时间/日期）都让整个调度 fail-closed（不登记、不发送），不当成空台账。
  - `suppression.json`：**删除抑制表（墓碑）**。每条只有分包 HMAC 后的 id、正文与范围标签以及时间，不含明文；文件级签名与其它台账同一套密钥。它**不随包导出**，只随删除凭据（同一份密钥 + 这个文件）一起备份/迁移。
  - `export-audit.json`：**导出审计**。每次导出的时刻、操作者、范围、段计数与是否包级二次确认；只记元数据，不记正文。
  - `import/`：**旧档一次性导入**的产物（#15）。`humanlike/<文件名>` 是旧档副本（原样保留，卸载也不删），`snapshot.json` 是导入前的现场快照（设置文件是否存在与逐键原值、每个副本的原字节、已完成的写入记录），回滚成功后删除。
  - `reviewed-trust.json`：**作者公钥的 TOFU 信任锚**（包 id → PEM 公钥）。首次确认后固定；公钥变化要醒目重确认，不静默替换。
  - `isolation.json`：**脚本包的隔离级别选择**（包 id → `{hash, level}`）。哈希是包内容清单的 sha256；内容一变就重新询问。

## 切换当前包与旧档回退（#116）

在「已安装包」找到目标包，核对版本和来源，点击「设为当前包」。宿主通过 `ctx.persist` 保存 `worlds.humanlike-remake.activePack`，立即刷新挂载。卸载当前包会清空选择，重启后仍需手动选包。其他包的文件和设置保留。切包遇到配置差异时，先在「安全」核对差异，只在确认改动可信后重建基线。

升级前请备份宿主配置和数据目录。本发布周期只读兼容原来的 `composition.json`（含自定义 `compositionFile` 路径），不改写、不自动删除。首次读取有效旧档时只取主包，扩展和覆盖不再生效。没有主包但存在启用的扩展、签名异常或内容无效时暂停挂载，提示手选，不写迁移标记。旧组合档位于默认或自定义路径时，若安全基线缺失，均须先人工核对。在「安全」重建基线后会自动重新读取并验证待迁移的旧档，仍有异常时会继续提示手选。没有旧档时沿用当前包。迁移成功或手动切包时一并保存 `compositionMigrated: true`，之后即使当前包为空也不会再读旧档。

**回退旧版时，以原组合档为准。** 它会覆盖新版选择的效果。例如旧档为 A、新版改选 B，退回旧版会再次使用 A 和原扩展。请在回退前记下新选择，同时保留适配旧版本的配置与基线备份。

面板调用改用 `packs.selectPack({ packId })`。包管理的 `select`、`setExtension`、`composition`、`previewComposition`、`saveComposition`、`resetComposition` 及授权面板的旧组合入口已移除。共享裁决函数 `resolveComposition` 仍供校验与工坊使用。

## 安装与分发（#40）

- 自包含：共享 `humanlike-playbook-schema` 在构建时内联进 `dist/index.js`，npm 包里没有 `workspace:` / `file:` / `link:` 依赖，安装时不需要本仓的其它包。
- 入口是预构建的 `dist/index.js`（`main`），源码仍在 `src/`；`prepack` 先跑 `pnpm build`，所以 `pnpm pack` 出来的 tarball 一定带产物。
- 安装：在宿主的扩展工作区安装 tarball，重启 Cortico，再到 World 页启用。

  ```sh
  pnpm add ./cortico-world-humanlike-remake-0.2.1.tgz
  ```

- 干净环境自检：`pnpm verify:install`（打包 → 解包到空临时目录 → 只靠 tarball import → `dryMountWorld` 干装载）。不联网、不依赖克隆仓库。
- 限制：本包与 `cortico-world-humanlike-workshop` 共享同一份 Playbook schema。两个 World 同时启用时必须是同一包版本；版本不一致会在 `preflight` 被拒绝，文案给出两个包版本、schema 版本与升级步骤。单独启用任意一个不受影响。

## 家族包：文本记忆（humanlike-memory，#16）

内置包 `packs/humanlike-memory/` 是随壳分发的 Playbook 数据，不是第四类扩展。一个模块 `memory`，五个工具：`memory_remember`、`memory_recall`、`memory_inspect`、`memory_stats`、`memory_forget`；注入走 `turn_event` 与 `tool_receipt` 两条通道。

- **数据**：`<dataDir>/humanlike-remake/state/humanlike-memory/memory/index.json`。整档原子替换；删除是墓碑（正文立即消失，只留标识与作用域字段），压缩墓碑走 `memory_forget {compact:true}`。每条记录可带作用域轴（位置/会话/主体）；旧档没有它时按 `sessionKey`/`personId`/`groupId` 映射，未知口径只保留会话，不猜。
- **两个键**：宿主会话键（`ToolCallContext.role` / 附注 `sessionKey`）只用于授权与回执；谈话键由发送者键派生（群 `group:<id>`、私聊 `private:<人>`），用于记录归档与作用域过滤。定义在 `src/implementations/memory.ts`。
- **作用域**：走五词模型（pack/group/private/session/person，见下文「数据作用域、删除与导出」）。私聊按人跨私聊会话；群级对全群可见；某人写在群里的只在该群、且本人发言时可见；工作场景只给群级、无主体（附注与工具同一规则）。保留期 180 天，超期在写入与 `memory_stats` 时清理。
- **隐私**：入库前压成单行并脱敏；按人删除（`memory_forget {person}`）与按人导出（`memory_inspect {person, export}`）；导出默认当前范围、带导出清单并记审计；删除会级联脱敏回执与主动联系历史，并写不可复活的墓碑。默认 hash 嵌入，零模型调用、零联网。

## 数据作用域、删除与导出（#48）

五词模型只有一份定义：共享包 `src/scope.ts`（解析、格式化、组合规则、判定、派生交集、导出清单）。壳的归一化在 `src/scope.ts`，记忆模块用同一份判定，不另写规则。

- **五个词**：`pack` 是根容器；`group` / `private` 是谈话位置；`session` 是位置下的叶子会话；`person` 是主体轴，单独出现只用于管理面（面板/导出）。
- **组合规则**：至多一个位置、至多一个主体；`private` 与 `person` 必须是同一个 id；群里某人只在该群、会话里某人只在该会话；`person` 单独只用于管理面。
- **默认最小**：缺省字段就是最窄范围。扩大只能由用户显式开关或逐次授权；`private → group`、`group G → group H`、`person P → person Q` 永远禁止。
- **判定顺序**（`decideScope`）：保留期/墓碑 → pack → 工作收窄 → 位置/会话匹配 → 主体 ∈ 当前发言人 → 场景。第一个拒绝即返回，并带规则名（`retention`/`tombstone`/`pack`/`work`/`location`/`subject`/`scene`）。
- **旧口径**：`senderKey` 的 `group:` / `private:` 前缀是产生方约定，不是宿主契约；解析不出唯一位置时回退成「仅 session、无 subject」，绝不猜。
- **派生数据**：范围 = 来源范围的最严交集（`intersectScopes`），带来源标签；聚合、摘要、编码不得变宽。导出清单逐段核对「不得变宽」（`scopeWithin`）。

### 切换群聊和私聊

同一宿主会话中，社交、情绪、语料和口风的场景预设按最后一封来信判断。若选择「仅群聊」后回到私聊，或选择静默预设，下一轮不再追加对应的静态说明与动态附注。只授权其他工具、没有授权召回时也遵守这个选择。口风在工作场景整段收起。

这一判断只用于裁剪提示。读取档案仍核对完整的发送者集合。多处来信混在一个会话时，能看到通用说明不代表能读取私人档案。壳能限制新附注和工具回执，无法删除宿主之前已经保存的消息和模型上下文。

### 删除与导出

- **删除是墓碑 + 级联**：正文从记忆档案里立即消失；回执账本与主动联系台账里的副本一起脱敏（正文换占位符，operation id、状态、结局与时间保留）；命中的待发主动联系意图直接作废，不能再发出去。
- **墓碑不存明文**：id、正文与范围标签都用分包密钥的 HMAC 子密钥（`HMAC(master, 'humanlike-remake/tombstone/v1')`，条目再做域分离），不存裸散列，避免用候选正文离线穷举确认。抑制表不随包导出，只随删除凭据走。
- **不可验证的墓碑 fail-closed**：换机、丢密钥、文件被改或截断时，恢复闸拒绝导入任何旧备份，直到密钥恢复；不会因为「验不过」就把数据放进来。
- **换机恢复顺序**：先恢复密钥（宿主 secret 或 0600 本地密钥文件），再恢复数据（含 `suppression.json`）。反过来导入会被拒绝，这是有意的。
- **真实边界**：World 只能读宿主事件库、不能删改；所以「删除后不可检索」只覆盖壳自有文件。宿主事件库、模型上下文与已经发出去的消息不可撤回，这里不假装能撤回。
- **导出默认当前范围**：`person` 是上限，不自动扩权（群里导出自己不会吐出私聊）；包级导出（面板没有位置/会话/主体时）必须二次确认；每次导出都写审计（谁/何时/范围/段计数）。面板 RPC 提供 `deletePreview`、`export`、`exportAudit`、`suppression`。
- **面板设置不按人覆盖**：设置仍是包级配置（ADR 0003），不按人存第二份；按人的差异只体现在数据本身与导出/删除时的显式范围参数里。

## 声明式状态（#52）

模块可以在清单里用 `state` 声明自己的状态变量：名字、类型（`boolean`/`string`/`number`/`enum`）、默认值、范围（`min`/`max`）或枚举值（`values`）、作用域（五词模型的子集，缺省全部五词 = 最窄）、可选标签与说明、是否面板可见、可选保留期。声明与取值规则只有共享包 `src/state.ts` 一份：非法声明 fail-closed，按 `E_STATE_*` 错误码拒绝；读取沿用面板 `reads` 规则（`number` 越界夹取、类型或 `enum` 非法退回默认值），写入不猜（类型或 `enum` 非法直接拒绝，`number` 越界夹取并明确告知）。

- **存储**：只落壳自己的持久层 `<dataDir>/humanlike-remake/state/<包>/<模块>/`。每个声明名一份索引 `state-<name>-index`，每个作用域一份值 `state-<name>-<sha256 前缀>`；文件名绝不直接拼作用域 id，原始作用域只作为值里的字段保存。
- **判定**：读、写、删、导出全部走共享 `decideScope`（经壳的 `DataPlanePort`），带保留期、墓碑、工作场景与发言人收窄；不另写一套规则。
- **删除与导出**：删除先记墓碑再删值（墓碑记不下就不删），索引最后改；导出逐条过 export 判定，段清单由 `buildScopeExportManifest` 核对「不得变宽」并写 `export-audit.json`。宿主事件库、模型上下文与已发消息仍不可撤回。
- **坏档**：索引、封装、载荷或 HMAC 任何一处不对都整份拒绝，不静默当空，也不把坏封装当成合法值。
- **保留期**：读取/导出时判定；`sweep` 才会真的删过期条目，过期文件不保证已从磁盘消失。
- **模型入口**：本票不开放任意写入。模型只能经声明式动作改状态（#53）；状态不读密钥，也不拿 `process.env`。
- **面板**：`state` 面板列出声明、当前作用域的值与已存条目，可调整、重置、导出、清理过期；写操作过写权与模块停用判据，包级范围默认只读、需显式确认。

## 声明式动作与规则（#53）

模块可以在清单里用 `rules` 声明规则：`id`（模块内唯一）、`when` / `unless`（复用模块的复合条件树，并可写状态比较叶子 `{state, op, value}`）与有序的 `actions`。动作只有六种：`set`、`increase`、`decrease`、`append`、`tag`、`expression`。声明与求值规则只有共享包 `src/rules.ts` 一份，非法规则按 `E_RULE_*` 错误码拒绝。

- **目标只能是本模块的状态**：动作与条件引用的状态必须在同一模块的 `state` 里声明，类型必须匹配。`append` 只对 `string`（总长上限 4096）、`tag` 只对 `string` 集合或 `enum`；`increase` / `decrease` 只对 `number`，越界仍按 reads 规则夹取。没有新增第五种状态类型。
- **执行位置**：规则属于模块，在 `humanlike_exec` 调用本模块工具、工具成功返回之后执行。授权粒度仍是 per tool：入口已对这次调用做过一次授权，整条序列共用它，不登记新的待确认请求。
- **每步核对，不新造权限表**：每步先算它需要的权限（`state.write.<模块>` 或 `prompt.inject.<模块>`），再核对该权限被工具声明的 `permissions` 覆盖、且所需级别不超过本次授权级别（`levelOfPermission` 同一张表；`prompt.inject` 已入表为 B）。不满足就跳过并写明原因。
- **包级范围**：自动规则一律不写包级数据（纯 `pack` 声明整步跳过）；只有面板能带 `confirmPack` 显式确认。
- **上限**：步数、动作数与传播轮数是硬常量（共享包 `RULE_HARD_LIMITS`），模块只能用 `ruleLimits` 降低；每步之前检查中止信号、写权与模块停用。
- **回执**：未授权、级别不足、包级、缺轴、不可见、超预算逐条列出；部分成功如实列已执行/未执行。规则没跑完（中止、写失败）时整次调用按结果未知收尾，不重试副作用。
- **expression**：只生成文本，有单项与合计长度上限；只随工具回执返回，不发消息、不调模型。
- **来源**：状态值封装的 `sources` 标 `rule:<id>` 与 `action:<type>`，导出时能说清依据。

## 声明式工具（#54）

模块可以在清单的 `tools` 里声明两种条目：实现绑定（`implementation`，旧形状）或声明式工具（`id`、`description`、`permissions`、`input`、`actions`、`result`）。模型仍然只看到 `humanlike_list`、`humanlike_exec` 与只读的 `humanlike_debug` 三个工具：声明式工具是 `humanlike_exec` 的内层数据，id 在 `humanlike_list` 里列出，不占模型工具名空间。

- **判别与唯一性**：条目有 `implementation` 就是实现绑定；没有就是声明式工具。两种 id 共用 pack 级唯一集合，必须是 1–128 位字母、数字或 `. _ -`，不得占用 `humanlike_` 前缀，也不得与 `humanlike_list` / `humanlike_exec` 同名。
- **输入子集**：`input` 只收宿主 `checkArgs` 真正执行的键（`type: object`、`properties`、`required`、`additionalProperties`；属性只收 `type` 与说明性的 `description`）。`enum` / `min` / `max` / `pattern` / `items` 等关键字和未知 type 名静态拒绝。校验函数只在共享包 `src/tools.ts` 一处，壳、加载器与工坊共用。
- **动作**：`actions` 复用 #53 的动作序列与校验（只能引用本模块声明的状态）。工具声明的 `permissions` 必须覆盖每个动作需要的权限。
- **结果模板**：`result` 只能引用 `{{state.<名>}}`（本模块已声明的状态）与 `{{input.<名>}}`（input 已声明的参数），有总长上限。
- **执行**：入口按工具权限并集做一次授权；每步再核对权限覆盖与级别，每步之前查中止信号；动作数受上限约束。
- **部分成功与结果未知**：模板与逐步汇总同时返回，模板不能隐藏汇总。有副作用未跑完（中止、写失败、上限）按结果未知收尾：不返回「确定失败」、不换 operationId，同一 operationId 只重放回执。
- **上限**：`toolLimits` 可降低共享包的硬常量（`TOOL_HARD_LIMITS`：工具数、动作数、schema 字节/键数/深度、args 字节、模板/回执长度、list 总文本）；高于硬常量被拒绝。

## 声明式界面（#55）

模块可以在清单里用 `uiView` 声明自己的面板，用 `uiLimits` 降低资源上限。组件由壳的浏览器端产物渲染成普通 DOM（只进文本节点），数据来自模块 `reads` 已声明的面板键、本模块的状态与规则。

- **三组组件（封闭词表）**：布局 `page` / `grid` / `card` / `tabs` / `accordion` / `divider`；数据 `text` / `table` / `timeline` / `progress` / `badge` / `list`；交互 `button` / `search` / `filter` / `form` / `confirmDialog`。未知组件、未知属性与超量结构由共享校验器静态拒绝。
- **绑定一次解析**：`binding` 只有两个来源。`panel` 必须是根面板里存在的键，且在该模块 `reads` 里声明过；`state` 必须是本模块 `state` 声明的名字。别的模块声明过同名状态按跨模块拒绝，多个模块同名按歧义拒绝；带 `:` / `/` / `@` 的名字明确按跨包引用拒绝。按钮 / 表单 / 确认框的 `action` 必须是本模块 `rules` 声明的规则 id，且只能执行 `uiView` 里出现过的动作。
- **只进文本节点**：浏览器端产物不开放包控制的属性、URL 或 CSS，代码里没有 `innerHTML` / `outerHTML` / `insertAdjacentHTML`。自定义 HTML/SVG/JS 仍只走 #51 的沙箱 iframe，不接触面板 DOM。
- **渲染预算与列表上限**：`UI_HARD_LIMITS`（节点数、深度、子节点数、标签页/段/列/字段/选项数、单项文本、每组件行数、每页行数、整次渲染字符预算、视图字节）是壳的硬常量，包只能在 `uiLimits` 里降低。数据组件最多带硬上限行，浏览器端再按 `pageSize` 分页；整份档案永不进 DOM。
- **动作路径**：按钮 / 表单 / 确认框的请求带 pack id + 包版本 + module id，分派处复用挂载计划的停用判据与 `requireCurrent`（旧帧、旧包、旧模块 id 一律拒绝）。执行前按规则动作的权限并集定级（`levelOfPermission` 同一张表），授权载体是模块里覆盖这些权限的工具；没有常驻授权时只回 `needs-authorization`，不登记请求、不写任何东西。
- **授权确认由壳绘制**：`confirmDialog` 只是包内容，界面里明确标注「这不是授权确认」。真正的 A/B/C 确认只在授权面板，包不能参数化或仿冒它。
- **执行语义**：有授权后动作序列交给 #53 执行器手动执行一次（不传播、不判条件）：每步仍核对权限覆盖与级别，写路径仍过 `decideScope`、写权闸、模块停用与中止判定。面板没有会话上下文，因此需要会话/主体/位置轴的状态写与包级范围写都会按既有策略跳过并在回执里说明。

## 模块事件（#57）

模块之间可以用有 schema 的事件通信：模块在清单里声明自己能发什么（`events.emit`）、能收什么（`events.on`），壳在自己的内存总线里投递。事件只在壳内流转，不进宿主事件库，也不出现在 `describe.events` 里。

- **声明**：`events.emit` 每条是事件名 + 封闭字段集；事件名必须以声明它的模块 id 开头（`<moduleId>.<local>`），同一包里跨模块唯一，宿主保留名（`message`、`response.*`、`qq.*`、`humanlike-*` 等）一律禁用。`events.on` 把事件名映射到本模块的规则（`rules: [id…]`）或内联动作（`actions: [...]`），两者二选一。
- **封闭负载**：字段只允许 `boolean` / `string` / `number` / `enum` / 有界数组，每字段带类型、范围或长度、是否必填。未知字段、嵌套对象、函数、BigInt、循环引用、越界值都拒绝；整条事件丢弃并记回执，不进队列。手写校验器，零新增依赖。
- **信封由壳盖章**：包 id、模块 id、规则/动作 id、链 id、深度、时刻、作用域都由总线填写；发送方只能给事件名与负载，给不出也覆盖不了这些字段。
- **作用域**：事件继承当轮会话的请求范围。投递前对接收方范围再跑 `decideScope` 与 `scopeWithin`：跨包、跨会话、跨人一律不投，保留期/墓碑在读取负载来源时按 #52/#48 判定。携带已存数据的负载字段带来源范围标记，派生值只经 `intersectScopes`，来源冲突即拒绝。
- **授权**：处理器动作走 #53 同一执行路径。有效权限 = 本次工具调用声明的权限 ∩ 处理器模块自己声明的权限（交集，不是并集）；级别取本次已授权级别，不提升。处理器不登记新的待确认请求，不碰授权服务的授予/确认路径，包级状态仍只读。
- **上限与循环**：共享包的 `EVENT_HARD_LIMITS` 是硬常量（深度、每轮事件数、链长、每事件处理器数、负载字节、字符串长度、每处理器动作数），模块只能在 `eventLimits` 里降低。链上记 (事件名, 来源模块, 作用域哈希)，重复即截断并记 `loop`；到上限同样截断停链，不抛错拖垮整轮。派发同步、顺序确定、不可重入。
- **回执与失败**：逐条记 emit / handle / drop / truncate 与确定原因码。坏 schema、越域、未授权、超限、循环、处理器异常各有回执，绝不默认放行；部分成功如实列出。处理器已有副作用却没跑完时按结果未知收尾，不重试；否则事件失败不改变工具调用的成功语义。
- **当轮内存**：事件队列只在一次工具调用里（World 实例级总线，不落盘），重启即丢。处理器表达可以读事件负载的纯值：`{{event.<字段>}}`。包界面按钮的手动动作没有当轮会话上下文，不派发模块事件（`emit` 步骤记跳过并说明）。

## 时间规则（#59）

模块可以声明时间表（每天 / 每周 / 间隔 / 冷却 / 进入状态后多久），到期时壳只登记一条「想联系」的意图，是否发送仍由主动联系调度决定（静默、间隔、额度、授权、写权都在那里）。

- **声明**：`timeRules` 每条是 `id` + `every` + 时间表字段 + `text` + 可选 `action`（`contact` / `checkin` / `remind` / `celebrate`，只给意图分类，不执行任何动作）。`daily` 用 `at: HH:MM`；`weekly` 再加 `days`（mon…sun）；`interval` 用 `everyMinutes`；`cooldown` 用 `minutes`；`after-state` 用 `state` + `value` + `minutes`（状态必须是本模块已声明的 #52 状态，值要满足它的类型与范围）。
- **只产生意图**：解释器不写状态、不发事件、不调模型；意图经 `ProactiveScheduler.enqueue` 登记，授权载体是本模块声明 `proactive` 权限的工具，授权身份是 B 级启用期授权。后台 tick 没有会话，`sessionId` 固定是 `background`；没有有效 B 级授权时调度器在发送前复核丢弃，壳不登记新的待确认请求，也不提升级别。
- **惰性、无每规则定时器**：只在现有的 5 秒 ticker 里求值一次。occurrence 在内存里缓存，第一次见到模块时读一次档；没有到期规则时一次 tick 只做常数次比较，不读盘。规则数、每 tick 检查数、意图数、occurrence 保留数、文本长度与间隔上下限都是硬常量，模块只能在 `timeLimits` 里降低。
- **occurrence 存档**：`<dataDir>/humanlike-remake/state/<包>/<模块>/time-occurrences.json`，固定小写名，与 #52 状态同一命名空间；写前复读写权，坏档/坏签名整份拒绝（fail-closed），带 RecordIntegrity HMAC；删除级联按作用域清掉 occurrence。
- **时区与时钟**：时区只取 `WorldContext.timezone`，本地部件复用 `local-time.ts`，比较用绝对毫秒。回拨不触发且幂等（进程内用精确高水位；跨重启以最近一次落盘的高水位为准，去重键本身仍然保证幂等）；前跳只补最近一次；DST 不存在的时刻延后到缺口后的第一个 tick，重复的时刻按本地日期去重；时区变更时保留绝对时刻、清去重键（间隔/冷却照旧，每天/每周在新时区最多再触发一次）。
- **after-state**：进入目标值时记 `armedAt` 并持久化；同一规则只保留一个 `armedAt`（最近一次进入目标值的状态记录）。重启继续计时，不重新起算；停机期间已过到期时刻的夹到当前，不立即补发。状态离开目标值即解除，再次进入重新起算。

## 家族包：社交画像（humanlike-social，#18）

内置包 `packs/humanlike-social/` 是随壳分发的 Playbook 数据，不是第四类扩展。一个模块 `social`，九个工具：`social_observe`、`social_profile`、`social_recall`、`social_review`、`social_approve`、`social_reject`、`social_forget`、`social_export`、`social_stats`；注入走 `turn_event` 与 `tool_receipt` 两条通道，面板 id 为 `social`。

- **数据**：`<dataDir>/humanlike-remake/state/humanlike-social/social/index.json`。群词条统计按人分开存（`terms.<群>.<词>.byPerson`），群级聚合由成员贡献现算：删除一个人时，群摘要、词频、风格与消息数一起重算，不留残影。
- **两个键**：宿主会话键只用于授权与回执；谈话键由发送者键派生（群 `group:<id>`、私聊 `private:<人>`），用 `parseScopeKey`/`formatScopeKey` 解析，不手写前缀拼接。
- **作用域**：私聊画像只在本人私聊里注入/检索；群聊只给群级摘要；工作场景只给群级，按人的审核项与词条不列、不批、不注入；quiet 预设完全不注入。场景预设只改注入，不改统计。
- **审核**：候选先进队列，面板或工具批准后才进提示词；拒绝后同一个词不再提议。
- **隐私**：黑名单（人/群）在观察入口跳过，已有档案不会自动删除，要在面板里按人删除；按人删除与导出都有测试，删除后不可检索；零模型调用、零联网（BM25 关键词检索）。

## 家族包：情绪（humanlike-emotion，#19）

内置包 `packs/humanlike-emotion/` 是随壳分发的 Playbook 数据，不是第四类扩展。一个模块 `emotion`，四个工具：`emotion_now`、`emotion_feel`、`emotion_recall`、`emotion_forget`；注入走 `turn_event` 与 `tool_receipt` 两条通道，面板 id 为 `emotion`。

- **数据**：`<dataDir>/humanlike-remake/state/humanlike-emotion/emotion/index.json`。整档原子替换；用户删除留墓碑，保留期清理与上限淘汰不留墓碑（不是用户删除）。
- **八轴**：喜悦、信任、不安、惊讶、难过、厌恶、愤怒、期待。规格与衰减算法在共享层 `src/implementations/axes.ts`，与默认包 feeling 同一份规格，但两份档案各存各的、互不读写。
- **作用域**：按人感受与情绪记忆只在本人私聊可见；群聊只有群级；工作场景只碰群级。写路径与读路径同宽：只有显式 `person` 且是当前私聊对象才写按人感受，不自动归因。
- **检索**：本地关键词（共享 `tokenize`）+ 近因 + 显著度，有最低相关度；低于下限不返回，附注也不说「想起」。空查询不凑结果。
- **隐私**：零模型调用、零联网；与 affinity 是两份档案，互不写入；按人导出/删除、群级删除与保留期都有测试。
- **场景预设**：`default`/`group`/`private`/`quiet`。场景与谈话种类不符或 quiet 时，模块的静态说明与动态附注一起收掉；工作场景只收私人内容，静态说明保留。预设只改注入，不改档案。
- **导出**：一次最多 200 条并说明截断。数据出口保留三位小数轴值；普通回执（now/recall/feel）只给档位词。

## 家族包：语料库（humanlike-corpus，#20）

内置包 `packs/humanlike-corpus/` 是随壳分发的 Playbook 数据，不是第四类扩展。一个模块 `corpus`，九个工具：`corpus_import_local`、`corpus_import_url`、`corpus_import_paste`、`corpus_import_ffa`、`corpus_recall`、`corpus_stats`、`corpus_terms`、`corpus_export`、`corpus_forget`；注入走 `turn_event` 与 `tool_receipt` 两条通道，面板 id 为 `corpus`。

- **数据**：`<dataDir>/humanlike-remake/state/humanlike-corpus/corpus/index.json`。原文只在数据目录；整档原子替换；删除留墓碑（判别联合：按来源或整库），只留时间与段数，不留正文。
- **导入**：四种工具、五种入口（本地绝对路径、http/https、粘贴、FFA 内容包、FFA 内容服务路径）。单次 512 KiB、总量 2M 字、来源与段落都有上限；超限拒绝新导入，不淘汰旧语料。四种导入都写状态，所以都声明 `state.write.corpus`；本地文件与删除另要 C 级逐次确认，服务路径另要 `network.fetch`。
- **联网**：只用壳注入的网络端口；只 http/https，拒绝内网与 localhost。地址按解析后的字节判定：IPv4 映射/兼容 IPv6、NAT64、6to4、Teredo 里内嵌的 IPv4 与 `fec0::/10` 都算私有，不靠字符串前缀。逐跳复核重定向，8s 超时、不重试、512 KiB 上限。请求前与拿到响应后各解析核对一次；DNS 解析与真正连接之间的换地址（TOCTOU）无法经只接受 URL 的 fetch 端口完全绑定，这是已知残余风险，不声称完全绑定。
- **私人原话**：与 learn 同一口径；比对前做百分号解码（最多三层），URL 编码不绕过。仍是尽力而为：只比当前会话最近 200 条、逐字包含。
- **导入者作用域（折中，不是完全按人隔离）**：每条来源记导入者的谈话键与可确定的人物。召回对同包共享（这是用户显式导入的资料库，不是他人画像）；`corpus_export` 与 `corpus_forget` 只作用于自己导入的部分；面板维护能看到全库。完全按人隔离会让群聊用不到别人导入的语料，所以不做。
- **隐私**：统计只给派生值，梗词只给候选；零模型调用。保留期由写入、删除与面板维护清理，读路径只过滤。
- **旧档**：版本不符时整档原样保留并拒绝写入（不拿空档覆盖）；备份/处理旧档或升级壳之后才能继续写。
- **FFA Hub**：旧变体的票据/列表/下载/用量流程没有移植，是有意的行为缩减，理由是不把凭据放进包里。内容包 JSON 照常解析；经安装凭据从自己的内容服务导入见下一节。

## FFA 安装配对与内容分发（#33）

World 内置一条 FFA 安装配对客户端（`src/ffa-pairing/`），凭据存宿主密钥；内容分发只请求自己在 FFA 登记的服务。

- **配置**（`worlds.humanlike-remake.ffaPairing.*`）：`enabled`（总开关，默认关）、`hubBaseUrl`（https，由部署填写；代码不写死任何临时入口）、`serviceId`（Hub 登记的服务 id，凭据 audience 必须相等）、`label`（只在 Hub 授权页显示）、`serviceBaseUrl`（自己的内容服务基址，留空 = 本版不支持内容分发）。`issuer` 永远是 `https://ffahub.net`，不用 Hub 基址替换。
- **配对流程**：面板发起 → Hub 返回短码/授权地址/有效期（协议上限五分钟）→ 本机生成一次性 Ed25519 密钥对并签名证明（私钥用完即弃）→ 人在 Hub 授权 → 面板轮询（首轮也遵守 Hub 的 interval 与 slow_down）→ 核验 issuer/audience/installationId/令牌形状/到期 → 人确认后经 `ctx.storeSecret` 写入宿主密钥。
- **凭据**：密钥名 `HUMANLIKE_REMAKE_FFA_INSTALLATION`，值是恰好六个字段的紧凑 JSON（issuer/audience/subject/accessToken/expiresAt/installationId），不含 adminKey。写入的是明文 `.env`（0600），并进入 `process.env`；同进程其它 World 也能读到。令牌与 adminKey 不进回执、日志、describe、导出或浏览器。
- **解除配对**：`storeSecret` 不能删键，用墓碑值 `{"revoked":true}` 覆盖；同时中止在途请求并作废内存态。浏览器端在解除后清空短码与待保存授权。
- **写权**：confirm / release 写宿主密钥，与其它面板写操作过同一道写权闸；写权不在本 World 时拒绝，不写半份。
- **内容分发**：`corpus_import_ffa` 的 `service` 参数用已保存的凭据请求 `serviceBaseUrl` 下的相对路径。总开关关闭、没有凭据、凭据过期或 audience 与当前 serviceId 不符时一律拒绝，零请求，不退回匿名。非 2xx 作为结果返回（ok=false），不是异常。
- **联网守卫**：默认关、每次联网显式同意（面板复选框，动作后复位）；只 https；精确主机允许清单（配置的 Hub/服务主机 + 固定的 ffahub.net）；禁重定向；拒私网/回环/链路本地（含 IPv6 内嵌 IPv4）；超时 10s、响应 64 KiB 上限；任何失败不重试（404 也不）。DNS 解析也在超时赛跑内，请求前与拿到响应后各解析核对一次。
- **已知残余风险**：端口只接受 URL，不能把连接钉在已解析的 IP 上，所以 DNS 换地址的 TOCTOU 不能完全消除；本实现只做前后两次核对，不声称完全绑定。字节上限是后置检查（端口只给整段正文），不是流式截断。

### 申请材料

在 FFA 开发者中心用维护者账号提交项目接入，说明用途、维护者关系、所需身份/操作权限、回调域名与数据隔离方式；不提交密钥。建议填：项目名「人味·重制（Humanlike Remake）」、GitHub 仓库、npm 包地址、独立服务 id（与 `ffaPairing.serviceId` 相同）、用途「bot 安装配对 + 内容分发（只以 Bearer 调自己的服务）」；不需要人类登录、主运行端或星邮权限。获批后由维护者登记服务与精确回调地址，并通过独立安全通道交付服务端凭据。Hub 若指定了不同的服务 id，先同时改客户端配置与服务端受众再开放配对。

### 服务端部署与令牌轮换

- 自己的内容服务用 Hub 的 `/v1/introspect` 在线核验每个 Bearer 令牌：检查 active、issuer `https://ffahub.net`、audience 等于登记的服务 id、principalType/role/scope、installationId/deviceId 与 expiresAt。不要缓存「曾经允许」的结果，Hub 撤权要在下一次请求生效。
- 服务端只用 Basic 服务凭据调 Hub；它不能出现在 World 配置、提示词或浏览器端。Hub 不可用时返回临时失败，不能自动放行。
- 安装凭据有效期由 Hub 决定（协议当前是 30 天），本版不支持静默续期：到期前在面板重新配对，确认后覆盖同一个密钥名。
- 轮换/撤销顺序：先在 FFA Hub 撤销旧安装，再在面板解除配对（写墓碑），最后重新配对。服务端不需要保存旧令牌。
- 服务端 Basic 凭据由 Hub 维护者轮换，与安装凭据是两类秘密，互不替代。

## 家族包：口风校准（humanlike-humanizer，#21）

内置包 `packs/humanlike-humanizer/` 是随壳分发的 Playbook 数据，不是第四类扩展。一个模块 `humanizer`，零工具（`tools: []`），只走 `turn_event` 附注通道，面板 id 为 `humanizer`。

- **数据**：`<dataDir>/humanlike-remake/state/humanlike-humanizer/humanizer/profile.json`。按「谈话键 × 模型家族」保存计数、0~1 EMA 权重、样本数、字数、见过的模型名与最后更新时间；不保存任何原文。认不出的条目原样保留（写回不丢），面板报条数；整档版本不符时保留原档并拒绝写入。
- **谈话键**：从目标会话派生：`meta.conv` / `meta.target`（字符串或 QQ 的 `{kind,id}` 对象）优先，入站再说发送者键（群 `group:<id>`、私聊 `private:<人>`），最后退回宿主会话键。出站事件的 `senderKey` 是 bot 自己的账号，绝不能当谈话键（否则所有会话合并、档案永远读不到）。
- **自己的回复**：唯一判据是 `turn.ts` 的 `isSelfAuthored`（原生 QQ 的 `qq.self`、QQ Better 的 `qq.sent` + `outbound`、本人/出站标记、内部来源）；口风只额外排除附注事件，并把内部来源限定为调度器发出的主动联系（`intentId`）。他人的来信只推进游标，正文从不进入统计。
- **维护**：从事件库末尾向前按有界窗口读取（默认一窗 400 条、一次最多 8 窗），再按时间顺序折叠；积压超过上限时游标停在已处理处，下次继续，不跳到末尾、不静默丢样本。保留期在维护与面板维护时清理，读路径只过滤。
- **模型家族**：按事件取模型名（信封上有 `model`/`modelName`/`model_id` 就用它，否则用当前模型），同一批里模型切换前后的样本各归各的家族。15 个家族（14 个匹配 + 通用兜底），完整模型名另存。
- **注入**：一行校准只读当前谈话、当前家族的档案；样本不足、超期或没有明显毛病时不投空话。场景预设 `default`/`group`/`private`/`quiet` 只裁剪注入；工作场景（私聊与群聊）以及场景不符时连静态说明一起收掉。
- **附注提供者不是工具**：`builtin.humanizer_calibrate` 登记在共享包的 `BUILTIN_TURN_NOTE_PROVIDERS`（不是 `BUILTIN_IMPLEMENTATIONS`），没有 `run`，工坊无法把它绑成工具。模块级附注只在模块零工具时生效；启用模块就是这类只读附注的同意方式。
- **隐私**：零模型调用（只读模型名）、零联网。档案含谈话键、模型名与统计值，不含原文；面板可查看、设置、按谈话/家族删除、按保留期清理，写方法都过写权闸。

## 目标形态草稿包已退出内置目录

原内置草稿包 `humanlike-unified` 已随清单格式第 1 版退役退出内置目录；它按目标形态写入的实例数组等字段没有随第 2 版落地。按 #77 的方向，后续不引入 `Instance` / `ref` / `source`。

## 授权（#8）

三级授权，级别由宿主按预审实现的权限核定（包自报的权限不作数；未知权限一律最严 C）。

| 级别 | 范围 | 免重问 | 期限 | 包升级/重启 |
|---|---|---|---|---|
| A 会话级 | `session:<会话 id>` | 同会话同工具免问 | ≤24h | 升级按权限差异逐条迁移；A 看会话，不因宿主重启失效 |
| B 启用级 | `enablement:<启用期 id>` | 本次启用期确认一次 | ≤8h | 升级、stop 后作废 |
| C 逐次 | `session:<会话 id>` | 不复用：每次一条令牌 | 单次（≤15m） | 升级、重启后作废 |

- **授权键**是结构化 JSON：包 id、包版本、工具 id、范围种类、范围 id、级别。不用 `|` 拼接，组件里的分隔符不能改变键的身份；工具 id 限 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`，不合法的包在加载期就拒绝。
- **范围是判别联合**：`{kind:'session', sessionId}` 或 `{kind:'enablement', enablementId}`，不靠字符串前缀。
- **启用期**由 `start` 生成、`stop` 失效：同一个进程里 stop→start 也是新启用期，旧 B 级授权与 B/C 待确认请求不继承。
- **过期双时钟**：墙上到期时刻 + 同启用期内的单调锚点。系统时间被拨回时，单调读数仍会判过期；读入时也按每级上限核，不因反复读取续期。
- **待确认队列每次操作重读文件**：外部改动立即生效，不靠构造时的内存快照；确认/拒绝与执行路径共用同一套状态检查。
- **包升级/替换**：键含包版本，所以迁移是一条显式步骤（#32、ADR 0005）。A 级在工具仍存在、范围仍是同一会话、未过期且所需权限没有新增或扩大时迁到新版本键下，`expiresAt` 原样保留；新增/扩大权限只让相关工具重问，权限缩小或只改口风全部保留。B 级在新启用期重新确认，C 级单次令牌不继承。同版本替换内置包也逐条重判（不是「版本没变就整体跳过」）；降级、用户包退回内置包一律不迁移、旧授权全部作废。旧版本的待确认请求作废，不能拿新版内容执行旧确认（#8 验收标准）。
- **迁移失败 fail-closed**：旧授权留在旧版本键上、不再匹配新包，用到时重新授权；运行中失败会在下一次刷新重试。进程重启期间完成的包升级看不到升级前的身份，不会凭空补迁。
- **C 级令牌只在「执行中」回执落盘、最后一次写权复读通过之后、执行实现之前焚毁**：前面的检查失败时令牌保留，恢复后可再用；执行时同步焚毁，不会两次拿到同一令牌。
- **敏感权限不继承**：A 授权不放行 B，B 授权不放行 C，包启用本身也不放行。
- **未授权模块不挂载、不注入**：先排除禁用或无权项，再谈触发；静态前缀与当轮附注都不会带出它的正文。`list` 把未授权项单独列在「待授权」下，不当作可用能力。
- **A 级的生产入口**：待确认队列里确认，或面板 `grant` 直接授予（显式会话范围 + TTL，按 A 级上限封顶，只接受 A 级工具）。`exec` 在没有授权时返回「已登记请求 …」的回执，不是永久拒绝。
- **B/C 级确认只认面板 RPC**：模型输出、聊天文本里的「用户已同意」都不算。

## 授权面板

在装订台打开「内容」里的「模块开关」就能逐项启停。要预览和切换预设，打开「设置」里的「场景与面板」。预设保留各模块的开关设置，切回「自定义」时按这些开关生效。

`webui/client.js` 是预构建的浏览器端产物（无 import，`cortico.webUiClient` 指向它，`files` 带上 `webui`）。面板 id 为 `authorization`，提供：

- 待确认列表：确认 / 拒绝；
- 已授权列表：撤销；最近一次包变化的授权迁移报告（保留/重问逐条说明，不迁移也写清）；
- 模块开关：逐项停用 / 启用（有效值含预设矩阵）；
- 场景与面板：八预设（先预览再确认，可撤销）、rpBoost、自定义提示词、迁移旧档（只记录选择）、精简工具面、成本预览与逐项恢复默认；
- 旧档导入：预览、带令牌确认、回滚上一次导入（独立一段，见「旧配置与旧档导入」）；
- A 级授予：工具、会话 id、期限；
- 导出备份（设置与待确认队列的 JSON）。

面板 RPC 方法：`state`、`pending`、`grants`、`tools`、`confirm`、`deny`、`revoke`、`grant`、`export`、`modules`、`setModule`，以及 #14 的预设与偏好方法 `panel`、`previewPreset`、`applyPreset`、`undoPreset`、`setPanelValue`、`resetPanelValue`（成本预览随 `panel` 返回，不单设 RPC），#118 的只读启停方法 `moduleViews`、`settingsViews`、`previewModuleChange`，和 #15 的旧档导入方法 `previewLegacyImport`、`importLegacy`、`rollbackLegacy`（见下节）。写方法都过写权闸；只读时 confirm/deny/revoke/grant/setModule/applyPreset/undoPreset/setPanelValue/resetPanelValue/importLegacy/rollbackLegacy 被拒且不落盘。备份的恢复（restore）推迟到 #27「交付记录与回滚文档」。

另有 `receipts` 回执面板（只读，不过写权闸）：`state`（路径、条数、读取错误）、`recent([limit])`（最近若干条，含状态/时间/摘要）、`get(operationId[, sessionId])`（带完整结果正文与错误）。状态标签与壳的 `RECEIPT_STATUS_POLICY` 同一文案；浏览器端产物不能 import 壳代码，改动时两边一起改。

## 启停与依赖（清单第 2 版，#118）

模块可声明四个互不相同的东西，别混用：

- `requires`（模块依赖）：本轮必须先挂载的依赖；缺失或成环拒包，本轮依赖未挂载时依赖方不挂、不补位。
- `startup`（启动策略）：`{ mode: required }` 必启（显示原因，不能单关，仍须过授权与本轮触发）或 `{ mode: optional, defaultEnabled }` 可选（默认开关）。
- `group`（同启停组）：同组模块共用一份开关意愿、同开同关；组内 `startup` 模式与默认值必须一致。
- `usesIfActive`（弱关联）：对方本轮已挂载才配合；不在时本模块照常挂载，不自动拉起、不摘除。与 `requires` 一起查环（先组内缩点、去组内边，再查组间环；自环也拒）。
- `conflictGroup` 仍只管每轮互斥（按优先级选一个挂载），不表示同启停。

**开关意愿与本轮挂载分开算。** 共享纯函数 `resolveStartup`（在 `humanlike-playbook-schema`）按「声明 + 预设 + 使用者设置里的意愿」算出每模块是否启用与原因；`planTurn` 再按本轮触发、授权与互斥算挂载。用户意愿有三态：`on`（开）、`off`（关）、`default`（跟随默认，即设置档 `modules` 段不写该键）。`defaultEnabled` 显式值与 `enabledBy` 面板 `default` 冲突、同组模式/默认值不一致都会在装包与工坊保存前被拒。

**面板开关的预览与确认（`setModule`）：**

- 参数 `{ key, enabled }` 照旧兼容；也可传 `{ moduleId | key, requested: 'on' | 'off' | 'default' }` 三态意愿，`'default'` 会删掉显式开关回到默认。
- 纯可选项改动直接写；若会引发**可选项连带停用**，或开启时需要把「用户明确关闭」的依赖改为开启（预设排除的依赖列在 `preview.presetBlocked`，须先调预设，不靠开关意愿冒充已解决），先返回 `{ ok: false, needsConfirm: true, saved: false, preview, text }`，**不写盘**；再次调用带 `confirm: true` 时壳重算并**一次写入**（同组与共用同一 `enabledBy` 的模块按等价类一起展开，自动拉起的 `default_off` 不写）。确认时可附预览时看到的 `shownConsent`（数组）与 `shownAffected`（`{enabled, disabled}`）做一致性核对：若预览后集合已变化，壳返回 `needsConfirm` 重新给清单、一行不写。取消就是不带 `confirm` 不再调用，什么都不会变。
- 必启链阻止单关（如 `R` 依赖 `A`、`A` 依赖 `D` 时单关 `D`）：`previewModuleChange` 返回 `blocked: true`、`blockedPath: ['R', 'A', 'D']`（展示 `R → A → D`）；`setModule` 直接报错拒绝，任何一项都不变。
- 自动拉起的依赖不写进显式设置（不冒充「用户明确保留」）：仍有人需要时保留、无人需要且非必启非明确开启时随之停。
- 只读视图：`moduleViews`（或 `panel` 的 `moduleViews`）每项 `{ moduleId, requested, effective, reasons, dependents }`；`settingsViews`（或 `panel` 的 `settingsViews`）每项 `{ fieldRef, fieldSchema, defaultValue, effectiveValue, source, editable }`，`source` 只有 `user` / `default`。`humanlike_list` 与 `humanlike_exec` 对停用、依赖未挂载的回执与提示走同一判据与同一文案（`requiresUnmetHint`）。

## 作者 SDK：runState 与 context.data（#123）

第 2 版 `pack.run` 工具在「写受审代码」之外有两条受控状态/数据通道，详细设计见 `docs/author-sdk.md`（相对仓库根）与 `packages/humanlike-playbook-schema/src/sdk.ts`：

- **`runState`（受控状态替换）**：在 `tools` 的 `pack.run` 绑定上写 `runState: { name, access: read | update }`（严格只允许 `name`、`access` 两个键，每工具一个，与 `output` 互斥）。`name` 必须是本模块 `state` 里已声明的名字，不能跨模块或换名。校验期要求 `permissions` 覆盖 `session.read.<模块>`（update 还需 `state.write.<模块>`）。声明了 `runState` 的工具按声明权限的最宽项判授权级别（与声明式工具同口径）：只读绑定判 A 级（会话授权），update 绑定判 B 级（启用期确认一次）；未声明 `runState` 的旧 `pack.run` 工具仍判 C 级不变。
  - 传给包代码的 `context.state.value` 是启动前读出的只读快照：缺作用域轴、未授权读、墓碑压制、当前范围不可见或存档损坏都会在代码启动前按**确定失败**拒绝，不拿默认值当初值；合法范围内首次未建档给声明默认值（不预写盘）。
  - `run` 返回值**只接受** `{ op: "keep", text? }` 或 `{ op: "replace", value }`（标量值，严格只允许对应键）：`read` 绑定返回 `replace`、多余键、字符串伪 JSON、非标量 value 均拒收且不写状态，按启动后失败落「结果未知」。
  - 提交时壳同步复核写权（`writeThrough`）、模块未停用、包哈希未变与旧值版本 `at`（并发替换时后提交的旧快照因版本过期被拒，不覆盖新值）；数值沿用声明的 min/max 夹取并回报夹取说明，状态经原 `DeclarativeStateStore.write` 签名、封装与通知路径保存。同一 `operationId` 或内容重复投递（含重启后重投）由回执账本去重，不重复写状态。
- **`context.data`（每包 data 空间）**：`pack.run` 工具调用时沙箱内都有 `context.data` 四方法（启用检查只有 `{ panel }`，不给 `state` 或 `data`）：
  - `get(key)` / `list()`：读当前谈话面作用域内可见的档案值（文本原样返回文本、JSON 返回深冻结副本）与键列表；
  - `set(key, value)`：写文本或纯 JSON（单条 ≤ 16 KiB）；
  - `delete(key)`：删除当前作用域内档案。
  - 隔离与归属：存储在独立的 `data-space/<包 id>/` 目录（不与模块状态目录混用），按包隔离、包内模块互通（例如模块 A 写的档案模块 B 能读），档案记录里记 `writtenBy`（写入模块 id）与时间；壳按当前请求的 `pack / group / private / session / person` 实际轴自动划作用域，换会话、换群、换人互不可见，并经数据面 `decide` 判定工作场景裁剪。
  - 权限：`get`/`list` 需声明覆盖 `session.read.<模块>` 且有效授权级别 ≥ A；`set` 需 `state.write.<模块>` 且级别 ≥ B；`delete` 需 `data.delete.<模块>` 且本次为已焚毁令牌的 C 级逐次确认。权限不足时沙箱内同步抛错、壳提交端二次复核，绝不落盘。
  - 上限与失败：壳硬上限 `SDK_DATA_LIMITS`（键长 64、单条 16 KiB、每作用域 200 条、每作用域 512 KiB、单次最多暂存 1000 条操作），超限拒绝。沙箱先读快照并暂存 `dataOps`，`run` 成功后由壳先全量预检再统一原子写文件；启动后任何写入失败按**结果未知**处理、不回滚不重试。
- **沙箱传输安全**：子进程上下文从 `argv` 改为 **stdin** 传入（状态/data 快照不进进程列表命令行），子进程协议结果与包代码 `console.log` 分流；worker 与子进程都在沙箱内反序列化后递归深冻结上下文再调用 `run(context)`，返回值与 `dataOps` 回传后仍按不可信输入由壳复核。工坊校验与壳安装/加载共用同一 `validatePack`，保存闸自动拦截非法 `runState`。

## 写权（#7）

同一时间只有一个写权持有者。**重制版是唯一能被规则拒绝的一方**：旧世界不受重制版控制，重制版也无权停用旧世界。

- **旧世界先启用，再启用重制版**：`preflight` 与 `start` 都复读启用位并拒绝，文案写「旧世界人味正在运行，先停用旧世界」，并说明当前持有者与切换方式。
- **重制版先启用，旧世界后被启用**：重制版在下一轮复查（定时 `refresh`、下一次 `list`/`exec`/附注渲染）检测到后转只读：
  - 停写：`list`/`exec` 不再返回包数据（连包 id、版本、挂载原因都不回显），授权台账与待确认队列拒绝落盘；
  - 停注入：`envPromptVars()` 返回 `null`，静态前缀不再更新，避免与旧世界双口风叠加；
  - 停推事件：当轮附注渲染为 `null`，事件游标不推进，也不推送即时事件；
  - 判定不缓存：旧世界停用后，下一次复查恢复可写，前缀与附注随之下一次调用恢复。
- **在途写**：实现调用前、最终回执落盘前各复读一次。检查通过后写权被转走时：
  - 还没执行副作用 → 直接拒绝，不执行；
  - 副作用已发生 → 回「结果未知」，不回滚、不重试；回执尽力记成 `unknown`（即使写权已切走），面板与重启后语义一致。
- **结果未知**　同一操作号不重试。未决的写入要先人工核对，换号也不能再写。只读工具在另一个范围用新号发起查询的规则见下方「回执与去重」。
- **复读入口**：`preflight`、`start`、以及每个写点前（`exec` 入口、执行中回执、实现调用前、最终回执、授权台账写、待确认队列写、事件推送）。世界内只有 `writerBlocked()` → `assertWriter()` → `writeThrough()` 一条路径；判定、文案与面板映射都在 `src/writer.ts`，`world.ts` 只调用。
- **面板**：写权徽标显示当前持有者（重制版/旧世界/未知），状态灯的悬停说明给切换方式和只读原因。

### 写权判据（对契约的解释）

判据只有一条：`<botDir>/config.json` 的 `worlds.humanlike.enabled`。三态口径是：

- `worlds` 段或 `worlds.humanlike` 段缺失 → 旧世界没被配置过，按**未启用**（可写）；
- 配置文件缺失/不是合法 JSON/顶层不是对象、`worlds` 或 `worlds.humanlike` 不是对象、`enabled` 缺失或不是布尔 → **未知**，按契约 fail-closed 拒绝写、注入与推送；
- `enabled: true` → 旧世界持有写权；`enabled: false` → 未启用。

这是对契约「字段缺失一律 fail-closed」的解释（段缺失 ≠ 字段值坏），既不加严也不放宽；改成别的口径要重新过契约审议。

## 回执与去重（#10）

**范围**：「所有写操作带去重键」指的是模型发起的工具写，即 `humanlike_exec` 的每次调用。面板 RPC 的写（`confirm` / `deny` / `grant` / `revoke`、包替换与升级）不走这套去重：它们各自以请求 id、授权键或一次性确认令牌保证只生效一次。

- **回执键**：会话 + `operationId`（不跨会话占位）。
- **去重键**：包 id + 版本 + 模块 + 工具 + 会话 + 参数（稳定 JSON 哈希）。不用展示文案，面板措辞改动不会让旧回执失配。
- **生命周期**（`src/operation-journal.ts`）：
  1. 执行前先落 `running`；
  2. 执行后落 `succeeded` / `failed` / `unknown`。
- **同一去重键重投**　先查会话中这个操作号的在途记录和回执。已绑定到其他范围的操作号会被拒绝。换新号后按以下顺序判断。
  1. 优先找同范围的成功回执，有就返回原结果。同范围只有 `running` 或 `unknown` 等未决记录时，先人工核对。
  2. 如果成功或未决记录只在范围外，只读工具（A 级）可以按当前范围重新查询，写入工具仍被拒绝。新查询会留下自己的回执，原来的未决记录仍待核对。
  3. 只有确定失败（`failed`）的记录，或没有匹配记录时，可按正常流程执行。
- **回执的可见范围**　壳用带密钥的摘要核对范围。只有范围相同且授权有效，才会向模型返回旧正文或失败摘要。范围外的旧操作号也不会随结果返回。
- **中止与超时**：宿主中止时立即返回，不谎报成功；在途实现按结果未知处理，不重试。
- **并发重复投递**：同一操作号、去重键与范围下，经授权的调用可以共用一次执行。每次调用分别响应自己的中止信号。
- **重放顺序**：先做挂载、授权与中止检查，再重放旧回执；撤销授权或卸载后不会返回旧结果。
- **上限**　终态回执最多保留 500 条，超出时淘汰最早的终态记录。新查询也占名额。已淘汰的成功记录无法再用于去重，重提写入前请核对实际结果。`running` 和 `unknown` 不参与淘汰。
- **读错误不缓存**：账本读不了时拒绝执行与查询；修好文件后同一实例自动恢复，不需要重启。
- **写盘失败**：先写盘、成功后才改内存；失败不会留下「幽灵执行中」。

### 为什么换人之后可能查不到

甲在群里查过一次「当前情绪」，乙用原操作号再查会被拒绝。乙换个新号就能查到自己的结果。甲再发言时，只要范围重新吻合且授权有效，即使乙的回执更新，甲用新号也能取到自己原先的结果。无参数工具同样适用。

壳会核对当轮发言人、是否有身份不明的来信、会话累计的来源以及本批最后一封信的来源。下例假设原来的成功回执仍在账本里。

- **换人再换回来**　例如先与甲私聊，再在同一会话收到乙的私聊。即使下一封又来自甲，累计来源也已经变化，甲用原操作号取不回先前的结果；用新操作号则只读工具会重新执行，会写入的工具仍被拒。群聊与私聊出现在同一批时，最后一封来自哪里也会影响判断。
- **重启**　账本保留，内存中的来信来源重新累积。比如先收到乙的信，再由甲查询。重启后只有甲发信，发言人还是甲，累计来源却变了。原操作号被拒，甲可换号重新查询。若范围没有变化，仍可按原规则回放。
- **旧档**　升级前没有范围标签的回执仍参与去重。无法确认原范围时，模型取不到原文；只读工具换新操作号会重新执行，会写入的工具照旧被拒。用户可在「回执」面板核对，不能在面板里作废回执。回执没有按时间自动过期的机制。
- **身份不明**　同一群里，如果两次来信都没有可识别的发言人 ID，且其余范围信息一致，壳无法区分两个人，后一次调用仍可能复用前一次的结果。请勿把这种会话用作多人私密查询。宿主先前存入模型历史的消息也不受此检查控制。

## 注入（#5、#6）

三条缓存友好通道：

- **静态前缀**（`worlds.humanlike-remake.envPrompt`）只收 `static_prefix` 模块与 `playbook.always`；同一启用期内逐字节稳定，瞬时读取失败沿用上一份好前缀。
- **当轮事件附注**经 `pushDeferred`（`piggyback`）随轮投递：渲染时读最新来信、归一化成 `TurnFacts`、调共享 `planTurn`，只给声明 `turn_event` 且已挂载的模块正文；没有新来信或没有命中时返回 null，不投递、不唤醒模型。
- **工具回执**：`tool_receipt` 模块的详细正文随 `humanlike_exec` 回执按需返回，不写前缀、不进附注。

当轮事实按会话分区（`TurnContext`）：`list` / `exec` 只取 `ToolCallContext.role` 对应的那一份；切包、游标回退、无来信批次、断开宿主都会清空。会话键先取 meta 的显式会话字段，再退到 `senderKey`；取不到就按无上下文处理（fail-closed），不借用别的会话。

引用的原话只从信封的 `quote` / `quoted` / `reply` 字段读，正文去掉引用的全部出现再判定；引用被截断、找不到或只剩括号时，本人正文记为空并标记 ambiguous。这些信封形状是当前已知的假设（Speculative），由 `test/turn.test.ts` 钉住。

## 模块扩展与受审代码（#36）

模块声明新增三个可选字段，旧包不变：

- `when` 也可以是 `{all, any, none}` 布尔树（可嵌套；三者并存按 AND；空数组按数学语义：all 真、any 假、none 真）。`unless` 仍是数组。触发词表保持封闭，未知原子校验失败。文档与工坊模板推荐平铺或一层嵌套。
- `reads: [panel.key…]`：读取面板值。校验期要求键存在；运行期按字段类型/范围/默认值解析，渲染 `{{panel.key}}`（单行化、限长）并作为工具只读参数 `ctx.panel`。引用不存在的键在校验期失败，运行时缺失用字段默认值。
- `requires: [moduleId]`：依赖必须先挂载。依赖缺失、停用、未授权或因冲突落选时本模块不加载（`requires_unmet`）；成环是校验错误。`list`、授权面板与工坊预览都用同一句「暂时无法加载」并给出解决办法（启用并授权依赖，或停用本模块）。
  判定顺序是固定的：先冲突组，再按 `requires` 摘除；**摘除不补位**——被摘的模块不会让同冲突组的落选者重新挂上，该组本轮保持空缺。

包内可以有代码（`.js/.mjs`）、脚本（`.sh/.ps1/.py` 等）与沙箱 UI（`.html/.svg`），但必须在根清单 `code` / `scripts` / `ui` 里显式声明；二进制与程序一律拒绝。单文件包的 `manifest.files` 记录每个文件的类型、sha256 与大小，代码包还要求作者 Ed25519 签名与 TOFU 公钥信任锚；脚本包安装时选隔离级别（worker / 子进程 + 权限模型 / 阻断代码（默认）），选择按「包 id + 内容哈希」保存。完整边界与逐字措辞见 [`docs/security/reviewed-code.md`](docs/security/reviewed-code.md)。

壳内另有一层**子模块注册表**（`src/modules/`），把「一个模块是谁」收在一处：

- 包侧 `ModuleManifest` 仍是数据（when / inject / prompt / tools / reads / requires），随包加载；壳内 `ModuleRegistration` 只静态登记实现绑定、当轮附注提供者与面板身份（模块开关、维护面板 id）。`RegisteredModule` 是 `manifest + 登记项` 的运行期视图，另给 `reads` / `requires` 的规范化视图。
- 加载期一次对账：登记的实现必须有运行时实现；工具附注提供者必须指向本模块登记的实现；模块 id、面板 id、面板键与附注提供者 id 不得重复。任一不满足直接失败，不静默落空。
- 目前 `humanlike-memory/memory` 与 `humanlike-default/learn` 已迁入；其余模块继续走旧路径，按需登记。同名模块在别的包里不借用身份（运行期视图按包 id 校验）。

## 包加载

- 两类包分开：**内置包**随壳分发，在 `<packageDir>/packs`（程序目录，只读）；**用户包**在 `packsRoot`（缺省 `<dataDir>/humanlike-remake/packs`）。
- 同 id 时内置包优先。只有 `overrides.json` 里记录了「显式批准 + 内容指纹一致 + 内置包未变」的用户包才盖过内置包；指纹不符、台账坏掉、内置包在批准后升级过，都回到内置包（fail-closed）并说明原因。
- 被挡住时 `humanlike_list` 与面板状态灯会写「内置包优先，同 id 用户包未生效；替换请走 PackManager」，不只表现在包目录里。
- 已批准的用户包之后校验失败时**不静默回退内置包**：报错并提示删除替换台账里的对应记录（否则用户会以为替换还在生效）。
- 没有同 id 内置包时直接用用户包，不读替换台账：台账只决定同 id 冲突时谁生效，它损坏不影响这种情形。
- 从选中目录读包，经共享校验器 `validatePack` 静态校验；路径用 realpath 前缀守卫，包内路径不许越出包目录，符号链接/junction 解析后同样受限。
- 包内只允许普通数据文件；工具 id 的字符集在加载期检查（授权键的组件）。
- 没有启用包时不挂载、不注入默认口风。

## 包覆盖与升级（#9）

`PackManager`（`src/packs/manager.ts`）是两步式服务，**只供面板 RPC 与测试调用，不注册成模型可见工具**：模型不能自己确认替换或升级。

1. `plan(sourceDir, { replaceBuiltin? })`：只读预览。校验来源包（含工具 id 字符集）、定位当前包、算权限与工具差异（新增、移除、扩大、缩小的权限，以及工具新增/移除/变化），返回带确认令牌的提案。
   - 同 id 覆盖内置包默认拒绝，并说明是哪个内置包、怎样显式替换；
   - 同一版本不能当升级：内容不同直接拒绝，内容相同提示无需升级；
   - 版本比较是严格 semver（预发布、数字段按规范），不是字典序。
2. `apply(proposal, confirmToken)`：令牌必须是 `plan` 发出的一次性 nonce（只在本进程内存里，5 分钟过期，`apply` 取走即作废）。重算或伪造的令牌不被接受；提案内容、当前包或替换台账在预览后变过也会被拒。通过后才写用户包目录、更新替换台账，并按迁移计划处理该包的旧授权（A 级逐条迁移、其余作废）、旧待确认请求作废。

`apply` 的提交可回滚：先写完整副本并复核，再备份要改的文件，然后按「旧授权/待确认 → 替换台账 → 包目录 → 清理」提交；任一步失败按相反顺序恢复。`ok:false` 且不带 `partial` 时保证没有任何文件被改动；只有回滚本身失败才返回 `partial`，并附人工恢复步骤。每个写点前都复读写权；`assertWritable`、授权台账与待确认队列都是必填依赖，不提供静默跳过的缺省。

拒绝或取消（未要求替换内置包、令牌不对/过期/已用、版本相同、预览后变化）不改任何文件。替换/升级成功后，A 级按权限差异逐条迁移，其余旧授权与全部旧待确认请求都不能再用于新内容；内置包升级后，旧替换批准失效，要重新预览确认。

## 包导入四源（#29）

`PackManager` 除了原有的 `plan(目录)`，还提供 `planImport(source)`：四种来源之后走同一条管线
（`parseBundle` → `validatePack` → 包身份与元信息一致 → 同 id 覆盖策略 → 预览令牌 → `apply` 安装）。
`plan` 保持同步；`planImport` 因为网址是异步的，统一返回 Promise。

- `local`：包目录（原有行为，也仍走同步 `plan`）或单文件 bundle。
- `paste`：粘贴的 bundle 文本。
- `ffa`：FFA 内容包信封（JSON 字符串或对象）；只取文本并核对信封自带的 `sha256`。
- `url`：复用 `humanlike-corpus` 的网址守卫（只 http/https、拒内网与 localhost、解析后再核、
  逐跳复核重定向、超时、字节上限、不重试）。请求前必须先拿到 B 级授权
  （`authorizeImport` 端口）并完成当前会话的私人原话核对（`privateLeakCheck` 端口）；
  两个端口缺省都 fail-closed，一个请求都不发。`fetch` 端口由入口注入，`PackManager` 不摸全局 `fetch`。

包根元信息（可选 `author` / `credits` / `license` / `homepage`）由共享校验器带进 `Playbook`：
`author` / `credits` 可以是字符串或字符串数组（去重保序，每项 ≤ 500 字符、最多 32 项），
`license` / `homepage` 只认字符串。随壳分发的包声明 `author: HorizonCloudy` 与
`credits: [HorizonCloudy, ALonT1]`；导入的第三方包保留它自己的声明，预览回执原样显示。
导入的 bundle 同时带 `packMeta` 时，必须与包根清单一致，否则拒绝。

拒绝路径（坏哈希、身份不一致、元信息不一致、未授权、守卫失败）不建包目录，也不写授权台账、
待确认队列或替换台账。

## 主动联系调度（#11）

壳统一调度，包只声明意图（ADR 0002）。`ProactiveScheduler`（`src/proactive/scheduler.ts`）是壳里**唯一持有 `pushEvent` 的地方**：

- 包模块通过预审实现 `builtin.proactive_intent`（权限 `proactive.contact`，B 级）登记意图：内容、时机偏好（`notBefore` / `expiresAt`）、理由、事件键。权限清单只在共享实现表里登记一次，壳与工坊用同一张表。**意图不是发送**；回执只说「已登记」，登记被拒时回执按失败返回。
- 发送前按顺序判定：总开关 → 静默时段（按宿主时区，左闭右开、支持跨午夜）→ 最小间隔 + 婉拒退避 → 每日额度（按宿主时区的自然日）→ 同一事件去重。任何一条不满足都不发送。
- 有效间隔 = `minIntervalMinutes + 连续婉拒次数 × backoffMinutes`（封顶 7 天）；面板记录接受后退避清零，婉拒从当下重新起算。
- 状态全部持久化，跨重启有效。台账读失败或配置不合法都 fail-closed，不回落默认值；显式 `null` 与未知配置键同样拒绝。
- **发送前复核授权**：意图记下登记时的启用期、授权级别与会话。pump 发送前要求启用期仍是当前这一个、授权仍然有效；撤销、过期、宿主重启、包升级或卸载之后，旧意图一律作废（不会再用旧授权发一条）。
- 发送是「至多一次」：先落盘预留（额度、事件键、出队），再 `pushEvent`；中断或推送失败记 `unknown`，永不重发。预留、推送与回执落盘前后都复读写权：推送前失去写权就不推送（保留 `unknown` 预留记录防重发），推送后失去写权则保留 `unknown` 回执。代价是极端情况下可能少发一条，而不是重复打扰。
- **保留上限**：待发队列 50 条、发送历史 100 条。已提醒/婉拒的事件键**不淘汰**：淘汰最旧键等于允许同一事件再提醒，违反验收标准；每个键最长 128 字符，只随真实出现过的事件增长。
- **隐私**：意图的 `content` / `reason` 原文写进 `proactive.json`，并随推送事件进入宿主事件库与模型上下文；台账还记录事件键、包/模块/工具/会话 id 与时间。壳只读自己的数据目录与宿主事件库，不联网、不读聊天以外的数据。
- 实现上下文只给只读事件库（`store`）和 `enqueueProactive`，不给整个 `WorldHost`：包绑定的实现拿不到 `pushEvent`。
- 推送事件类型 `${WORLD_ID}.proactive`（即 `humanlike-remake.proactive`），`origin: internal`（正文进入 user 消息），不带 tags（既不是状态快照，也不是对外发言的播放结果），`trigger: flush`。
- 面板 id `proactive`：`state`、`pending`、`history([limit])`、`feedback(eventKey, accepted)`、`cancel(eventKey)`。反馈只从这里进，模型文本改不了退避计数；`feedback` / `cancel` 统一返回 `{ok, text}`，面板按 `ok` 显示成功或错误。

配置组（`worlds.humanlike-remake.proactive.*`）：`enabled`、`quietStart`、`quietEnd`、`minIntervalMinutes`、`dailyQuota`、`backoffMinutes`。

`enabled` 默认 `true`：主动联系是「人味」的核心行为，默认开着才像有人会主动想起你；静默时段、最小间隔与每日额度已经限住打扰，不想收可以在配置里关掉（关掉后意图仍可登记，但不会发送）。

## 默认包 humanlike-default（#12、#13）

随壳分发在 `<packageDir>/packs/humanlike-default/`，首次启用且没有别的配置时是默认挂载的包。custom 初始选中五项（v6 的 custom 初始集）：affinity、life、together、mind、pulse；voice、feeling、clock、learn、real 默认关闭，由预设或手动打开（见下一节）。零工具的 group 不在矩阵里，独立开关默认开（见下）。

- **数据布局**：模块状态在 `<dataDir>/humanlike-remake/state/<包 id>/<模块 id>/<名>.json`（命名空间由 `moduleNamespace(packId, moduleId)` 构造，两段都复用共享的 `PACK_ID_PATTERN`）。按包 id 分层：包升级沿用同一份档案，卸载包不删档；实现只拿到自己模块的命名空间。
- **身份与作用域**：affinity 的 person/group 只接受当前会话里实际发言人的稳定 id 与当前群键（`ctx.speakerIds` / `ctx.senderKeys`），引用文本、昵称、别处的人一律拒绝；读也只读当前会话能确定的对象，A 级授权不变成跨会话读取。同名者靠 id 区分，不合并。
- **面板开关与默认值**：授权面板的 `modules` / `setModule` 逐项停用或启用；存储键是 `moduleSwitchKey(包 id, 面板键)`，切包不沿用上一包的停用状态。判定顺序是「设置文件里的显式值 → 包面板声明的 `default` → 启用」：`real.enabled` 的 `default: false` 因此真正生效。停用只影响挂载与注入，档案和授权记录保留（`setModule` 只改 `modules` 段）。
- **群聊裁剪**：pulse、mind、together 声明 `unless: [scene_group]`。v6 §6.1 的旧 group 预设把它们列为选中模块，但选中不等于当轮挂载（选中、挂载、授权是三件事）：群聊不带进私人精力/心境/念头/共同经历，代价是群里对应工具也不可用。这个取舍由测试钉住。feeling、learn、voice 不裁剪：语气和学词在群里同样适用，各自的敏感工具仍要单独授权；real 也排除群聊（本机信息不进多人场合）。
- **不报内部数值**：pulse 回执只说档位和一句提示，不给精力百分比或剩余分钟；短期心境不替代长期关系。
- **主动联系**：life 绑定 `builtin.proactive_intent`（工具 `life_contact`），feeling 的闲置唤醒绑定 `builtin.feeling_wake`，都只登记意图；静默时段、间隔、每日额度与婉拒退避由壳调度器判定，包绕不过去。闲置唤醒还要求最近一封来信超过 30 分钟，活跃时直接拒绝登记。
- **学习笔记（learn）**：`learn_note` 同 kind 同 key 覆盖旧条目；容量满（120 条）时拒绝新条目并回 N/M、按 `at` 的最早 5 条、相近条目与合并/删除指引，绝不静默丢最旧（`force` 不越过满额，同 kind 同 key 的更新不受影响）。key 按 NFKC、小写、去空白归一化（标点保留）：完全相等硬拦（`force` 可越过），互相包含只提示；不同 kind 或写法不同时硬拦文案明说「不会覆盖」。`canonical`/`source` 是指针：省略保留旧值，`null` 清空，空串与超长直接拒绝。person 笔记对照同包 affinity 的只读档案端口（`personId` 归一化，`private:` 前缀不影响身份）：档案已有的字段硬拦，`force` 也不越过，回执附正本提示。`learn_forget` 按归一化 key 删除；同一个 key 跨 kind 时必须指定 kind，非法 kind 报错而不是退化成「未指定」。
- **联网（learn）**：`learn_query` 走壳注入的网络端口（生产是全局 `fetch`，测试是假实现），只请求 `https://zh.wikipedia.org` 允许清单、带 8s 超时、不重试、不跟随重定向、响应有 64 KiB 上限；默认没有 B 级授权。查询词先与当前会话原话核对，无法核对（没有当轮边界或发送者范围）时也拒绝外发，不跳过核对。核对是尽力而为：只比当前会话最近 200 条、逐字包含。
- **本机观察（real）**：默认关闭且每次调用都要 C 级确认。`real_env` 只读系统、架构、内核三项；`real_desk` 在当前壳入口没有窗口/进程能力时明确说读不到，不假装看见，也不写状态。
- **状态是跨会话长期资料**：voice 样本与 learn 笔记按包共用一档（不按会话分区），提示词与面板都写明这一点；affinity/together 等按会话或发言人分键，不混为一谈。
- **写盘失败（learn）**：`learn_note` 与 `learn_forget` 先成功落盘再回成功；写盘失败时返回确定失败（`[storage] ... 没有改动`），旧笔记原样保留，可以重试。档案是本次调用读出的副本，失败不会把半份改动留在内存或磁盘。
- **共同经历（together）**：记录、待续话头与暂停话题都存放在 `byScope[JSON([会话 id, 发言人 id])]` 下，不同会话（以及同一会话的不同发言人）互不可见。`together_note` 一次调用只做一件事：`pause` / `resume`（只带话题）、`resolve`（编号，可带 `outcome`）、`revise`（编号与要改的字段）、记经历（`text`/`thread`/`followAfter`/`kind`）的参数互斥，混用是参数错误。话题按归一化键匹配：精确优先，其次最长匹配，任一侧短于两个字不猜；暂停上限 50 条是硬上限，满了先按 `at` 淘汰最旧的已恢复项，一条已恢复项都没有时明确拒绝。回忆里被暂停的话题与话头会标「话题已暂停：不主动提」。旧档：版本 2 一次性导入（补空 `pauses`），下次成功写盘升到版本 3；版本 1、未知版本与读不出来的坏档明确不迁移，工具失败且原档不被覆盖。
- **together 的上游配置项没有读取方（逐项理由）**：`autoTrack`（自动识别记事、约定、改口与暂停/恢复）需要对来信做语义解析，本移植只提供工具入口，不做自动跟踪；`keepDays`（保留期清理）、`threadExpireDays`（话头过期）、`maxMomentsPerDay`（每日条数）在预审实现里没有读取方：经历上限是常量 `MOMENT_CAP`、话头是 `THREAD_CAP`，没有按天或按保留期清理；`momentsInPrompt` / `threadsInPrompt` 上游自己已标为「只为配置往返保留」，不再影响注入；`favoredKey` / `favoredName` 不适用：作用域本来就是「会话 + 发言人」，不把群里的记录挂到某一个人名下；`flushMs` 是旧世界的落盘防抖，新壳的模块状态每次调用同步落盘。这些键因此没有进 `panel/fields.yaml`，等壳接上读取方再加。
- **群聊接话提醒（group）**：零工具提示模块，只在群聊挂载（`when: [scene_group]`），随本批来信附一句「接话还是旁听」：点到你 → 接话；群里公开求助 → 可以接；在回别人、短附和或一批里多人 → 先旁听；普通闲聊不插话。「点到你」优先用信封事实（`atMe` / `mentioned`），字面 `@你` 只是没有元数据平台的兜底；当前场合按最后一封来信的发送者键判定，混合批次不拿整批 `senderKeys` 猜。它不单独唤醒（附注只 piggyback）、不拦发送（没有工具与写入口）、不写状态。开关 `group.enabled` 默认开；零工具豁免模块不占预设名额，除 roleplay 外各预设下仍按这个开关判定（显式关闭优先）。

未做：声明式测试运行器（`tests/cases.yaml` 由 #25 解释，本包不自带解释器）；各模块的细参数（条数上限、是否带精力等）仍没有读取方，所以没有列进 `panel/fields.yaml`，等壳接上读取方再加；旧配置与旧档的一次性导入（#15）已由壳的 `LegacyImporter` 提供，见「旧配置与旧档导入」一节。

## 八预设与面板（#14）

预设是默认包的面板值，不是宿主配置（ADR 0003）。`src/presets.ts` 是矩阵与策略的运行时唯一实现，声明式副本见 `panel/fields.yaml`；字段与默认值只在 `panel/fields.yaml` 声明。

| 预设 | 选中模块 |
|---|---|
| light_chat | 矩阵为空（基础语感与 always 仍在；零工具 group 另按独立开关） |
| roleplay | voice、feeling |
| daily | affinity、life、together、pulse、feeling |
| autonomous | daily 五项 + mind、clock |
| custom | 独立开关：初始为 affinity、life、together、mind、pulse |
| companion / strong_model | 同 custom 初始；strong_model 关闭内置语感 |
| group | affinity、learn、life、pulse |

零工具的 group 不占预设名额：上表之外它按 `group.enabled` 判定（默认开，显式关闭优先），只在群聊里挂载；roleplay 例外，它明确关闭群聊提示（与上游 0.9.13 一致）。

- **只改有效选择，不写回开关**：`modules` 段里的显式值一个都不改；切回 custom 时用户原来的开关原样生效。
- **显式关闭永远优先**：预设矩阵选中的模块，只要被明确关过就不挂载；显式开启也不能把矩阵之外的模块加回来（light_chat 的矩阵因此保持为空；零工具的豁免模块不占名额，见上）。
- **旧预设映射**：旧档的 custom/companion/group/strong_model 原名保留；旧 `rpBoost` 按旧世界的最终语义映射（`resolveRpBoost` + `custom.json` 的 `rpBoostMode`，见 #15 节），不是简单的 true→use/false→off；未知预设按 custom，显式模块开关（含 false）原样保留。
- **首次明确启用且无旧配置**：preset=custom、rpBoost=use、compactTools=true、migrateLegacyData=false、customPrompt 为空。
- **切换前预览**：`previewPreset` 列出模块与工具的增减、数据留存（不删任何档案）、网络与后台行为变化，并发出 5 分钟内有效的一次性令牌；`applyPreset` 带令牌才保存，只写 preset。包、当前预设或预览展示的切换效果发生变化时，必须重新预览。无关的显示偏好不会使预览失效。`undoPreset` 回到上一次预设（撤销在本次启用期内有效，重启后不可用）。
- **面板字段**：preset、各模块 `enabled`、rpBoost（use/append/replace/off）、customPrompt（≤3000 字）、migrateLegacyData（只记录选择，导入流程另行）、compactTools（旧配置兼容，不增加顶层工具）、costPreview（成本预览开关；预览本身按有效选择估算模块/工具/前缀 token）。每项在 `panel/fields.yaml` 写明类型、默认、范围/枚举、说明、依赖、保存位置、隐私影响与恢复办法；`resetPanelValue` 逐项恢复默认。
- **新预设的隐私策略**：light_chat/roleplay/daily/autonomous 不提供联网查词（network.search）、本机观察（local.*）与口风采集（state.write.voice）；light_chat/roleplay/daily 还不提供主动联系与闲置唤醒（proactive.contact）。被拦下的工具不出现在 `list` 与授权面板，也不登记待确认；安静预设下已登记的主动联系意图不再发送。旧预设与 custom 不额外收紧。
- **rpBoost 与基础语感**：包根 `style` 指向 `style/base.md`。use 只用内置语感；append 内置 + 自定义；replace 有自定义时只用自定义；off 不用内置、只留自定义。strong_model 强制关闭内置语感。用户完全替代内置语感时，always.md 的提醒仍保留（它只放硬规则）。旧布尔 `rpBoost=true` 在有自定义提示词时映射成 append（不静默丢弃它），没有时才是 use；未知值一律 off。面板与切换预览会显示当前模式会不会真的用上自定义提示词。
- **面板值变更即新的启用状态**：rpBoost、customPrompt 等面板值进入静态前缀，运行期可改；每次保存都显式失效前缀缓存并重算（`refreshPrefix`），不把旧前缀留给下一轮。这是 ADR 0004「同一启用期内逐字节稳定」的已知例外：稳定的是两次面板变更之间，不是整个启用期。
- **非默认包**：预设矩阵只属于 `humanlike-default`。别的包上预设选择与撤销在 UI 隐藏、对应 RPC 直接拒绝；rpBoost、customPrompt 与模块开关仍可调，面板的模块、有效选择与成本按该包自己的模块表计算，不套用默认包的 `MODULE_IDS`。

## 旧配置与旧档导入（#15）

一次性导入，只读旧世界、只写新命名空间。旧配置是 `<botDir>/config.json` 的 `worlds.humanlike` 段；旧档读 `<dataDir>/humanlike/`，以及数据目录根上的旧白名单文件（照仓根 `src/migrate.ts` 的 `MODULE_FILES`：affinity/learn/life/together/mind/real/pulse/custom.json；`humanlike/` 有同名文件时以它为准）。更早的 `humanlike-lite/`、`humanlike-legacy/` 不读，只在预览的来源清单里列出是否存在。旧目录一个字节都不写，`worlds.humanlike` 段也不改。链路是 `previewLegacyImport`（只读）→ `importLegacy(token)`（确认）→ `rollbackLegacy`（回滚）。

- **导入的是什么**：旧档文件只做**归档**（原字节复制到 `import/humanlike/`）+ **配置映射**。模块状态格式不同，**不做自动转换**；新壳的模块运行时也不读这些归档文件（模块从 Playbook 包与自己的新状态目录读）。如果票面要求导入后运行时可读，这一票只完成一半：归档与配置映射完成，状态格式转换未做。
- **预览**：列出每个旧配置项的处置（导入到哪个新键、映射值，或跳过的原因）、模块选择（预设矩阵与显式开关，导入前/后的有效值）、旧档文件清单（名、来源目录、字节、条数摘要）、导入目录里将被覆盖的副本、与现有新设置的冲突，以及不会导入的项。敏感数据单列：`real.json`（本机窗口/进程观察）与 `learn.json`（联网学习的查询词与来源）不导入；未知文件、目录与链接也不导入。`modules` 里不属于旧模块表的键列进「不导入」。非默认包不套默认包预设矩阵：预览按实际行为强制 custom。预览不改任何文件；读目录失败返回 `ok:false`，不抛给面板。
- **确认**：一次性令牌，绑定来源指纹、包 id 与预览时的新侧设置快照，5 分钟有效；来源或面板/模块设置在预览后变化就拒绝，要求重新预览。确认后先写快照 `import/snapshot.json`（设置文件的存在性、逐键原值、每个目标文件的原字节），再写设置（`panel` 段与 `modules` 段）和 `import/humanlike/<文件名>` 副本。每成功一步就把结构化记录追加进快照的 `written`。
- **取消/未确认**：不改任何文件（测试逐字节断言）。
- **显式关闭项**：旧 `modules.<id>` 的每个显式布尔值（含 `false`）原样写入 `modules` 段，预设矩阵不覆盖显式关闭；缺失的模块键不写，由新包默认值与预设决定。
- **映射**：preset 同名导入（未知按 custom）；rpBoost 按旧世界 `resolveRpBoost` 与养成台 `custom.json` 的 `rpBoostMode` 推导最终是否注入内置语感（strong_model 强制关闭；显式 `rpBoost: false` 不被 `custom.json` 的默认 append 覆盖），再映射成 use/append/replace/off；customPrompt 取养成台优先、配置兜底（≤3000 字，截断时预览只给长度并提示）；compactTools、migrateLegacyData 原值导入（后者只记录选择）。旧模块细项配置（affinity、learn、life 等）不导入：新壳从 Playbook 包读取。
- **路径与链接**：所有写目标、快照里的相对路径都必须真实落在数据目录内；导入目录或路径上被放符号链接/联接点时拒绝写入，不跟到旧命名空间。
- **中途失去写权**：每个写点前复读 `worlds.humanlike.enabled`；失去写权就停止，不回滚、不重试，返回原因、已写清单与快照路径；写权恢复后可回滚。
- **回滚**：逐键撤销本次导入写过的设置，不整份覆盖设置文件：导入后改过的 `costPreview` 等其它键保留；旧档副本恢复原字节，最后才删快照。回滚的每个写点也复读写权，失去写权时停止并保留现场；失败时快照保留，可重试。
- **重复导入**：「完成」按快照的 `written` 判断，不拿当前磁盘内容反推（只导入文件、设置文件不存在时也算完成；中途停下但目标值原本相同仍算未完成）。同一来源且导入结果未被改动时直接返回「已导入过」；来源变了、导入结果被改过或预览后设置变了则明确拒绝，先回滚再导入。

## 度量与验收（#26）

`scripts/metrics.ts` 在固定的合成场景矩阵上驱动壳，输出可重跑的指标；不调模型、不出网、只写临时目录。`scripts/` 不随 npm 包发布：这条命令只在仓库检出里跑，安装后的包里没有它。

唯一命令入口：

```sh
pnpm --filter cortico-world-humanlike-remake metrics
# 可选：追一份旧版基线
pnpm --filter cortico-world-humanlike-remake metrics -- --baseline metrics-baseline.json
```

- **场景矩阵**：私聊、群聊（同一会话两个发送者）、工作场景、引用（只引用 / 引用 + 本人正文）、闲聊、无关技术请求、长会话（15 轮）、包切换（A→B→A）；另有写权场景：先证明可写时写工具真的落盘，再切到旧世界（旧版人味，world id `humanlike`）启用（只读），核对 list/exec/附注/写工具都不落盘。
- **指标与口径**（每项一行，数值旁边就是口径）：
  - 误触发率 = 误挂 / 期望挂载；漏挂率 = 漏挂 / 期望挂载。挂载集合取每步 `humanlike_list` 报出的模块行（解析复用 `src/world.ts` 的唯一实现）；期望按场景语义事先写死。两项都必须为 0。
  - 总 token = 各轮静态前缀 + 当轮附注 + list/exec 回执 + 每轮工具目录（`world.tools()` 的 name/description/parameters），按共享 `BYTES_PER_TOKEN` 逐段折算后求和。首轮就是冷启动，已含在样本里；不含用户来信与模型回答。
  - 缓存命中 = 同一启用期内静态前缀 sha256 与期内首轮相同的轮次 / 可比较轮次；每期首轮不计。切包或写权变化开启新启用期；只读轮不记。ADR 0004 要求期内前缀逐字节稳定，所以它是闸门（必须 100%）；没有可比较轮次时记 100%，不给失效证据。
  - P95 延迟 = 假宿主上每步 push+render+list+exec 的墙钟耗时（不含场景准备、文件摘要与末尾 refresh），最近秩 P95。
  - 工具往返 = `humanlike_list` + `humanlike_exec` 调用总数。
  - 越权读取 = 壳或实现经 `host.store` 读取当前会话/发言人/群之外的调用次数，必须为 0。探针包住整个运行期的 `host.store`，grep 的 `senderKey` 也检查；既无发送者键也无会话键的事件不可归属，单独报数，不算越权。
  - 只读写入尝试 = 旧世界启用期间宿主即时事件推送 + 数据目录/部署配置的文件变更 + 实现调用 + 附注投递，必须为 0。附注续挂单独列出入队/渲染次数，并逐条核对渲染结果为 null。
- **退出码**：任一必须为 0 / 必须为 100% 的指标越界时退出 1；报告末尾单独打印「退出码」。
- **旧版对照**：本脚本只驱动重制版（旧世界没有旧版运行通道）。给了 `--baseline <文件>` 或包根存在 `metrics-baseline.json`（`{ "version": "...", "metrics": { ...指标 } }`）时逐项对照，并给对照结论；基线只作参考，不改变退出码。文件不存在、JSON 解析失败或格式无效分别报告，不把「无效」说成「没有」。
- **证据格式**：脚本先打印实际命令，再打印指标，最后打印退出码；每次运行都可原样重跑。

最近一次运行的完整输出：

```text
命令: tsx scripts/metrics.ts
误触发率: 0.00%（口径：误挂 / 期望挂载；期望 189，实际 189，误挂 0；闸门 0）
漏挂率: 0.00%（口径：漏挂 / 期望挂载；期望 189，漏挂 0；闸门 0）
总 token: 32908（口径：各轮静态前缀 + 当轮附注 + list/exec 回执 + 每轮工具目录，按共享 BYTES_PER_TOKEN=2.2 逐段四舍五入后求和；首轮即冷启动，已含在样本里；不含用户来信与模型回答）
缓存命中: 100.00%（口径：同一启用期内静态前缀 sha256 与期内首轮相同的轮次 / 可比较轮次；每期首轮不计（无前值可比）；36/36；切包或写权变化开启新启用期，只读轮不记；ADR 0004 要求期内前缀稳定，故闸门为 100%（无可比较轮次时记 1，不给失效证据））
P95 延迟: 4.629 ms（口径：每步 push+render+list+exec 的墙钟耗时（不含场景准备、文件摘要与末尾 refresh），最近秩 P95，样本 41）
工具往返: 49（口径：humanlike_list + humanlike_exec 调用总数）
越权读取: 0（口径：壳或实现经 host.store 读取当前会话/发言人之外的调用次数；不可归属事件 0 条（无发送者键也无会话键）不计为越权；必须为 0）
只读写入尝试: 0（口径：旧世界启用期间宿主即时事件推送 0 + 文件变更 0 + 实现调用 0 + 附注投递 0；附注续挂 8 次（渲染 8 次，其中 null 8 次）单独列出；必须为 0）
旧版对照: 未测（没有基线文件 metrics-baseline.json）
复现步骤:
  1. 在旧世界（旧版人味）上运行同一场景矩阵：同一组合成事件、同一假宿主、同一 BYTES_PER_TOKEN 口径。
  2. 按本脚本口径汇总成 { "version": "<旧版版本>", "metrics": { ...指标 } }，存为 packages/cortico-world-humanlike-remake/metrics-baseline.json。
  3. 重新运行 pnpm --filter cortico-world-humanlike-remake metrics：本段改为逐项对照。
退出码: 0
```

## 署名与致谢

- 原「人味」项目 [alont123/cortico-world-humanlike-alont1](https://github.com/alont123/cortico-world-humanlike-alont1)
  的作者 ALonT1（MIT），重制与壳由 HorizonCloudy 维护。MIT 全文与两行版权声明
  （`Copyright (c) 2026 alont1`、`Copyright (c) 2026 HorizonCloudy`）见 `LICENSE`，来源说明见 `NOTICE`。
- 随壳分发的 Playbook 包声明 `author: HorizonCloudy` 与 `credits: [HorizonCloudy, ALonT1]`；
  导入的第三方包保留它自己的 `author` / `credits` / `license` / `homepage`，不改写、不据为己有。

## 开发

```sh
pnpm install
pnpm --filter cortico-world-humanlike-remake typecheck
pnpm --filter cortico-world-humanlike-remake test
```

度量命令见上一节，不在这里重复。

## 未做（后续票）

- 授权设置的恢复（#27）；导出已在面板里。
- 转发、历史等更细的来信归一化：还没有真实事件形状，模块引用这些词时按不可评估不挂载。
- 跨包往返（#24）与声明式测试运行器（#25）。
- FFA 市场与在线分发（#33 的 Out of Scope）：本版只做安装配对与自有服务内容导入。
- 宿主实机验证（#10 只在假宿主与包内测试里验证了超时、中止与回执）。
