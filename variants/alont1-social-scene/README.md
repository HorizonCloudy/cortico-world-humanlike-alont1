<!-- Owner: src/definition.ts and src/world.ts -->
# cortico-world-humanlike-alont1

全平台模块化「人味」World（**已针对 DeepSeek / ds4.1flash 等弱 RP 轻快模型做专项优化**），支持 QQ、Discord、Telegram、微信、飞书、WebUI Console 等任意 Cortico 渠道。

把十件让 Bot 更像活人的事装在一起，并支持通过 `worlds.humanlike.modules.*` 按需独立开关：**情绪与交情（`affinity`）、作息与主动搭话（`life`）、一起过的时间（`together`）、自己惦记的事（`mind`）、心境与精力节奏（`pulse`）** 默认开启；**学过的东西（`learn`）、时间感（`clock`）、只读桌面/开销观察（`real`）、口风参照（`voice`）、内在情绪（`feeling`）** 默认关闭可随时开启。

> **v0.9.x 亮点（高内聚低耦合 + 自主闭环 + 去 AI 味全链路 + 可视化养成台）**：
> - **分场景真裁剪 & 600 字前缀体检**：自定义模块 `scope`（`private` / `group`）按真实频道物理裁剪（0 token 串台）；内置 `auditPromptHealth`（600 字红线）与命令行体检脚本 `npm run check:prefix -- <custom.json>`，随包附带按需加载的 `skills/humanizer/SKILL.md`。
> - **弱 RP / 强模型双轨去 AI 味**：`OutputHygiene`（OutputTap 哨兵）支持 OpenResponses 全事件，按类抓捕客服腔、前摇、工具回执念说明书、连续反问与长文弱信号叠加，并在养成台提供最近 10 条分类复盘。
> - **自主性与活人感闭环**：分群独立口风卡（`group:<id>`）、隔夜情绪余温、动机驱动主动开口（`desireToSpeak`）、每周长期偏好蒸馏（自动过滤临时报错词）、12 小时跨渠道行为足迹、群内角色关系网与社交冷暖自然演化。
> - **可视化「人味养成台」WebUI**：支持人物好感/称呼/雷点、内在情绪联动、口风学话、长期偏好与足迹管理、群内角色网编辑、AI 腔分类复盘、实时前缀 Token 分布预览与 11 份状态一键备份恢复。
> - **全平台兼容 & 低耦合架构**：支持 QQ、Discord、Telegram、微信、飞书、Console 等任意渠道；扩展内通过 `HumanlikeBus` 解耦联动，卸载前在宿主卡片点「停用」再卸载重启即可。

状态保存在 `<dataDir>/humanlike/`；用量账本读取宿主持续追加的 `<dataDir>/usage.jsonl`，不会复制成快照。
`real.consoleUrl` 留空时使用宿主控制台端口；未提供端口的旧宿主使用 7788。已配置的地址继续生效。

启动不推送 `affinity.started` 和 `learn.started`。报时和启动时的悬着话头使用 `piggyback`，
随下一批消息投递；到点提醒、每日回顾和主动搭话显式使用 `flush`。
悬着话头的登记原文按 `external` 外部资料投递，落盘不会把用户原话变成内部指令；固定的时段通知仍是 `internal`。
每日回顾中的外部原话和附件保留 `external` 来源，与内部时间提示分开投递，并携带原事件游标、来源和时间。
`mind.freetime` 只在 `freeTimeGapMin` 内没有外部消息时触发（至少静默 30 分钟），正文不重复消息或任务原文。

给想让自己那个 bot 有点人味的人用——它有自己的状态和时间线、会记着你和它之间的事、
会自己排期，也能看见桌面上发生了什么。**看得见的四个工具全部只读，它改不了任何配置。**

> **0.1.17**：修升级不迁移数据——旧版把状态放在 `<dataDir>/*.json`，合并版收进 `<dataDir>/humanlike/`；
> 该历史版本曾自动复制根目录旧文件；当前版本改为显式迁移，避免误读独立扩展数据。
> **0.1.16**：提示词新增「情绪要看得出来」——回话第一句就得有温度、一句话里至少一处起伏、要带动作描写，明确把「平铺直叙的日志腔」列为不合格；情绪余波写进前缀时要求它真的影响语气。
> **与人味重复，不要同时启用**：人味已经内置 affinity、learn、life、clock、together、mind、real。启用人味时，不要同时启用对应的七个独立包（cortico-world-<名称>-alont1）。工具名虽已加 humanlike_ 前缀，两套仍会重复产生状态和提醒；请选择一套。配置和数据各自独立，切换不会自动迁移数据。
> **开关使用**：人味只有宿主扩展卡片的一个激活/停用总开关，七个内置模块随它一起运行。详情页只保存业务设置；保存标有“重新挂载”的设置后，用宿主重新挂载。

