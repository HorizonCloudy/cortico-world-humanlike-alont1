# CHANGELOG

## Unreleased

- #126 混搭可以把带代码 / 界面的模块带进目标草稿：模块声明的 `code` / `uiScript` / `ui` 文件随模块带入（原文不改，按角色改名进 `modules/<目标编号>/` 并追加进根清单），`pack.run` 工具、联网与模型声明原样保留。代码以静态字面量说明符引用包内其它文件的多文件模块、引用裸包名或网址协议的代码会在预览里拦下（动态拼路径的写法与运行壳同口径，不在闸内）。目标草稿也可以含这些文件，撤销快照随之保留。
- #126 含代码、脚本或界面文件的草稿不再有无签名出口：混搭的「导出当前纯数据包」、`workshop_pack` 与 `workshop_export`（`verbatim` 只读备份除外）都拒绝并指向开发者模式的「签名并打包」。混搭全程不读取签名密钥；不自动签名，也不沿用来源的签名、公钥信任与授权。

- #125 人工清单与主动联系冲突分开确认。切到混搭后忽略迟到的表单预览。模块改名不能让工具的权限额外覆盖本地动作。
- #125 混搭记录损坏时可以备份原件并重新记录，保留当前草稿。保存中断后按草稿内容找回最近一次成功合并的撤销记录。
- #125 工坊「内容」抽屉新增手工混搭。可以从多份草稿选整包或单个模块，预览冲突、改名与人工检查清单，再保存为普通纯数据包。支持整次撤销和无签名导出。流程选源尚未开放。
- #125 混搭不再原样保留模块的凭据绑定。来源模块声明 `credentials` 时，预览的「未带入的内容」会列出并移除它，不因凭据绑定而带入凭据字段（面板字段的依赖声明仍按原规则带入），目标已有的凭据字段不会被绑定；选源页标注该模块的凭据绑定将跳过。（补 #153：其基线早于 #124 的凭据面板字段。）

- #115、#118 修复草稿面板把启停默认值冲突列为可删除字段的问题。冲突仍标出两处位置和修改建议，只有真正多余的键可以标记删除。

- #118 支持第 2 版 `startup` / `group` / `usesIfActive` 声明校验与表单字段；`defaultEnabled` 与面板 `default` 冲突、`group` 不一致、合并查环等在保存前报错（`E_STARTUP_SHAPE` / `E_GROUP_CONFLICT` / `E_REQUIRES_CYCLE` 等）并附 `relatedIds` 与修复建议。`workshop_validate` 与 `workshop_debug` 增加弱关联作者提示，调试新增启停意愿段；工具数量与十四项清单不变。

- 更正展开工具的说明。展开不使用开发者模式的签名密钥。手动「签名并打包」会保留原草稿上的派生记录。

- 工坊接受包自带工具实现：模块声明 `code` 后工具可以绑 `pack.run`，`unboundCapabilities` 不再把它报成「宿主无从绑定」。没有 `code` 仍列出来，并说清缺什么。
- 开发者模式的 SDK 文本补上工具调用上下文：`tool` 与 `args` 两个键、C 级授权口径、写状态交给声明式动作。启用时那一次运行的键不变，仍只有 `panel`。

## 0.2.1 (2026-12-23)

