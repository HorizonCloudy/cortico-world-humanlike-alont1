# 人味 World 变体差异报告

> `variants/` 目录已从 main 移除：文中路径可在远端 `variant/` 开头的分支或 git 历史里查看。按目标形态合成的草稿包见 `packages/cortico-world-humanlike-remake/packs/humanlike-unified/`。

- 基线：`cortico-world-humanlike-alont1` 0.9.4（`package/`）
- 变体：`variants/` 下 10 个包（0.10.0 → 0.14.1），另有 `variants/packages/` 里的发行压缩包，以及 `cortico-world-humanlike-ffahub-d467035.zip`（0.7.7 构建，经验书库线，见第 9 节）
- 方法：只读对比源码与文档，未执行包内任何代码；`dist/` 与 `describe.json` 未展开分析
- 证据标记：**[核实]** 源码/文档直接可见；**[未核验]** 未能确认

## 1. 概览

所有变体都沿用同一个包名 `cortico-world-humanlike-alont1` 和同一个 `cortico` 块（`kind: "world"`、`api: 6`、tags：im / qq / internet / companion / memory / internal-state / sensitive-data / high-cost）。它们不是一条累积版本线，而是 **0.9.4 之上的五条并行功能分支**，每条分支再拆成「基础版」和「含情景设置面板版」：

| 分支 | 基础版 | 情景面板版 | 核心差异 | 新增/改动模块 |
| --- | --- | --- | --- | --- |
| 记忆与向量 | 0.10.0-memory.1 | 0.10.1-memory-scene.1 | 本地嵌入、向量库、混合召回、关系向量 | 新增 `memory` |
| 社交画像 | 0.11.0-social.1 | 0.11.1-social-scene.1 | 在记忆之上加人物画像、关系标量、梗审核、表情包、话题、风格卡 | `memory` + 新增 `social` |
| 情绪深化 | 0.12.0-emotion.1 | 0.12.1-emotion-scene.1 | appraisal 归因、Gross 调节、按人分账、情绪记忆检索 | 深化 `feeling` |
| 语料与提示词 | 0.13.0-corpus.1 | 0.13.1-corpus-scene.1 | 三种导入、RAG-lite、口风统计、梗词挖掘、角色卡与世界书 | 新增 `corpus` |
| 按模型自动优化 | 0.14.0-humanizer.1 | 0.14.1-humanizer-scene.1 | 逐模型 AI 腔指纹、家族档案、一行校准提示 | 新增 `humanizer` |
| 经验书库（另一条线） | 0.7.7-ffahub | （无） | 跨 Bot 分享口风经验稿：World 内建书库客户端 + 独立审核服务 | World 内建 `books` + `service/` |

`-scene` 后缀的增量在五条分支上完全相同（见第 8 节）：只多一个「情景设置」面板、`docs/`、`studio.sceneAction` 和相应测试，不改任何核心算法。

## 2. 记忆与向量 · memory（0.10.x）

新增目录 `src/modules/memory/`：`config.ts`、`embedding.ts`、`vector-store.ts`、`retrieve.ts`、`relationship.ts`、`pipeline.ts`、`redact.ts`、`image.ts`、`types.ts`、`world.ts`、`index.ts`、`ENV_PROMPT.md`。

**嵌入后端** [核实]
- `hash`：默认，FNV-1a 特征哈希，384 维，零依赖。
- `api`：OpenAI 兼容 `/embeddings`，最多 3 次重试。
- `onnx`：动态导入 `onnxruntime-node`，仅支持 WordPiece `vocab.txt`，均值池化。
- `auto` 依次探测 onnx → api → hash；`EmbeddingService` 带 2000 条缓存，失败永远回落 hash。

**向量库** [核实] `memory/records.jsonl`（元数据）、`memory/vectors.bin`（向量）、`memory/manifest.json`（清单）；检索用扁平余弦相似度 + top-k 最小堆。

**混合召回** [核实] `retrieve.ts` 的权重是 `余弦 .5 · 近因 .15 · 重要度 .15 · 关系 .1 · 关键词 .1`；BM25 补召回阈值 0.15；候选池 `max(50, min(400, k*20))`，低于 `minScore` 丢弃，再 MMR 去冗余取 top-k。默认 `topK=8`、`minScore=0.2`、`halfLifeDays=30`、`mmrLambda=0.7`。

