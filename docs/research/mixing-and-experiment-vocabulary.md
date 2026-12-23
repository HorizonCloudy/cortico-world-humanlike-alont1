# 混搭与实验的现成术语与格式（调研）

- 票：GitHub issue #72「混搭与实验的现成术语与格式」
- 日期：2026-12-23
- 基线：`main` @ `ed0f385`
- 范围：为工坊的多来源混搭、模型辅助融合、A/B 与消融实验挑可借用的术语、字段与格式；不改生产代码。

## 0. 结论先行

1. **借术语和结构，不借协议主权。** Langfuse 的 `version` / `label` / `protected labels` / `baseline` / `experiment` / `diff` 与指标口径可直接用；promptfoo 的断言对象形状、`assert-set`、命名指标与受限公式可借给**实验回放结果**；Character Card 的“开放命名空间 + 导入导出不得销毁未知键”和 `older/current/newer` 分级可借；Agent Skills 的 `description` 写法与渐进披露分层可借。
2. **不替换 `tests/cases.yaml`。** 它是封闭词表、静态/运行时分段、错误码断言的协议自检格式，与 `validatePack` / `planTurn` 共用一套语义；promptfoo 是 LLM 输出评测框架。可借其字段命名与“命名指标/派生指标”，将来做只读导出适配，不换原生格式。
3. **“编辑保留”与“校验接受”是两件事。** Character Card V2 的“永不销毁未知键”对应的是**导入/编辑/导出的数据保真义务**，不是**校验器必须放行未知键**。我们把未知键拒绝放在保存闸门上，与 V2 不冲突；真正冲突的是“保存前整包校验拒绝 → 含未知键的草稿无法落盘”，以及当前根清单/模块顶层未知键被静默忽略的灰区（详见 §3）。
4. **注入通道与渐进披露同目标、不同契约。** 都以“别把全部内容前置”为目标；但 Agent Skills 是模型读 `description` 自选激活的三层加载，我们是宿主侧 `when` 封闭触发词确定性挂载 + 三条投递通道（其中 `static_prefix` 首先服务 KV 缓存稳定，`tool_receipt` 绑定工具与授权）。不要把 `when` 当 description，也不要把三通道硬映射成三阶段（详见 §4）。
5. **必启/必留可借 Langfuse 的守卫结构，不借它的权限模型。** 借“受保护集合 + 集中守卫 + 双向检查新增/移除 + 依赖冲突清单 + 显式错误列出受保护项 + 审计”；不借 RBAC 角色与 API key 例外——必启是协议不变量，不是可授予的权限（详见 §6）。

## 1. 核验的来源

| 来源 | 怎么核的 | 版本 / 日期 | 主要引用路径 |
|---|---|---|---|
| Langfuse | 本地源码 | commit `548b3c5955` | 见下表 |
| promptfoo | 公开仓库；本机无源码，经 GitHub API 拉取文档原文 | `promptfoo/promptfoo` `main`，2026-12-23 拉取 | 见下表 |
| Character Card V2 | 公开仓库规范原文 | `malfoyslastname/character-card-spec-v2` `main`，`spec_v2.md` | 见下表 |
| Character Card V3 实现 | 本地源码（AIRI `packages/ccc`） | commit `c429bdad8` | 见下表 |
| Agent Skills 开放标准 | 公开仓库规范原文（站点 `https://agentskills.io/specification` 同源） | `agentskills/agentskills` `main`，`docs/specification.mdx` | 见下表 |
| 本仓现状 | 本地源码与测试 | `main` @ `ed0f385` | 见正文路径 |

### 1.1 Langfuse（仓库 `langfuse`）

- 受保护 label 的集中校验：`web/src/features/prompts/server/utils/authorizeProtectedLabelMutation.ts`、`checkHasProtectedLabels.ts`
- label 迁移：`web/src/features/prompts/server/utils/updatePromptLabels.ts`
- 写入口：`web/src/features/prompts/server/prompt-api-service.ts`、`web/src/features/prompts/server/routers/promptRouter.ts`
- 前端 label 与 diff：`web/src/features/prompts/components/SetPromptVersionLabels/index.tsx`、`PromptVersionDiffDialogContent.tsx`
- 数据模型：`packages/shared/prisma/schema.prisma`（`Prompt`、`PromptProtectedLabels`、`PromptDependency`）
- label 校验与常量：`packages/shared/src/features/prompts/types.ts`、`constants.ts`
- 按 label/version 解析：`packages/shared/src/server/services/PromptService/index.ts`、`types.ts`
- 权限表：`packages/shared/src/features/rbac/projectAccessRights.ts`
- 受保护 label 单测：`web/src/__tests__/server/unit/public-api/checkAccess.servertest.ts`
- 查询维度与指标：`packages/shared/src/features/query/dataModel.ts`
- 分数类型与来源：`packages/shared/src/domain/scores.ts`
- 实验对比：`packages/shared/src/server/llm/types.ts`（`ExperimentMetadataSchema`）、`web/src/features/experiments/constants/charts.ts`、`web/src/features/experiments/components/table/ExperimentGridCell.tsx`、`createExperimentMetricColumn.tsx`、`web/src/features/datasets/lib/calculateBaselineDiff.ts`、`ConnectedExperimentComparisonSelect.tsx`、`ExperimentMetricStrip.tsx`

### 1.2 promptfoo（仓库 `promptfoo/promptfoo`）

