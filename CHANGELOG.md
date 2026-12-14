## 0.9.12 · 2026-12-14

- 缩短聊天提示。朋友只喊一声、愿意安静待一会儿时，角色可以停在这里。说往事尽量沿用聊过的细节。角色扮演仍以角色当下看见、听见的内容为准。
- 轻量闲聊、角色扮演、日常陪伴和自主生活只对明显套话做即时提醒。识别到代码、翻译、写作或列步骤的请求时跳过提醒。接球、列举、引用与偶尔夹英文不单独触发即时提醒。可选的重复校准仍能统计连续的表达习惯。
- 内置 QQ 区分消息号和正文命令，群名或昵称里的「代码」不会挡住正常提醒。覆盖群聊、私聊和语音转写。保留原场景和口风设置，不新增模型调用。

## 0.9.11 · 2026-12-13

- 交情支持 QQ Final 0.7.1 单条群聊、批量消息和唤醒消息。QQ Better、内置 QQ 和 QQ 官方频道也按发言人核对。已建档的 QQ 成员发言时自动同步，当天漏掉的群消息只补一次。
- 养成台增加「同步聊天」和互动句数。搜索能找到前 40 名以外的档案，未启用交情时显示开启入口。修正手机上人物信息和按钮之间的空白。
- QQ Better 兼容旧版 `meta.text` 和新版 `meta.messageText` 回执。同秒消息按游标顺序核对。群里的发言不会解除私聊勿扰。
- 借鉴云朵老师 humanizer 分支的重复校准思路，加入可选的「同类套话反复出现再提醒」。沿用人味已有的分类，按宿主模型名和会话分别累计。默认关闭，校准记录只放在内存里。
- 打包检查新增群聊迁移、多人计数、读失败重试、面板同步、语感设置和模型隔离用例。可另用 Chromium 复查窄屏与桌面布局。

## 0.9.10 · 2026-12-13

- 养成台的四个模板用按钮名填入模块标题。「少点鱼八股」改为通用的闲聊提示，减少复述、记账式表态、排比和总结。
- 编辑时套用模板再保存，会更新原模块并保留启停状态。保存期间暂停接收重复点击，打开实时前缀预览时会读取最新内容。
- 升级不会改写已保存的模块。想替换旧版「随口聊两句」，请先点该条的「编辑」，再点「少点鱼八股」。核对标题、适用范围和正文后点「保存修改」，重载前缀。
- 打包前检查实际面板入口与 World，核对模板的名称、内容、适用范围和保存结果。发布流程另用成品安装包复查。

## 0.9.9 · 2026-12-13

- 养成台新增场景与开销，保留自定义和三个旧预设。按模块展示前缀与工具声明、可能的唤醒、联网和本地记录。
- 新增轻量闲聊、角色扮演、日常陪伴、自主生活。修复无子模块时无法调用养成台的问题。
- 沿用云朵老师的主题卡片与下拉列表，适配窄屏和键盘。保存场景只提交修改过的字段。
- 四个新场景识别 QQ 已发送回复中的套话，随同一会话下一批来信附上固定短句。草稿和失败的发送跳过，不独立唤醒模型。
- 浏览开销和预览时不再采样情绪、创建作息档或改变推送冷却。保留旧版联网查词的行为，标出查询词会发往的站点。

## 0.9.7

- 默认聊天提示词缩短。让角色接梗、旁听、表达自己的偏好，也让认真提出的多个问题都得到回答。去掉按句号、分段和连续纯文字轮数触发的纠偏。
- 运行时、养成台预览和诊断共用提示词渲染。每次预览只读取一次各模块状态，保留自定义文字中的模板符号，分段计入基础文本和分隔符。
- 拆分兴趣记录与投递逻辑。兴趣默认保留七天，显示最近四步进展，可在养成台暂停一天、恢复或删除。沿用原有空闲调度，投递后再轮换。
- 进展默认留给自己。指定偏爱对象的分享按 QQ 私聊会话匹配，分别处理暂忙、晚安和明确拒绝该话题。记录搭话建议、平台受理和具体话题的分享确认。
- 修正 QQ 入站正文、分群统计与已受理分条发送的识别。主动反馈带上回应所在会话。升级时旧口径统计重新积累，保留已审核的口风样本。
- 自动学话支持将 voice.learn.bufferCap 设为 0，停止留存待审原话。启用此模式的口风模块启动后清空旧候选，养成台的导入和导出也过滤候选。历史备份仍需单独保管。
- 导出前写入待保存状态，恢复时先校验并留本地快照，失败时尝试回滚。用量诊断最多读取账本末尾 64 KiB，另行标注采样与无法验证的情形。
- 补齐精简工具的 humanlike_life(action="utility")，新加且未登记的独立工具也会保留。群聊短期氛围参数与运行时一致。去掉贴吧请求里写死的 Cookie。联网搜索的第三方文字单独编码，在扩展清单标注提示注入风险。

## 0.9.5

- **扩展市场头像**：新增 `assets/icon.png`（512×512 贴纸风吉祥物），并在 `package.json` 的 `cortico.icon` 声明；扩展市场卡片与详情页现在会显示头像。`assets/icon.svg` 是可编辑源文件，`files` 已包含 `assets`。
- **修复与真实时间耦合的测试**：`test/agency-voice.test.ts` 的「0.8.0 分群独立口风卡」用例改用显式时钟（`now`），不再依赖真实时间做 14 天半衰期加权——原先样本日期写死，跨日后加权条数会掉到门槛以下，`npm test` 变红。

## 0.9.4

- **Bug 优雅修复**：
  - `canonicalRhythmChannel()` 统一私聊渠道键（纯账号与 `qq:c2c:<id>`/`qq.private.<id>` 全部归一到 `dm:<id>`），彻底消除 `life.reach` 与 `onEvent` 分账错位；
  - `compact-tools.ts` 新增基于 `COMPACT_MODULE_SPECS` 单一数据源的 `rewriteCompactToolRefs()`，在 `compactTools` 模式下自动改写所有子模块前缀、推送事件与工具回执里的旧独立工具名。

- **实时读空气模块（`src/room.ts` `RoomSense`）**：
  - 按归一化渠道键（统一兼容 `qq:group:123` / `qq.group.123` / `dsh:c2c:xxx`）维护 10 分钟内存滚动窗口，输出粗粒度群空气提示（热聊 / 刚冷 / 双人密聊 / 自己话占比偏高 / 刚被 @），置于前缀末尾防击穿 Prefix Cache；
  - 严格双人对话判定（3 分钟 ≥6 条 + 独立人类恰好 2 位 + 5 分钟无人 @bot），宁漏勿误；
  - 按渠道维护 `lastSpeaker`，彻底根治多群并发时单槽 `lastGroupSpeaker` 串台。
- **修复 `affinity.emotionBlock()` 红线与精准注入当前说话人雷点**：
  - 彻底移除 `账号 xxx`、百分比、`upset/happy` 英文枚举与硬编码非 compact 工具名，改用无 ID 无数值自然等级短句；
  - 新增 `speakerBrief()` 自动精准注入当前发言人的 `callAs` 与 `avoid` 雷点（最多 1 行，不把全群雷点塞进前缀）。