**关系向量** [核实] 每人一组「多面质心」（style / topics / emotion / humor / slang / stickers），加上成对关系边，落盘 `memory/relations.json`；EMA 更新，周快照算漂移 `1 - cos(now, snapshot)`。

**其他** [核实] 入库前脱敏（密钥、邮箱、网址、证件号、手机号、长数字）；图片默认只存标签，可选 `caption` 调视觉模型；`pipeline.ts` 做分词、启发式重要度、半衰衰减、BM25-lite 和提取式聚类摘要。

**配置与工具** [核实] 工具 `humanlike_memory`，动作 `remember | recall | forget | inspect | link | pin | stats | rebuild`。主要配置：`embedding.backend=auto`、`model=hash-v1`、`dim=384`、`retrieval.topK=8`、`prompt.budgetChars=480`、`privacy.storeRawText=true`、`retentionDays=180` 等（`config.ts:72-91`）。

**注意** [核实] 图片 `clip` 模式只有配置项，`embedding.ts` 里没有对应后端，实际返回空向量。

## 3. 社交画像 · social（0.11.x）

`memory` 模块与 0.10.x 逐字节相同；另外新增 `src/modules/social/`：`analyze.ts`、`config.ts`、`types.ts`、`world.ts`、`index.ts`、`ENV_PROMPT.md`。

**人物画像** [核实] 统计句数、平均字数、短句/问句/感叹/省略号/无标点/表情/表情包/颜文字/中英混说/复读比例、24 小时活跃桶、中位间隔；再叠高频词、表情、话题、情绪 EMA、关系标量与可观察特质。置信度 `min(1, msgCount/50)`。

**关系视图** [核实] 这里是「每人一份关系标量」：`role / intimacy / trust / reciprocity / initiativeRatio / conflict / sharedTopics / unresolved`（`types.ts:41-51`），不是 memory 那种成对 `RelationEdge`。

**梗 / 黑话** [核实] 2–4 字中文 n-gram + 2–8 位拉丁词，按周分桶；群特异性 `count/(count+其他群同词+1)`，爆发度 `本周/周均`；特异性 ≥0.5 且爆发 ≥1.5 才进候选。候选进入审核队列，人工 `approve` 后才成为词条，**只有 approved 词条进提示词**。可选 LLM 释义默认关闭，结果只写待审建议；`autoApprove` 默认关闭，开启也只对置信度 ≥0.85 生效。

**表情包** [核实] 按内容哈希聚合句柄、mime、标签、使用人、场景、情绪；默认不存像素（`sticker.storeThumbnails=false`）。

**话题与风格** [核实] 256 维 hash 嵌入，与未关闭话题做余弦比较，低于 `shiftThreshold` 就切新话题；岔题累计到阈值升为主线。风格卡由比例阈值生成「语气 / 长度 / 表情 / 标点 / 幽默 / 雷点」。

**配置与工具** [核实] 工具 `humanlike_social`，动作 `profile | people | relate | slang | sticker | topic | style | review | approve | reject | stats | export`。状态在 `social/social.json`；开启缩略图时另写 `social/stickers/<hash>.bin`。

**注意** [核实] 「解释需审核」只对梗/黑话释义成立；人物和群的模板摘要、风格提示直接注入，不经审核队列。`windowDays`、`burstWindowDays`、`decayDays`、`windowSize` 这几个配置键在代码里没有被读取。

## 4. 情绪深化 · emotion（0.12.x）

没有新增模块目录，而是改 `src/modules/feeling/`：新增 `affect.ts`（403 行），改动 `config.ts`、`links.ts`、`world.ts` 和根 `src/world.ts`。

**Appraisal 归因** [核实] Scherer-CPM 风格五分：`novelty`、`pleasantness`、`goal`、`coping`、`norm`，加 `agency`（self / other / situation）、OCC 风格中文标签（惊喜 / 受用 / 满意 / 恼火 / 受伤 / 懊恼 / 失落 / 反感 / 意外 / 平常）、建议的 Plutchik 轴增量（封顶 ±0.6）和 `confidence`。全部基于关键词启发式，不调模型。

**Gross 调节** [核实] 选一种策略：`reappraisal`（反刍 + 负价）、`suppression`（愤怒/厌恶主导）、`attention`（悲伤/恐惧 + 低唤醒）、`expression`（正价 + 高唤醒），否则 `none`。只记录并写一行提示，**不改变情绪数值**。

