# cortico-world-humanlike-workshop

人味工坊：独立的 Cortico World，给包作者提供 schema 说明、包骨架、静态校验、一轮预览、
行为调试、派生与三方合并，以及单文件导出 / 导入（共 14 个工具）。它与壳（`cortico-world-humanlike-remake`）引用同一份
`humanlike-playbook-schema`、同一个 `validatePack` 入口与同一个 `planTurn` 规划器；
跳过原因文案、路径归一化与字节口径也从共享包取。在两边使用同一张实现表时，同一份包得到同一结果。
单文件 bundle 的格式、固定形状摘要与解析（`buildBundle` / `parseBundle` / `verifyBundle`）
同样在共享包里：壳导入与工坊导出用的是同一份实现，不各写一套。
两包之间零运行时 import：工坊不引用壳的任何实现（壳只在工坊的测试里作 devDependency，
用于验证「工坊导出 → 壳导入」的往返）。

- World id：`humanlike-workshop`
- World API：6（`cortico.api`）
- 包名：`cortico-world-humanlike-workshop`

## 安装与分发（#40）

- 自包含：共享 `humanlike-playbook-schema` 与 `yaml` 在构建时内联进 `dist/index.js`，npm 包里没有 `workspace:` / `file:` / `link:` 依赖，安装时不需要本仓的其它包。
- 入口是预构建的 `dist/index.js`（`main`），源码仍在 `src/`；`prepack` 先跑 `pnpm build`，所以 `pnpm pack` 出来的 tarball 一定带产物。
- 安装：在宿主的扩展工作区安装 tarball，重启 Cortico，再到 World 页启用。

  ```sh
  pnpm add ./cortico-world-humanlike-workshop-0.2.1.tgz
  ```

- 干净环境自检：`pnpm verify:install`（打包 → 解包到空临时目录 → 只靠 tarball import → `dryMountWorld` 干装载）。不联网、不依赖克隆仓库。
- 限制：本包与 `cortico-world-humanlike-remake` 共享同一份 Playbook schema。两个 World 同时启用时必须是同一包版本；版本不一致会在 `preflight` 被拒绝，文案给出两个包版本、schema 版本与升级步骤。单独启用任意一个不受影响。

## 工具

| 工具 | 作用 |
|---|---|
| `workshop_schema` | 只读返回共享包的版本常量、触发词表、注入通道、面板字段类型与错误码表。 |
| `workshop_template` | `kind=minimal` 给最小可校验包，`kind=family` 给家族模块骨架；返回路径与内容。 |
| `workshop_validate` | 对 `files`（路径 + 文本）或 `draft`（草稿目录）跑共享校验器，返回「通过」或逐条 code、文件、字段与原因。 |
| `workshop_preview` | 对 `files` 或 `draft` 加一轮事件事实（`triggers`，可选 `disabled` / `unauthorized`）跑共享 `planTurn`：`static_prefix` 按开包事实单独规划，`turn_event` / `tool_receipt` 按本轮事实；返回挂载模块、各通道会注入的文本、成本估计、冲突与跳过原因。 |
| `workshop_test` | 解释 `tests/cases.yaml` 的封闭语法，只跑纯静态子集：校验错误码、挂载/跳过/冲突、注入文本与通道、成本；每条用例给通过/失败/跳过与原因。`fixture` 里的运行时键需要壳的真实状态，逐条跳过并说明。`counterexamples: true` 时同时跑工坊反例集。 |
| `workshop_simulate` | 在一段模拟对话（`turns`，每轮可给 `triggers` / `disabled` / `unauthorized` / `at`）上运行共享规则解释器：逐轮按 `planTurn` 得到挂载模块，显示命中规则、执行与被策略挡下的动作、生成的表达、触及的上限与最终状态。`state` 给初始状态值，`permissions` 给各模块声明的权限。每轮给了 `at`（ISO 时刻）时，还用同一份共享时间规则解释器回放到期规则、意图、occurrence 与被硬限制挡住的原因；`timezone` 指定回放时区（缺省 UTC）。只做内存模拟，不执行包内代码。 |
| `workshop_pack` | 先校验，再打成固定命名的分发文件 `<id>-<version>.humanlike.json`（`out` 是目录，默认导出目录），返回清单 sha256、字节数与未绑定能力清单。已存在时必须 `overwrite: true`。含代码 / 脚本 / 界面文件的草稿拒绝无签名导出，请走开发者模式的签名并打包。 |
| `workshop_export` | 对 `files` 或 `draft` 重跑共享校验器，通过后打成一个单文件 bundle；`out` 是目标路径，已存在时必须 `overwrite: true`。含代码 / 脚本 / 界面文件的草稿拒绝无签名导出，请走开发者模式的签名并打包（`verbatim: true` 的只读备份不受此限）。`verbatim: true` 时只用于清单格式版本不受支持的包（第 1 版已退役或版本高于当前支持）：不写署名、不重签，按原字节原样另存为只读备份（不能安装），当前版本请用普通导出。 |
| `workshop_import` | 读一个单文件包，核格式版本、清单哈希、包内容与包元信息，再写进草稿目录。来源四选一：`bundle`（本地文件）、`text`（粘贴）、`ffa`（FFA 信封）、`url`（网址，尚未支持，明确拒绝）。`name` 省略时用包 id，目标已存在时必须 `overwrite: true`。 |
| `workshop_debug` | 行为调试器：用同一份共享解释器解释一次判定为什么触发或没触发。给挂载/跳过原因、依赖缺失、冲突组与逐原子触发树；选定模块时再解释作用域判定、规则会命中哪些动作、时间规则是否到期。只做内存回放，用注入时钟，同一输入同一输出。 |
| `workshop_derive` | 从父包生成派生草稿：拷全部文件，换独立包 id 与版本，写派生记录（父包 id、版本、内容摘要与元信息快照），credits 以 HorizonCloudy、ALonT1 开头并追加去重父包作者。父包只从显式来源查找；同 id 多候选必须用 `parentVersion` 或 `parentPath` 选定。许可只记录事实并警告，不代表已获授权。 |
| `workshop_diff` | 把派生包与父包当前版本逐文件对比：新增、删除、改动、相同，并标出两边都相对基线改过且结果不同的冲突文件。基线版本可达时做三方判定，不可达时只做两方判定并说明。只读。 |
| `workshop_update` | 对比上游更新并三方合并：派生包没改的文件采用父包更新，父包没改的文件保留派生包改动；同文件冲突必须显式报告，绝不自动覆盖。`apply=false`（默认）只给合并计划，`apply=true` 且无冲突时写回草稿，并刷新派生记录与 credits。 |
| `workshop_expand` | 把派生包展开成独立可安装的成品单文件包：删派生记录、确认包 id 与父包不同、重新校验后按导出管线落盘。成品运行时不读父包，出处留在 credits。展开不读取签名密钥，只产出未签名的纯数据包。含 `code` / `scripts` / `ui` 时拒绝。若要保留派生记录并签署原草稿，请在开发者模式配置签名密钥，再选「签名并打包」。 |