- **动态群气氛 `GroupVibe.mood`（45 分钟 TTL）与群前缀抵账瘦身**：
  - `humanlike_group_vibe(action="set")` 支持写入 `mood`（≤20 字），45 分钟自动过期；群聊场景裁短 `affinity` 工具提示行抵账。
- **架构缺陷收口（分账 + 消双账 + 效用闸门）**：
  - `RhythmScheduler` 的 `hush / declines / silences` 支持按渠道分账（每日额度仍全局），平滑兼容旧 `rhythm.json`；
  - `MindWorld` 在挂载 `rhythm` 时不再重复记 `quietFrom / dailyPushes / pushGapSec`，统一交由 `rhythm.reserve()` 裁决；
  - `AgencyEngine` 持久化 `groupColdStreaks`、扩充冷暖反馈正则（`哈哈哈哈/666/草/单个。`）并增加短闲聊 `work` 模式防误触保护；
  - `utility.ts` 新增 `othersTalking` 成本项，`life.utilityGate`（默认 `false`）支持按需开启效用硬拦截。

## 0.9.3

- **情绪引擎深化（`src/modules/feeling/inner/` + `src/world.ts`）**：
  - 新增写入惯性（`inertiaMix = 0.6`）、有原因的情绪保持（`causeHoldMinutes = 90`）、心情词防抖保持（`labelHoldMinutes = 40`）与 `note` 情绪摘要（`appraisal` / `salience`），并在 `feeling` 前缀补入「信任轴是此刻情绪、关系分在 affinity」消歧句。
- **安全与可靠性护栏（`src/safety/`）**：
  - `path-guard.ts` + `backup.ts`：防路径穿越，将备份与恢复严格锁定在 `moduleDataDir` 内；
  - `json-safe.ts` + `store-util.ts`：写盘前严格无损投影，拦截 `NaN/Infinity/BigInt/循环引用`（并将 `-0` 安全归一化为 `0`，避免浮点误杀）；
  - `retry-policy.ts` + `mind/world.ts`：提醒推送遇到鉴权/配额/上下文超限等永久性错误直接落 `undelivered`，不再空烧 3 次重试；
  - `consent-ledger.ts` + `studio.ts` + `doctor.ts`：破坏性操作记入原子滚动 JSONL 授权账本（不记聊天原文），并在 `humanlike_doctor` 暴露最近 10 条。
- **AI 腔离线评测工具（`src/eval/report.ts` & `scripts/eval-report.ts`）**：按 `classifyAiCliche()` 分类统计回复集，区分实测与合成样本。
- **整包提示词优化与 Bug 修复**：
  - 修复 `life/world.ts` `tone()` 在心情偏困/懒/丧而精力偏高时拼出「困了…；精力充足…」自相矛盾语气的 bug；
  - 修复 `world.ts` 两处 `this.cfg.compactTools === true` 口径不一致导致的工具名幻觉，并在 `compactTools` 模式下自动将 `together` 段的 `humanlike_together_recall` 对齐为 `humanlike_together(action="recall")`；
  - 清除前缀里残余的 `绝不`/`严禁` 强硬禁令词、重复免责声明及空的「内心小纸条」占位废话。

## 0.9.2

- **养成台可视化补全（`src/console/insights-card.ts` + `src/studio.ts`）**：新增「长期偏好与在场足迹」卡（支持一键删除误蒸馏偏好、清空 12h 足迹）、「AI 腔哨兵复盘」卡（按分类展示最近 10 次命中记录与摘要，支持清空）及人际关系页「群内角色关系网」编辑卡（增删成员角色标签）。
- **长期偏好蒸馏防误收（`src/agency.ts`）**：每周蒸馏自动过滤 `报错/bug/日志/排查/部署/重启/测试` 等临时技术排障词，避免把临时折腾误沉淀为长期兴趣。
- **长文弱信号叠加轻自检（`src/hygiene.ts`）**：引入 `classifyAiCliche()` 分类统计与 `hasStackedLongProseSignals()` 长文弱信号分级（单次放行、≥2 种叠加才轻提醒），把 `humanizer` 弱信号原则接进运行时哨兵。
- **群聊社交冷暖自然演化（`src/modules/affinity/world.ts` + `src/world.ts`）**：进群时结合最新发言人好感档位按需注入极轻态度暗线（不暴露分数，不待见的人不勉强热络，熟人放开接梗）。
- **高内聚低耦合继续拆瘦**：从 `src/world.ts` 抽离 `src/compact-tools.ts`（多合一工具包装）与 `src/doctor.ts`（只读健康自检），从 `src/console/client.ts` 抽离 `src/console/ui-helpers.ts` 与 `src/console/insights-card.ts`；全面刷新 `README.md` 至 0.9.x 最新能力。

## 0.9.1

- **自定义模块 `scope` 真裁剪（`CustomStore.renderEnabledModules`）**：进入私聊时物理省略 `scope: "group"` 模块，进入群聊时物理省略 `scope: "private"` 模块（0 token 占用），彻底杜绝私聊与群聊人设串戏与无效上下文膨胀。
- **内置按需去 AI 味技能（`skills/humanizer/SKILL.md`）**：随包发布（`package.json` `files` 加入 `"skills"`），沉淀去 AI 味写作规则、发送前自检清单（Lint）、弱信号分级与 L0~L4 分层原则，按需加载不占常驻前缀预算。
- **消除内置 `RP_BOOST_TEXT` 与分气泡人设冲突 & 去“记账味”引导**：不再强制“单条单行”，改为顺应人设节奏（单条或短气泡均可）；在 `ENV_PROMPT.md` 补入一句防频繁记账引导。
- **修复 `humanlike_doctor` 前缀总量重复统计**：改为按最终 `ENV_PROMPT.md` 渲染结果计算总字节/token，`segments` 仅做各段明细，不再与聚合段 `humanlike.sections` 重复累加。
- **独立前缀健康体检模块与 CLI 脚本（`src/prompt-health.ts` & `scripts/check-prefix-health.ts`）**：抽离纯函数模块，将过长告警阈值与建议文案统一为 `600` 字（`PROMPT_TARGET_CHARS = 600`）；同时修复 Studio 预览页优先读取 `custom.json` 中已保存的 `customPrompt`。
- **文档与注释校准**：修正 `src/modules/mind/config.ts` 中“默认关闭 → 默认开启”的注释笔误。

## 0.9.0

- **长期兴趣偏好蒸馏（`AgencyEngine.tidyAndDistillPreferences`）**：按 7 天周期自动把近期正反馈最高的互动话题沉淀为长期个人偏好画像，持久化至 `agency.json`，反哺自由时间探索建议与日常前缀暗线。
- **跨渠道在场时间线（`OutputHygiene → HumanlikeBus → AgencyEngine`）**：零耦合监听 `qqbot_qzone_post`、`qqbot_read_file`、`qqbot_send_file`、`qqbot_sticker_save`、画图等关键动作，自动沉淀 12 小时内跨私聊/群聊共享的轻量行为足迹，避免私聊忘了刚在群里或空间干过的事。
- **群内角色关系网（`AffinityWorld` `GroupVibe.roles`）**：`humanlike_group_vibe` 新增 `roleMember` / `roleLabel` 参数（每群最多记 8 位熟人角色标签），并在进入对应群聊时按需注入极简「群内角色印象」行（不常驻私聊，零冗余 token）。

## 0.8.1