- 导出与签名的目标路径按原样拒 UNC 与设备路径：POSIX 上 `\\server\share\x.json` 不是绝对路径，此前会被当成带反斜杠的普通文件名收进导出目录。草稿路径同判据（PR #68）。
- 切页签与保存失败不再丢未保存的 YAML（PR #68）：读取用 `loadSequence` 认领，每条异步续路再核 `current !== draft`；读取与保存期间正文、视图条与操作区置 `inert`；校验有 problems 时不接受新节点树；单字段输入先进 `pendingNodeFields`，切视图也显示将要保存的值。
- 开发者模式的原文改动整次挂载保留（PR #68）：`rawEdits` 不再提前清空，`pendingRead` 与 `conflicts` 拦住用旧哈希写下一份。此前切页签或保存另一份文件会丢掉刚提交的文本。
- 结构化改动绑基线哈希（PR #68）：每份输入记 `baseHash`，原文变了就禁用应用并给一条「已核对结构化路径」确认；只有正常读回且其它原文完全未变时才沿用当前路径。
- `TEMPLATE_KINDS` 改为引用共享规范包的 `BUILTIN_TEMPLATE_KINDS`（PR #68）：内置模板名只有一处来源。
- `verify:install` 增核 `cortico.webUiStyle`，CI 对两个 World 各跑一次 `verify:install`（PR #68）。
- 两份 `desk.css` 去掉 5 处死样式，仍逐字节相同。行为不变。
- 版本号升到 0.2.1：产物地址带版本号，升一档让浏览器取新产物。两个 World 的包版本还必须完全相同才能同时启用，所以工坊与壳一起升。

## 0.2.0 (2026-12-22)

- 装订台与壳同一套原件：墨绿把手条、亮位一张纸卡、右栏两张解说卡、底栏两端对齐。原 4 个分区整块进抽屉，外面加一张纸卡（`.bd-panel-card`）。宿主只声明一个面板 `desk`，抽屉记在 `ctx.memo`。
- 台面钉一份宿主浅色方案，与壳共用同一份 `webui/desk.css`（逐字节相同，有测试钉住）。「无网址」闸放行 SVG 命名空间常量：它是 XML 标识符，不是可访问地址。
- 清单声明 `sensitive-data` 与 `injection-risk` 标签。
- 版本号升到 0.2.0：产物地址带版本号，升一档让浏览器取新产物。
- 继承与派生（#62）：新增 `workshop_derive` / `workshop_diff` / `workshop_update` / `workshop_expand`，工具面从 10 个变成 14 个（describe.json 已重跑）。派生草稿在包根清单写可选 `derived` 记录（父包 id、版本、清单摘要与 author / credits / license / homepage 快照），由共享 schema 显式声明并校验：不改 bundle 固定形状、不塞进 packMeta、不引旁车文件。`credits` 固定以 HorizonCloudy、ALonT1 开头，只追加去重；撞 500 字符 / 32 项上限时明确失败，不截断。父包只从显式来源查找（`allowedRoots`、数据目录默认包根 `humanlike-remake/packs`、`parentBundle`、`parentDraft`），同 id 多候选必须用 `parentVersion`（精确 semver）或 `parentPath` 显式选择，解析不到报「父包来源不可达」并给导入办法。`workshop_diff` 与父包逐文件对比并标出同文件冲突；`workshop_update` 三方合并，冲突显式报告，`apply=true` 也绝不覆盖；`workshop_expand` 删掉派生记录、确认独立包 id 后展开为不依赖父包的成品单文件包。工坊没有可用的签名密钥来源，因此只产出纯数据成品，含 code / scripts / ui 时明确拒绝；许可与 credits 只记录事实并警告，不代表已获授权。

- 行为调试器回放（#56）：新增只读工具 `workshop_debug`，与壳共用共享包同一份解释器与渲染（`explainPlan` / `explainWhen` / `explainScope` / `explainRules` / `explainTime`），时钟由 `at` 注入、时区由 `timezone` 注入。给包文件或草稿与一轮事实（triggers / disabled / unauthorized）、内存状态，逐项显示挂载/跳过原因、依赖缺失、冲突组、逐原子触发树；选定 `moduleId` 时再显示作用域判定的每一步、规则条件与计划动作、时间规则是否到期。只做内存回放，不执行包内代码、不读写运行时存档；同一输入同一输出，输出有上限并可截断。