## 在清单里留备注

第 2 版包可以在 `playbook.yaml` 和每份模块清单的顶层写 `x-` 备注。例如

```yaml
x-note: {flows: [讨论稿], callers: [待确认]}
```

备注随包保存，改动会改变内容摘要。里面的名字只是资料，不会触发模块、增加权限或注册实现。
对象只用文本键，值可以是文本、有限数字、布尔值、`null`、数组和对象。
每份清单的备注合计最多 500 个值、16 层，键名和标量文本按 UTF-8 计最多 64 KiB。
不要用 YAML 别名把备注接到运行声明上，也不要把备注放进工具绑定、面板字段或状态声明。

拼错字段时，打开普通表单的「需要核对的字段」，根据文件名和字段位置检查原稿。
确认多余后点「标记删除」，可随时「撤销删除」。如果要保留内容，请在源码里改正拼写或移到顶层备注。
「预览（不落盘）」可核对改动，整包通过校验后才能保存。

## 启停与依赖字段（#118）

第 2 版模块除 `requires` 与 `enabledBy` 外，还支持：

- `startup`：`{ mode: required }`（必启，不能单关）或 `{ mode: optional, defaultEnabled: true/false }`（可选默认开关）。`startup` 只接受 `mode` 与 `defaultEnabled` 两个键（`E_STARTUP_SHAPE`）。显式写的 `defaultEnabled` 若与 `enabledBy` 面板字段的 `default` 不同，`validate`、表单预览与保存都会报 `E_STARTUP_SHAPE`，并在 `message` / `remedy` / `relatedIds` 里同时给出模块文件 `startup.defaultEnabled` 与面板文件 `<面板键>.default` 两处位置。
- `group`：同启停组，同组模块共用一份开关意愿；组内启动模式与默认值必须一致（不一致报 `E_GROUP_CONFLICT`，列出组内模块）。同组成员若同属 `conflictGroup`，或 `requires` 强制同挂链上有成员同处一个 `conflictGroup`，也报 `E_GROUP_CONFLICT` 并指出冲突双方。
- `usesIfActive`：弱关联模块列表，要求模块 id 在本包存在；与 `requires` 合并查环（自环、混合环、先按 `group` 缩点去组内边再查组间环），成环报 `E_REQUIRES_CYCLE` 并列出环上模块。声明 `usesIfActive` 的包在 `workshop_validate` 与 `workshop_debug` 里会附带一句弱关联作者提示；`workshop_debug` 另附「启停与弱关联」段，列出各模块 `requested` / `effective` / `dependents` 与原因。

普通表单覆盖 `group`（身份组）与 `usesIfActive`（依赖与文件组）；`startup` 在进阶字段中展示，复杂结构可用源码编辑器修改。所有声明仍须过整包校验才允许保存。

## 单文件包与跨包往返