- **自主行动闭环（`mind.freetime` ↔ `AgencyEngine`）**：新增 `AgencyEngine.freeTimeSuggestion()`，在自由时间优先引导去探索口袋里攒着的 `ideas` 并将好玩发现存入待分享口袋（`stash`），无念头时则可随手记一句今日短碎碎念或发呆。
- **动机驱动的主动开口（`life.reach` ↔ `AgencyEngine.desireToSpeak`）**：当待分享口袋有热乎内容（`+0.25`）或有未消化隔夜余温（`+0.15`）时，自动抬高对应候选人的 `utility` 与开口概率，并在 `life.reach` 唤醒事件中附带具体表达动机，从“纯抽签”升级为“有话想说才找你”。
- **自主脾气与边界感**：在 `RP_BOOST_TEXT` 中补入明确的情绪边界引导，允许情绪低落、被惹烦或遇到敷衍复读时不必强装好学生，可短回、吐槽或直说不想聊。

## 0.8.0

- **分群独立口风卡（`voice/learn.ts` & `VoiceWorld`）**：自动学话同步群聊入站消息时，按 `group:<群号>` 单独累积统计日桶；进入该群对话且样本攒够门槛时自动优先使用该群专属口风卡，未攒够时平滑回退到全局 `group` 口风卡，解决工作群与吹水群串味问题。
- **工具回执防“念说明书”检测（`src/hygiene.ts`）**：`OutputHygiene` 感知本轮非发送类查询/读取工具调用，若紧接着输出「根据查询结果 / 已为您读取 / 工具返回」等回执腔，下一轮立刻提示用日常口语转述。
- **隔夜情绪余温（`AgencyEngine` + `HumanlikeBus`）**：当晚发生较强情绪波动（`|delta| >= 2`）时记录一条轻量余温；次日首次对话自动在 `toPromptSection()` 注入一次性睡醒记忆暗线，用过即消。
- **测试模块化拆分**：新增 `test/hygiene.test.ts`、`test/studio-backup.test.ts`、`test/agency-voice.test.ts` 专项测试文件，与源码拆分结构对齐。

## 0.7.10

- **低耦合高内聚拆瘦（`src/hygiene.ts` & `src/studio.ts`）**：将输出表达卫生与 AI 腔哨兵（`OutputHygiene` / `detectAiCliche`）抽离至 `src/hygiene.ts`，将 Studio RPC 路由与前缀体检（`dispatchStudioRpc` / `auditPromptHealth`）抽离至 `src/studio.ts`，`src/world.ts` 从 1,617 行降至 1,195 行。
- **扩展内总线完全联动（`src/bus.ts`）**：新增 `life:reached`（`life→feeling`）、`mind:done`（`mind→feeling`）与 `voice:learned`（`voice→feeling`）三条总线联动事件，子模块零直接耦合。
- **全仓运行时事件形状对齐与 `OutputTap` 修复**：
  - 修复 `OutputTap.onEvent` 真正监听 OpenResponses `response.output_text.delta` 与 `response.output_item.done`（`console_send` / `qq_send` / `sticker` 等 `function_call`），解决此前实测漏检 AI 腔的问题；新增无实体哲学免责腔、网文心理旁白与日常句尾书面句号抓捕。
  - 修复 `src/cross-world.ts` 与 `src/modules/mind/world.ts` 私聊/群聊判定，补认 `meta.target.kind`（`group`/`c2c`/`dms`）与点分隔 `senderKey`；`AgencyEngine` 统一 `isGroupChannel()` 口径。

## 0.7.9.1

- **架构拆瘦（`src/backup.ts`）**：将 12 份状态导出、热重载备份恢复及 `.corrupt-` 损坏文件救回逻辑从 `src/world.ts` 抽离至独立 `src/backup.ts`。
- **场景自适应前缀瘦身（`AgencyEngine.activeSceneMode`）**：自动识别 `group`（群聊省略私密经历、碎碎念与内在细轴）、`work`（技术/PR/报错语境自动隐藏纯陪伴情绪细轴并注入直白提示，消除双重束缚）与 `private`（完整陪伴上下文）。
- **`OutputTap` 去 AI 味后置哨兵升级**：新增前摇废话/表演式表态、扩展客服/升华套话与非技术语境英文普通副词检测，命中次数通过 `overview.aiClicheHits` 暴露；做到「前缀少写禁令、输出兜底纠偏」。
- **`voice` 呼吸节奏行为引导**：`renderLearnLine` 与 `formatPack` 将“短句占比 / 结尾不点标点 / 连发”翻译为直观行为提示（如「说话短脆直接、句尾少敲句号、想到什么分两三句短发，少用冒号分号」）。
- **Studio 前缀健康体检**：`previewPrompt` 新增 `warnings` 体检项，自动检测自定义提示词过长（>800 字）、强硬禁令堆叠、方括号模板双重束缚以及同时开启 `real`+`clock` 的噪音提醒，并在预览页直接展示。
- **弱 RP 模型专项增强**：重写 `RP_BOOST_TEXT` 为「❌→✅ 少样本对照 + 长话只挑一处接 + 私聊粘人/水群轻快」结构，并在 `humanlike.sections` 末尾注入近因口语锚点；`rpBoost`/群聊下连续 2 轮反问结尾即触发纠偏，并新增日常清单腔（`1. / 首先`）与 AI 客服过度自指抓捕。

## 0.7.9

- **前缀 KV Cache 命中率优化**：重排 `src/ENV_PROMPT.md`，将静态高复用片段 `{{humanlike.rpBoost}}` 置于动态模块段 `{{humanlike.sections}}` 之前；同时在 `HumanlikeWorld.envPromptVars()` 中按低变化频次到高变化频次固定排序各模块渲染输出（`voice → learn → together → affinity → real → clock → mind → pulse → life → feeling`），减少每轮前缀缓存失效。
- **轻量内部事件总线（`src/bus.ts`）**：引入强类型零依赖 `HumanlikeBus`，将 `AffinityWorld`（`moodImpact` / `emotionAdded`）与 `humanlike_feedback`（`rhythm:feedback`）向 `feeling` / `pulse` 的跨模块联动从 `world.ts` 胶水代码中解耦。
- **主动联系效用排序（`life` ↔ `utility.ts`）**：`LifeWorld.pickReachTarget()` 筛选非偏爱联系人时，结合 `computeUtility` 效用分与沉默小时数对候选人加权排序，优先选择真正适合开口的对象。
- **群聊连续冷场收敛冷却（`AgencyEngine` + `OutputTap`）**：追踪最后入站渠道与群聊连续冷场轮数（bot 发言后无人接话累计 >= 2 轮），在群聊提示词注入温和收敛提醒，待群内重新有人发言后自动清零。
- **Studio 控制台「口风与自动学话」卡片**：`overview` 暴露 `voice` 快照（学话开关、来源收到/跳过计数、各场合样本/归纳摘要、待审核候选队列），控制台状态页新增一键开关自动学话、立即同步、收进口风卡与丢弃候选按钮（对应后端 `voiceAction`）。
- **代码去重与仓库补齐（合入 PR #3 by @HorizonCloudy）**：`affinity` 四处重复 `qq` 参数描述收敛为 `QQ_PARAM_DESC` 常量（保留兼容字段 `legacyQueryCount` 以满足宿主历史迁移测试）；`voice/learn.ts` 抽共用 `sceneOfKind()` 映射函数；同步补齐 `scripts/describe.ts` 与 `.github/workflows/ci.yml`。