- `site/docs/configuration/guide.md`（YAML 配置、`defaultTest`、`assert`、`tests`、`evaluateOptions.repeat` 等）
- `site/docs/configuration/expected-outputs/index.md`（断言属性、断言类型、`assert-set`、weighted assertions、named metrics、derived metrics）
- `site/docs/configuration/reference.md`（`TestSuiteConfig`、`TestCase`、`Assertion`、`DerivedMetric` 类型定义）

### 1.3 Character Card V2 与 V3

- V2 规范：`malfoyslastname/character-card-spec-v2` `spec_v2.md`；原始链接 `https://github.com/malfoyslastname/character-card-spec-v2`
- V3 实现（AIRI，仓库 `airi`）：`packages/ccc/README.md`、`packages/ccc/src/codec/characterCardV3.ts`、`packages/ccc/test/characterCardV3.test.ts`、`packages/ccc/src/export/json.ts`

### 1.4 Agent Skills

- 规范：`agentskills/agentskills` `docs/specification.mdx`；站点 `https://agentskills.io/specification`；仓库 `https://github.com/agentskills/agentskills`

### 1.5 本仓现状

- 校验器：`packages/humanlike-playbook-schema/src/validate.ts`、`state.ts`、`rules.ts`、`ui.ts`、`events.ts`、`collections.ts`、`machine.ts`、`time.ts`、`tools.ts`、`scope.ts`、`derivation.ts`、`bundle.ts`
- 编辑与保真：`packages/humanlike-playbook-schema/src/form.ts`、`node.ts`、`source.ts`；测试 `test/form.test.ts`、`test/node.test.ts`、`test/source.test.ts`
- 工坊保存通道：`packages/cortico-world-humanlike-workshop/src/editor.ts`、`developer.ts`、`preview.ts`
- 用例语法：`packages/humanlike-playbook-schema/src/cases.ts`、`packages/cortico-world-humanlike-workshop/src/test-runner.ts`、`packages/cortico-world-humanlike-remake/packs/humanlike-default/tests/cases.yaml`
- 注入通道：`packages/humanlike-playbook-schema/src/constants.ts`、`packages/cortico-world-humanlike-remake/src/style.ts`、`turn.ts`、`world.ts`、`packages/cortico-world-humanlike-workshop/src/preview.ts`
- 派生：`packages/humanlike-playbook-schema/src/derivation.ts`、`packages/cortico-world-humanlike-workshop/src/derive.ts`
- 度量口径：`packages/humanlike-playbook-schema/src/measure.ts`
- ADR：`docs/adr/0004-cache-friendly-injection-channels.md`、`docs/adr/0006-module-extensibility-and-reviewed-code.md`

## 2. 可借用清单

共 28 条：23 条借（含只借形状或带明确边界的“借形不借义”），5 条不借。

### 2.1 Langfuse（11 条）