`workshop_export` 写出的是一个 JSON bundle（无外部依赖，不需要 tar / 压缩）：

- `format: "humanlike-workshop-bundle"` 与 `formatVersion`：导入时先核这两个；版本不兼容会同时给出
  当前支持版本和下一步。当前写出的是 2（带可选的 `packMeta`），仍能读 1（旧 bundle 的摘要按它
  自己的版本重算，不变）。更新的 bundle 带新字段时，旧工坊报的是版本错误，而不是「未知字段」。
- `createdWith`：导出方的工坊名与共享 schema / World API 版本，只是诊断信息，**不进摘要**；
  工坊升级后同一份包的摘要不变。
- `pack`：包 id、版本与清单声明的 `schemaVersion` / `hostApi`；导入时与包根清单逐项核对。
- `files`：相对包根的路径与原文，必须按路径码点严格排序且不得重复，否则 `E_BUNDLE_SHAPE`。
- `packMeta`（可选，v2 起）：包根元信息 `author` / `credits` / `license` / `homepage` 的副本。
  字段表、长度上限与去重规则与共享校验器同源；有它时进摘要（v1 旧 bundle 没有这个字段，
  摘要完全不变）；导入时与包根清单逐项核对，不一致以 `E_BUNDLE_SHAPE` 拒绝，
  避免回执显示一份、草稿里是另一份。`credits` 按集合比较（顺序不同不算不一致），
  `author` 按顺序比较。
- `manifest.digest`：对 `format`、`formatVersion`、`pack`、`files`（以及存在时的 `packMeta`）
  按固定形状序列化后的 sha256。不是对任意对象做「稳定 JSON」：字段顺序写死、字符串走 JSON 转义，
  所以键序重排不影响摘要，也不会被整数样式的键、`__proto__`、`undefined`、`Date`、`BigInt` 改掉结果。

导入来源四选一，之后都走同一条管线：

- `bundle`：本地单文件包路径（相对导出目录或用户给定的绝对路径）。
- `text`：直接粘贴的包文本。
- `ffa`：FFA 内容包信封（JSON 字符串或对象），字段口径抄自壳的 `parseFfaBundle`：
  认 `content` / `text` / `body` 与 `files[]`、`entries[]` 里的 `content` / `text`，
  多段以空行连接并 `trim()`；`origin` 与 `title` 按壳的上限截断（120 / 60 字符）；
  信封带 `sha256` 时按取出的文本（UTF-8）核对，不符就拒绝。
  壳的实现在 `packages/cortico-world-humanlike-remake/src/implementations/corpus/ffa.ts`；
  工坊不 import 它，只复制最小解析，并在源码注释里写明对应文件与版本。
- `url`：网址导入**尚未支持**：等壳的网址守卫抽到共享包后接入。工坊只返回
  `E_BUNDLE_UNSUPPORTED` 与「尚未支持：等共享守卫落地」，不发任何请求，也不另写一份更弱的守卫。

导入顺序：取来源文本（文件路径守卫 / 粘贴与 FFA 的字节上限 / FFA 的 sha256）→
格式 / 版本 / 形状 / 格式不变量 → 清单哈希 → 共享 `validatePack` →
包身份一致（id、version、schemaVersion、hostApi）→ 未被清单引用的文件检查 →
包元信息一致（bundle 头与包根清单）→ 覆盖确认 → staging 副本复核 → 换入草稿目录。
任何一步失败都不会留下半套草稿；同 id 覆盖必须显式 `overwrite: true`，拒绝时会先显示待导入包的
作者与许可。

- 换入前会再次复核目标与 staging 仍落在草稿根内，不只依赖建目录时的一次检查。
- 覆盖导入的旧草稿备份如果清理失败，成功文本会给出备份路径，不假装已清理。
- 包里的文件必须被根清单或模块引用：混进草稿或 bundle 的运行时数据（`settings.json`、
  `pending.json` 等）会被 `E_BUNDLE_PACK` 拒绝，不会被打进包或写进草稿。

字节上限：`MAX_BUNDLE_BYTES` 是 256 MiB。共享校验器允许的包正文最多 128 MiB
（256 个文件 × 512 KiB），JSON 转义还会膨胀（换行 2 倍、控制字符最多 6 倍）；极端病态内容仍可能
超过上限，此时**导出与导入**都会以 `E_BUNDLE_LIMIT` 拒绝。导出先写同目录临时文件再 rename，
读者不会读到半份文件；`overwrite: false` 时提交前会再核一次目标是否存在。

往返闭环在工坊测试里真实调用壳的 `PackManager.plan` / `apply`：工坊导出 → 工坊导入草稿 →
壳预览并安装。bundle、壳预览与装好的包三处逐字节一致（源草稿只在导出写入的作者行上不同）；
装好后从壳的目录再导出，清单摘要不变；同一份坏包在工坊导入与壳 plan 两端得到同一组共享错误码。
壳只在工坊的 devDependencies 里（`workspace:*`，仅测试用），不是运行时依赖。

## 预览与成本口径