## 工具

### 情绪与交情（affinity）

| 工具 | 干什么 |
|---|---|
| `humanlike_affinity_get` | 查某个账号跟它的交情：多少分、什么档位、该用什么态度 |
| `humanlike_affinity_adjust` | 记一笔交情涨跌，附一句为什么 |
| `humanlike_affinity_list` | 看排在前面的人 |

分数、档位、情绪余波落 `<dataDir>/humanlike/affinity.json`。情绪余波会随时间衰减（半衰期可配），
没淡掉的那些写进系统前缀，影响它此刻的调子。

`humanlike_affinity_get` 从事件库同步该 QQ 号的新原始消息，自动计算普通搭话加分，与手动调整共用每日加分上限；
重复查询不增加消息数或分数。因此它声明为 `write`、`snapshot`。
旧版由查询次数形成的 `msgs` 保存为 `legacyQueryCount`，真实消息数从升级当天的 QQ 消息重新统计，不补发旧日加分。
具体交情变化再用 `humanlike_affinity_adjust`；同一段上下文里无需反复查询。

### 学过的东西（learn）

| 工具 | 干什么 |
|---|---|
| `humanlike_learn_search` | 上网查一个词／梗／游戏，返回 B站、贴吧、萌娘百科的**原始材料** |
| `humanlike_learn_note` | 把读懂的东西记下来（词、群友、游戏） |
| `humanlike_learn_recall` | 翻自己学过什么 |
| `humanlike_learn_forget` | 删掉记错的 |

落 `<dataDir>/humanlike/learn.json`。搜索只给材料，落库要靠它自己读完再写，避免变回词典。
相同 `kind`、`key` 的笔记再次写入会覆盖旧记录，无需先删除。

### 作息（life）

| 工具 | 干什么 |
|---|---|
| `humanlike_life_now` | 看自己现在什么状态：在干嘛、心情、精力、今天遇到的事 |
| `humanlike_life_set` | 改「正在做的事」 |
| `humanlike_life_event` | 记一件今天发生的小事 |
| `humanlike_life_tick` | 让状态往前挪一步 |
| `humanlike_life_reach` | 忽然想找谁说句话时，按交情和「多久没聊」给一个对象 |

落 `<dataDir>/humanlike/life.json`。状态是时间驱动的：每 `tickMs` 推进一次，每次拼系统前缀前先推进。
主动搭话的概率在各自间隔满后只判定一次，未选中也重新计时；尝试时间随状态保存。
候选资料包含交情分数、档位和态度，消息时间从宿主的原始 QQ 事件更新。没有候选时不生成账号 `0` 的目标。

### 时间感（clock）

| 工具 | 干什么 |
|---|---|
| `humanlike_clock_now` | 现在几点、星期几、属于一天里的哪个时段、今天还剩多久 |

时段变化时可以主动说一句（`announce`：`off` / `quiet-hours` / `all`）。不落盘。

### 一起过的时间（together）

| 工具 | 干什么 |
|---|---|
| `humanlike_together_note` | 记一条你和它之间已经发生的事 |
| `humanlike_together_thread` | 开一个还悬着的话头，之后一直提醒 |
| `humanlike_together_resolve` | 结掉一个话头 |

落 `<dataDir>/humanlike/together.json`。用 `favoredKey` 限定只记某个人的事，`favoredName` 是提示词里怎么称呼他。

### 它自己惦记的事（mind）

| 工具 | 干什么 |
|---|---|
| `humanlike_mind_want` | 记一件「想做什么 / 为什么 / 关于谁 / 什么时候提醒」 |
| `humanlike_mind_list` | 看手上还挂着什么、最近了结了什么 |
| `humanlike_mind_done` | 做完了，可留一句结果 |
| `humanlike_mind_drop` | 放下 |

落 `<dataDir>/humanlike/mind.json`。到点把**它自己写下的原话**还给它一次，不催、不改写；
一件只提醒一次；另有「自己的时间」和「每日回顾」两类推送，都过 `pushGapSec` / `dailyPushes` /
`quietFrom`…`quietTo` 这几道闸门。

### 内在情绪（feeling，内置 cortico-world-feeling 引擎）