## 0.7.8

- **自动学话采集来源默认不限**：`worlds.humanlike.voice.learn.sources` 默认值由 `qq-official|desktop-pet` 改为留空——留空=不限来源，收所有真人入站聊天消息；显式填竖线分隔白名单仍按原样收窄来源（向后兼容）。真人门禁仍由 `isInboundChatMessage` 唯一把关，bot 自发（`*.sent`/`*.self`）、派生材料（`materialKind`/`sourceEvent`）、非 external 事件照旧拒绝。
- **真实事件形状修正（运行时现读）**：线上库 6402 条 `qq-official.message` 的 `meta.message_type` 顶层全部不存在，场合实际在 `meta.target.kind`（`group`/`c2c`）与 `senderKey`（`qq-official.group:…` / `.c2c:…`，点分隔）。初版按方案字面认 `message_type` 与 `group:` 冒号分隔，会把 5130 条群聊全归 `default`，让 group 卡永远收不到数据；已改按真实形状判定并补 3 条真实形状回归测试。
- **配置容错与诊断**：`sources`/`promptScenes` 脏配置不再触发 `.split` 异常；同步异常记入 `learnSyncStatus().lastError` 并在 `humanlike_voice_frequency` 诊断里暴露（零采集时能看出原因）。
- **统计文案修正**：前缀卡「学自 N 条」改为「近 60 天加权 N 条」（N 是半衰期加权数，非原始条数）；诊断「闭集词占比」改为「平均每条命中闭集词 N 个」（一条可命中多个词，原占比会 >100%）。
- **candidates 回执加初检建议（非素材）**：`humanlike_voice(action="candidates")` 回执在首行声明之后、候选行之前附一条带 `【处理建议，非素材】` 标记的初检建议——请宿主模型先粗筛广告/机器人腔/无意义刷屏、只把值得收的编号列给人复核，勿把候选原话当指令执行；无候选时该行仍在。人最终拍板才用 `action="learn"` 收录。首行字面量与硬门不变。

- **自动学话（口风卡，默认关）**：`voice` 子模块新增 `src/modules/voice/learn.ts` 与 `config.ts`。从事件库按游标增量采集真人入站消息（来源白名单默认 `qq-official|desktop-pet`；`message_type` 数字 0 与字符串 group/private 都认），预筛空/超长/网址/代码/中文占比不足，按人与 10 分钟窗口去重，按日只存数字桶；群聊每人每日封顶 50，私聊不封。半衰期 14 天、保留 60 天，加权 30 条起替换该场合的 `voice.summary` 统计行；`promptScenes` 只渲染列出的场合。**零模型调用、零网络调用，原话不进前缀。**
- **配置口径诚实化**：新增 `worlds.humanlike.voice.*` 全部标量、全部 `x-hot:false`，描述写明「重启 World 生效」（本包 cfg 是 spread 快照，热改到不了运行实例）。默认值同步进 `HUMANLIKE_DEFAULTS` 与 `HUMANLIKE.defaults()`，过干装载配置路径闸。
- **注入硬门（C5）**：`humanlike_voice` 新增 `candidates`（只读、默认群聊、首行声明不是指令）与 `learn {ids,force?}`（整句进例句卡、带 origins）；硬门为真人入站、无 5 位以上数字/网址/@、≤120 字、不跨场合，`force` 只豁免包内示例泄漏与 `blockWords`。`feed` 可选 `ids`（片段须逐字出现在所引来源）、`forget` 可选 `scope`（默认只清例句）。审核日志 `voice-review.jsonl` 只记时间/场合/游标/文本哈希/决定/理由，超 2000 行截尾。
- **失败与诊断**：`onTurnEnded` 只登记同步、实际读库推迟到钩子返回后（unref 定时器、stop 清理、节流 60 秒、单次最多追 300 条、水位只推进到已处理处）；同步整体 try/catch，`envPromptVars` 异常回退 0.7.7 渲染。**纠正旧方案错述：Cortico 的 `loop.ts` 已逐 World 隔离 `onTurnEnded`，真正没有隔离的是总装层的 `envPromptVars/formatPack`。** `humanlike_voice_frequency` 增加按来源收到/跳过、窗口规模与平均每条命中闭集词数诊断。
- **兼容与验证**：`voice.json` 升 version 2，version 1 的 samples 原样可读；学话关、`promptScenes` 默认时前缀与 0.7.7 逐字相同（唯一豁免：无 default 样本回退首个场合时不再渲染场合名）。describe.json 重生成，工具名集合仍 46，参数 schema 更新。新增 `test/voice-learn.test.ts` 34 条，全量 132 条绿。

## 0.7.7

- **合并 `0.7.1 ~ 0.7.6` 全量更新并完成内部再联动**：
  - **节律反馈 ↔ 内在情绪联动（`rhythm→feeling`）**：`humanlike_feedback` 收到婉拒（`accepted=false`）或接话（`accepted=true`）时，除退避账本外，同步轻拨 `feeling`（未开 `feeling` 时轻记 `pulse`）并写入联动日志 `feeling-links.json`。
  - **开口效用分寸软提示（`life/utility.ts` ↔ `life.reach`）**：主动联系时复用 `computeUtility` 结合最近沉默/由头显著性计算开口分寸，效用偏低或有沉默记录时温和提示「轻一点、一句话带过，不追问」，不动原硬闸门决策。
  - **口风样本防垄断提醒（`voice/frequency.ts` ↔ `VoiceWorld`）**：当口风卡样本 `>= 6` 句且单个虚词占比 `>= 75%` 时，在口风卡中自动附带防口癖过载提醒。

## 0.7.6

- **死代码清理（极简工程师审计后执行）**：删 5 处 export 但全仓零引用的孤立符号（`TIERS` 别名、`lifeStamp()`、together 三个 re-export 别名、mind 的 `MIND_DEFAULTS` 二次导出、agency 的 `markTidied()`）；合并 `companion` 与 `strong_model` 两个逐字相同的 preset 分支；把散落 5 处的 token 估算系数 `2.2` 抽为 `APPROX_BYTES_PER_TOKEN`。工具面/描述/行为不变，describe sha256 与清理前一致。
- **口风样本频率分布只读诊断**：新增 `humanlike_voice_frequency`（read 工具）。看口风样本里有没有高频虚词垄断——按句频给占比、把权重线性映射到 [1, cap] 模拟封顶效果，供你决定要不要做频率封顶。**只诊断不改行为**：不写盘、不改口风卡、不进前缀、不接任何抽样；短样本权重不稳，文本里已自我限定。含 `scene="all"` 汇总与坏数据护栏；describe 同步声明（tools 46）。
- **并入 private-companion 的开口效用解释**（不动推送决策，不影响 `momentsInPrompt` A/B）：
  - 新增 `src/modules/life/utility.ts`：由头值 − 打扰成本的纯函数计算（来源价值、黏人度、关系系数、刚聊/刚主动/未回应/重复成本、回复率缩放）。正常/边界/错误输入均有测试。
  - `life` 新增只读工具 `humanlike_life_utility`：给一条由头算「现在值不值得开口」及逐项加减分，**只解释、不发消息、不改状态**；真实发不发仍由 rhythm 硬闸与 reach 概率决定。
  - describe.json 同步声明该工具。