`workshop_preview` 先把包交给共享校验器；不通过就只回校验错误，不做规划。通过后：

- 触发匹配、冲突组、去重全部由共享 `planTurn` 决定，工坊不复制壳的逻辑。
- `when` 可以是触发词数组，也可以是 `{all, any, none}` 布尔树（可嵌套；空数组按数学语义）；`unless` 仍是数组。模块的 `reads` 与 `requires` 也由共享校验器检查：预览显示依赖未挂载（`requires_unmet`）的模块，和壳同一句「暂时无法加载」文案。
- 规划分两次，口径与壳一致：
  - `static_prefix`：开包时组装（壳的 `StaticPrefixCache`），事实是 `always` + `speaker_unknown` +
    当前停用/未授权；同一启用期内逐字节不变，不随本轮触发词变化。声明 `static_prefix` 的模块
    如果只在当轮触发词下挂载，预览会显式警告：本轮它不会进前缀，要等重新开包。
  - `turn_event` 与 `tool_receipt`：用本轮事实（`triggers`，可选 `disabled` / `unauthorized`）。
- 只有挂载的模块才会去文件集合里取提示词正文；未触发、停用、未授权、冲突落选的模块不加载正文。
- 每条通道的文本按壳实际注入的量：每段 `trim()`，`static_prefix` 与 `turn_event` 以 `\n\n`
  连接（连接符也计成本）；`tool_receipt` 只计提示词正文，工具返回正文未计入，预览显示摘要。
- 成本算法：字符数按 Unicode 码点；近似 token = `round(UTF-8 字节数 / 2.2)`。这个估算沿用
  旧世界养成台的字节 / 2.2 口径（不是壳的能力，壳没有 footprint）。`BYTES_PER_TOKEN` 只在共享
  `humanlike-playbook-schema` 里定义一次。通道与合计先累加字节再除一次，避免逐条四舍五入的漂移。
- 基线与 `list` 回执：即使没有模块挂载，模块目录、`list` 回执与冷启动仍然计成本。`list` 没有
  当轮上下文，按开包事实规划。预览给出目录与 `list` 回执的字符数 / 字节数 / 近似 token；
  冷启动没有可估算的固定正文，只说明、不编数字。
- 声明式状态（#52）：模块 `state` 声明进入预览与模块目录，每条给出类型、默认值、范围/枚举、
  作用域、是否面板可见、保留期与一个模拟值（只演示类型与范围；动作在 #53 接入）。非法声明由
  共享校验器按 `E_STATE_*` 拒绝，`workshop_schema` 同时列出这些错误码。
- 声明式工具（#54）：模块 `tools` 里的声明式条目进入预览：id、说明、权限、参数字段（类型/必填）、
  动作（类型/目标/所需权限）与结果模板引用（`state.*` / `input.*`）。只读声明，不执行任何动作；
  非法声明由共享校验器按 `E_TOOL_*` 拒绝，`workshop_schema` 同时列出这些错误码。
- 声明式界面（#55）：模块 `uiView` 进入预览（`ui`）：与壳共用同一个 `buildUiRenderModel`，输入
  同类值（面板默认值 + 模拟状态值），所以同一份包在工坊与壳得到同一个渲染模型；排版输出组件树
  （类型、标题、绑定值、行数、分页、动作、目标、选项、字段）。非法组件/属性/绑定由共享校验器
  按 `E_UI_*` 拒绝，`workshop_schema` 同时列出这些错误码。
- 模块事件（#57）：模块 `events.emit` / `events.on` 与 `eventLimits` 进入预览：每模块列出可发事件
  的字段（类型、范围/长度、必填）、接收的事件与处理器引用，以及降低后的上限。事件链回放由
  `simulateEventChain`（`src/events.ts`）提供：只用共享纯函数与内存状态表，显示链、命中、截断原因与
  每步作用域，不执行包内代码；非法声明与负载由共享校验器按 `E_EVENT_*` 拒绝，`workshop_schema`
  同时列出这些错误码。

## 测试用例语法（封闭语法 closed；方言由包声明）

`tests/cases.yaml` 是一个数组，每项：