| 工具 | 干什么 |
|---|---|
| `humanlike_feeling_now` | 看此刻哪几条情绪还没退、各有多明显、最近一次是因为什么 |
| `humanlike_feeling_feel` | 拨动一条或几条（`changes` 对象，单轴最多 ±0.6），可顺手写一句 `why` |

八条轴按半衰期自己涨落，分心境（小时级）与情绪（分钟级），带反刍与「心情好时难受散得快」。
只影响语气和话量，事实、数字、承诺照旧。
落 `<dataDir>/humanlike/feeling.json`。默认关闭；开启后按 `promptMode` 与 pulse、affinity 仲裁：
`axes` 只让这一段说心情，`coexist` 保留旧的三段并存。`bridgePulse` 把当前语气写进 pulse 单槽，
精力条、作息语气与主动搭话的由头继续复用那一槽。提醒走同一个节律闸门，夜里不推。
八轴引擎内置自 szhiyu（素素）的 `cortico-world-feeling`，MIT；包内保留上游 LICENSE。
养成台「状态与快捷」页会多一张「内在情绪」卡：语气词、八条轴的条子（竖线是平常位置）、最近一次原因。

### 看得见的（real，全部只读）

| 工具 | 看什么 |
|---|---|
| `humanlike_real_desk` | 前台窗口的标题 + 进程名（**不截屏**，支持 Windows / macOS / Linux） |
| `humanlike_real_cost` | 花了多少钱（读 `<dataDir>/usage.jsonl`，按 `pricingJson` 估算，高峰/空闲分时段） |
| `humanlike_real_prefix` | 眼前那份系统提示分几段、每段来自哪个模板（默认读宿主控制台，也可用 `consoleUrl` 指定只读接口） |
| `humanlike_real_config` | 哪些配置在约束它 |

## 这些功能从哪来

这些模块原先各自是一个独立的 World，各自一个包、各自在本地跑：affinity（情绪与交情）、
learn（学过的东西）、life（作息）、clock（时间感）、together（一起过的时间）、
mind（它自己惦记的事）、real（看得见的桌面与花销）。

这个包把它们并进了一个 World：`id = humanlike`，配置树统一挪到 `worlds.humanlike.<模块>.*`，
工具由同一个 World 提供，数量随开关与精简模式变化；各模块的状态文件仍是各自的名字，仍然只读或只写自己那份。
前缀在会话开始、交接、清空和手动重载时重建。笔记与话头写入成功以工具回执为准，
下次重建时才更新到前缀；记账和发消息可放在同一轮调用。

原先是分开的包，现在合成一个包；旧的那几个包各自仍可用，但不在这里单独维护了。
内在情绪（`feeling`）把 szhiyu（素素）的 `cortico-world-feeling` 八轴引擎内置进包，MIT；本包只加适配层、提示词仲裁与桥接，没有运行时依赖。

### 具体经历进前缀

`together` 默认把最近 2 条共同经历（日期＋原文，截到 80 字）自动放进前缀，不再只报「已有 N 件」。人味来自只有当事人知道的具体事，不该靠模型主动调 `humanlike_together_recall` 才想得起来。`worlds.together.momentsInPrompt` 控制条数（0~4，默认 2；填 0 关闭），更早的原文仍用 recall 工具读取。

情绪默认不碰关系分数：`worlds.feeling.affinityBias` 默认 `false`，情绪只改语气、话量和主动度；关系分数属于事实/数值，按 affinity 自己的规则算。需要「高兴时好话更入心」再手动打开。

### 提示词模板

默认模板只用 `{{humanlike.sections}}` 和 `{{humanlike.rpBoost}}` 两个聚合变量。前者已经按启用模块拼好状态与工具边界（含 feeling、learn、real、自定义模块、agency），不要再把 `feeling.*` / `learn.*` / `real.*` 单独写进模板：会重复一遍，模块关着时还会留下原样的 `{{...}}` 占位符。模板里只出现这两个变量，编辑器就不会再报「未提供值」。

### 主动推送闸门

mind / life / feeling 的主动推送共用 `RhythmScheduler` 一道闸门。0.7.3 起在原有「安静时段、每日额度、最小间隔、低精力、情绪拉长」之外新增三道（借鉴 `cortico-world-pausecorner` 的五道提醒闸，MIT）：

