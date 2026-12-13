# 情绪模块调研与设计记录（2026-12）

基线：本包 `feeling` 引擎（上游 `cortico-world-feeling@0.3.12`，MIT）。本文记录调研来源、市场盘点，以及本变体实际落了什么、还建议做什么。

## 1. 现有引擎

- 八条普拉契克轴：喜悦、信任、不安、惊讶、难过、厌恶、愤怒、期待。
- 两层：`emotion`（分钟级）与 `mood`（小时级），各有半衰期与基线。
- PAD 投影、相邻轴复合情绪、反刍、心情好加速衰减、写入惯性、有原因的情绪保持、心情词保持、原因笔记。
- 桥接：`pulse` 心境单槽、`affinity` 交情波动与他人情绪余波、`life` 语气行、精力条、节律闸门。
- 本质是**状态衰减器 + 标签生成器**；缺结构化归因、调节阶段、按人分账与情绪记忆检索。

## 2. 理论模型

| 模型 | 核心 | 用途 |
|---|---|---|
| Russell 环形模型 (1980) | 效价 × 唤醒 | 面板可视化、跨模型对齐 |
| Mehrabian–Russell PAD (1974) | 愉悦/唤醒/支配 | 支配维区分愤怒与害怕 |
| Plutchik 情绪轮 (1980) | 8 基本情绪 + 强度 + 二元混合 | 已采用的输出骨架 |
| OCC (1988) | 事件/行为/对象 → 22 种情绪 | 归因与中文标签 |
| Scherer CPM | 新颖性、内在愉悦、目标意义、应对潜力、规范兼容 | appraisal 五元组的直接来源 |
| Gross 过程模型 | 情境选择/修改、注意分配、认知重评、反应调整 | 调节层策略选择 |
| Panksepp 七大系统 | SEEKING/RAGE/FEAR/LUST/CARE/PANIC/PLAY | 动机化解释 |
| Barrett 建构情绪论 | 核心情感 + 概念 + 情境 | 提醒标签只是近似 |
| Cowen–Keltner 27 维 | 数据驱动的情绪语义空间 | 后台细分维度 |
| ACT-R 情绪扩展 | 基础激活 + 情绪调制衰减/扩散 | 与半衰期、反刍、心情一致检索同源 |

## 3. 开源实现与数据集（GitHub）

**清单与工具书**
- `yasen03/awesome-affective-computing`：从信号感知到 LLM 情绪推理的全景清单。
- `nku-zhichengzhang/awesome-emotion_llm_and_mllm`：193 篇论文、58 个数据集，分文本/图像/音频/视频。
- `abikaki/awesome-speech-emotion-recognition`：语音情绪数据库与方法。
- `JhCircle/Awesome-LLM-Empathy`：LLM 共情研究。
- `IAAR-Shanghai/Awesome-AI-Memory`、`TeleAI-UAGI/Awesome-Agent-Memory`：记忆系统分类。

**引擎/框架**
- `chuchuyei/SentiCore`：Cowen–Keltner + OCC 的动态情绪引擎。
- `Ahmed-KHI/digital-companion-core`（Soulforge）：有状态人格 + 记忆 + 情绪。
- `zhongwanjun/MemoryBank-SiliconFriend`：艾宾浩斯遗忘曲线 + 用户画像。
- `Mirix-AI/MIRIX`：六层记忆与整合。
- `topoteretes/cognee`、`getzep/graphiti`、`OSU-NLP-Group/HippoRAG`：图记忆、时序事实、PPR 检索。
- `memodb-io/memobase`：用户画像式长期记忆。
- 评测：`Sahandfer/EmoBench`（中英双语）、EmoBench-M、EQ-Bench、MELD、IEMOCAP、GoEmotions、EmotionQueen。

**中文资源**
- SMP2020-EWECT（微博六类情绪，哈工大 SCIR 标注）：https://smp2020ewect.github.io/
- ChnSentiCorp（酒店/电脑/书籍评论）。
- CNSCED（中文自然语音复杂情绪，六维情绪向量）。
- 中文情绪词数据库（Lin & Yao, 2016，情绪类型/强度/效价）。
- DUTIR 情感词汇本体。
- `Embedding/Chinese-Word-Vectors`、`brightmart/nlp_chinese_corpus`、`pwxcoo/chinese-xinhua`、`chatopera/Synonyms`、`observerss/textfilter`。
- 工具：HanLP、LTP、jieba、pkuseg、THULAC、SentiBridge。
- 汇总：`crownpku/Awesome-Chinese-NLP`。

## 4. 扩展市场盘点

本地市场索引缓存（`Cortico/extensions/market-catalog.json`）共 490 个扩展。相关标签：`companion 124`、`memory 61`、`internal-state 53`、`voice 49`、`sensitive-data 68`、`high-cost 58`、`injection-risk 17`。