**按人分账** [核实] 每人 `{valence, trust, irritation, comfort, samples, at, lastWhy}`，存 `feeling-affect.json`；半衰期默认 3 天，EMA 系数 `clamp(1-decay, 0.08, 0.5)`；最多 200 人（按样本保留前 40），至少 2 条样本才渲染。与 `affinity` 的关系分是两套数据。

**情绪记忆** [核实] 笔记 `{id, at, text≤160, personId, label, valence, arousal, axes, salience}`，上限 500 条。检索评分：情绪匹配 .35 · 同人 .2 · 唤醒 .15 · 关键词 .15 · 近因 .1（30 天半衰）· 显著度 .05，分数 >0.35 保留，k 取 1–10。

**事件同步** [核实] `onTurnEnded` 后 10 秒防抖，从游标增量读事件库（最多 2000 条），只处理外部入站消息；`autoAppraise` 默认关闭，开启后在自己情绪幅度 ≥0.5 时触发，2 分钟最多一次。

**配置** [核实] 新增 7 键：`appraisalOn=true`、`appraisalSensitivity=1`、`autoAppraise=false`、`regulationOn=true`、`personAffectOn=true`、`memoryCouplingOn=true`、`affectHalfLifeDays=3`。无新工具；新增提示变量 `feeling.regulation`、`feeling.person`、`feeling.recall`。

## 5. 语料与提示词 · corpus（0.13.x）

新增 `src/modules/corpus/`：`chunk.ts`、`config.ts`、`ffa.ts`、`importers.ts`、`mine.ts`、`types.ts`、`world.ts`、`index.ts`。

**导入来源** [核实]
- 本地文本（面板走 invoke 传 base64）。
- 在线 URL：只允许 http/https，逐跳校验、拒绝私网/本机地址（除非 `allowPrivateHosts`），限超时、重定向次数与大小，GitHub blob 自动转 raw。
- FFA 工坊：HTTPS Basic 取一次性 ticket，Bearer 拉取，仅 HTTPS 目标，带 SHA-256 时校验，密钥只按名字读取。

**RAG-lite** [核实] `Intl.Segmenter('zh')` + 停用词；按段落/句边界切块（800 字、重叠 120）；BM25-lite 打分归一化；查询取最近 3 条入站消息；topK=3 片段在共享 `budgetChars=600` 里与提示词、世界书、梗词一起注入。

**口风统计** [核实] 最多 5000 行语料喂给与 `voice/learn.ts` 相同的纯函数（`ingestMessages` / `renderLearnLine`），至少 20 条样本，输出一行并缓存。

**梗词挖掘** [核实] 中文 2–4 gram、拉丁 2–8 词；`minCount` + PMI ≥1.2 + 左右邻接熵 ≥0.5，按 `count·min(2,熵)·PMI` 排序；候选分 candidate/approved/rejected，只有 approved（最多 5 个）进提示词。

**角色卡与世界书** [核实] Character Card V1/V2（JSON 或 PNG `tEXt`/`iTXt`，不支持 `zTXt`），转成可停用的 PromptEntry，可设 all/private/group 范围，可内嵌 `character_book`；SillyTavern World Info 保留 keys/content/enabled/constant/order/position，按关键词触发或常驻，最多注入 6 条。

**配置与工具** [核实] 工具 `humanlike_corpus`：`import_text | import_url | ffa_list | ffa_import | list | search | mine | status | forget`。持久化 `corpus/docs.jsonl`（全文）与 `corpus/meta.json`；备份只含 meta.json。模块开关默认关闭（`modules.corpus=false`）。

**注意** [核实] `privacy.optOutPeople` 有配置项和面板展示，但 `src` 里没有运行时消费点。

## 6. 按模型自动优化 · humanizer（0.14.x）

新增 `src/modules/humanizer/`：`tells.ts`、`model-profile.ts`、`world.ts`、`config.ts`、`index.ts`、`ENV_PROMPT.md`；`src/hygiene.ts` 只加了两处：可选回调 `onRoundText(text, hitKinds)`（第 11 行）和每轮记录后的调用（249–252），不改任何纠偏逻辑。