| # | 项（术语/字段/格式） | 来源 | 决定 | 理由与落点 |
|---|---|---|---|---|
| L1 | `version`：同一名称下单调递增、内容不可变的版本 | `schema.prisma` 的 `Prompt`（`version Int`，`@@unique([projectId, name, version])`）；`PromptService` 按 `version` 解析 | 借 | 实验基线、融合候选、快照都以不可变版本+摘要标识；改内容出新版本。与 `derived.parent` 的精确 semver 口径一致。 |
| L2 | `label`：版本上的可移动指针，可自定义（如 `prod-a` / `prod-b`）；保留名 `latest`；每 label 在一组名称下至多指向一个版本；命名规则 `^[a-z0-9_\-.]+$`、最长 36、每版本上限 4000 | `constants.ts`、`types.ts`；`promptRouter.ts` 的 `setLabels` 会从旧版本移除同一 label；`PromptService.findPrompt` 按 label 查 | 借形不借义 | 借作用实验分支/候选的命名与“当前基线”指针、保留名与字符规则。**不借作来源身份或运行时解析**：混搭与回放冻结必须记 `version + digest`，label 只是人类可读别名。每版本 4000 上限不必要。 |
| L3 | 受保护 label 集合 + 集中守卫：`checkHasProtectedLabels` 取项目受保护集合与待变集合求交；`authorizeProtectedLabelMutation` 统一拦截；新增与移除都查；拒绝时在错误里列出受保护的 label | `authorizeProtectedLabelMutation.ts`、`checkHasProtectedLabels.ts`；`prompt-api-service.ts` 的创建/改 label/删除三个入口；`promptRouter.ts` 的 `setLabels` / `deleteVersion` / `delete` | 借 | 直接对应“必启模块不可单关”“必留字段”：单一入口守卫、双向检查、fail-closed、错误说清哪个受保护。落点：工坊所有写通道（表单/节点/源码/导入/融合/实验分支/导出）共用同一守卫函数。 |
| L4 | 受保护项的权限模型：`promptProtectedLabels:CUD`（仅 OWNER/ADMIN 有，见 `projectAccessRights.ts`），in-app agent key 还要复核创建者项目角色；普通项目 API key 在策略允许时仍可改（见注释） | `authorizeProtectedLabelMutation.ts`、`projectAccessRights.ts`、`checkAccess.servertest.ts` | 不借 | 必启/必留是协议不变量，不是可由角色或 API key 授予的权限；本地工坊也没有多角色体系。只借 L3 的守卫结构，不借“管理员可解除保护”的出口。 |
| L5 | 依赖检查：删除受保护/被依赖 prompt 版本、移除被依赖 label 前，查 `PromptDependency` 并在冲突错误里列出 dependents | `schema.prisma` 的 `PromptDependency`（`childName` + `childLabel?` / `childVersion?`）；`promptRouter.ts` 的 `setLabels` / `deleteVersion` / `delete` | 借 | 对应“关闭被依赖项前展示影响”“撤掉依赖方时不误停共享”。关闭或移除前列出依赖方，冲突时整批拒绝。 |
| L6 | 版本 diff：`vN → vM`，内容（content）与配置（config）分开，消息字段按键排序后对比 | `PromptVersionDiffDialogContent.tsx` | 借术语与分区；不借浅层 diff 当合并 | 借 `version` / `diff` / content-vs-config 分区给工坊 diff 展示。我们已有三方合并（`derive.ts` 的 `keep-child`/`take-parent`/`remove`/`add-from-parent`/`conflict`），不降级成纯文本 diff；Langfuse diff 也不记来源摘要。 |
| L7 | 依赖引用二选一：`childVersion`（钉版本）或 `childLabel`（跟指针） | `schema.prisma` 的 `PromptDependency`；`PromptService` 的 `toDependencyTag` / `fetchMissingDependencyPrompts` | 借区分 | 混搭与实验要区分“钉死（version+digest）”与“跟随（label）”。回放冻结时把 label 解析为 version+digest 写入记录；运行包不依赖浮动 label。 |
| L8 | 实验术语：`experiment`、`dataset`（同一批输入项）、`baseline`、`run`；“BASELINE” 标记；跨 dataset 的对比会改变比较口径 | `ExperimentMetadataSchema`；`ConnectedExperimentComparisonSelect.tsx`（`BASELINE` badge、`baselineDatasetKey`）；`ExperimentGridView.tsx` | 借 | 对应 v4 的“同一草稿快照 + 同一批合成输入 + 基线组”。借 `baseline`、`experiment`、`dataset`、`run` 命名；一次回放 = 一个 run，基线 = baseline，候选组 = experiment。 |
| L9 | 指标与分数类型：观测度量有 `latency`、`totalTokens`、`totalCost`；分数类型 `NUMERIC` / `CATEGORICAL` / `BOOLEAN` / `TEXT` / `CORRECTION`，来源 `API` / `EVAL` / `ANNOTATION`；基线 diff 分 `NUMERIC`（`absoluteDifference` + `direction`）与 `CATEGORICAL`（`isDifferent` + `from`/`to`）；缺失值返回 null，不算 0；成本恰好 0 在 UI 按“未记录”处理（代码注释：0 表示该次调用未报告用量或价目，`isRecorded` 对 cost 为 0 返回 false），延迟 0 是真实测量 | `dataModel.ts` 的 `promptName` / `promptVersion` 维度与 `latency` / `totalTokens` / `totalCost` 度量；`packages/shared/src/domain/scores.ts`；`calculateBaselineDiff.ts`；`createExperimentMetricColumn.tsx`；`ExperimentGridCell.tsx` | 借 | 回放对比直接借指标名与分数类型；尤其借“未记录 ≠ 0”“成本 0 不当免费”“延迟 0 有效”。落点：工坊的 `approxTokens`（UTF-8 字节 / 2.2，`measure.ts`）标为估算；无真实调用时成本写“未记录”，不写 0；评分分确定性与模型辅助两类。 |
| L10 | 严格实验元数据：`ExperimentMetadataSchema.strict()` 记录 `prompt_id`、`provider`、`model`、`model_params`、`experiment_name`、`experiment_run_name`、`dataset_version`、`error` 等 | `packages/shared/src/server/llm/types.ts` | 借 | 借“实验记录写清变量与版本，未知字段拒绝（`.strict()`）”。模型辅助融合的分析记录同样记 provider/model/参数/输入范围/证据位置；这同时说明封闭校验与实验元数据兼容。 |
| L11 | 实验与指标后端：事件驱动（ClickHouse）、widgets、成本价目、应用端按 label 取值分流 | `web/src/features/experiments/`、`dataModel.ts`、`packages/shared/src/server/repositories/experiments.ts` | 不借 | 工坊是本地纯函数回放、不联网、不执行包内代码；引入事件仓库/看板/价目表过重。A/B 不做线上流量切分，只做离线回放对比。 |

### 2.2 promptfoo（7 条）