- 组合校验（#61）：`workshop_validate` 新增可选参数 `composition`，与壳共用共享包的同一份组合校验器（`parseComposition` + `resolveComposition`）。只给文档时核对格式版本、包 id、同 id 双槽位、上限与覆盖指向；同时给包文件时再核对包 id 已在组合里声明、覆盖绑定的包版本是否陈旧，并用该包声明的事实跑一遍冲突裁决与逐条回执。工坊不执行包内代码，也不读写壳的运行时数据。

- 时间规则回放（#59）：`workshop_simulate` 的每轮可给 `at`（ISO 时刻），并用 `timezone`（缺省 UTC）注入时钟；与壳同一份共享解释器 `evaluateTimeRules` 在内存里回放，显示到期规则产生的意图、occurrence（去重键 / 起算 / 上次触发）与被硬限制挡住的原因；after-state 按模拟状态值起算与解除。不执行包内代码、不读写存档。

- 数据集合预览（#60）：模块 `collections` 声明进入 `previewPack` 与模块目录：集合名、label/description、字段（类型、必填、min/max、maxLength、enum values）、允许的操作、面板可见性、保留期与有效上限（硬上限与声明逐项取小，与壳同一个 `collectionLimitsOf`）。非法声明由共享校验器按 `E_COLLECTION_*` 拒绝，`workshop_schema` 同步列出这些错误码与集合入口说明；模拟器对集合动作如实标记「需要壳的集合存储，工坊不执行」，不谎报成功。

- 模块事件预览与回放（#57）：模块 `events.emit` / `events.on` 与 `eventLimits` 进入 `previewPack` 与排版输出（事件字段的类型/范围/必填、处理器引用的规则或内联动作数、降低后的上限）。新增 `src/events.ts` 的 `simulateEventChain` / `renderEventChainSimulation`：复用共享包的链解释器（信封盖章、作用域再判定、循环与上限截断、来源范围检查）与内存状态表回放处理器动作，显示链、命中、截断原因与每步作用域；不执行包内代码、不读写存档、不碰授权。`workshop_schema` 同步列出 `E_EVENT_*` 错误码。
- 声明式界面预览（#55）：模块 `uiView` 进入预览结果（`ui`）与模块目录：与壳共用同一个 `buildUiRenderModel`，输入同类值（面板默认值 + 模拟状态值），因此同一份包在工坊与壳得到同一个渲染模型；排版输出组件树（类型、标题、绑定值、行数、分页、动作、目标、选项、字段）。非法组件/属性/绑定由共享校验器按 `E_UI_*` 拒绝，`workshop_schema` 同步列出这些错误码。
- 声明式工具预览（#54）：模块 `tools` 里的声明式条目进入预览结果与模块目录：id、说明、权限、参数字段、动作与所需权限、结果模板引用；只读声明，不执行动作。`workshop_schema` 同步列出 `E_TOOL_*` 错误码。
- 规则模拟（#53）：新增只读工具 `workshop_simulate`。在一段模拟对话上调用共享解释器（`evaluateRules` / `applyRuleAction`）与内存状态回放：逐轮显示挂载模块、命中规则、执行/跳过（未授权、包级、类型不合法）/表达/上限与终态；不执行包内代码、不读写运行时存档。`workshop_schema` 同步列出新增的 `E_RULE_*` 错误码。
- 声明式状态预览（#52）：模块清单的 `state` 声明进入预览结果与模块目录：每条给出类型、默认值、范围/枚举、作用域、是否面板可见、保留期与一个模拟值（只演示类型与范围，动作在 #53 接入）。非法声明由共享校验器按 `E_STATE_*` 拒绝，`workshop_schema` 也列出这些错误码。
- 独立安装与分发（#40）：入口改为预构建产物 `dist/index.js`（`main` 指它，`files` 带 `dist`，`prepack` 先构建）。共享 `humanlike-playbook-schema` 与 `yaml` 由 esbuild 内联进产物，出包不再带 `workspace:` 依赖，装包时不需要本仓的其它包。新增 `verify:install`：打包 → 解包到空临时目录 → 只靠 tarball import → 用宿主的 `dryMountWorld` 干装载。新增同进程版本登记：另一个 World 的包版本或共享 schema 版本不一致时，`preflight` 拒绝，并写清两个包版本、schema 版本与升级到同一版本的下一步。
- 模块扩展（#36）：预览的模块目录显示 `when` 的结构（`{all, any, none}` 布尔树不再压平成 `a+b`）、`reads` 与 `requires`，并对 `requires_unmet` 的模块给出与壳同一句「暂时无法加载 + 解决办法」；`workshop_schema` 说明复合条件、`reads` / `requires` 与新增错误码；家族模板注明推荐平铺或一层嵌套；浏览器端 bundle 提供 UI 沙箱 `createFrame`（真 iframe：`sandbox="allow-scripts"`、`srcdoc`、CSP、postMessage 按 `event.source` 与 schema 校验，不看 origin），与共享 `sandbox.ts` 由测试逐项对照。