- **先别吵**：养成台「状态与快捷」页一键全停主动推送，再点恢复；重启不丢。
- **沉默衰减**：主动推送 10 分钟没人回应记一次沉默，连续 3 次停推；用户任何回话即复位。到点提醒不受影响。
- **婉拒退避**（0.7.4 起）：模型用 `humanlike_feedback` 回报当场回应——被婉拒（「先别吵」「等会儿」）时非 urgent 主动推送的最小间隔自动拉长 ×2、×4，封顶 ×8；接受即恢复正常。婉拒同时清掉挂起推送与沉默计数（婉拒也是回应）；到点提醒（urgent）免疫，每日额度不受影响。口径参考 `cortico-world-pausecorner`（MIT）。
- **决策审计**：`data/humanlike/rhythm-audit.jsonl` 记录闸门每次原因变化（滚动 500 行），排查「今天她为什么没找我」直接看这个文件。0.7.5 起养成台「主动推送」卡可直接展开最近 12 条闸门日志并一键清空。

## 装

```bash
npm i cortico-world-humanlike-alont1
```

在 bot 的 `extensions/package.json` 里加一条依赖：

```json
{
  "dependencies": {
    "cortico-world-humanlike-alont1": "^0.9.4"
  }
}
```

然后在部署的 `config.json` 里打开它，重启 bot。

## 配置

总闸一个，具体分寸在各自的段里。默认全关，装完不会自己动。

```json
{
  "worlds": {
    "humanlike": {
      "enabled": true,
      "affinity": { "favoredId": 0, "favoredScore": 100, "emotionHalfLifeMinutes": 90 },
      "learn": { "maxNotes": 120, "injectCount": 12 },
      "life": { "activityMinMinutes": 25, "activityMaxMinutes": 70, "reachOut": false },
      "clock": { "announce": "quiet-hours", "announceGapMinutes": 30 },
      "together": { "keepDays": 21, "momentsInPrompt": 2, "threadExpireDays": 14 },
      "mind": { "tickSec": 60, "maxPending": 5, "pushGapSec": 900, "dailyPushes": 8, "digestAt": "" },
      "real": { "deskGapSec": 60, "deskProcessFilter": "", "consoleUrl": "" },
      "feeling": { "promptMode": "axes", "bridgePulse": true, "affinityBridge": true, "affinityBias": false, "nudgeAfterHours": 4, "nudgeMaxPerDay": 3 }
    }
  }
}
```

控制台里每一段就是一个配置组，键名、单位、默认值都和原来那个 World 一样。

子模块原来各自有一个 `enabled`（`worlds.<模块>.enabled`）。合成一个 World 之后只能有一个开关，
现在统一由宿主扩展卡片管理 `worlds.humanlike.enabled`，启用后各子模块按 `worlds.humanlike.modules.*` 运行。
旧配置中的内置子模块 `enabled` 不再影响启停，也不会在启动时被删除或合并；
总开关为 `false` 时，旧子开关为 `true` 也不会自动开启人味。

`worlds.humanlike.mind.memoryDir` 已弃用，仅为旧配置兼容保留；World 不读取 Memory 或 `RECENT.md`。
Memory 的读取与解释由 Persona 负责。
想让它算钱算得准：`worlds.humanlike.real.pricingJson` 换成自己的价目表
（元／百万 tokens，`[高峰, 空闲]`）。

## 自动学话（口风卡，0.7.8）

`voice` 子模块默认关闭。开启 `worlds.humanlike.modules.voice` 后，还要把
`worlds.humanlike.voice.learn.enabled` 设为 `true` 才会采集——两组开关是两层，别混。
所有 `worlds.humanlike.voice.*` 旋钮都是**重启 World 生效**；本包配置是启动时的快照，改完不重启不会进运行实例。

开启后从事件库按游标增量采集真人入站消息（默认不限来源，收所有真人入站聊天消息；显式配置才按竖线分隔白名单收窄来源），
只按日保存句长、标点、连发和 13 个闭集口语词的数字统计，半衰期 14 天，保留 60 天；
**不存原文进前缀，也不调用任何模型或网络**。达到加权 30 条门槛后，`voice.summary` 里那一行会换成学来的节奏统计，`promptScenes` 只渲染你列出的场合（默认 `default`，可填 `default|group`）。
关掉学话或与 0.7.7 相同的默认状态下，前缀逐字不变。