| # | 项（术语/字段/格式） | 来源 | 决定 | 理由与落点 |
|---|---|---|---|---|
| P1 | 声明式 YAML 顶层结构：`description`、`tags`、`prompts`、`providers`、`tests`、`defaultTest`、`scenarios`、`evaluateOptions.repeat`、`vars` | `guide.md`、`reference.md` 的 `TestSuiteConfig` / `TestCase` | 借结构思路 | 借 `description`、`defaultTest`（共享默认）、`scenarios`（分组）、`repeat`（重复回放）、`vars`（输入变量）给**实验配置**。**不借** `prompts` / `providers` 作 Playbook 模型配置：模型调用由壳/宿主负责，Playbook 不自带 provider 连接配置。 |
| P2 | 断言对象形状：`type` + `value` + `threshold` + `weight` + `metric` + `config` + `transform` | `expected-outputs/index.md`、`reference.md` 的 `Assertion` | 借形状，不借代码 | 借 `type` + `value` + `metric` 的声明式形状与命名指标标签。**不借** `javascript`/`python`/`ruby` 断言与 `transform`：工坊不执行包内或用户代码，静态闸必须封闭可预测。 |
| P3 | `assert-set`：断言分组，组内 `threshold` 允许部分通过；`weight` 加权平均 | `expected-outputs/index.md` 的“Grouping assertions”与“Weighted assertions” | 借形不借义 | 借分组/加权/阈值用于**实验质量汇总**。Playbook 合规断言的 verdict 仍要求确定的全过/全不过，不能用阈值稀释必启/校验错误。 |
| P4 | 命名指标（`metric` 聚合）与 `derivedMetrics`：纯算术公式（数字、命名分数、`__count`、`+ - * /`、比较、三元；最长 1024 字符；拒绝函数调用/属性访问/赋值） | `expected-outputs/index.md` 的“Defining named metrics”“Creating derived metrics” | 借受限公式，不借 JS 函数 | 借受限表达式做漏触发率、重复执行率、F1 等派生指标（可审计、跨宿主一致）。不借 JavaScript 函数版 `derivedMetrics`。 |
| P5 | 断言分层：确定性断言（`equals`、`contains`、`regex`、`is-json`、`contains-json`、`latency`、`cost` 等）与模型辅助断言（`similar`、`llm-rubric`、`g-eval`、`select-best`、`max-score` 等） | `expected-outputs/index.md` 的断言类型表 | 借分层，不借默认为门 | 回放质量分可选模型辅助，但必须标明模型/参数/输入范围、结果标记为模型判断；默认与硬门仍走确定性断言。 |
| P6 | `tests` 支持内联、外链文件/目录、YAML/JSON/JSONL/CSV | `guide.md` 的“Import tests from separate files” | 借多文件收纳，不借 CSV 开放列 | 借“用例可拆文件/目录、按 glob 收纳”。不借 CSV 文本列绕过封闭词表与类型检查。 |
| P7 | 是否把 `tests/cases.yaml` 换成 promptfoo 格式 | 对照本仓 `cases.ts` 与 `packs/*/tests/cases.yaml` | 不借（不换格式） | 我们的用例语法是封闭词表（`id` / `input` / `fixture` / `expect` / `forbid` + `settings`/`grants`/`restart`/`uninstall`），断言键是协议符号（`mounted`、`skipped`、`channels`、`injected`、`injectedText`、`validationCodes` 等），静态/运行时两档由 `test-runner.ts` 共用 `validatePack`/`planTurn` 复算。promptfoo 面向 LLM 输出且开放代码断言。可做未来只读导出适配器（cases → promptfoo YAML）供外部 CI，不改原生格式。详见 §5。 |

### 2.3 Character Card V2 / V3（6 条）

| # | 项（术语/字段/格式） | 来源 | 决定 | 理由与落点 |
|---|---|---|---|---|
| C1 | `extensions`：默认 `{}`、任意 JSON 键值、应用自己命名空间（建议前缀）、导入导出不得销毁未知键 | V2 `spec_v2.md` 的 `extensions` 段 | 借容器思路 | 若作者需要私有数据，应给显式开放容器（如 `metadata` 字符串 map 或 `extensions`），而不是在封闭声明里塞未知键。落点见未决问题 5。 |
| C2 | 可选字段“可被编辑器和前端不支持/忽略，但已在数据里就绝不能销毁” | V2 `spec_v2.md` `TavernCardV2` 注释 | 借 | 对应我们 `form.ts` 把未覆盖字段分为 `advanced` / `unknown`，只读展示、原样保留。允许多少能力 ≠ 承诺销毁数据。 |
| C3 | “Character editors MUST NOT destroy unknown key-value pairs when importing and exporting character cards” | V2 `spec_v2.md` `extensions` 段末 | 借作保存/导出验收属性 | 这是**导入导出保真**义务，对应工坊的 Document API 往返自检（`form.ts` / `node.ts` / `source.ts`），不是“校验器必须接受未知键”。详见 §3。 |
| C4 | 信封字段 `spec` + `spec_version` 与兼容分级 `older` / `current` / `newer`：分级由解析器返回、调用方决定提示强度 | AIRI `packages/ccc/src/codec/characterCardV3.ts` 的 `CharacterCardCompatibility`、`parseCharacterCardV3`、`resolveCompatibility`；`README.md`；测试 `characterCardV3.test.ts` | 借分级名，不借实现 | 混搭不同时期的来源包时，可按 `schemaVersion` / `hostApi` 标 `older/current/newer`，旧版可导入并提示，新版在旧壳上报版本错。**不借** AIRI 的 `Number.parseFloat(spec_version)` 比较：`3.0.1` 会被当成 `3.0`（current），应做结构化版本比较；我们的 `schemaVersion` 是整数、`hostApi` 是受支持列表，已有机器可判定口径。 |
| C5 | 每层保留未知字段的解析实现：valibot `objectWithRest(..., unknown())` 用于信封、`data`、`character_book`、条目、`assets`、`extensions`，测试断言解析结果与完整原对象相等 | `characterCardV3.ts`、`characterCardV3.test.ts`（`future_*` 字段） | 借“每层保留 + 测试”，不借其导出证明 | 解析层保留不等于导出层保留：AIRI 的 `exportToJSON` 从领域 `Card` 重建标准字段（`src/export/json.ts`），顶层 `future_envelope_field` / `future_data_field` 不会自动再导出。要做 V2 式承诺，验收必须覆盖“导入 → 编辑 → 导出”整条链路。 |
| C6 | 角色卡内容字段：`character_book`、`assets`、`alternate_greetings`、`creator_notes`、`character_version` 等 | V2 `spec_v2.md`；AIRI `characterCardV3.ts` | 不借 | 属于角色卡/人设素材模型，与 Playbook 的模块、状态、工具、权限协议不同域。 |