- 制作者账户登录（#30）：GitHub device flow 与 FFA OIDC，默认全关。登录名只作 `author` 的
  可改默认值（不覆盖手填配置，登出只清登录状态、不消手填值），token 只在内存里用一次、即用即弃。
  - 新增 `worlds.humanlike-workshop.login.{enabled, provider, clientId, redirectUri, githubClientId}`
    配置组；登录段在构造时安全归一化，部分 / 脏配置不抛 TypeError。FFA 缺 client id / secret
    （`FFA_CLIENT_SECRET`，经 `ctx.secret()`）/ redirect URI 时面板显示「未支持」并给原因。
  - GitHub：`device/code` → 按 `interval` 轮询 token（`slow_down` 加 5 秒，过期停止）→ `/user`
    取 login，token 即弃；验证页只接受 github.com 地址。
  - FFA：discovery 的 issuer 必须存在且严格等于 `https://ffahub.net`，授权 / token / JWKS /
    userinfo 四个端点都过允许清单；S256 PKCE + 随机 state / nonce；回调只解析 code / state、
    绝不请求，redirect URI 按完整 URI 比较；`/token` 的客户端认证方式读 discovery
    （`client_secret_basic` 缺省，支持 `client_secret_post`）；ID token 先验 RS256 签名再验
    iss / aud / azp / nonce / exp / iat / nbf / 最长寿命；最后请求 userinfo 在线核验，sub 必须
    等于 ID token 的 sub。上游 `error_description` 原文不回显。
  - 取消 / 登出 / 停止 / 开始新流程用 generation + AbortController 中止在途请求：`await` 之后
    确认仍是当前尝试才提交账户名，完成时只清自己那一份 pending；轮询每次复查 `enabled` /
    `provider`，浏览器端轮询有 in-flight 守卫，同意勾选在每次尝试结束时复位。
  - 面板 RPC 统一为 `ffaStart` / `ffaComplete` / `githubStart` / `githubPoll`，成功回执摊平成
    `{ok:true, ...}`（与其它工具一致）；登录方式的显示名由 state 下发，浏览器不另维护表。
  - 711 行的 `login.ts` 按职责拆成 `login/{ffa,github,id-token,manager}.ts`；FFA 内容包信封
    改名 `ffa-envelope.ts`，本机凭据推导改名 `ffaLocalAccount`，三个 FFA 概念不再撞名。
  - 新增 `webui/client.js`（手写预构建浏览器 bundle，零第三方请求、不碰 token 与本地存储）
    与 `cortico.webUiClient`；`webUi` 新增「账户」面板与账户状态灯。挂载测试真的点一次开始，
    断言 FFA 授权链接与 GitHub 设备码 / 验证页显示。
  - 扩充假 fetch 测试：零请求、全局 fetch 兜底、清单外拒绝、重定向、404 不重试、超时、字节
    上限、设备码轮询与 slow_down、取消在途轮询、轮询中途关配置、FFA 的 issuer / basic / post /
    userinfo / error_description / ID token 各类 claims 与签名、state 与完整 redirect URI、
    token 不进快照与导出，以及 World 级登出后 author 回落。