```yaml
- id: 必填且唯一
  # 顶层运行时键：壳的前置 / 场景；声明了就让整条用例跳过
  settings: {modules: {memory.enabled: true}}
  grants: [memory_recall]
  restart: true
  uninstall: true
  input:
    # 静态：喂给共享 planTurn 的事实
    facts: [direct_request]        # 触发词数组（必须是词表成员）
    disabledModules: [memory]      # 被停用的模块 id
    unauthorizedModules: [memory]  # 未授权的模块 id
    # 运行时：壳才解释；声明了就让整条用例跳过
    text: '在吗'
    senderKey: private:u-a
    sender: {openid: u-a}
    sessionKey: sess-a
    tool: memory_recall
    args: {query: x}
  fixture:  # 运行时：需要壳的真实状态；工坊不执行，整条用例跳过
    preset: custom
    panel: {memory.enabled: true}
    # 还可写 effective、pendingTools、availableTools、undo、toolsCalled
  expect:   # 必须出现
    mounted: [memory]              # 静态：期望恰好这一组挂载
    skipped: [other]               # 静态：期望恰好这一组跳过
    channels: [turn_event]         # 静态：期望恰好这一组注入通道
    injected: [turn_event]         # 静态：实际注入的通道（家族包用这个写法）
    injectedText: ['记忆：']        # 静态：每一条都必须在注入正文里出现
    validationCodes: [E_...]       # 静态：每一个都必须是已知错误码且出现在校验错误里
    # 运行时：preset、effective、panel、preview、undo、receiptContains、
    # stateFiles、stateFilesRemain、afterRestartReceiptContains
  forbid:   # 禁止出现；键与 expect 相同（另有 availableTools、pendingTools、prefixContains）
    mounted: [ghost]
```

- 方言是包自身的属性：根清单的可选字段 `testsSyntax: closed | legacy`，缺省 `closed`。
  壳与工坊的所有入口（validate / test / pack / import / export / preview）都调同一个
  `validatePack`，没有调用点开关；同一份包在两边得到同一结果。
- `legacy` 只查 id 必填与唯一，留给旧包过渡；工坊测试运行器对 legacy 包整体标成跳过并说明原因。
- `closed` 下每个键都在共享词表里登记为静态或运行时：静态键由工坊复算，运行时键让整条
  用例跳过并逐条列名，不假装跑过。六个家族包现有的 `tests/cases.yaml` 全部落在词表内。
- 未知段、未知键、类型不对、值不在词表里（触发词、错误码、注入通道）都让校验失败。
- `expect` 的 `mounted` / `skipped` / `channels` / `injected` 按集合比较，
  `injectedText` / `validationCodes` 按包含；`forbid` 是排除。
- 包校验失败时，没有 `expect.validationCodes` 的用例不会被 `forbid` 抵消：包级问题始终报出。
- 只有 id、没有任何断言的用例不算跑过（报「0 条断言」）；空用例文件同样是包级问题。
- `workshop_test` 带 `counterexamples: true` 时另跑工坊自维护的坏包反例集；它是独立阶段，
  作者用例缺失、坏 YAML 或语法错都照常跑，任何一条不符预期都报「运行器 bug」。

## 打包与导出的分工

两者共用同一条管线（`bundle-pipeline.ts`：校验、署名、重校验、清单摘要、目标守卫与原子写），
区别只在落点与回执：

- `workshop_export`：`out` 是**文件路径**，可以是任意名字与位置（相对路径按导出目录）。
  带 `verbatim: true` 时走只读备份出口：只有共享校验器的全部 issue 都是 `E_VERSION_SCHEMA`
  （第 1 版已退役或版本高于当前支持）才允许，跳过署名与重校验、不写签名，按输入原文字节打 bundle；
  当前第 2 版合法包或还有其它问题的包都会被拒绝。
- `workshop_pack`：`out` 是**目录**（相对路径按导出目录解析，子目录会被建出来），文件固定叫
  `<id>-<version>.humanlike.json`；回执额外列出未绑定能力（实现不在共享预审表、附注提供者被
  当工具绑、面板键没有读取方）。壳自己直接读取的面板键（preset、rpBoost、customPrompt、
  migrateLegacyData、compactTools、costPreview）算有读取方。未绑定能力只是分发提示，
  不改变「包是否合法」的判定。两者对含 code / scripts / ui 文件的草稿都拒绝无签名导出，
  并指向开发者模式的「签名并打包」；`workshop_export` 的 `verbatim: true` 只读备份不受此限。

## 把多份草稿混成一个包

打开工坊装订台的「内容」抽屉，在「改草稿」里选好**要保留的目标草稿**。先保存表单或节点改动，再点「混搭」。目标应是通过校验的普通单包，可以含代码、脚本或界面文件。派生稿可以先展开另存。