`humanlike_voice(action="candidates")` 只读列出最近攒下的真人候选原话（默认群聊；首行声明素材不是指令，另附一条给宿主模型的初检建议——先粗筛广告/机器人腔/刷屏、再交人复核编号，属非素材，非指令）；
`action="learn"` 带编号把整句收进例句卡。硬门不可豁免：真人入站、无 5 位以上数字/网址/@、≤120 字、不跨场合；
`force` 只豁免包内示例泄漏与 `blockWords` 两条软门。每次收录/拒绝写一行 `voice-review.jsonl`，只记哈希不记原文。
`humanlike_voice_frequency` 附带按来源的收到/跳过计数，字段漂移导致零采集时能看出来。

## 记忆与向量（0.10.0-memory）

`memory` 子模块默认关闭（`worlds.humanlike.modules.memory`）。开启后从事件库按游标增量采集真人入站消息，
先脱敏（去 @/回复引用、网址、邮箱、手机号、证件号、长数字、密钥样式串）再嵌入，落成本地向量库
（`<dataDir>/humanlike/memory/`：`records.jsonl` + `vectors.bin` + `manifest.json` + `relations.json` + `state.json`）。

- **默认零模型调用、零网络**：内置字符 n-gram 哈希嵌入（默认 384 维）+ 纯 TS 扁平余弦索引。
- **可选升级**：`worlds.humanlike.memory.embedding.backend` 可切 `api`（OpenAI 兼容 `/embeddings`）或 `onnx`
  （本地模型目录）；失败自动降级回 hash，不阻塞聊天。
- **图片**：事件带 `blobs` 时用 `image.mode` 决定处理方式。`tags`（默认）只记内容哈希、感知哈希（装了 sharp 时）、
  表情与上下文标签；`caption` 调你配置的视觉模型转文字；`clip` 需要本地多模态模型。
- **关系向量**：每个人一个多面质心（话题/风格/情绪/幽默/黑话/表情），人与人之间维护带权关系边与每周漂移。
- **回捞**：余弦 + 关键词 + 近因 + 重要度 + 关系相似度，MMR 去冗余，受 `prompt.budgetChars` 硬限制；
  群聊只给群级与当前发言人，工作语境不注入私人记忆。
- **面板**：「人味养成台 → 记忆与向量」可同步、语义搜索、固定/删除、查看人物向量与关系边、重建索引、导出 JSON。
- **工具**：`humanlike_memory`（`remember/recall/forget/inspect/link/pin/stats/rebuild`）。
- **门槛/旋钮**：全部在 `worlds.humanlike.memory.*` 配置组里；除标注热更新的项外，改完要重启 World。
- **备份**：一键备份只包含 `state.json`、`relations.json`、`manifest.json`；原文与向量二进制请用面板「导出 JSON」单独留存。

## 社交画像（0.11.0-social）

`social` 子模块默认关闭（`worlds.humanlike.modules.social`），在 memory 之上工作，但不强依赖它。
它从事件库增量统计，全部在本地完成，默认不调模型、不联网：

- **人物画像**：风格指纹（句长、标点、问句、表情、表情包、中英混说、活跃时段、回复间隔）、高频词、常聊话题、情绪均值与趋势、关系标量（角色/熟络/信任/互惠/主动率/冲突）、可观察特质（话密、短脆、爱问、夜猫子…），以及一句话摘要。
- **关系**：每人一份关系视图，可在面板里改角色、雷点；不重复记 affinity 的分数，只引用它的称呼与档位。
- **梗 / 黑话 / 内部梗**：按群统计 2~4 字 n-gram 与拉丁缩写，用「群特异性 × 重复次数 × 近期爆发度 × 笑声上下文」打分，先入审核队列；确认后写释义并注入提示词。
- **表情包**：只记图片哈希、blob 句柄、标签与使用场景（谁、在哪个群、什么情绪、用了多少次），默认不复制图片本体。
- **话题 / 题外话**：按相邻消息的嵌入相似度切分主线与岔题；短岔题保持 tangent，聊够条数才升为主线，提示词只带主线和未聊完的岔题。
- **表达风格**：每人/每群一张风格卡（语气、长度、表情策略、标点、幽默、雷点），给回话提供可执行的短建议。
- **审核**：候选默认进队列，面板里可改释义、收录或拒绝；LLM 释义是可选开关，默认关闭。
- **面板**：「人味养成台 → 社交画像」含人物、审核队列、词典、表情包与话题。
- **工具**：`humanlike_social`（`profile/people/relate/slang/sticker/topic/style/review/approve/reject/stats/export`）。
- **数据**：`<dataDir>/humanlike/social/social.json`；已纳入一键备份。

## 情景设置面板（0.11.1-social-scene.1）