- 单文件 bundle 的 `build` / `parse` / `verify`（含 `packMeta`、`formatVersion`、清单哈希与固定形状序列化）移到共享包 `humanlike-playbook-schema`，本包 `src/bundle.ts` 改为转出；壳导入与工坊导出不再各有一份实现。摘要用共享的纯 TS sha256，不依赖 `node:crypto`。
- 包根元信息字段表、长度上限与去重规则与共享校验器同源：`author` / `credits` 每项 ≤500 字符、最多 32 项，数组去重保序；空值与空数组当作未声明（模板的空键占位不再算错误）。

- 用例方言改成包自身的属性：根清单可选字段 `testsSyntax: closed | legacy`（缺省 `closed`，
  取值不在枚举里报 `E_ROOT_FIELD`）。删除 `ValidateOptions.testCaseSyntax` 调用点开关；
  壳与工坊所有入口（validate / test / pack / import / export / preview）都无覆盖地调用
  同一个 `validatePack`。`legacy` 只查 id 必填与唯一，留给旧包过渡。
- 封闭词表补齐六个家族包实际使用的键，并把每个键分成静态（工坊可跑）或运行时（整条用例
  跳过并逐条列名）：顶层 `settings` / `grants` / `restart` / `uninstall`，`input.text` /
  `senderKey` / `sender` / `sessionKey` / `tool` / `args`，`expect` / `forbid` 的
  `injected`、`receiptContains`、`stateFiles`、`stateFilesRemain`、`afterRestartReceiptContains`、
  `preset`、`effective`、`panel`、`preview`、`undo`、`availableTools`、`pendingTools`、
  `prefixContains`。值层面也封闭：触发词、错误码、注入通道必须是词表成员。
- `workshop_test`：反例集是独立阶段，作者用例缺失 / 坏 YAML / 语法错时照常跑；
  包校验失败不再被 `forbid.validationCodes` 掩盖；只有 id 的用例判「0 条断言」，
  空用例文件是包级问题；`mounted` / `skipped` 引用的模块必须在包里；失败回执带包 id 与版本；
  legacy 包整体跳过并说明原因。用例结果改用词表里带类型的用例，运行器不再重复防御形状。
- `workshop_pack`：相对 `out` 真正生效（`resolve(导出根, out)`，子目录会被建出来，不再是
  「实测 out: 'sub' 仍写到导出根」）。目标解析与导出共用一份（`bundle-pipeline.ts`），
  修掉两份拷贝在相对 out、空 out、错误措辞与 out 含义上的分叉。
- 未绑定能力：面板读取方补上壳自己直接读取的键（preset、rpBoost、customPrompt、
  migrateLegacyData、compactTools、costPreview），不再误报；`UnboundCapability` 改成判别联合，
  工具用 module/tool 两段、面板键用 key，不再一个字符串承载两类。经工具回执只能看到
  `panel_key`（校验器已拒绝其它两类），另两类由单元测试直接覆盖。
- 打包回执去掉与 `meta.author` 重复的 `author`；`PackOptions.out` 改名 `outDir`，
  `PackSuccess.out` 改名 `file`；排序改用 `compareCodePoints`。
- `prepareBundle` 抽出导出 / 打包共用的校验、署名、重校验与组 bundle；成功回执统一为
  「格式版本；清单 sha256；字节数」。
- 错误文案变化：目标已存在统一为「<导出文件|分发文件>已存在：…；要覆盖请显式传
  overwrite: true」；打包 / 导出失败沿用共享管线，不再各写一份。