1. 把来源分别导入为其他草稿。「添加整包」会勾选该来源的所有模块，可以逐项取消。「选择模块」从空选择开始。每次最多 32 份来源，来源文件正文合计不超过单个分发文件的读取上限。
2. 分开看模块依赖（必需）与弱关联（可选）。缺少必需模块会阻止合并。缺席的弱关联会在预览中列出并移除。只带入选中模块的提示词、用到的面板声明（不因凭据绑定而带入凭据字段）及其依赖。来源的全局提示、基础语感、定时任务、凭据绑定、使用者设置和授权不会跟过来；模块声明的凭据绑定会在预览里列出并移除，日后有代码模块要读取时再在目标包里声明。模块声明的代码、界面脚本和界面文件（`code` / `uiScript` / `ui`）随模块一起带入：文件原文不改，按角色改名为 `modules/<目标编号>/code.*` / `ui-script.*` / `ui.*` 并追加进根清单；联网与模型声明原样保留，到运行壳仍须授权。代码入口以静态字面量说明符引用包内其它文件的多文件模块会被拦下（只带入模块声明的文件，引用在产物里解析不到），引用裸包名或网址协议的代码同样拦下。扫描与运行壳同一口径，只认静态字面量：模板字面量动态导入、拼接路径、`new URL(…, import.meta.url)`、`import.meta.resolve` 这类写法不在闸内，与壳一样要到运行时才暴露（已知边界）。来源根清单里未挂模块的 code / ui 与脚本不会带入。
3. 目标编号、冲突组和面板键都可在来源下修改。「预览混搭」会列出改名影响、写入和主动联系风险。模块或面板键重名时改名或去掉一份。工具名冲突要先改来源或只留一份。可能重复主动联系时，选择保留一份，或把同轮工具放入同一冲突组并核对优先级。时间规则独立调度，冲突组不能代替取舍。功能对照只列静态证据，不调用模型。
4. 自动改写只碰声明与模板里的结构化引用。如果改名使工具获得对本地动作的新权限，请换一个目标编号。提示词正文、源码的字面命中（含带入的代码文件，仍按来源路径列出）及预审实现可能固定读取的面板键列在人工清单，仍需自己核对；字面嵌旧模块名的权限（如 `credential.read.<旧 id>`）不改写，也会列出。「已核对人工清单」只确认这些原文。遇到同一冲突组内的主动联系工具，还须在「主动联系取舍」中单独勾选要保留的互斥模块，也可取消预览、返回选源只留一份。取消预览不会写文件。点「确认合并」才会保存。预览后改过来源或目标，需重新选取或刷新再预览。
5. 「导出当前纯数据包」按目标包编号与版本生成无签名的 `<id>-<version>.humanlike.json`。只含纯数据的目标照旧可导出；目标含代码、脚本或界面文件时会被拒绝，并指向开发者模式的「签名并打包」——这样的草稿只能经签名出口分发。文件同名时请先移走旧分发文件或更新版本。移走来源后成品仍可独立安装。运行壳需要重新确认的权限仍按原规则申请。

来源编号、版本、内容摘要、模块映射和撤销快照只保存在 `<dataDir>/humanlike-workshop/mix-history`，不写进运行包。重开工坊仍可「撤销整次混搭」，一次只恢复最近合并前的整份草稿。另行编辑后旧撤销失效，避免覆盖后续工作。包编号、模块清单和提示词都未改变的模块仍保留来源映射。每个目标只保留最近一次成功合并的记录。保存时，工坊先把新记录写入同目录的 `.pending` 文件，草稿换入后再提交记录。如果这两步之间进程退出，重开后会按当前草稿的内容摘要选择对应记录。

混搭记录损坏、与草稿不匹配或超出大小上限时，先检查是否有完好的记录可还原。也可点击「备份损坏记录」，核对说明后选择「确认备份并重新记录」。工坊会在同一目录把坏记录原样另存为 `.bak` 文件，保留当前草稿和已选来源。损坏文件里的映射和撤销记录不再使用，其他完好文件不受影响。取消备份不会移动文件。遇到文件链接或读取权限问题，请先检查工作区设置。

当前可按整包或模块选择内容，带代码 / 界面的模块也可以选入；含这些文件的产物须经开发者模式的审核与签名入口（「签名并打包」）分发，无签名出口（混搭导出、`workshop_pack`、`workshop_export`）一律拒绝。按流程选源要等清单支持流程声明。边界：装配根清单那一批改动（新模块、面板键与带入文件）合计不超过 100 条，每个模块清单自己的改动各自另算；撤销快照不超过单个分发文件的大小上限。

## 草稿目录与导出目录

- 草稿根缺省：`<dataDir>/humanlike-workshop/drafts`。
- 导出目录：`<dataDir>/humanlike-workshop/exports`；`workshop_export` 的 `out` 与
  `workshop_import` 的 `bundle` 给相对路径时按它解析。
- 配置项 `worlds.humanlike-workshop.draftsRoot`：留空用缺省；相对路径按数据目录解析，且解析后必须仍在数据目录内；
  绝对路径视为用户明确给定的目录，原样使用。
- 配置项 `worlds.humanlike-workshop.author`：制作者身份（GitHub / FFA handle），写进导出包的 `author`。
  手填值优先；留空时先用本次运行里登录成功的账户名（见下节），再只从本机已有的配置推导：
  gh 已登录账号（只读 `~/.config/gh/hosts.yml` 或 Windows 的
  `%APPDATA%\GitHub CLI\hosts.yml`）→ git `user.name` → `user.email` 的本地部分 →
  FFA 本地凭据文件。本机推导全程不联网、不启动进程；仍然为空时导出会以 `E_BUNDLE_AUTHOR` 明确提示填写，
  不编造一个名字。登出只清登录状态，手填值原样保留。
- 只有工坊启用（`worlds.humanlike-workshop.enabled=true`）时才读草稿目录、才写工坊数据目录；
  未启用时 `workshop_validate` 与 `workshop_preview` 仍可处理直接传入的 `files`，
  `workshop_export` 仍可写用户明确给定的绝对路径，但不碰数据目录。