### 2.4 Agent Skills（4 条）

| # | 项（术语/字段/格式） | 来源 | 决定 | 理由与落点 |
|---|---|---|---|---|
| A1 | frontmatter 字段：`name`（≤64、小写数字连字符、须匹配目录名）、`description`（≤1024，写“做什么 + 何时用”）、`license`、`compatibility`（≤500，环境要求）、`metadata`（string→string）、`allowed-tools`（实验性） | `docs/specification.mdx` 的 Frontmatter 表与各字段段 | 借 `description` 写法与 `metadata` 容器思路 | 借 `description` 的“what + when to use”写法给包/模块的发现文案（`humanlike_list` 与目录、工具描述）；借 `metadata` 开放 map 思路（若需要作者扩展）。`name`/`license` 我们已有更严规则（`id` 字符集、`license`）。**不借**自由文本 `compatibility`：我们有 `hostApi` + `schemaVersion` 可机器拒绝不兼容；**不借**实验性 `allowed-tools`：我们已有 `tools` + 权限声明 + 授权与预审实现。 |
| A2 | 渐进披露三阶段：Metadata（约 100 tokens，启动时加载所有 skill 的 `name`+`description`）→ Instructions（激活时加载完整 `SKILL.md`，建议 <5000 tokens）→ Resources（按需读 `scripts/` / `references/` / `assets/`） | `docs/specification.mdx` 的“Progressive disclosure” | 借分层目标与成本口径 | 借“元数据 / 正文 / 按需资源”的成本分账与“别把全部内容前置”。对照我们的 `list` 目录、`when` 挂载 + `static_prefix`/`turn_event`、`tool_receipt`；差异见 §4。 |
| A3 | 激活与资源加载机制：模型读 `description` 自己决定是否激活 skill；资源文件由模型按需读取 | `docs/specification.mdx` 的“Progressive disclosure”“File references” | 不借 | 我们的 `when` 是宿主侧封闭触发词与 `{all, any, none}` 布尔树确定性挂载，不由模型凭 description 决定；`tool_receipt` 依赖工具调用与授权；纯提示词模块不能只靠 `tool_receipt`（`validate.ts` 拒绝）。 |
| A4 | 文件组织建议：相对路径、引用一层深、主文件 <500 行、正文分节（步骤/示例/边界） | `docs/specification.mdx` 的“Body content”“File references” | 借作模板/文档建议 | 作为工坊模板与作者指南建议，不写进协议校验（非规范性字段）。 |

## 3. 对照题：封闭校验 vs “永不销毁未知键”

### 3.1 先分清两件事

| 关注点 | 问题 | 我们的位置 | Character Card V2 的位置 |
|---|---|---|---|
| 编辑保留（保真） | 改一个字段后，没改的字节（注释、键序、未知键）是否原样保留？ | 有：`form.ts`、`node.ts`、`source.ts` 用 yaml Document API；写回后重解析并比对未编辑键；测试钉住 | 有：导入/导出不得销毁未知键；可选字段可不支持但不得销毁 |
| 校验接受（准入） | 声明里出现当前 schema 不认识的键，能否通过校验并被运行时加载？ | 嵌套声明拒绝（`E_STATE_SHAPE`、`E_RULE_SHAPE`、`E_UI_SHAPE`、`E_EVENT_SHAPE` 等，文案写“未知字段/不支持字段”） | 规范没有要求校验器/前端“支持或解释”未知键；允许不支持、允许忽略 |

**结论：V2 的「永不销毁未知键」对应工坊的「编辑保留 / 导出保真」，不对应「校验接受」。** V2 原文明确区分：可选属性“are allowed to be unsupported by editors and disregarded by frontends, however they must never be destroyed if already in the data”；`extensions` “you must never destroy unknown key-value pairs from the data”；结尾 “Character editors MUST NOT destroy unknown key-value pairs when importing and exporting character cards”。这是序列化/持久化职责，不是验证器的放行义务。

### 3.2 我们当前的实现事实

- **保真是真的**：`form.ts`、`node.ts`、`source.ts` 头部都写明“只改被编辑的节点，注释、键序与未知字段原样保留”；`applyFormEdits` 写回后重解析、逐键确认未编辑字段不变（`form.ts` 的“写回自检”）；`applyNodeEdits` 整份重解析比对；`form.ts` 表单模型把不在字段表的键列为 `uncovered`（`reason: 'unknown'`）只读展示；测试 `form.test.ts`（往返保真）、`source.test.ts`（`x-unknown` 保留）、`node.test.ts`（注释与未知字段保留）钉住。
- **校验确实拒绝嵌套未知键**：`state.ts`、`rules.ts`、`ui.ts`、`events.ts`（`events` 对象与 `emit` 条目）、`collections.ts`、`machine.ts`、`time.ts`、`tools.ts`、`rules.ts` 的动作/条件/表达式、`scope.ts`、`derivation.ts`、`bundle.ts`（bundle / manifest / packMeta / 签名）。工坊 `schema.ts` 的错误码说明也写明“未知字段”。
- **保存闸门会截断保真**：`editor.ts` 的 `commitDraft` 在落盘前对**整个包**跑 `validatePack`，不通过就拒绝保存（源码注释：“保存前必跑共享校验器：不通过的包不落盘”）。所以：只要草稿的嵌套声明里有未知键，编辑器内存里的 Document API 再保真，也无法通过工坊保存/导出链路落盘。`readDraftForm` 能把不通过的草稿连同 issues 和模型一起给表单修，但未知键不是普通表单可编辑字段（只在 `uncovered` 只读区），只能去节点/源码编辑删改。
- **顶层未知键是灰区**：`validateRoot` 与 `validateModules` 只按已知字段读取，不遍历顶层键。因此根清单/模块清单**顶层**的未知键目前既不报错也不进入 `Playbook` / `ModuleManifest` 投影（运行时看不到），但文件文本在包里保留，表单里以 `uncovered` 只读展示。也就是说“封闭校验拒绝未知键”目前只对嵌套声明成立；顶层未知键是“静默忽略”，既不是 V2 式的“支持”，也不是严格“拒绝”。
- **AIRI 的提醒**：AIRI V3 解析层用 `objectWithRest` 每层保留未知键，测试证明解析结果 `toEqual(completeCard)`；但它的 `exportToJSON` 是从领域 `Card` 重建标准字段，顶层未知字段不会自动再导出。只做“解析层保留”仍不满足 V2 的导入导出端到端承诺。