**情绪/内心**：`cortico-world-feeling@0.3.12`（本包上游）、`cortico-world-emotion@1.4.9`、`cortico-world-mood@0.4.5`、`cortico-world-mood-alont1@0.1.5`、`cortico-world-fatigue-mood@0.1.1`、`cortico-bot-heart@0.2.0`、`cortico-world-emotive-sticker@0.2.1`、`cortico-world-bubble-emotes@0.4.0`、`cortico-world-figure-persona@0.2.3`、`cortico-world-humanize@0.3.1`、`cortico-world-dream@0.12.3`。

**记忆**：`cortico-bot-memory@0.3.0`（五层长期记忆）、`cortico-bot-weighted-memory`、`cortico-bot-continuity`、`cortico-world-memory-core@0.28.0`、`cortico-world-hippocampus@1.8.0`、`cortico-world-keepsake-memory`、`cortico-world-memory-files`、`cortico-world-openviking`、`cortico-world-hindsight`。

**梗/黑话/表情包**：`cortico-world-gengku@0.7.1`（4573 条梗百科离线库）、`cortico-world-netlingo@0.3.9`、`cortico-world-meme-alont1@0.1.4`、`cortico-world-memewiki-kpect@1.6.0`、`cortico-world-stickerbook@0.1.1`、`cortico-world-qq-stickers@0.3.2`、`cortico-world-sticker-album@0.7.5`、`cortico-world-emote-pics@0.9.13`。

**市场规则提示**：`memory` / `companion` 标签的官方说明写着「不推荐通过 World 管理记忆和任何内部状态，请编写 Bot 扩展」。`internal-state` 标签正是为仍然这么做的 World 准备的；若发布本变体，建议标签 `companion + memory + internal-state`，并考虑 `injection-risk`（记忆摘要进前缀）与 `sensitive-data`。

## 5. 本变体实际落了什么

1. **appraisal 归因层**（`src/modules/feeling/affect.ts`）：五项评价检查（新颖性、愉悦、目标意义、应对潜力、规范兼容）+ 责任方 + OCC 风格标签，映射到八轴建议幅度。新消息入库时按启发式估一次，写入情绪记忆。
2. **regulation 调节层**：按当前 PAD、反刍与最强轴，在「换个角度 / 先压一下 / 先缓一缓 / 自然表达」中选一个，写进暗线提示词，并记录策略与强度；不假装调节一定成功，也不改情绪数值。
3. **按人分账**：每人一份会衰减的暖度/信任/烦躁/放松，和 `affinity` 的关系分完全分离；只用于提示词里「对这个人此刻的感受」。
4. **情绪 × 记忆**：情绪记忆带效价/唤醒/轴变化，按心情一致性 + 关键词 + 近因 + 显著度回捞，最多两行进前缀；同时用于笔记保留与面板回顾。
5. **可选自动拨轴**：默认关；开启后强情绪（|愉悦| ≥ 0.5）且距上次 ≥ 2 分钟才走一次她自己的 `feel` 管线，并写明归因原因。

新增配置：`appraisalOn`、`appraisalSensitivity`、`autoAppraise`、`regulationOn`、`personAffectOn`、`memoryCouplingOn`、`affectHalfLifeDays`。新增数据文件 `feeling-affect.json`（已纳入备份与诊断）。

## 6. 还建议做的（未实现）

- 把 appraisal 五元组显式写进每条笔记（目前笔记只存 moved/极性/显著度，appraisal 在侧车）。
- 用 EmoBench 中文部分做人工回归，用 LoCoMo 的情绪相关题做检索评测。
- 多模态弱证据（表情包/emoji/语音转写）只在有上下文证据时计入。
- 若接入 memory 变体，把 `feeling.person` 的关系向量与 `memory` 的人物质心对齐（同一 personId，不同用途）。
- 给调节策略加「事后复盘」：下一轮看策略是否让负面轴退得更快，只用于面板统计，不自动改行为。

## 7. 参考链接

- https://github.com/yasen03/awesome-affective-computing
- https://github.com/nku-zhichengzhang/awesome-emotion_llm_and_mllm
- https://github.com/JhCircle/Awesome-LLM-Empathy
- https://github.com/chuchuyei/SentiCore
- https://github.com/zhongwanjun/MemoryBank-SiliconFriend
- https://github.com/Mirix-AI/MIRIX
- https://github.com/Sahandfer/EmoBench
- https://smp2020ewect.github.io/
- https://github.com/crownpku/Awesome-Chinese-NLP
- https://github.com/IAAR-Shanghai/Awesome-AI-Memory
- 市场索引仓：`Pal-AI-Lab/cortico-extensions`