**AI 腔指纹** [核实] `tells.ts` 有 16 条正则特征：破折号、对称否定（不是…而是）、序号清单、结尾总结、客服/谄媚腔、企业黑话、对冲词、句尾括号补充、Markdown 标题/加粗、开场白、一两个字成句、问句结尾、感叹、英文副词、冒号+括号、emoji。同时算字数、句数、平均句长和 `burstiness = 句长标准差/均值`，低于 0.35 标为「句式偏均匀」。

**家族档案** [核实] 15 个模型家族按名字正则匹配（DeepSeek、Qwen、GLM、Kimi、GPT、Claude、Gemini、Llama、Mistral、混元、文心、豆包、MiniMax、阶跃、通用）。`observe` 累加轮数/字数/tell 计数，EMA `α=0.15`（初值 0.15，观测值 `min(1, count/2)`）；每 5 轮或最高 tell 变化时重算提示。`buildHint` 保留权重 ≥0.25 的 tell，取前 `maxTells`（1–6）条，生成一行「最近这个模型的常见毛病：…」并截断到 160 字。

**注入与落盘** [核实] `OutputHygiene` 每轮回调 → `world.ts` 的 `observeOutput` → 档案更新；存 `<dataDir>/humanlike/humanizer/model-profiles.json`，每 3 次观测和 `stop()` 时保存。`envPromptVars` 只在当前场景属于 `scenes` 时注入；工作场景省略。模块默认**关闭**。

**配置与工具** [核实] `autoTune=true`、`minTurns=3`、`maxTells=3`、`promptBudgetChars=160`、`scenes='default|group'`。工具 `humanlike_humanizer`：`status | check | models | hint | reset`。

**注意** [核实] `docs/humanizer-research.md` 是设计论证：它引用了真实外部资料，但结论（「去 AI 味主要是减法」「按模型学权重而非静态提示」「不追检测器」）是作者的综合与假设，没有实验或指标。

## 7. 发行压缩包 · variants/packages

[核实] 目录里是 10 个 `.tgz` 加 1 个 `.7z`。每个 `.tgz` 顶层都是 `package/`，内部版本号与文件名一致，内容与同名变体目录相同，只少了 `docs/` 和 `test/`（因为 `files` 字段不包含它们）。`.7z`（2.86 MB）不是单个包，而是 8 个 tgz 的合集（emotion-scene、social-scene、memory-scene、corpus、emotion、social、memory、corpus-scene）；本机没有 7z 程序，但 Windows 自带的 bsdtar 可以列出内容，解压未执行 [未核验]。

## 8. 共同的 scene 增量（每个 0.x.1 变体）

[核实]
- `src/console/scene-spec.ts`：每个分支自己的配置卡片分组（如记忆分支 `world:humanlike.memory.*`，情绪分支 `world:humanlike.feeling.*`，语料分支 `world:humanlike.corpus.*`，人味分支 `worlds.humanlike.humanizer.*` 等）。
- `src/console/scene-panel.ts`（242 行，各分支**逐字节相同**）：通用渲染器，支持 boolean / select / number / string 控件，每项带「需重启」「高风险」标记；草稿 800ms 防抖写入 `scene-draft.json`，显示与当前配置的差异和未应用计数；只有点「应用到配置」才先备份旧值（`scene-backups.json`，保留最近 20 次）再按配置组调用宿主 `setConfig`；高风险项与整体应用都要确认。
- `src/studio.ts` 的 `sceneAction` 后端：`current | getDraft | saveDraft | clearDraft | backup | listBackups`。
- `src/console/client.ts` 新增「情景设置」页签；`docs/scene-panel.md`（各分支相同，47 行）说明参考项目、草稿→备份→配置的数据流与安全边界（不联网、无 `setConfig` 时提示手改）。

## 9. 经验书库 · FFA Hub（0.7.7 构建）

来源：`cortico-world-humanlike-ffahub-d467035.zip`，解压后目录 `cortico-world-humanlike-ffahub/`，包名仍是 `cortico-world-humanlike-alont1`，版本 **0.7.7**。它与 0.10–0.14 不是同一版本序列：模块仍是基础十个（没有 memory / social / corpus / humanizer），区别在于 World 内建了书库客户端，并且源码里带一套独立的审核服务。