- 绝对路径是用户明确给定的位置：导出以其父目录为边界，导入 bundle 以父目录为边界；
  目标经符号链接跑到边界之外一律拒绝。UNC 与设备路径在解析前拒绝。

## 账户登录（#30，默认全关）

工坊的「账户」面板可以用 GitHub 或 FFA Hub 账户登录，登录名只作 `author` 的**可改默认值**：
不覆盖手填配置，登出也不清手填值。token 只在 World 进程内存里用一次，用后即弃；
不写文件、不写日志、不进导出、不进浏览器。

配置项（全部在 `worlds.humanlike-workshop.login.*` 下，默认关闭）：

| 键 | 含义 |
|---|---|
| `enabled` | 总开关，默认 `false`。关闭时面板显示「未支持」，不发任何请求。 |
| `provider` | `none` / `github` / `ffa`，默认 `none`。 |
| `githubClientId` | GitHub OAuth App 的 client id；device flow 是公开客户端，不需要 secret。 |
| `clientId` | FFA OIDC client id（由 FFA Hub 维护者登记）。 |
| `redirectUri` | FFA 登记的精确回调地址。 |

FFA 另外需要 `FFA_CLIENT_SECRET`：只经 `WorldContext.secret()` 读取（进程环境或部署 `.env`），
工坊不会把它写回任何地方。缺 client id、secret 或 redirect URI 时面板显示「未支持」并给出原因，
不假装登录。

流程与边界：

- **GitHub device flow**：`POST https://github.com/login/device/code` 取一次性代码；
  按返回的 `interval` 轮询 `https://github.com/login/oauth/access_token`，`slow_down` 时加 5 秒，
  过期即停；成功后 `GET https://api.github.com/user` 取 `login`，token 随即丢弃。
  验证页只接受 `github.com` 的地址，否则显示固定常量。
- **FFA OIDC**：从 `https://ffahub.net/.well-known/openid-configuration` 发现端点。
  issuer 必须存在且严格等于 `https://ffahub.net`；授权、token、JWKS、userinfo 四个端点
  都过同一张允许清单。S256 PKCE、随机 state / nonce；授权链接由面板 RPC `ffaStart` 生成。
  回调地址只解析 `code` / `state`，**绝不请求它**；redirect URI 按登记值逐项比较
  （scheme / host / port / pathname 与登记 URI 的全部查询参数），不只比 origin + pathname。
  `/token` 的客户端认证方式读 discovery 的 `token_endpoint_auth_methods_supported`：
  `client_secret_basic`（OIDC 缺省）与 `client_secret_post` 都支持。
  ID token 用 JWKS 与 `node:crypto` 先验 RS256 签名，再验 `iss`（严格等于
  `https://ffahub.net`）、`aud`、`azp`、`nonce`、`exp`、`iat` / `nbf`（60 秒时钟容差）
  与最长寿命；最后带 access token 请求 userinfo，它的 `sub` 必须等于 ID token 的 `sub`，
  否则拒绝登录。只取显示名，不保存 token。
- **网络同意**：`create` / `start` / `webUi` / `state` 零请求；每次登录都要在面板里勾选同意，
  同意状态不落盘、不跨重启，失败 / 取消 / 登出后一律复位。
- **允许清单**：只有 `github.com`、`api.github.com`、`ffahub.net`（https、默认端口）。
  禁重定向；拒 IP 字面量、私网与回环地址；单请求 10 秒超时、响应 64 KiB 上限；
  失败（含 404）一律不重试。上游的 `error_description` 原文不回显，只给稳定错误码与工坊自己的说明。
- **取消与并发**：每次登录尝试带一个 generation 和 AbortController；取消、登出、停止或开始
  新流程都会中止在途请求并作废旧尝试，`await` 之后确认仍是当前尝试才提交账户名；
  完成时也只清自己那一份 pending。轮询每次调用都复查 `enabled` / `provider`。

## 错误码分工

调用方按码分支，不按原因文案分支：

- `E_DRAFT_*`：草稿目录读取（`workshop_validate` / `workshop_preview` 的 `draft` 输入）：
  `E_DRAFT_ROOT`、`E_DRAFT_PATH`、`E_DRAFT_NOT_FOUND`、`E_DRAFT_NOT_DIRECTORY`、
  `E_DRAFT_LIMIT`、`E_DRAFT_READ`、`E_DRAFT_CANCELLED`。
- `E_BUNDLE_*`：导出 / 导入（`workshop_export` / `workshop_import`）：
  `E_BUNDLE_JSON`、`E_BUNDLE_SHAPE`、`E_BUNDLE_FORMAT`、`E_BUNDLE_VERSION`、`E_BUNDLE_HASH`、
  `E_BUNDLE_PACK`（唯一带共享校验器逐条 `issues` 的码）、`E_BUNDLE_PATH`、`E_BUNDLE_NOT_FOUND`、
  `E_BUNDLE_LIMIT`、`E_BUNDLE_TARGET`、`E_BUNDLE_UNSUPPORTED`（网址导入尚未支持）、
  `E_BUNDLE_AUTHOR`（制作者身份为空，导出前必须填写）、`E_BUNDLE_WRITE`、`E_BUNDLE_CANCELLED`。