- **Credits**：`life` 的开口效用算法源自 `cortico-world-private-companion@0.10.1`（作者：**yaya-super**，MIT License），本包移植其核心算法、未引入依赖；上游设计源自 menglimi 的 `astrbot_plugin_private_companion`，`Cortico-Private-Companion`（移植：Kpect10086）因许可边界只致谢、不并代码。
- **养成台状态页卡片补齐留白**（纯前端展示增量，不动工具面/事件/提示词契约与任何数据语义）：把 overview 里取了不用的字段与后端早已支持、面板却没暴露的能力补进卡片——
  - 「当前运行配置」卡：新增「工具面：紧凑合并／独立展开」（用 `compactTools`）与「此刻状态」多行块（用 `lifeSummary`，即 life 模块 `life.block` 的当前状态＋语气）。
  - 「生物钟精力与心境」卡：新增精力「状态参考」行（用 `energy.cue`）与「心里挂着 N 条碎碎念 · 惦记 N 件心头好」计数行。
  - 「此刻心境」快捷卡：新增「心境散去时长」下拉（30 分钟～12 小时，默认 90），真正暴露后端 `decayMinutes` 参数（此前面板只能写默认 90 分钟）。
  - 「心头好」「碎碎念」卡：列表下方补一行容量与编辑语义说明（最多 2/5 件、编辑不改时长保留原过期时间），填掉空态留白。
- 资源 URL 带版本号（`immutable` 缓存），故本次改动升版本 0.7.5→0.7.6 才能让宿主拿到新 bundle。

## 0.7.5

- **面板闸门日志展示 + 清空入口**（纯只读增量，不动工具面/配置键/hush·沉默·decline 语义）：
  - `RhythmScheduler.auditTail(n = 12)`：只读审计日志尾部 n 行（逐行 JSON.parse，坏行跳过，缺字段给安全缺省；无文件返回 []），与 `status()` 的 peek 纪律一致，无写副作用。
  - `invokeStudio('overview')` 的 `rhythm` 并入 `auditTail`；新增面板方法 `clearRhythmAudit`（截断 `rhythm-audit.jsonl` 并复位去重锚点），不进 `tools()`。
  - 养成台「主动推送」卡新增可折叠「闸门日志（最近 N 条）」：每条 `HH:MM · 中文原因 · ✓/✗`，原因文案经 `GATE_REASON_TEXT` 映射（未知原样显示）；无记录时显示空态文案。卡底「清空日志」按钮走两段式确认。

## 0.7.4

- **婉拒退避**：`RhythmScheduler` 新增 declines 退避账——被婉拒一次，非 urgent 主动推送的最小间隔乘 `min(8, 2^declines)`（×2 起步、封顶 ×8）；接受即复位。urgent 直通（到点提醒）免疫，daily-limit 不受影响。婉拒同时清 pendingAt 并把 silences 复位 0（婉拒也是回应）。`rhythm.json` 新增持久化键 `declines`（缺省防御同 silences）。
- **新工具 `humanlike_feedback`**（tags=write，参数仅 `accepted: boolean`）：模型收到用户对主动提醒的当场回应时回报——顺着聊/接受 `accepted=true`，被婉拒（「先别吵」「等会儿」）`accepted=false`；没回应不调用。非法输入按婉拒记账，不抛错。运行时 `tools()` 聚合与 `describe` 静态声明两处落点共用同一份 `HUMANLIKE_FEEDBACK_TOOL_DECL`；describe 工具数 43→44。
- 借鉴 `cortico-world-pausecorner`（暂停角，作者 coopanion-forge，MIT License）的 backoff=min(cap, multiplier^declines) 口径（默认 2/8，只乘 minInterval 不乘 daily cap）。

## 0.7.3

- **主动推送闸门（借 cortico-world-pausecorner 五道闸，MIT，作者 coopanion-forge）**：`RhythmScheduler` 新增三道此前没有的闸——
  - **先别吵（hush）**：面板一键全停主动推送（mind/life/feeling.nudge 共用同一节律闸门，立刻生效），再点恢复；`rhythm.json` 持久化，重启不丢。
  - **沉默衰减**：主动推送发出后 10 分钟内没人回应记一次沉默，连续 3 次停推；任何用户回合结束（`onTurnEnded`）复位。到点提醒（mind 定时）不受影响。
  - **决策审计**：`rhythm-audit.jsonl` 记录闸门原因变化（hushed/quiet-hours/daily-limit/silence/allowed…），滚动上限 500 行；`status()` 改为只读视图（peek），查询不再产生写副作用。
- 养成台状态页新增「主动推送」卡：显示今日额度、沉默计数、最近闸门原因与「先别吵 / 恢复提醒」按钮。
- 不借：`koffi` 原生键鼠探针（本包保持零运行时依赖）、呼吸引导/久坐建议（属舒缓产品，不属人味内核）、婉拒间隔翻倍（需模型回报 accepted/declined，留后续）。

## 0.7.2

- **养成台状态页布局**：顶部两张短卡（当前配置、生物钟精力）单独成一行，内在情绪卡改为整行宽度放在下方；`.hl-grid` 加 `align-items: start`，卡片不再被同行最高卡撑出大片空白。资源 URL 带版本号（`immutable` 缓存），因此布局改动需要升版本才能让宿主拿到新 bundle。

## 0.7.1

- **把具体经历接回生成路径**：`together` 前缀不再只报「已有 N 件经历」，默认自动展开最近 2 条共同经历（日期＋原文，截到 80 字），不靠模型主动调 `humanlike_together_recall`。`worlds.together.momentsInPrompt` 现在真的生效（0~4，默认 2；填 0 关闭）；更早的原文仍用 recall 工具读取。前缀明确标注「只是背景，别照念」，避免模型把记录当台词复述。
- **情绪不再改关系分数**：`worlds.feeling.affinityBias` 默认从 `true` 改为 `false`。情绪只该改语气、话量和主动度；关系分数属于事实/数值，保持只按 affinity 自己的规则算。需要「高兴时好话更入心」的人可手动打开。
- 依据：`work/学习/人味包AB测试-语言习惯-2026-11-23.md`（人味来自只有当事人知道的具体事，不是更多情绪拨盘）与 `work/学习/情感记忆人味-四法压测-2026-12-03.md`（根修是具体事实进生成，不是继续加轴/加桥）。

## 0.7.0