- `workshop_test`（#25）：解释 `tests/cases.yaml` 的共享封闭语法，只跑纯静态子集
  （`validatePack` 错误码、`planTurn` 的挂载/跳过/冲突、注入正文与通道、成本），
  每条用例输出通过/失败/跳过与原因，失败定位到 id 与字段。`fixture` 里的运行时键
  （preset、effective、panel、pendingTools、availableTools、undo、toolsCalled）逐条列为
  「需要壳运行时」跳过，不假装跑过。`counterexamples: true` 时同时跑工坊自维护的反例集
  （独立于包作者自测；不通过说明运行器自身有 bug）。
- 共享校验器新增封闭用例语法（`checkTestCases`）：`input` / `fixture` / `expect` / `forbid`
  只允许词表里的键，未知键、未知段、类型不对都报；`validatePack` 通过
  `testCaseSyntax: 'closed'` 启用。壳与尚未迁移的家族包仍用默认的 `legacy`（只查 id），
  现有包照常加载；工坊的 validate / test / pack 用 `closed`。
- `workshop_pack`（#25）：先校验再打成固定命名的分发文件
  `<id>-<version>.humanlike.json`（默认写导出目录），返回清单 sha256、字节数与未绑定能力清单
  （实现不在共享表、附注提供者被当工具、面板键没有读取方）。与 `workshop_export` 的分工：
  export 写调用方给的任意路径，pack 只写分发命名并给未绑定清单。
- `workshop_import`（#29）来源扩到四选一：本地文件 `bundle`、粘贴文本 `text`、FFA 内容包信封 `ffa`、
  网址 `url`。前三种走同一条管线（格式/版本/哈希 → `validatePack` → 身份 → 元信息 → 覆盖确认 →
  staging → 换入）；网址导入**尚未支持**，只返回 `E_BUNDLE_UNSUPPORTED` 与
  「尚未支持：等共享守卫落地」，不发请求、不另写弱守卫。
- FFA 信封解析只复制壳的最小口径（`parseFfaBundle` / `verifyFfaSha`，见
  `packages/cortico-world-humanlike-remake/src/implementations/corpus/ffa.ts`），
  不 import 壳；`origin` / `title` 按壳的上限截断，带 `sha256` 时按取出的文本核对，
  不符以 `E_BUNDLE_HASH` 拒绝。
- 包根元信息（`author` / `credits` / `license` / `homepage`）改用与共享校验器同一个 `yaml`
  解析器（不再维护手写子集）：嵌套映射等读不懂的写法当作未声明，`...` 之后的旧写法也能补读。
  单文件 bundle 升到 `formatVersion: 2`（`packMeta` 进摘要），仍读 v1 旧包且摘要不变。
- 写包根元信息逐字节保留原文件：混合换行不被统一、末尾无换行不被补，新字段插在 `...` 之前。
- 导出把制作者身份写进包根 `author`，`credits` 归一为去重的
  `[HorizonCloudy, ALonT1, …源包 author 与 credits]`；源包 `credits` 里显式列出的名字只去重、
  不删除。制作者身份由 `worlds.humanlike-workshop.author` 配置，留空时只从本机 gh / git / FFA
  本地凭据推导（不联网），仍为空则以 `E_BUNDLE_AUTHOR` 明确提示填写。
- `workshop_template` 与导出共用同一份身份推导（配置为空时也用本机推导），骨架的 author /
  credits 由同一份 `renderMetaBlock` 生成。
- 新增 `LICENSE`（MIT 原文 + ALonT1 与 HorizonCloudy 两行版权）与 `NOTICE`（原项目、重制者、
  第三方包的处理方式），`package.json` 的 `files` 一并包含它们。
- 新增测试：本地 / 粘贴 / FFA 三种来源、网址明确拒绝、坏哈希 / 坏版本 / 坏 YAML / 坏 FFA 拒绝且不落盘、
  元信息解析与写入幂等、credits 合并与重复导入不重复、身份推导（git / gh / FFA / 手填覆盖）、
  导出 → 导入 → 再导出摘要不变。