### 3.3 冲突在哪、不冲突在哪

**操作性冲突（需要决策的）：**

1. **“保存前整包校验”与“编辑保真”在未知键上相撞**：保真承诺要求不丢；校验拒绝让含未知键的草稿无法保存。结果不是数据被销毁（编辑器不会悄悄删），而是作者被卡住、只能改用源码删键或放弃。对“旧包/未来包导入工坊”的场景，这与 V2 期望的“能打开、能原样再导出”有落差。
2. **顶层未知键灰区**：若未来有人在根清单或模块清单顶层加字段，现在会被静默忽略并继续运行；这既违背封闭校验的可预测性，也没有 V2 的“明确报告兼容级别”。需要选边：顶层也拒绝，或列入显式允许表，或把开放数据收进 `metadata`/`extensions`。
3. **只读展示 vs 可修复**：`readDraftForm` 能打开不通过的草稿，但普通表单不能删未知键；若承诺“编辑保留”，要说明作者如何退出这个状态。

**原则性不冲突：**

1. **都反对静默丢失**：V2 要求保留；我们要求报错并指出字段路径。两者都不做“悄悄剥离/悄悄透传”。我们的错误码与字段定位（`issues` 带 `file`/`field`）与 V2 的保留义务并不矛盾。
2. **V2 没有要求“未知键必须有效”**：它要求 unsupported 的字段“可忽略、不可销毁”。校验器拒绝未知键属于 acceptance 策略；编辑/导出保真属于 persistence 策略。只要协议和 UI 说清“保留 ≠ 可通过”，两者可以并存。
3. **我们已有“封闭默认 + 显式宽档/版本先行”的先例**：用例语法有 `testsSyntax: closed | legacy`（`legacy` 只查 id）；bundle 校验写明“版本先于形状：更新的 bundle 带新字段时，旧读取方报的是版本错误，而不是「未知字段」”（`bundle.ts`）。这正是 V2 式前向兼容应有的分层：按版本决定是“版本不兼容”还是“未知字段错误”。

### 3.4 给决策票的直接输入（不含实现）

- 把契约拆成两条：**编辑/导出保真**（未编辑字节无论校验是否通过都保留，不悄悄删）与**保存/加载准入**（按 `schemaVersion`、`hostApi`、用例方言决定接受或拒绝）分开写。
- 当前 `schemaVersion` 的封闭声明继续拒绝未知键（安全、可预测、防拼写绕过权限/上限）；顶层根/模块键不能继续静默忽略，要么拒绝，要么收进封闭允许表。
- 给作者私有数据一个显式开放容器（参照 `extensions` 命名空间或 Agent Skills `metadata` 字符串 map），带键/值/数量/字节上限，不与封闭声明混放。
- 前向兼容沿用“版本先于形状”：更高 `schemaVersion` 的未知字段先报版本不兼容；旧编辑器保留原字节、不保存。
- 含未知键的草稿若要在工坊修，普通表单至少提供“删除未知键”或明确跳转源码/节点编辑的路径；否则“可打开”不等于“可修复”。
- 验收用例要覆盖“导入 → 只改已知字段 → 导出”的端到端保真（参照 AIRI 测试覆盖解析层但导出层缺失的教训），以及“未知键在嵌套/顶层/更高 schemaVersion”三种情况的确定结果。

## 4. 对照：注入通道 vs Agent Skills 渐进披露

### 4.1 我们的通道语义（代码事实）

- `INJECTION_CHANNELS = ['static_prefix', 'turn_event', 'tool_receipt']`；`INJECTION_DELIVERY` 把前两者标为 `auto`（随本轮自动进入），`tool_receipt` 标为 `on_demand`（只在调用工具时返回）（`constants.ts`）。
- 模块至少声明一条通道；纯提示词模块没有工具时，不能只靠 `tool_receipt`（`validate.ts`：没有绑定工具却 `inject` 全是 `tool_receipt` 报 `E_INJECT_SHAPE`）。
- `when` 是封闭触发词、触发词数组或 `{all, any, none}` 布尔树；触发词不在 `TRIGGER_VOCABULARY` 即校验失败。是否挂载由宿主按当轮事实确定性规划（`planTurn`），不是模型自选。
- `static_prefix` 在开包时组装，事实固定为 `always` + `speaker_unknown` + 当前停用/未授权，同一启用期内逐字节稳定（`preview.ts` 注释、`style.ts` 的 `staticPrefixParts`）。当轮才触发的模块即使声明 `static_prefix`，本轮也不会进前缀，要等重新开包（`preview.ts` 显式警告）。这是为 KV 缓存稳定（ADR-0004）。
- `turn_event` 随当轮来信进入附注，不写系统前缀、不单独唤醒（`turn.ts`）。
- `humanlike_list` 按当前规划返回可用能力（模块行 + 工具行 + 权限/授权状态 + 不可评估/待授权原因），是工具回执，不是启动时自动进入上下文的全量元数据（`world.ts` 的 `listPack`）。