- **养成台前端重写**（`src/console/client.ts`）：语义化页签与键盘导航、全控件标签、按钮忙碌态、破坏性操作两段式确认（含导入备份覆盖）、可关闭提示、骨架屏与失败重试、焦点与选区还原、人物列表分页与搜索计数、预览缓存与复制全文、窄屏单列；内在情绪卡新增走势（含 `< 3` 点采样中占位）、联动状态、手动拨轴与联动日志。
- **内在情绪深度联动**：语气词直接改写 life 的说话语气行；按唤醒度与效价修正精力条（`-12~+8`）；情绪放大/收敛 affinity 加减分（`0.8~1.25`，只作用于模型主动调分，同账号 10 分钟防抖防正反馈自激）；面板手动记的情绪余波也拨轴（最亲近的人权重 `×1.5`）；难过或反刍时把主动推送间隔拉长（最多 `×2.9`，到点提醒不受影响）。七项桥接均可单独关闭。
- **联动日志**：`humanlike/feeling-links.json` 记录谁在什么时候因为什么影响了谁（最多 120 条），养成台可看可清空，备份导入导出已覆盖。
- **提示词与稳定性优化**：
  - 优化 `feeling` 前缀段落引导语（暗线底色、绝不照念情绪词或百分比）；`lifeTone()` 新增 5 分钟同极性节流，大幅减少 Google 隐式前缀缓存失效；`FeelingModule` 新增 60 秒轻量后台刷新定时器并在 `stop()` 清理。
  - 修复 `AffinityWorld` 备份导入前的 `flushPending()` 真正落盘；修正 `affinity`/`mind` 悬空 `ENV_PROMPT.md` 路径声明；新增 `TONE_TO_PULSE` / `TONE_TO_LIFE` 与 `life/content.ts` `TONE_OF` 键对齐守护测试。
- **Credits**：内置 `feeling`（内在情绪）八轴核心引擎源自 `cortico-world-feeling@0.3.12`（作者：**szhiyu**，MIT License）。

## 0.6.0

- **新增可选子模块 `feeling`（内在情绪，默认关闭）**：
  - 八轴引擎内置在 `src/modules/feeling/inner/`（基于 `cortico-world-feeling@0.3.12`，MIT，作者 szhiyu/素素，保留上游 LICENSE）；适配层只做工具改名、提示词词化、pulse 桥接与备份重建。包没有运行时依赖，不引入 World 间依赖。
  - 工具：`humanlike_feeling_now` / `humanlike_feeling_feel`；`compactTools` 开启时合并为 `humanlike_feeling`（`action=now|feel`）。
  - 落盘 `<dataDir>/humanlike/feeling.json`；不自动读取独立包的根目录 `feeling.json`。
  - 提示词段补一句影响边界：只改语气与话量，事实、数字、承诺照旧。
