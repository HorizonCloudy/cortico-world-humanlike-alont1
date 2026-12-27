# humanlike-unified —— 目标形态草稿包

> **状态：草稿，今天不能加载。** 共享校验器只认清单格式第 1 版；本目录按 8 份规划稿的目标结构写成
> （清单格式第 2 版、单包、实例、callers、流程字段），今天对它跑校验会报错。实测结果见
> [「今天校验器的实测结果」](#今天校验器的实测结果)。等第 69 号图里的票定完、代码把第 2 版做出来之后，
> 再按那份规范改到能过校验并启用。

本目录把原 `variants/` 目录（已从 main 移除，内容见 git 历史或远端 `variant/` 开头的分支）里的 11 个历史包
（五个家族各一个基础版与一个含情景面板版，再加一个经验书库包）合成**一个**目标形态的 Playbook 包。
它与现有五个家族包（`humanlike-memory`、`humanlike-social`、
`humanlike-emotion`、`humanlike-corpus`、`humanlike-humanizer`）并存，不替代它们。

## 依据

- 目标形态：8 份规划稿。
  - v4 规划稿：三端分工（人味＝使用端、人味工坊＝制作端、Playbook＝共用协议）；运行时只激活一份 Playbook。
  - RFC 0.1：包的目录与字段（Manifest、Instance、ModuleDef、Tool、PromptMount、Fields、Flow）。
    文内自述「候选协议，未核对运行时，不是已发布标准」。
  - v6 规划稿：作者 SDK 的能力边界。
  - 三份「制作核验交付」提示词：给实施用的验收表（T/W/H 各十条），本稿不复制它们。
  - 两份调研：把上面几份与当时的代码逐条对照，列出缺口。
- 已定决策（第 69 号决策图与 `docs/adr/`）：
  - 第 70 号：运行时改单包（拆掉 composition）；清单格式升到 2、长期仍收 1，新包写 2；
    五个家族包以后并入默认包、删目录，旧状态键读旧兜底、迁移一次、保留不删。
  - 第 73 号：flows 是第四套，只在第 2 版存在；v1 显式拒 `flows` 键。
  - 第 74 号：工具按调用方分层，新增 `callers`，缺省 `model`；v1 显式拒该键。
  - ADR 0008（callers）、0009（流程里跑包代码要事前明示）、0010（隔离默认阻断）、0011（作者 SDK 状态，原提案，能力范围见 [#75](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634)）。
  - 第 69 号已定前提：作用域五词保留代码里的 `pack / group / private / session / person`，不改名。
- 术语：`GLOSSARY.md`。现行第 1 版的字段与校验：`packages/humanlike-playbook-schema/src/`。
- 内容底本：现行五个家族包（它们是原变体的逻辑移植）与 `docs/variants-report.md`（原变体的差异报告，
  第 9 节是经验书库）。状态与边界照 `packages/cortico-world-humanlike-remake/README.md`。

## 目录结构

```text
humanlike-unified/
  README.md                  本文件：来源、对照表、待定票、校验实测
  playbook.yaml              Manifest：schemaVersion 2、单包、六个实例、提示挂载、空 flows
  modules/
    memory/    module.yaml  settings.yaml
    social/    module.yaml  settings.yaml
    emotion/   module.yaml  settings.yaml
    corpus/    module.yaml  settings.yaml
    humanizer/ module.yaml  settings.yaml
    books/     module.yaml  settings.yaml
  prompts/
    memory.md  social.md  emotion.md  corpus.md  humanizer.md  books.md
```

- 包内没有代码（没有 `entry`、`runtime`、`code`）：全部工具绑定宿主预审实现（`builtin.*`）。
- 没有 `panel` 根字段：设置字段放在各模块的 `settings.yaml`（RFC 0.1 §3 的 `modules/<目录>/… → settings.yaml`）。
- 没有 `tests`：测试用例的语法与写法（#72 已定不换 cases.yaml）不在 8 份规划稿的目标结构里，
  本稿不重写；行为依据仍是五个家族包各自的 `tests/cases.yaml` 与壳里的测试。

## 六个模块一览

| 实例 id | 名字 | 默认开 | 工具 | 场景预设 | 设置字段（`settings.yaml` 的 key） | 提示 |
|---|---|---|---|---|---|---|
| `memory` | 记忆与向量 | 是 | 5 | 无 | `enabled` | `prompts/memory.md` |
| `social` | 社交画像 | 是 | 9 | 有 | `enabled` `scene` `optOut` `retentionDays` `promptBudget` | `prompts/social.md` |
| `emotion` | 情绪深化 | 是 | 4 | 有 | `enabled` `scene` `retentionDays` `promptBudget` | `prompts/emotion.md` |
| `corpus` | 语料与提示词 | 否 | 9 | 有 | `enabled` `scene` `retentionDays` `promptBudget` `shared` | `prompts/corpus.md` |
| `humanizer` | 口风校准 | 否 | 0 | 有 | `enabled` `scene` `retentionDays` `minSamples` `maxTells` `promptBudget` | `prompts/humanizer.md` |
| `books` | 经验书库（FFA） | 否 | 6 | 无 | `enabled` | `prompts/books.md` |

- 默认开的值与现行五个家族包一致；`corpus.enabled`、`humanizer.enabled` 与 `books.enabled`
  （对齐原变体的 `worlds.humanlike.books.enabled: false`）默认关闭。
- 六个实例之间没有强依赖或弱关联（`requires: []`、`usesIfActive: []`）。
- 所有工具的 `callers` 都是 `[model]`：没有「仅流程工具」。

## 对照表：原变体 → 本包

原变体已从 main 移除：内容见 git 历史或远端 `variant/` 开头的分支，差异见 `docs/variants-report.md`。
现行五个家族包把原变体「按原逻辑移植」，本包沿用那份移植的口径（工具怎么拆、哪些不移植），
只是把它们按目标形态合进一个包。

### 记忆与向量（`alont1-memory` 0.10.0-memory.1、`alont1-memory-scene` 0.10.1-memory-scene.1）→ 实例 `memory`

| 原变体（工具 `humanlike_memory` 的动作） | 本包 |
|---|---|
| `remember` | `memory.memory_remember`（文本；图片只存内容哈希与上下文标签） |
| `recall` | `memory.memory_recall` |
| `inspect` | `memory.memory_inspect`（含按人导出 `export`） |
| `stats` | `memory.memory_stats` |
| `forget` | `memory.memory_forget`（C 级） |
| `pin` | 不单独成工具：在「记忆维护」面板里固定或取消固定（现行家族包的做法） |
| `link`、`rebuild` | 未移植：现行 `humanlike-memory` 包没有对应工具（关系派生在实现内部维护） |

- 内部逻辑（hash 嵌入、混合召回、关系向量、脱敏）不进 playbook 声明：由 `builtin.memory_*` 的实现做。
- 设置：原变体的配置键（`embedding.backend`、`retrieval.topK`、`retentionDays` 等）在现行家族包里是
  实现的固定默认值，本包只留 `enabled` 一个开关，不写「改了也不生效」的假开关。
- 情景面板（`-scene`）：现行家族包没有给 memory 加场景预设（只给 social / emotion / corpus / humanizer 加了
  四档 `scene`）；memory 的私人内容由工作场景规则裁剪。本包沿用。

### 社交画像（`alont1-social` 0.11.0-social.1、`alont1-social-scene` 0.11.1-social-scene.1）→ 实例 `social`

| 原变体（工具 `humanlike_social` 的动作） | 本包 |
|---|---|
| `profile`、`people` | `social.social_profile`（画像里带关系标量与置信度） |
| `slang`、`review`、`approve`、`reject`（梗与黑话、审核） | `social.social_review` / `social.social_approve` / `social.social_reject` |
| `stats` | `social.social_stats` |
| `export` | `social.social_export` |
| `relate`、`sticker`、`topic`、`style` | 不单独成工具：关系标量随画像返回；话题、常用词、表情包统计由 `social_observe` 累加 |
| （新增） | `social.social_observe`（观察统计入口）、`social.social_recall`（按问题检索已批准印象）、`social.social_forget`（C 级） |

- 设置：`enabled`、`scene`（四档场景预设，原 `-scene` 版并进这里）、`optOut`、`retentionDays`、`promptBudget`。
- 原变体里没被读取的配置键（`windowDays`、`burstWindowDays`、`decayDays`、`windowSize`）不写进设置。

### 情绪深化（`alont1-emotion` 0.12.0-emotion.1、`alont1-emotion-scene` 0.12.1-emotion-scene.1）→ 实例 `emotion`

- 原变体在旧 feeling 模块上深化（appraisal 归因、Gross 调节、按人分账、情绪记忆），**没有新工具**。
- 本包：实例 `emotion`，工具 4 个 `emotion_now` / `emotion_feel` / `emotion_recall` / `emotion_forget`；
  提示 `prompts/emotion.md` 含调节、按人感受与情绪记忆的说明。
- 设置：`enabled`、`scene`、`retentionDays`、`promptBudget`。
- 与默认包的 `affinity` 是两份档案，互不写入（与原变体一致）。

### 语料与提示词（`alont1-corpus` 0.13.0-corpus.1、`alont1-corpus-scene` 0.13.1-corpus-scene.1）→ 实例 `corpus`

| 原变体（工具 `humanlike_corpus` 的动作） | 本包 |
|---|---|
| `import_text` | `corpus.corpus_import_paste`（粘贴）、`corpus.corpus_import_local`（本地文件，C 级） |
| `import_url` | `corpus.corpus_import_url`（联网，单独授权） |
| `ffa_import` | `corpus.corpus_import_ffa`（内容包 JSON 或自己的内容服务路径） |
| `ffa_list` 与 FFA 票据流程 | 未移植：现行家族包有意缩减（不把凭据放进包里）；安装配对在壳里（#33） |
| `list`、`search` | `corpus.corpus_recall`、`corpus.corpus_stats` |
| `mine` | `corpus.corpus_terms`（梗词候选） |
| `status` | `corpus.corpus_stats` |
| `forget` | `corpus.corpus_forget`（C 级） |
| （新增） | `corpus.corpus_export` |

- 设置：`enabled`（默认关）、`scene`、`retentionDays`、`promptBudget`、`shared`（同包共享，默认关）。
- 原变体里没有被运行时消费的 `optOutPeople` 不写进设置。

### 按模型自动优化（`alont1-humanizer` 0.14.0-humanizer.1、`alont1-humanizer-scene` 0.14.1-humanizer-scene.1）→ 实例 `humanizer`

- 原变体工具 `humanlike_humanizer` 的动作：`status | check | models | hint | reset`。
- 本包：实例 `humanizer`，**零工具**（`tools: []`），只走当轮附注；动态的一行校准由壳的附注提供者
  `builtin.humanizer_calibrate` 给（不是工具，不能绑定进 `tools`）。
- 设置：`enabled`（默认关）、`scene`、`retentionDays`、`minSamples`、`maxTells`、`promptBudget`。

### 经验书库（`alont1-ffahub-0.7.7`，另一条线）→ 实例 `books`

| 原变体（工具 `humanlike_books` 的动作） | 本包 |
|---|---|
| `status` | `books.books_status` |
| `switch` | `books.books_switch`（`enabled` 使用、`contributing` 投稿） |
| `search` | `books.books_search`（`q`、`cursor`、`mine`） |
| `read` | `books.books_read`（`id`） |
| `publish` | `books.books_publish`（`cover`、`body`、`parent`） |
| `hide` | `books.books_hide`（`id`） |

- 原变体是一个工具带六个 action；本包按五个家族包的做法拆成六个工具，权限 `callers` 都是 `[model]`。
- 设置：`enabled`（默认关，对齐原变体 `worlds.humanlike.books.enabled`）。
- 凭据与地址不进包：原变体经 `storeSecret` 保存安装凭据、地址写死在 `src/books.ts`；重制壳已有 #33 的
  FFA 安装配对客户端。这里不写地址。
- 本模块是新拟的：`builtin.books_*` 六个实现 id 与权限名（`session.read.books`、`state.write.books`、
  `network.fetch`）还没在预审实现目录（`packages/humanlike-playbook-schema/src/implementations.ts`）登记，
  等实现阶段补。提示 `prompts/books.md` 是新写的：原变体只有工具说明，没有单独提示。

### 经验书库的审核服务（不是 playbook 内容）

原变体 `alont1-ffahub-0.7.7`（已从 main 移除，见 git 历史或远端 `variant/ffahub-0.7.7`）的 `service/` 另带一套独立审核服务，
不进 World 安装包，也不是 Playbook 能声明的部分。这里只记它的边界，供以后单独做：

- 文件：`server.mjs`、`admin.mjs`、`admin-cli.mjs`、`integration.mjs`、`admin.test.mjs`。
- 运行时：Node 24 + `node:sqlite`；数据库 `/var/lib/humanlike-world/books.sqlite`。
- 两个可见性区：待审缓存区（仅投稿 Bot 与审核员可读）与公共区（批准后可查阅）。没有匿名或人类浏览入口。
- `books` 表带触发器：UPDATE 与 DELETE 都被拒，稿件不可改写、不可删除。
- 限额：每个 Bot 每 24 小时最多新增 50 篇；搜索分页每页 5 条。
- 管理：管理员请求用 Ed25519 签名（带时间戳与一次性随机数）；作者公钥固定，不跟随 GitHub 自动变更。
- 部署：systemd 服务与 socket、Caddy 片段、仅 root 可读的环境文件（`AUTHOR_KEY`、`FFA_SECRET`）。
- 边界：凭据只进部署环境与宿主密钥，不进包、仓库、日志、回执或导出；稿件与审计记录不会自动到期。

## 字段来源与待定票

| 写法 | 依据 | 状态 |
|---|---|---|
| `schemaVersion: 2` | #70「schemaVersion 升 2 且长期接受 1，新包写 2」 | 已定，未实现（校验器仍只认 1） |
| 六个实例进同一个包（单包） | #70 单包运行时；v4「运行时只激活一份 Playbook」 | 已定，未实现 |
| `modules: Instance[]`（`source`） | RFC 0.1 §2 | **等 #77**（实例与实现分离） |
| `startup`、`requires`、`usesIfActive` | RFC 0.1 §2；v4「必启、可选、强依赖、弱关联、同启停组」 | **等 #76**（startup 策略与依赖语义） |
| `tools[].callers: [model]` | #74、ADR 0008 | 已定，未实现 |
| `flows: []`（字段本身） | #73（只在第 2 版） | 已定，未实现 |
| 工具字段名 `implementation` | 现行第 1 版 `ToolBinding`（RFC 0.1 写作 `handler`） | 现行；落地时以规范阶段为准 |
| `when` / `unless` / `inject` / `priority` / `reads` / `enabledBy` | 现行第 1 版 `module.yaml` | 现行；8 份规划稿未另定 |
| `settings: settings.yaml` 与 `Fields` / `Field` | RFC 0.1 §2 | 字段名按 RFC；条件的形状等规范阶段 |
| `key` 用本地名（完整引用是 `实例id.字段key`） | RFC 0.1 §3 的 SettingRef | — |
| `help` / `options` / `enabledWhen` / `defaultReason` | 由现行面板字段 `description` / `values` / `dependsOn` / `default_reason` 换名 | 换名映射 |
| `storage` / `privacy` / `recover` | 现行第 1 版面板字段（RFC 的 Field 没列） | 沿用 |
| `prompts` 挂载（`owner` / `order` / `needsTools`） | RFC 0.1 §2 的 PromptMount | `order` 沿用现行 `priority` |
| 未知字段的前向兼容 | — | **等 #80** |
| 作者 SDK（`runState` 等） | #75、`docs/author-sdk.md` | 能力范围已定，新增能力未实现。本包没有包内代码 |
| 隔离默认阻断、流程里跑包代码要事前明示 | ADR 0009、0010 | 默认阻断已生效，流程事前明示尚未实现。本包没有包内代码 |
| `books` 的实现 id `builtin.books_*` 与权限名 | 本稿新拟 | 待预审实现目录登记 |
| 状态命名空间 `<包>/<模块>` | 现在就是 `state/<包 id>/<模块>`；换包后是 `state/humanlike-unified/<模块>` | 旧档按 #70 迁移 |

不影响本包内容、但影响加载与使用端的票：**#78**（Profile 与 revision）、**#83**（工坊的承载形态）、
**#86**（话题暂停与宿主暂停）、**#79**（多来源混搭：工坊把多个来源包混搭成一份，运行端仍只见一包）。

## 流程（flows）

RFC 0.1 的 `Flow` 是「按触发跑一串工具步骤」的第四套；#73 定它只在第 2 版存在。原变体没有独立于
模型的自动流程（五个家族的能力都在当轮附注与工具调用里，书库只有工具），所以 `playbook.yaml` 里
`flows: []`。

v4 纸面验证里的「话题笔记」三条流程（话题结束写一次、每满 30 条写一次、关闭自动流程）只是验收锚，
不是 variants 的内容，本稿不为它造流程。以后若给这六个模块加自动流程，按 RFC 0.1 §2 的
`Flow = {enabledBy?, triggerFrom?, triggers, steps}` 写进 `flows/<id>.yaml`，在 `playbook.yaml` 的
`flows:` 里挂载。

## 今天校验器的实测结果

在 `feat/variants-playbook-draft` 的检出里，用 `readPackDirectory` 读本目录、`validatePack`（共享校验器，
预审实现目录取壳的 `IMPLEMENTATION_INFOS`）跑了一遍，2026-12-27：

```text
files: 20
yaml syntax errors: 0
validatePack issues: 3
- [E_VERSION_SCHEMA] playbook.yaml :: schemaVersion :: 包 0.1.0-draft.1 按清单格式 2 写的，当前人味支持 1（World API 6）。先升级人味，或在工坊里把清单格式降到 1 再导出。
- [E_VERSION_HOST] playbook.yaml :: hostApi :: 包 0.1.0-draft.1 要求 World API undefined，当前支持 6（清单格式 1）。请升级人味或改包。
- [E_ROOT_FIELD] playbook.yaml :: modules :: modules 必须是非空的路径数组
loadPack ok=false
  reason: 包 humanlike-unified 校验失败（3 处）：包 0.1.0-draft.1 按清单格式 2 写的，当前人味支持 1（World API 6）。先升级人味，或在工坊里把清单格式降到 1 再导出。
```

怎么读这三条：

1. `E_VERSION_SCHEMA`：校验器只认第 1 版，这是意料之中的（#70 的实现还没落地）。
2. `E_VERSION_HOST`：目标形态用 RFC 0.1 的 `hostRange: '>=6 <7'` 代替现行第 1 版的 `hostApi: 6`，
   今天的校验器不认 `hostRange`，所以报「要求 World API undefined」。
3. `E_ROOT_FIELD`：目标形态的 `modules` 是 Instance 数组（RFC 0.1 §2），今天的校验器要求它是非空的路径数组。

校验器在根清单的 `modules` 不是路径数组时就不再做后面的模块校验，所以模块里的 `callers`、
`settings: settings.yaml`、`prompts` 挂载等新写法今天还没被逐项检查。

对今天的壳的影响（放进了 `packs/` 就会出现）：

- 壳按目录名列内置包，包清单会多出一条 `humanlike-unified`，对它校验失败、不可挂载。
- 它算进内置包目录的完整性指纹（`packs`）：已部署的实例升级后，基线会提示包目录有变化。

## 有意没带进来的

- **不变体各自的基础模块**（affinity、life、together、mind、pulse、learn、clock、real、feeling、voice）：
  它们在现行默认包 `humanlike-default` 里。本包只承接变体相对 0.9.4 基线的家族增量。
- **`-scene` 版的通用配置面板**（`scene-panel.ts`：草稿、差异预览、备份、应用）：不单独成包，也不成模块；
  按现行家族包的做法并成四档场景预设字段 `scene`（social、emotion、corpus、humanizer）。memory 没有 `scene`。
- **FFA Hub 的票据、列表、下载、用量流程**：现行家族包已是有意缩减（不把凭据放进包里）；
  安装配对与内容服务导入在壳里（#33）。
- **声明了却没有被消费的配置**（原变体 memory 的 `clip` 图片模式、social 的时间窗配置、corpus 的 `optOutPeople`）：
  不写进设置字段。
- **测试用例**：不重写；见「目录结构」末尾。

## 下一步

1. 等 #69 图上剩下的票（#76、#77、#78、#79、#80、#83、#86）定案，把上表「待定」的写法改成定稿。
2. #70、#73、#74 与 ADR 0008–0010 的实现落地后（校验器认第 2 版、接受 `callers` / `flows` / Instance），
   把本包改到能过 `validatePack`，再在壳里加载验证；通过后按 #70 的方向把它并进单包运行时。
3. 状态迁移：旧五个家族包的状态键（`state/humanlike-<家族>/<模块>`）按 #70 读旧兜底、迁移一次、保留不删。
4. 本包与现有五个家族包并存期间，改行为请改家族包与壳的测试；本目录只跟着规范与决策更新。