### 4.2 对照

| Agent Skills 阶段 | 最接近的我们 | 是不是同一机制 |
|---|---|---|
| 1. Metadata：启动时加载所有 skill 的 `name`+`description`（约 100 tokens） | `humanlike_list` 的模块/工具目录、工具描述与权限状态；预览里的目录成本基线。注意：它是模型调用时返回的回执，不是启动时自动注入全量描述 | 不是。若未来给模块/包加 `description`，可以更像“可发现元数据”，但仍由 `list` 按需取；目前没有启动时全量描述。 |
| 2. Instructions：激活时加载完整 `SKILL.md`（建议 <5000 tokens） | `when` 命中并挂载后，按 `inject` 走 `static_prefix`（开包期稳定）或 `turn_event`（当轮附注）的模块正文 | 部分。目标相同（按需加载正文），但激活由宿主封闭触发词决定，不是模型读描述自选；`static_prefix` 的组装时点服从缓存稳定，不随本轮触发词变。 |
| 3. Resources：按需读取 `scripts/`、`references/`、`assets/` 等资源文件 | `tool_receipt`：调用工具时返回的详细正文/数据；工具与授权是前置（必须声明工具、通过授权） | 部分。都是“用时才取”，但我们是工具回执通道，绑定 `humanlike_exec` 与授权/预审实现；不是任意模型直接读文件。 |

**结论：同属“渐进披露”的目标（别把全部内容前置、按需要给更多），但不是同一原则/契约。** 可借的是三层的成本口径与“元数据—正文—资源”的分层表达，以及 `description` 的写法；不可借的是“模型凭 description 决定激活”和“模型直接按需读资源文件”。我们的 `when` 是确定性宿主触发，`static_prefix` 是缓存稳定性约束，`tool_receipt` 是工具+授权约束；这三件事不能压成 Skills 的三阶段。

## 5. 对照：promptfoo 格式 vs `tests/cases.yaml`

| 维度 | 我们的 `tests/cases.yaml` | promptfoo YAML |
|---|---|---|
| 被测对象 | Playbook 声明本身：`validatePack` 错误码、`planTurn` 挂载/跳过/通道/注入正文、静态可复算的运行时子集 | LLM/prompt/provider 的输出（矩阵：providers × prompts × tests） |
| 输入 | `input.facts`、`disabledModules`、`unauthorizedModules`、`text`/`sender`/`sessionKey`/`tool` 等；`fixture` 是壳真实状态 | `vars`、模板变量、prompt 文件 |
| 断言 | 封闭词表的协议键：`mounted`、`skipped`、`channels`、`injected`、`injectedText`、`validationCodes` 等；`expect` / `forbid` 对称 | 开放类型 `equals`/`contains`/`is-json`/`similar`/`llm-rubric`/`javascript` 等；单条 `threshold`/`weight` 可改变 verdict |
| 静态/运行时 | 词表标注 `static` 与 `runtime`；工坊对 `runtime` 整条跳过并列出键名，不猜语义 | 无此概念；要么真跑 provider，要么自定义代码 |
| 执行边界 | 工坊只跑纯函数，不执行包内代码、不联网 | 会调模型、可跑 JS/Python/Ruby、可联网/红队 |
| 方言 | 包属性 `testsSyntax: closed`（默认）或 `legacy` | 无等价方言 |

**决定：不把 `tests/cases.yaml` 换成 promptfoo 格式。** 理由：

1. 断言键是协议符号，不是自然语言输出匹配；换成 promptfoo 会失去“与 `validatePack` / `planTurn` 共用同一词表”的单一定义，也失去错误码分支能力。
2. 工坊静态闸的安全边界（不执行代码、不联网、纯函数复算）会被 promptfoo 的 `javascript`/`python`/`ruby` 断言与 `transform` 打破。
3. 合规断言需要确定的全过/全不过（`expect` + `forbid`），promptfoo 的 `threshold`（测试级阈值可覆盖单条 verdict）与 `weight` 会稀释必启/校验错误。
4. 已有 `closed` / `legacy` 双档处理旧包。

**可借的形式**：实验回放结果可用 promptfoo 风格的 `metric`、`weight`、`threshold`、`assert-set` 与受限公式 `derivedMetrics` 做**独立于包内合规用例**的汇总；将来如需接外部 CI，做“cases.yaml → promptfoo 配置”的只读导出适配器，并显式标出 `runtime` 跳过项，而不是把原生格式改成 promptfoo。

## 6. 受保护 label 对照：必启模块不可单关 / 必留字段