- `workshop_preview`（#23）：`static_prefix` 按开包事实（`always` + `speaker_unknown` + 停用/未授权）
  单独规划，`turn_event` / `tool_receipt` 按本轮事实；只在当轮触发词下挂载的 `static_prefix`
  模块会显式警告「本轮不会进前缀，要等重新开包」。
- 成本按壳实际注入的文本估算：每段 `trim()`，`static_prefix` / `turn_event` 以 `\n\n` 连接；
  `tool_receipt` 只计提示词正文，工具返回正文未计入；每条成本都显示字节数，便于复算。
- 共享包成为单一来源：`SkipReason` 中文文案、`normalizePath`、`BYTES_PER_TOKEN` 与
  通道 → 投递方式映射都由 `humanlike-playbook-schema` 提供；工坊从共享包取，不再本地复制。
- 包级 `always` 用判别联合区分「模块」与「常驻导航」，不再用哨兵字符串。
- `workshop_validate` 与 `workshop_preview` 共用 `failureText` 与包输入读取；两个工具的 schema
  各自新建包输入形状，不共享嵌套对象。
- `workshop_export` / `workshop_import`（#24）：单文件 JSON bundle（`formatVersion` + 稳定 JSON 的
  清单 sha256），导入先核格式版本与哈希、再跑共享校验器，写入草稿目录而不是壳的 `packs/`；
  同 id 覆盖必须显式确认，包外路径与符号链接越界一律拒绝。
- 跨包往返测试在工坊包内真实调用壳的 `PackManager.plan/apply`：壳作为 devDependency
  （`workspace:*`）仅测试用，不是运行时依赖，`pnpm-lock.yaml` 随之更新。
- 导出只写目标文件，导入只写草稿目录：不写设置、台账、待确认队列等运行时数据，也不写密钥。
- 导出改为同目录临时文件 + rename，覆盖检查与提交之间再复核；目标已存在且未确认时不会半途覆盖。
- 清单摘要改为对固定形状（`format` / `formatVersion` / `pack` / `files`）序列化：
  `createdWith` 只作元信息不进摘要；键序重排不影响摘要；不再向外暴露通用的 `canonicalJson`。
- `files` 必须按路径码点严格排序且不得重复；`pack` 头的 `schemaVersion` / `hostApi` 与包根清单逐项核对。
- `BundleFailure` 改为判别联合：只有 `E_BUNDLE_PACK` 带 `issues`；路径归一化失败报 `E_BUNDLE_PATH`。
- 未被清单引用的文件（运行时数据、杂项）在导出与导入时拒绝，不再默默打进包。
- `MAX_BUNDLE_BYTES` 从 64 MiB 上调到 256 MiB，覆盖共享校验器允许的 128 MiB 正文与 JSON 转义余量；
  README 写明剩余边界与 `E_BUNDLE_LIMIT`。
- 导出 / 导入目标与 staging 的边界守卫统一为「先守卫、再建目录、建后复核」；
  realpath 之后的 stat / lstat 失败折成 `E_BUNDLE_*`，不再让 ENOENT 逃出 handler。
- 导入拆出 staging、复核与 `commitDraft`（备份 / 回滚），成功结果回报旧草稿备份是否已清理。
- 取消统一为带码：草稿读取 `E_DRAFT_CANCELLED`，导出 / 导入 `E_BUNDLE_CANCELLED`。

## 0.1.0

- 初始版本（#22）：`workshop_schema`、`workshop_template`、`workshop_validate` 三个只读工具。
- 与壳共用 `humanlike-playbook-schema` 的常量、实现表与 `validatePack` 入口；草稿目录带词法 + realpath 前缀守卫，
  守卫失败返回稳定错误码（`E_DRAFT_ROOT` / `E_DRAFT_PATH` / `E_DRAFT_NOT_FOUND` 等），只读数据文件，不执行包内代码。
- 未包含：预览（#23）、导出/导入（#24）。