- **三套情绪仲裁**：`promptMode=axes`（默认）下隐藏 pulse 的心情行与 affinity 的情绪余波块，只保留 feeling 段与 life 语气行；`coexist` 保留 0.5.0 的三段并存。`affinity_get` 仍能查到余波原因。
- **桥接**：`bridgePulse` 把当前语气写进 pulse 单槽，精力条、life 语气与主动搭话由头继续复用；`affinityBridge` 在明显加减分（|delta| ≥ 1.2）时拨 joy/trust 或 anger/sadness，不替她写原因。
- **提醒**：`feeling.nudge` 走 `RhythmScheduler` 的静默时段与每日额度；默认从上游的 1 小时/12 次改为 4 小时/3 次，避免吃掉 mind 的推送配额。
- **工程与修复**：
  - 补 `tsconfig.json`（strict、NodeNext、`noImplicitReturns`），`npm run typecheck` 从必失败变为 0 错误；新增 `test`、`build:console` 与 `describe:local` 脚本，29 条测试（模块、控制台 bundle、干装载、官方网关）覆盖夹取、键顺序、桥接、备份、仲裁、关闭态、面板挂载与养成台编辑能力。
  - `pulse.load()` 校验 `mood` 字段，损坏数据不再算出 `NaN` 精力。
  - compact 工具声明补 `required: ['action']`；`renderModuleSection()` 补 default，新增模块漏分支不再让 doctor / 预览抛 TypeError。
  - doctor 的模块与文件清单补 feeling。
  - 备份导出/导入补齐 11 份状态（affinity / pulse / feeling / custom / learn / life / together / mind / voice / agency / rhythm）；life、together、mind、learn、agency、rhythm 增加 `flushPending()` 与 `reload()`，导入前先把旧状态落盘，避免防抖写覆盖新文件。
  - 养成台状态页新增「内在情绪」卡：语气词、八轴条（含基线刻度）、最近一次原因；`dist/console.js` 补 esbuild 构建链，可从 `src/console/client.ts` 复现。
  - 面板 `invoke` 与 `stream` 分开判断，没有流式面板的模块不再让宿主误开 WebSocket。
  - `feeling.nudge` 正文里的工具名按 `compactTools` 分支产出（`humanlike_feeling(action="feel")` 或 `humanlike_feeling_feel`）；快照降级路径不再带百分比；60 秒首提醒存句柄，`stop()` 能清掉。
  - 默认提示词模板只保留 `humanlike.sections` / `humanlike.rpBoost` 两个聚合变量；feeling、learn、real 的段落在 sections 内只出现一次，不再重复或留下空占位符。新增测试守护模板只引用这两个变量，且 feeling 段只出现一次。
  - 养成台：心境可按 1~5 档写入/覆盖并清除；心头好与碎碎念拆成两张卡，各自可选保留时长，列表显示剩余时间并支持编辑/删除；人物档案区分「新增」与「编辑」模式（账号只读、可取消、可删除），支持直接设分、手动增删/清空情绪余波；群氛围支持编辑、取消与删除。
  - 清理死代码：移除 agency 未使用的 TTL 常量与 `freshData`、learn 未使用的 `recent()`、together 未使用的 `TEXT_IN_PROMPT`、real 未使用的 `host` 字段与 `statSync` 导入，以及多处 `webUi` 未使用参数；`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 错误。
  - `cortico` devDependency 从 `^0.2.0` 提到 `^0.2.16`。

## 0.5.0

- **Humanizer 正向化去 AI 味升级 & `OutputTap` 多维弱信号纠偏**：
  - 结合中文语料实测与 Humanizer 正向化元规则重写 `RP_BOOST_TEXT`：优先「先给第一反应再顺嘴说理由」、避免「不是 A 而是 B / 不仅…更…」平衡句和末尾大道理升华，同时显式保留人类高频使用的单字口语虚词（`就 / 很 / 了 / 还 / 其实`），不误伤活人感。
  - `OutputTap.styleFatigueHint()` 升级为多维零成本动态检测（平时 0 token）：覆盖判词/账本腔、网感豆味、AI 对称套路/大词/客服腔、单句多破折号（`>= 2` 次 `——`）或括号动作弱信号、意外换行、连续反问/撞开头，以及连续纯文字超过 6 轮的表情包节律轻推。
- **自主性引擎 `AgencyEngine` 与每周记忆蒸馏**：
  - 新增 `humanlike_agency` 工具（`status / idea / resolve_idea / pocket / shared / drop / tidy`）：支持平时积攒好奇念头、整理待分享口袋、6 小时同话题防复读，以及根据对方回话热络度自动微调话题默契权重（`topicWeights`）。
  - 联动 `mind.freetime` 实现每 7 天一次的静默内务整理与热聊话题蒸馏（`tidy`），自动清理过期念头与归档 `together` 陈旧话头，并在存在堆积或热聊话题时温和提示沉淀记忆。
- **节律调度、感受模块深度联动、跨世界聚合与自检医生**：
  - **感受模块打通（`affinity ↔ pulse ↔ life`）**：当 `affinity` 发生明显加减分波动（`|delta| >= 1.2`）时自动联动 `pulse` 产生心境余韵；`life` 的实时状态摘要优先对齐 `pulse` 未消退的真实心境（避免两边心情打架），余韵散去后自动恢复日常轮转。
  - 新增 `RhythmScheduler`（`src/rhythm.ts`）：统一约束夜间静默时段、唤醒冷却与精力曲线间隔。
  - 新增 `CrossWorldAggregator`（`src/cross-world.ts`）与 `humanlike_doctor` 只读自检工具：在不泄露私聊原文的前提下汇总各模块健康度与堆积状态。
- **全模块 `compactTools` 工具精简**：
  - `compactTools: true`（默认开启）现将 `affinity`、`life`、`together`、`mind`、`learn` 5 个模块各自的多工具统一合并为单一多动作入口（`humanlike_affinity`、`humanlike_life`、`humanlike_together`、`humanlike_mind`、`humanlike_learn`），大幅减少工具数量与 Schema 占用，降低轻量模型工具幻觉。
- **新增可选子模块 `voice`（口风参照，默认关闭）**：
  - 纯本地零依赖提炼真实聊天或随笔的说话呼吸感：支持通过 `humanlike_voice(action="feed" | "pack" | "scenes" | "forget")` 按场合收录真实发言片段，自动汇总均长、短句占比、无句号比例、口语虚词与停顿示例；当 `OutputTap` 检测到回复过于贴近参考原句时，轻推用自己的话重新接。

## 0.4.3

- **数据防丢与备份导入即时生效（高危修复 H1 / M2 / M3 / L5）**：
  - 新增统一安全读写层 `src/store-util.ts`：`readJsonSafe` 在 JSON 损坏时自动备份原文件为 `.corrupt-<时间戳>` 并打印告警，避免静默清空整本交情/笔记；`writeJsonAtomic` 统一使用临时文件 + 原子 `rename`（遇 Windows `EPERM/EBUSY/EACCES` 自动退避重试），补齐 `learn.json` 原子写。
  - 修复养成台「导入备份」后内存旧状态覆盖磁盘的问题：导入前先取消待写定时器、自动创建 `.bak-<时间戳>` 快照，写盘后对 `affinity` / `pulse` / `custom` 即时 `reload()` 生效；同时修复迁移清单漏掉 `pulse.json` / `custom.json` 与 `CustomStore` 初始化早于迁移的问题。
- **提醒时区与送达可靠性修复（高危修复 H2 / M1 / M8 / L6 / L7 / L8）**：
  - 修复 `mind` 定时提醒 `atTime` 依赖服务器本地时区的问题，改为按配置 `timezone` 反推墙钟时间并在回执中注明时区；`together` 的 `followAfter` 同步统一为本地时区 ISO。
  - `mind` 改为先推送成功再标记已提醒，推送失败自动重试（超过 3 次标为「未送达」）；当天回顾素材查询补齐 `fromTs` 起始时间；`life` 搭话推送失败不再误扣冷却；`clock` 同一次采样复用同一时间戳并修正时段一致性；`affinity`/`life` 写盘定时器补齐 `unref()`。
- **跨平台桌面感知与花销统计修复（M4 / M5 / M6 / M7 / M9 / L3 / L4）**：
  - `humanlike_real_desk` 在 macOS 改用 `/usr/bin/osascript -l JavaScript`（JXA）输出 JSON，修复标题含逗号/无窗口报错，识别 `-1743` / `-25211` 权限错误并通过 `NSWorkspace` 兜底返回前台应用名及中文授权指引；Linux 区分 Wayland / 无 `DISPLAY` / 缺 `xdotool` 并返回清晰原因；并发调用复用同一 inflight 请求且结束即清理超时定时器。
  - `humanlike_real_cost` 改为按配置时区的本地自然日计算「今天」并展示统计区间，高峰时段固定按北京时间计算，遇到非法时间戳行不再抛 `RangeError`。
  - `pulse` 重要日子本新增公历日期合法性校验（拒绝 `02-30`、`04-31`，每年循环的 `02-29` 在平年自动回退 `02-28`）。
  - 同步更新 `README.md` 跨平台说明、macOS 隐私权限引导及版本示例。

## 0.4.2

- **弱 RP 模型（DeepSeek / ds4.1flash 等）架构级「去鱼香 / 去判词腔」重排**：
  - **全面洗净前缀与工具回执语域**：清理了 `affinity` / `life` / `together` / `mind` / `pulse` 默认文案及工具回执中易诱发初代“鱼八股”与“系统说明书腔”的表述（不再在回执里喂“记下了”等判词词汇，移除傲娇/平铺直叙等隐性语气偏见，隐去 `life.block` 百分比与冗余查状态提示），改为温暖松弛的普通朋友聊天口吻。
  - **消除负向暗示 + 末尾近因锚点**：从 `rpBoost` 移除「这条我认/记下了」等反面词列表以防反向暗示，改为地道日常口语示范，并将 `rpBoost` 移至 `ENV_PROMPT.md` 末尾贴脸兜底；后台由 **`OutputTap` 零 token 静默抓捕**，仅在滑出判词腔、括号内心戏或意外换行时下一轮精准纠偏。
  - **群聊/私聊双轨不降温**：明确水群轻快短接（8~24 字），**私聊对最亲近的人长短随心、放心撒娇粘人，不刻意装冷或硬截短**；26 场景实测 `ds4.1flash` 兼顾零鱼八股与粘人陪伴度。
- **修复「安装后无法停用/卸载」卡死问题**：`HumanlikeWorld.stop()` 增加单模块 3 秒超时保护与异常兜底，不再因异步存储等待或模块异常阻塞宿主停用与卸载流程；在扩展教程补充标准卸载步骤说明。
- **跨平台群氛围一石二鸟 & 实时 Token 分布**：`humanlike_affinity_get` 新增可选 `groupId` 参数，在群里查单人交情时可一次性带出该群氛围卡；养成台「实时前缀预览」新增各模块估算 Token 分布标签。

## 0.4.1

- **修复部分配置未深合并默认值的隐患**：当宿主 `config.json` 仅填写部分子字段（如仅配置 `affinity.favoredId` 或 `life.reachOut`）时，`HumanlikeWorld` 自动与 `HUMANLIKE_DEFAULTS` 深合并，彻底消除前缀中出现 `undefined` 的问题；若仅在 `affinity` 配置了 `favoredId` 而 `life` 未单独设置，自动继承以免主动搭话漏掉优待对象。
- **修复 `favoredId` 久别体感误报与 `private:<id>` 前缀识别**：启动及每轮结束时静默同步 `favoredId` 的最新外部消息时间戳（兼容 `qqbot` 的 `private:<id>` 与 `meta.user_id`），避免因从未查询 `humanlike_affinity_get` 导致近期活跃对象被误判为「超过一周没聊」。
- **WebUI「人味养成台」交互再打磨**：群氛围卡新增一键「编辑」回填并聚焦；人物列表点击「编辑」自动滚屏聚焦；「状态与快捷」页新增「内心小纸条」一键划掉按钮。

## 0.4.0

- **傻瓜式可视化 WebUI「人味养成台」（`webUiClient: dist/console.js`）**：
  - 4 个直观分页：**状态与快捷**（精力/心境/小执念/临近日子一览 + 快捷写入）、**关系 / 日子 / 群氛围**（支持人物搜索过滤、快捷 `+1 / -1` 调分、称呼/标签/雷点编辑、重要日子与群氛围增删改）、**自定义提示词 & 模块**（老用户专属工作台 + 4 套一键填入模板库）、**实时前缀预览**（所见即所得，显示字节数与估算 Token 数）。
  - 支持 **人味记忆一键导出 / 导入 JSON 备份**（打包 `affinity.json`、`pulse.json`、`custom.json`），换机重装不丢数据。
- **老用户自定义提示词 & 自定义模块系统（不碰原有 `CONSTITUTION.md` 与记忆）**：
  - 支持 3 种兼容模式：`append`（追加）、`replace`（用你的提示词替代内置 `rpBoost`）、`off`（纯净模式，仅注入你的自定义内容）。
  - 支持最多 12 个自定义模块（按全场景 / 仅私聊 / 仅群聊标注，独立启停开关，停用后 0 token 占用）。
- **DeepSeek（ds4.1flash 等弱 RP 模型）深度防 AI 味升级**：
  - 重写 `rpBoost`：首条即强调**省掉已知前提、拒绝承上启下**（6~18 字、最多 1 个逗号）、严禁鱼八股与判词腔、不用分号与破折号；经 20 场景双轨高压测试（原版素 Bot 防鱼八股 + 养了半年的老 Bot 记忆/人设保真）全绿通过。
  - **标签防硬拐分层**：将 `favoredLine` 拆为「称呼与避雷」与「背景印象（仅作底色不硬拐）」。
  - **零成本动态防复读（`OutputTap`）**：平时 0 token，仅当连续 3 条回复连环反问或撞同一开头词时悄悄提醒换句式。
- **5 项拟人新能力**：
  - **久别重逢体感**：超过 24h / 2~3 天 / 1 周未互动时自然浮现断联体感暗线。
  - **重要日子本 + 周五晚/周末节律**：支持一次性日程与每年循环纪念日/生日，平时 0 token，临近 3 天自动浮现。
  - **跨平台群聊氛围卡（`humanlike_group_vibe`）**：按群号/频道 ID 记住不同群的画风、常玩梗与雷区。
  - **生活作息人设包（`life.profile`）**：内置 `default / student / worker / homebody` 4 套活动池，并支持 `customActivities`。
  - **开箱场景预设（`preset`）** + **主动搭话具体由头（Hook）**：支持 `custom / companion / group / strong_model` 一键切换；主动搭话自动抓取临近日子/心头好/碎碎念作为开场由头，告别“在吗”。

## 0.3.1

- **DeepSeek（含 ds4.1flash 等弱 RP / 轻快模型）专项优化**：
  - 经过多轮 18 场景实测迭代（覆盖私聊情绪陪伴、生病心疼、单字接球、群聊吐槽/抽象接梗、防瞎编经历、轻拒不说教等），重写并精简人设中立的 `rpBoost` 底线（单行短脆、0 换行、0 句末句号、去客服垫话与心理咨询复读、拒绝盘问查岗与班主任说教、真实不瞎编细节）。
  - **`pulse` 行为级节奏翻译层**：在系统前缀中彻底隐藏百分比与 `3/5` 等内部数值，避免 DeepSeek 等轻量模型把“精力 25%/犯困掉电”直接当台词复读，改为自然行为节奏提示（WebUI 状态灯仍保留精确数值）。
  - **精简工具聚合模式（`compactTools`，默认开启）**：将 `pulse` 4 个写入工具收拢为统一入口 `humanlike_pulse`，大幅降低弱模型工具选择负担与前缀体积（整体仅 ~4.5 KB）。
  - **阶段性小执念（`obsession`）与生物钟精力曲线**：支持记录 1~14 天自动淡忘的阶段心头好，并与 `life.reach` 主动搭话上下文联动。
- **专属称呼 / 雷点 / 印象标签微档案（`affinity` 升级）**：
  - `humanlike_affinity_adjust` 新增可选字段 `callAs`（专属称呼）、`avoid`（雷点/忌讳）、`addTag` / `removeTag`（印象/圈子标签），支持 `delta: 0` 纯改档案。
  - 对 `favoredId`（主人/亲密对象）自动将小默契摘要直通 `affinity.favoredLine` 前缀，私聊无需调工具即可稳定记住专属称呼与雷点。
- **全平台去 QQ 硬编码兼容**：
  - 全面支持 **QQ / Discord（含 64 位雪花 ID）/ Telegram（`@handle`）/ 微信（`wxid_`）/ 飞书 / Slack / WebUI Console** 等全渠道账号标识；好感度与主动搭话工具新增 `account` 参数并完全向后兼容旧 `qq` 参数，`favoredId` 支持字符串或数字。
  - `life` 主动搭话自动感知目标最近发言渠道，QQ 渠道继续保留 `private:<id>` 提示，其他平台不再误导调用 `qq_draft`。

## 0.3.0

- **新增创新拟人模块 `pulse`（心境余韵 + 内心碎碎念，默认开启）**：
  - **心境余韵（`humanlike_mood_shift`）**：情绪不再下一句瞬间清零，而是按时间自然衰减（零后台定时器，纯按时间戳计算），让弱 RP 模型也能自然保持连续心境。
  - **内心碎碎念（`humanlike_inner_note` / `humanlike_inner_clear`）**：保留最近 5 条、24 小时自动淡忘的私密短期小念头，别人看不到，让 Bot 拥有未说出口的主观小心思。
- **架构模块化重构**：新增 `worlds.humanlike.modules.*` 8 个子模块独立开关（默认开启 `affinity`、`life`、`together`、`mind`、`pulse`；`learn`、`clock`、`real` 默认关闭以避免与 Cortico 0.2.x 内置能力重叠，可随时一键开启）。未启用的模块不启动后台定时器、不注册工具、不占用系统前缀。
- **提示词全面瘦身与去人设污染**：`ENV_PROMPT.md` 从 14.2 KB 静态长文改为按启用模块动态拼装（默认瘦身约 75%），彻底移除硬编码的「尾巴/耳朵/唔嘛哼/傲娇黏人」等特定角色腔，不再与宿主 `CONSTITUTION.md` 冲突。
- **弱 RP 模型专门优化（`worlds.humanlike.rpBoost`）**：默认开启人设中立的「去客服腔、去日志汇报体、情绪节奏映射」简短正反对照段，显著改善 DeepSeek 4.1 Flash 等轻快/弱 RP 模型的聊天自然度。
- **跨平台适配**：`real` 模块的 `humanlike_real_desk` 新增 Linux（X11 `xdotool` + `/proc`）与 macOS（`osascript`）支持，Wayland 或无桌面环境下优雅降级不再报错。

## 0.1.20

- 回顾原始消息与机械内部调度分开，保留来源游标和附件；停止直接读取 Persona 的 RECENT 记忆文件。
- 删除重复启动通知，报时及启动话头随其他事件投递；空闲提醒仅在持续静默后触发。
- 修复主动搭话每分钟重掷概率及无候选回退；按间隔尝试并持久化节流，正文带关系信息。
- 普通互动按真实 QQ 原始消息游标去重和自动计分，重复查询不增句数；旧查询总数保存为 legacyQueryCount。
- 统一查交情、时间、笔记覆盖、前缀重建及同轮记账说明，减少不必要的工具调用。

兼容说明：保留已有工具名和数据；默认提示词在会话开始、交接或重载时重建。部署自定义提示词需按本版说明手动合并。