| 方面 | Langfuse 受保护 label | 我们的必启/必留（借什么、不借什么） |
|---|---|---|
| 机制 | 项目级 `PromptProtectedLabels` 集合；集中函数在创建、改 label、删版本/删 prompt 时检查；新增与移除都查 | 借：**集中守卫函数**，所有写入口共用；对“要移除/关闭”和“要新增/改动”两侧都检查，避免读取后到写入前状态变化漏检 |
| 失败方式 | 抛 403/`ForbiddenError`，错误里列出受保护 label 名；不静默忽略 | 借：**显式拒绝 + 列出受保护项/原因**，走稳定错误码；不静默降级 |
| 依赖 | 移除 label / 删版本前查 `PromptDependency`，有依赖就 CONFLICT 并列出 dependents | 借：**关闭被依赖项前展示影响并拒绝**；对应“撤掉依赖方时不误停共享/用户主动开启的模块” |
| 可解除性 | 拥有 `promptProtectedLabels:CUD`（OWNER/ADMIN）可以改/解除；普通 API key 在策略允许时可改；特殊限制：`latest` 不可设保护（会阻塞创建） | 不借：**必启不可单关不是权限，是协议不变量**；不设管理员例外、不设 API key 例外。只借“别把会阻断正常创建的项设为保护”这一原则（例如别让保护设置导致任何合法包无法生成） |
| 记录 | 受保护集合变更与 label 变更写 audit log（before/after） | 借：工坊记录变更事实（来源、摘要、作者 handle、时间），不写“已获授权”；本地无账号体系 |
| 对象 | label 是可变指针，保护的是“版本的这个标签”不被增删/改指 | 不借“可变指针”语义：我们保护的是模块/字段的结构位置与必启属性；实验基线必须钉 version+digest |

## 7. 会影响协议定稿的未决问题

1. **多来源记录形状**：`derived.parent` 单父如何演进为多来源？建议字段名为 `sources[]`（每项含 `id`、`version`、`digest`、`author`、`credits`、`license`、`homepage`，可再加模块/文件级贡献映射与角色）；是否升 `DERIVATION_FORMAT_VERSION`；单父旧记录如何兼容/迁移。
2. **快照冻结口径**：冻结的 digest 覆盖哪些输入（包文件、面板设置、状态初值、合成对话、fixture、随机种子）？其中哪些属于运行包、哪些只属于工坊实验记录（RFC §6 说实验工作区不是运行包依赖）。
3. **实验工作区记录的归属与版本**：分支定义、变量、模型比较证据、回放结果、采纳/丢弃决定放工坊工作区；是否需要独立 `formatVersion`？是否随导出包携带（大概不）？是否只随工坊备份？
4. **必启/必留集合的声明层与作用域**：写在包内清单还是工坊/壳配置？保护的是模块、字段、还是“模块+字段”组合？谁定义、能否跨包合并时继承？守卫需要覆盖的写入口清单（表单、节点、源码、导入、融合、实验分支、导出、回放后采纳）能否一次定全。
5. **未知键边界与开放容器**：根/模块顶层未知键当前被静默忽略——定稿前选边（拒绝 / 放行 / 移入显式容器）。若加 `metadata` 或 `extensions`，其值类型（建议 string→string 或 JSON，带上限与命名空间）、上限、是否参与摘要、是否可被表单编辑。
6. **前向兼容与兼容分级**：`older/current/newer` 用于 `schemaVersion`、`hostApi` 还是两者？是警告还是阻断？旧版来源包参与混搭时的规则（可读不可写？自动升级？保留原文件？）。版本比较不要沿用 AIRI 的 `parseFloat`，要结构化比较。
7. **指标口径与命名**：`approxTokens`（UTF-8 字节 / 2.2）如何与真实 token 区分命名；回放“耗时”与模型“延迟”是否分开；无真实调用时 `cost` 是否统一显示“未记录”而非 0；模型辅助质量分的模型/参数/输入范围如何记录、如何标记非确定性。
8. **单变量判定与连带差异**：A/B 替换与消融移除的变量如何表示（目标模块/字段/参数）；强依赖导致的连带变化如何列出与判定“不可视为单变量”；必启项被涉及时的报错形态；是否允许“方案可保存但不满足单变量”的标记态。
9. **对比的样本同一性与重复**：基线/候选是否强制同一数据集摘要（Langfuse 跨数据集对比会改变口径）；是否支持 `repeat` 多次回放与聚合方式（均值/中位数/通过率）；数值与分类分数的最小对比类型是否照搬 `BaselineDiff`。
10. **label 是否进协议**：实验分支命名若用 label，是否只在工坊工作区（冻结时解析为 `version + digest`）；保留名规则（`latest` 等）；单用户本地场景下“受保护集合”是协议不变量而非权限表，错误码与文案需定稿。
11. **`description` / `metadata` 是否进清单**：模块/根是否需要作者写的 `description`（发现与目录展示）与开放 `metadata`；若加，如何避免成为第二套触发条件或未知字段后门（触发仍只认封闭词表 `when`）。
12. **promptfoo 导出适配器**：是否需要把 `cases.yaml` 只读导出成 promptfoo 配置给外部 CI；映射哪些断言键、`runtime` 跳过项如何标注、是否允许导出模型辅助断言。

---

### 引用说明

- Langfuse 与 AIRI 引用为本地源码的仓内相对路径；本机绝对路径未写入本文。
- promptfoo、Character Card V2、Agent Skills 引用为公开仓库路径与站点地址；promptfoo 本机无源码，内容按 2026-12-23 拉取的 `main` 文档原文核对。
- 本仓代码事实按 `main` @ `ed0f385` 核对；`validateRoot` / `validateModules` 的顶层未知键行为由代码路径直接读出（未发现遍历顶层键的拒绝分支）。