- 共享校验器的 `E_*`（`E_PATH_ESCAPE`、`E_FILE_TYPE`、`E_VERSION_SCHEMA`、`E_STARTUP_SHAPE`、`E_GROUP_CONFLICT` 等）只在
  `E_BUNDLE_PACK` 之后逐条列出（草稿保存失败也在 `issues` 里逐条给出 `code` / `file` / `field` / `message` / `remedy` / `relatedIds`），不另外包一层。
- `E_LOGIN_*`：账户登录（面板 RPC 与 `webUi` 状态）：
  `E_LOGIN_URL`（不在允许清单 / 非 https / IP 字面量等）、`E_LOGIN_NETWORK`、
  `E_LOGIN_HTTP`（含 404，不重试）、`E_LOGIN_TIMEOUT`、`E_LOGIN_LIMIT`（响应超上限）、
  `E_LOGIN_JSON`、`E_LOGIN_CANCELLED`、`E_LOGIN_DISABLED`、`E_LOGIN_CONSENT`、
  `E_LOGIN_CONFIG`（缺配置 / issuer 不符 / 认证方式不支持）、
  `E_LOGIN_STATE`（state 或回调地址不匹配）、`E_LOGIN_TOKEN`（ID token、兑换或在线核验失败）。

## 安全边界

- 草稿只当数据读：按共享分类表，data、code、script、ui 四类文件都读真实正文。
  二进制与未知扩展名的文件以空文本交给校验器报 `E_FILE_TYPE`。
- 绝不 `import` / `eval` / `vm` 包内文件。
- 相对草稿根的名字走两段路径守卫：先词法前缀（拒 `..`），再 realpath 前缀（拒符号链接越界）。
- 用户明确给定的绝对目录以自身为根，内部每个条目仍逐个走 realpath 前缀守卫；
  UNC 与设备路径（`\\server\share`、`\\?\`、`\\.\`）在解析前拒绝，避免触发网络访问。
- 路径守卫失败返回稳定错误码（`E_DRAFT_ROOT`、`E_DRAFT_PATH`、`E_DRAFT_NOT_FOUND`、
  `E_BUNDLE_PATH`、`E_BUNDLE_NOT_FOUND` 等）与原因。
- 导出 / 导入只收发数据文件：导出前重校验并算哈希，导入后重新校验落盘副本；
  不写设置、台账、待确认队列等运行时数据，也不写密钥。
- FFA 信封只当 JSON 数据解析：不联网、不碰凭据；网址导入不实现，连请求都不发。
- 账户登录默认关闭：只有用户在面板里勾选同意并开始登录后，才访问上面允许清单里的三个主机；
  请求只带 OAuth 参数，绝不发包内容、草稿或提示词。token / code / verifier / nonce
  只在内存里用一次，不落盘、不日志、不进快照与导出。
- 除账户登录外，本 World 不调模型、不出网；只在导出目标、bundle 与草稿目录读写数据文件。

## 署名与致谢

- 导出时把 `worlds.humanlike-workshop.author`（手填优先；否则登录账户名或本机推导出的身份）写进包根 `author`；
  `credits` 固定为去重后的 `[HorizonCloudy, ALonT1, …源包声明的 author 与 credits]`，
  前两项始终在前。源包的 `author` 与当前制作者相同时不重复追加（author 字段已写明）；
  源包 `credits` 里显式列出的名字一律保留，只去重、不删除，因此「导出 → 导入 → 再导出」保持稳定。
- 导入第三方包时，它自己的 `author` / `credits` / `license` / `homepage` 原样保留并在回执里显示，
  不改写、不据为己有；没有声明就不显示，不编造。每项最多 500 字符、`author` / `credits`
  最多 32 项，数组去重保序（先出现的写法胜出）。
- `workshop_template` 与导出用同一份身份推导：配置为空时先看登录账户名，再从本机 gh / git / FFA 配置取名字；
  都没有时留空键并注明导出前必须填写。骨架自带 `credits: [HorizonCloudy, ALonT1]`。
- 工坊自身：原「人味」项目 [alont123/cortico-world-humanlike-alont1](https://github.com/alont123/cortico-world-humanlike-alont1)
  的作者 ALonT1（MIT），重制与工坊由 HorizonCloudy 维护。MIT 全文与两行版权声明
  （`Copyright (c) 2026 alont1`、`Copyright (c) 2026 HorizonCloudy`）见 `LICENSE`，来源说明见 `NOTICE`。

## 开发

```bash
pnpm install
pnpm --filter cortico-world-humanlike-workshop typecheck
pnpm --filter cortico-world-humanlike-workshop test
```
