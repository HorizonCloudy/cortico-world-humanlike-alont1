# Humanizer 调研记录（2026-12）

目标：做一个「按模型自动优化人味」的 humanizer，并给出不带 scene / 带 scene 两个分支。
调研范围：网络资料、GitHub 项目、Cortico 扩展市场。B 站部分待补。

## 1. 结论先行

1. **去 AI 味主要是减法**：最有效的动作是删掉一份已知的黑名单（三项排比、破折号、「不是 A 而是 B」、总结升华、客服腔、大词），而不是加形容词。`blader/humanizer` 的 29 条模式清单就是这一派的代表。
2. **模型之间的毛病不一样，但手写提示很难跨模型迁移**。DSPy 的实践也提到优化出来的提示往往不跨模型通用。所以「按模型优化」不该是四套静态提示，而应该是**从该模型真实输出里学出来的权重**。
3. **人味不是检测器分数**。perplexity / burstiness / stylometry 只是统计指纹；追检测器会把项目变成猫鼠游戏，而且 Turnitin 2025 更新后旧数据全部失效。本项目只做「可解释的表层特征 + 节奏」，明确不承诺绕过检测。
4. **中文场景缺一套自己的指纹表**。现有工具大多英文优先；本实现换成中文可数的套路（序号清单、总结升华、大词、对称否定、客服腔等）。

## 2. 理论/资料（网站）

- Russell 环形模型（效价 × 唤醒）与 Mehrabian–Russell PAD：情绪空间的基础坐标。
- Plutchik 情绪轮：本包 feeling 的八轴来源。
- OCC 模型：事件/行为/对象 → 22 种情绪，适合做归因。
- Scherer 组件过程模型：五项评价检查，适合做 appraisal 输入。
- Gross 过程模型：情境选择、注意分配、认知重评、反应调整，适合做调节层。
- Burstiness & Perplexity（Quillbot 科普）：句长变化与可预测性，是检测器的两个经典信号。
- How AI Detectors Actually Work（paper-checker）：ppl、burstiness、token probability、stylometry、分类器五路信号；分数是概率不是判决。
- Wikipedia「Signs of AI writing」：黑名单式模式的公共来源，被 blader/humanizer 系统化。

## 3. GitHub 项目

### 3.1 模式重写 / 编辑类（最接近本实现）
- `blader/humanizer`：Claude Code/OpenCode skill，29 条模式 + 二次审计 + 声音校准；事实参考实现。
- `lguz/humanize-writing-skill`：三遍编辑、36+ 禁用词、结构模式。
- `aaaronmiller/humanize-writing`：按内容类型（博客/学术/营销/邮件）给不同规则。
- `hyper-code-harness/hyper-code` 的 humanizer：work-humanizer 的封装，强调「先列事实，再重写，再逐句审计」，并诚实声明不是检测器绕过。
- `SabrinaRamonov/prompts`：极简 humanize 提示模板。

### 3.2 检测/指纹与对抗研究
- `mohamedabdallah-14/unslop` 的 research 目录：对 GitHub humanizer 生态、检测器、水印做了系统盘点。
- `google-research/dipper` + `martiansideofthemoon/ai-detection-paraphrases`：改写规避检测的研究基线。
- `ColinLu50/Evade-GPT-Detector`（SICO）：上下文内优化。
- `charlottttee/llm-detector-evasion`：DPO 微调规避。
- `psal/anonymouth` / `psal/jstylo`：经典作者风格匿名化，历史参考。

### 3.3 改写/框架/评测
- `PrithivirajDamodaran/Parrot_Paraphraser`：T5 复述框架，大量 humanizer 的底座。
- `stanfordnlp/dspy`、`guidance-ai/guidance`、`promptfoo/promptfoo`：提示优化与评测基础设施。
- `peakoss/anti-slop`：CI 里拦截 AI slop PR 的 Action。
- `asgeirtj/system_prompts_leaks`、`jujumilk3/leaked-system-prompts`：前沿实验室自己怎么写语气与限制。

### 3.4 情绪/情感计算参考
- `yasen03/awesome-affective-computing`、`nku-zhichengzhang/awesome-emotion_llm_and_mllm`、`abikaki/awesome-speech-emotion-recognition`。
- `chuchuyei/SentiCore`：Cowen–Keltner + OCC 的动态情绪引擎。
- `Sahandfer/EmoBench`（中英双语情绪理解/应用基准）、EmoBench-M。

## 4. 扩展市场（本地索引缓存，490 个包）

与 humanizer 直接相关的包：
- `cortico-world-deai@0.1.2` [companion] 去 AI 味。
- `cortico-world-humanize@0.3.1` [companion,internal-state,qq,im,high-cost,injection-risk,experimental] 活人感：先想再开口。
- `cortico-provider-humanize@0.3.1` [requires-extension,experimental] 活人感的加速搭档。
- `cortico-world-style-miner@0.1.2` [qq,im,experimental,sensitive-data] 语感蒸馏：统计群聊句长/标点/口癖/连发/配图。
- `@anwan172/cortico-world-style-miner@0.1.1` [qq,experimental,requires-key] 语感蒸馏变体。
- `cortico-world-speech-style@1.0.1` 说话方式：一份 md 一种风格，按需读取。
- 相关：`cortico-world-sticker-album@0.7.5`、`cortico-world-bubble-emotes@0.4.0`、`cortico-world-emotive-sticker@0.2.1`。

标签分布：`companion 124`、`memory 61`、`internal-state 53`、`voice 49`、`high-cost 58`、`injection-risk 17`。
市场对 `memory`/`companion` 的官方提示仍是「不推荐通过 World 管理记忆和内部状态，请编写 Bot 扩展」；`internal-state` 标签正是为仍这么做的 World 准备的。

## 5. 本实现的取舍

- **按家族学习，而不是按模型写死**：`MODEL_FAMILIES` 只负责识别，权重全部来自观察。
- **EMA + 最小样本**：默认 3 轮后才给提示，每次只更新 15%，避免一句话就改口。
- **正向提示**：只说「该怎么改」，不说「不许怎样」；与 humanizer skill 的「示范比禁令管用」一致。
- **只进暗线**：提示放在前缀末尾的低频段，工作语境不注入。
- **不追检测器**：没有 paraphrase、没有 Unicode 花招、没有水印对抗；面板明确写「不是检测器绕过」。
- **可审计**：指纹 count、权重、提示来源都可见，可一键重置。

## 6. 已知边界

- 指纹表是中文优先的启发式，不是分类器；短句样本容易误报。
- 英文检测器占主流，中文「人味」没有被公开验证的度量，本实现只做内部一致性。
- 没有处理水印（SynthID 等）；未来若生产环境普遍加水印，这套方法需要重新评估。
- 模型家族识别靠模型名子串，遇到自建/改名模型会落到「通用」。

## 7. 参考链接

- https://github.com/blader/humanizer
- https://github.com/mohamedabdallah-14/unslop
- https://github.com/PrithivirajDamodaran/Parrot_Paraphraser
- https://github.com/stanfordnlp/dspy
- https://github.com/peakoss/anti-slop
- https://github.com/yasen03/awesome-affective-computing
- https://github.com/nku-zhichengzhang/awesome-emotion_llm_and_mllm
- https://quillbot.com/blog/ai-writing-tools/burstiness-and-perplexity/
- https://hub.paper-checker.com/blog/how-ai-detectors-actually-work-perplexity-burstiness-stylometry/
- 市场索引仓：`Pal-AI-Lab/cortico-extensions`