**World 内建客户端** [核实]
- 默认关闭：`worlds.humanlike.books.enabled=false`（`src/config.ts:90`）。
- 工具 `humanlike_books`：`status | switch | search | read | publish | hide`，同时带 read 与 write 标签（`src/books.ts:37-60`）。
- 在「人味经验书库」面板配对 FFA Bot，对本安装分别授权「查阅」和「投稿」；Bot 可在授权范围内自行开关。
- 两个地址：配对走 Hub `https://8.148.13.225:8443`，书库接口 `https://8.137.59.209/humanlike-books/v1/books`（`src/books.ts:20-21`）。
- 配对得到的凭据通过 `storeSecret` 保存：issuer / audience / subject / accessToken / expiresAt / installationId（`src/books.ts:197-203`）。
- 外来经验只作参考，不自动写入口风卡；投稿要人工审核后才公开。

**独立审核服务** [核实] `service/server.mjs`、`admin.mjs`、`admin-cli.mjs`：
- Node 24 + `node:sqlite`；数据库 `/var/lib/humanlike-world/books.sqlite`，`max_page_count=65536`。
- 两个可见性区：待审缓存区（仅投稿 Bot 与审核员可读）与公共区（批准后可查阅）；没有匿名或人类浏览入口。
- `books` 表带触发器：UPDATE 与 DELETE 都会被拒绝，书稿不可改写、不可删除。
- 每个 Bot 每 24 小时最多新增 50 篇；搜索分页每页 5 条。
- 管理员请求用 Ed25519 签名，带时间戳与一次性随机数；作者公钥固定，不跟随 GitHub 自动变更。
- 部署：systemd `humanlike-world.service` / `.socket` + Caddy 片段 + 仅 root 可读的 `/etc/humanlike-world.env`（`AUTHOR_KEY`、`FFA_SECRET`）。

**边界** [核实] 服务端与管理脚本只在源码仓库中存在，不进入 World 安装包（`package.json` 的 `files` 不含 `service/`）。稿件与审计记录不会自动到期，文档明确提示不要提交敏感数据。

**注意** [未核验] 真实 Hub 配对、双 Bot 跨账号可见性、作者签名与撤权需要在线上环境验证；本次只做了代码与文档阅读。

## 10. 交叉观察

- **不是累积线**：只有 social 明确声明「在记忆/向量之上」，并且确实原样包含 memory 模块；memory、emotion、corpus、humanizer 各自相对基线独立。
- **成对发布**：每个功能版本后紧跟一个 patch 级的 `-scene` 版本，算法不变，只多面板与文档。
- **经验书库是另一条线**：0.7.7 的世界本体加一套跨 Bot 的经验分享服务；与 0.10–0.14 功能分支不是父子关系。0.13 的 corpus 变体里 FFA 导入指向同一 Hub 地址，两者共享 FFA 生态，但代码互不包含。
- **默认都偏保守**：新模块（corpus、humanizer、social 的 LLM 释义）默认关闭或需人工审核；图片默认不存原像素。
- **文档与代码的落差**：`docs/` 不在 npm `files` 清单里（发布包不含）；`clip` 图片模式、部分 social 时间窗配置、`optOutPeople` 目前是「声明了但未实现/未消费」。

## 11. 限制

- `dist/console.js`、`describe.json` 未展开分析，面板行为以 `src/console/*` 源码为准。
- 未运行任何变体，行为结论来自静态阅读。
- `.7z` 未解压核对。
- 各变体的 `README`/`CHANGELOG` 自述与代码一致的部分已采纳；自述中的营销性描述（如「全部本地统计」）只在代码能佐证时引用。

## 12. 主要来源

- `variants/alont1-memory/src/modules/memory/{config,embedding,vector-store,retrieve,relationship,pipeline,redact,image,types,world}.ts`
- `variants/alont1-social/src/modules/social/{analyze,config,types,world}.ts`
- `variants/alont1-emotion/src/modules/feeling/{affect,config,links,world}.ts`、`docs/emotion-research.md`
- `variants/alont1-corpus/src/modules/corpus/{chunk,config,ffa,importers,mine,types,world}.ts`、`docs/corpus-import.md`
- `variants/alont1-humanizer/src/modules/humanizer/{tells,model-profile,world,config}.ts`、`src/hygiene.ts`、`docs/humanizer-research.md`
- `variants/*-scene/src/console/{scene-spec,scene-panel}.ts`、`src/studio.ts`、`docs/scene-panel.md`
- `cortico-world-humanlike-ffahub/{src/books.ts, src/config.ts, service/server.mjs, service/admin.mjs, service/README.md}`