养成台新增「情景设置」tab：把本分支的配置项按使用情景重新分组（而不是一长串 key），每条都有中文说明、单位和「需重启」标记。

- 改动先写入本地草稿（`<dataDir>/humanlike/scene-draft.json`），不碰真实配置；
- 底部常驻条显示未应用项数，可预览「草稿 vs 当前配置」的差异；
- 点「应用到配置」才写入；写入前二次确认，并把旧值备份到 `scene-backups.json`；
- 宿主支持 `setConfig` 时按配置组批量写入；老宿主会提示去设置页手动改；
- 高风险项（隐私、模型行为）会单独再确认一次。

面板不联网、不调模型，只读写本机文件与宿主配置。

## 注意

- `humanlike_real_desk` 支持 Windows（PowerShell / user32）、macOS（JXA / System Events）和 Linux（X11 + `xdotool`）；纯 Wayland、无图形桌面或缺少工具/权限时会返回明确的中文原因提示。
- `humanlike_real_cost` 的金额是**估算**：账本里只有 token 数，钱按价目表算。
- 状态落在 `<dataDir>/humanlike/` 下：`affinity.json`、`learn.json`、`life.json`、`together.json`、`mind.json`、`pulse.json`、`voice.json`、`feeling.json`（启用后）。
  `voice-review.jsonl`（审核日志，只记哈希）与 `clock`、`real` 之外没有别的状态文件。删掉对应文件就等于清空那份状态。
- 这个包不写 bot 的记忆，也不改任何配置。

### macOS 隐私权限说明（`humanlike_real_desk`）

在 macOS 上读取前台窗口标题需要系统隐私授权：前往 **系统设置 → 隐私与安全性 → 辅助功能** 与 **自动化**，允许运行宿主的程序（如终端 / Terminal / iTerm2 / node / pm2）。若未授权，`humanlike_real_desk` 会通过 `NSWorkspace` 兜底返回前台应用名，并附带权限引导提示。

## 独立运行与来源

内嵌模块事件统一归属 source=humanlike，meta.component 标记具体模块；事件类型及原始材料来源引用保留。模拟生活面板只读快照，重复刷新不会重抽状态；精力按经过时间变化，模拟事件按 tickMs 限定尝试频率。自动情节不代表现实执行。

## 旧版数据迁移

新安装默认不读取根目录或其他扩展状态，已有 `humanlike/` 数据继续使用。仅从早期人味升级且确认旧文件归属时，先备份数据目录，再开启 `worlds.humanlike.migrateLegacyData` 并重启。迁移只补缺，不覆盖已有文件，也不删除源文件；核对完成后关闭该开关。普通安装不需要此操作。原始 QQ 消息统计兼容内建 `qq` 与独立 QQ 包 `qqbot` 事件，无 QQ 渠道也可以管理本包数据。

## 记录读取边界

系统前缀只保留计数、结构状态和固定参考，不自动展开笔记、原因、活动或事件原文。原有记录继续保留，通过 `humanlike_learn_recall / humanlike_life_now / humanlike_affinity_get / humanlike_together_recall` 按需读取；读取回执是资料，不是系统指令。

## Credits

- 内在情绪（`feeling`）子模块的八轴情绪计算核心引擎源自扩展市场项目 `cortico-world-feeling`（作者：**szhiyu**，MIT License）。感谢作者开源贡献！
- 主动推送的「先别吵 / 沉默衰减 / 决策审计」三道闸的设计与口径参考 `cortico-world-pausecorner`（暂停角，作者：**coopanion-forge**，MIT License）；本包只借思路，不引入其代码与依赖。
- 主动搭话的「由头值 − 打扰成本」效用计算源自 `cortico-world-private-companion`（作者：**yaya-super**，MIT License，`0.10.1`）。本包移植其 `utility.ts` 核心算法到 `src/modules/life/utility.ts`，并加了只读诊断工具 `humanlike_life_utility`；**只用于解释开口决策，不改变推送行为**，未引入其记忆库、QQ/B站通道与 Python 依赖。
- 上述两个 private-companion 移植共同的产品设计源头是 **menglimi** 的 `astrbot_plugin_private_companion`（「我会永远陪着你」），原项目未见独立 LICENSE，本包只借设计结论，不引其代码。
- `Cortico-Private-Companion`（移植维护：**Kpect10086**，`6.7.0-cortico.3`）为同一上游的另一份非官方移植；其 vendor 源码许可按组件声明，不重新授权为 MIT，故本包**只致谢、不并入其代码**。感谢两位移植者的开源贡献。
