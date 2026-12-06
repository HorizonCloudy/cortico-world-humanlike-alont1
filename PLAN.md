# 内在情绪（cortico-world-feeling）接入 cortico-world-humanlike-alont1 · 修缮扩展计划

- 日期：2026-12-02
- 源包：`cortico-world-feeling@0.3.12`（MIT，tarball sha256 `ed12922ac21c0c425b0c8254af04e529917e0ecb37dd82abe51fc32ac6403961`）
- 目标包：`cortico-world-humanlike-alont1@0.5.0`（MIT，tarball sha256 `63e2b39629a2adc1c245eebd365b70186fc408e52189b6366b6d032c1da721c6`）
- 源码副本：`_src/cortico-world-feeling/`、`_src/cortico-world-humanlike-alont1/`
- 证据口径：`[FACT]` 为本次实读源码或实跑命令；`[1a]` 为 market-research 的检索结论；`[未核验]` 为宿主行为或网络取不到的部分。

## 执行说明

1a 已跑完，判决 **Extend**：把 `FeelingWorld` 作为 npm 依赖内嵌成第 10 个子模块，零拷贝复用八轴引擎。Fork 作为契约驳回后的备选，Build 不成立（源码 MIT、可直接 import、无不可复用理由）。

reviewer 在 14 分钟后因 429 额度用尽失败，没有产出任何结论。第 7 节的缺陷清单由主理人本地复核，每条带 `file:line` 与实跑证据，不冒充 reviewer 的产出；`contract` 尚未执行，准奏前需确认的项列在第 11 节。

## 0. 结论

1. **可以接，最终采用 Fork**。八轴引擎内置到 `src/modules/feeling/inner/`（MIT，保留上游 LICENSE），适配器、工具名、配置与提示词仲裁照原计划。选 Fork 的原因见 14.4：框架作者指南明确不鼓励 World 之间互相依赖。现有 9 个模块、`pulse` 与 `affinity` 的公开 API 都不动。
2. **默认关闭**。`modules.feeling` 默认 `false`，三个 preset 也保持 `false`。升级用户拿到的前缀、工具表、定时器与 0.5.0 完全一致。
3. **先补 `tsconfig.json`**。包内没有这个文件，`npm run typecheck` 现在直接失败（实跑：`npx tsc --noEmit` 打印帮助并退出 1）。补一份 strict 配置后实跑 0 错误，说明代码本身是类型干净的，缺的只是工程门禁。
4. **三套情绪必须仲裁**。`pulse.mood`（单槽线性衰减）、`affinity.emotions`（按账号的情绪余波）、feeling（八轴）同时开会在前缀里出现三段心情。方案：feeling 开时进入 `axes` 模式，隐藏前两段的提示词输出，feeling 写入 pulse 单槽，`life` 的语气行、精力条、`rhythm` 的正向心情判断继续复用这一槽。
5. **缺陷里 4 个 P1 必须先处理**：备份只覆盖 3 个文件、typecheck 失效、三套情绪打架、affinity 余波块泄露账号与百分比。其余 8 个 P2 与 5 个 P3 按第 7 节的阶段纳入。

## 1. 源模块画像（cortico-world-feeling）

### 1.1 实现目标

给角色一份**属于她自己的、会自己退的情绪状态**，只影响说话调子。它不按人记分，不改记忆，不改承诺，也不要求谁道歉或哄。设计文档把这层与好感度的区别写得很直白：好感度是阶梯，情绪是波浪。`[FACT] README.md:13-23`

### 1.2 核心逻辑

| 机制 | 实现 | 位置 |
|---|---|---|
| 八条轴，两层 | 普拉契克轮的 8 条轴；`emotion` 分钟级，`mood` 小时级；每条有 `base`、`halfLife`、`pad` 系数 | `src/config.ts:58-104` |
| 读时衰减 | `v = base + (记录值 - base) × 0.5^(过去分钟/半衰期)`；进程停了也不用补跑 | `src/world.ts:115-125` |
| 反刍 | 负面轴仍高于基线，且最近一条负面 `why` 已过去 N 小时，半衰期乘以 1..12；只在 24 小时内生效 | `src/world.ts:284-314` |
| 心情好加速 | `joy + 0.5×trust` 高出基线的部分超过阈值，负面轴半衰期缩短，最快到 `cheerFastest`；不做数值抵消 | `src/world.ts:331-350` |
| 写入 | `feeling_feel` 先把所有目标轴的当前值快照，再统一写入，避免键顺序影响结果；单轴夹取 ±0.6，结果夹到 0..1 | `src/world.ts:839-871` |
| 原因两池 | 难受/中性按 `noteDays` 与 `keepNotes` 清；喜悦/信任/期待向上的单独按 `keepGoodNotes` 留 | `src/world.ts:490-523` |
| 提示词 | 只报偏离基线的轴，心境优先两条、再补一条刚起的情绪；原因不进提示词 | `src/world.ts:396-413`、`ENV_PROMPT.md:1-12` |
| 面板 | PAD 三坐标、一个语气词、八条轴的等级词、24 小时采样、每次记录的原因 | `src/world.ts:422-481`、`740-782` |
| 提醒 | 账本空够久就推一条 `feeling.nudge`；按本地日期计次；推送失败不占用额度 | `src/world.ts:656-736` |

### 1.3 接口依赖

| 依赖 | 用法 | 备注 |
|---|---|---|
| `cortico/core/types.ts` | `World`、`WorldHost`、`ToolDef`、`ToolSpec`、`WorldWebUiDecl`、`ConfigGroup` | 全部是 `import type`，运行时不加载 |
| `cortico/world.ts` | `describeTools`、`WorldDefinition` | 只在 `definition.ts` 用 |
| `node:fs` / `node:path` / `node:url` | 单文件 JSON、模板路径 | 不联网、不读事件库、不读 Persona Memory |
| 宿主 `WorldHost` | `log`、`pushEvent` | 提醒走 `pushEvent`，其余没有宿主调用 |

本机实测：把 `src/world.ts` 与 `src/config.ts` 单独拿出来，用 Node 22.22 的类型剥离直接实例化，不传 host 也能跑：

```
tools=feeling_now,feeling_feel
vars=feeling.bars,feeling.mix
feel=动了：喜悦 72%
bars=喜悦 52%
```

这条实测支撑 Extend：构造函数只吃 `{cfg, dataDir}`，没有 `WorldContext` 依赖。`[FACT]` 探针文件 `.tmp-probe.ts`、`.tmp-probe2.ts`

### 1.4 输入输出数据流

```
模型
 ├─ feeling_now() ──────────────→ 读 rows(now) → 文本回执
 ├─ feeling_feel({changes,why}) → 校验/夹取 → axes 写入
 │                                 ├─ notes（有 why 时）
 │                                 ├─ lastMovedAt
 │                                 └─ save() 300ms 防抖 → feeling.json
每轮拼前缀
 └─ envPromptVars() → pruneNotes + sample
                    → bars（最多 3 条）/ mix（相邻两条）
                    → {{feeling.bars}} / {{feeling.mix}}
面板
 ├─ invoke('snapshot') → 全量（含历史）
 └─ stream 每 5 秒 → 增量帧
定时
 ├─ 5 分钟 sample → history[now, valence, arousal]
 └─ 10 分钟 nudgeTick → 空账本够久 → pushEvent(feeling.nudge)
```

### 1.5 生命周期

| 阶段 | 动作 | 位置 |
|---|---|---|
| 构造 | 读 `feeling.json`，字段逐项校验，坏值回退 | `src/world.ts:214-218`、`226-249` |
| `start(host)` | 再读一次盘；落首个采样点；启动 5 分钟采样；60 秒后首次提醒；每 10 分钟提醒 | `src/world.ts:618-633` |
| 每轮 | `envPromptVars` 清理过期原因、补采样、生成两条变量 | `src/world.ts:548-556` |
| 停止 | 清面板定时器、提醒定时器、采样定时器；落盘未写的 300ms 缓冲 | `src/world.ts:635-643` |

### 1.6 原包接入方式

`package.json` 的 `cortico` 块声明 `api: 6`、`kind: world`、`describe`、`webUiClient`、`locales`；入口默认导出 `WorldDefinition`；`withWorldPanel` 套一层面板与配置补全；数据落在 `<dataDir>/feeling.json`。`[FACT] package.json:13-34`、`src/index.ts:1-6`

## 2. 目标包承载面（cortico-world-humanlike-alont1）

### 2.1 模块系统

`HumanlikeWorld` 自己是一个 World，内部把 9 个模块当子 World 管理：构造时按开关实例化，`start()` 给每个模块一个 `Object.create(host)` 的包装宿主，`tools()` 汇总并查重名，`envPromptVars()` 逐模块取变量后拼段，`webUi()` 汇总面板与灯。`[FACT] src/world.ts:217-330`、`328-350`、`488-516`、`636-697`

新增一个模块要动的注册点：

| 注册点 | 位置 | 类型系统是否会强制 |
|---|---|---|
| `MODULE_NAMES` / `HumanlikeModulesConfig` | `src/config.ts:16-32` | 会，preset 返回值缺键会报错 |
| `HUMANLIKE_MODULES_DEFAULTS` | `src/config.ts:34-44` | 会 |
| `HumanlikeConfigSection` / `HUMANLIKE_DEFAULTS` | `src/config.ts:46-92` | 会 |
| `resolveEnabledModules()` 三个 preset | `src/config.ts:95-117` | 会，返回类型要求全键 |
| `HUMANLIKE_CONFIG_GROUPS` | `src/config.ts:270-279` | 不会 |
| `definition.defaults()` / `preflight` / `describe` | `src/definition.ts:30-142` | defaults 会，describe 不会 |
| 构造与 `modules.push` | `src/world.ts:256-314` | 不会 |
| `renderModuleSection()` | `src/world.ts:520-621` | 补 tsconfig 后会，switch 对联合类型穷尽 |
| `doctorSnapshot()` 的 `moduleIds` / `fileSpecs` | `src/world.ts:425-439` | 不会，静默漏 |
| `COMPACT_MODULE_SPECS` | `src/world.ts:128-178` | 不会 |

### 2.2 已有的三条情绪通道

| 通道 | 数据 | 衰减 | 进提示词的样子 | 位置 |
|---|---|---|---|---|
| `pulse.mood` | 单槽 `mood/intensity/reason/setAt/decayMinutes` | 线性，10..720 分钟 | `此刻心情：有点烦（因为：…）` | `modules/pulse/world.ts:13-21`、`326-351`、`538-573` |
| `affinity.emotions` | 每个账号最多 3 条 `happy/upset` | 指数，半衰期可配 | `账号 12345：类型 upset，当前强度 62%，记录距今 30 分钟。` | `modules/affinity/world.ts:357-406` |
| `life.tone` | 从 `moodOverride` 取 pulse 标签，映射成一句语气 | 跟随 pulse | `说话语气：有点烦躁，语气直一点…` | `modules/life/world.ts:257-272`、`330-337` |

feeling 进来后会变成第四条。三份状态各写各的，前缀里就会出现互相矛盾的心情描述。这是本次最需要先解的冲突。

### 2.3 三个硬约束

1. **工具必须带 `humanlike_` 前缀**。`tools()` 遇到重名直接抛错（`src/world.ts:333-338`）。feeling 原生的 `feeling_now/feeling_feel` 不能直接暴露。
2. **配置组只过滤根 `enabled`**。`completeConfig()` 只跳过 `worlds.humanlike.enabled`（`src/panel-runtime.ts:29`），模块自带的嵌套 `*.enabled` 会漏进「其他配置」。现有模块的默认值里没有这个键，feeling 有，必须在适配时剥掉。
3. **面板只有 `studio` 一个挂载点**。`dist/console.js` 只导出 `panels.studio`（`dist/console.js` 末尾），`src/console/client.ts:714-716` 也只有 `studio`。模块自己声明的 `live` 面板没有客户端挂载，宿主怎么渲染没有文档。v1 不声明独立面板，数据走 studio 的 `overview`。

## 3. 适配方案

### 3.1 路径对比

| 路径 | 做法 | 结论 |
|---|---|---|
| **Fork（最终采用）** | 把 `world.ts`/`config.ts` 内置到 `src/modules/feeling/inner/`，适配器接口不变 | 自包含、没有 World 间依赖；代价是约 1200 行副本与手工跟版本 |
| Extend（已放弃） | 加依赖 `cortico-world-feeling@0.3.12`，适配器内 `new FeelingWorld` | 作者指南明确不鼓励 World 间依赖（14.4），且宿主加载依赖 TS 入口未核验 |
| 并入 pulse | 把 8 轴塞进 `pulse.mood` | 否决：`pulse.json` 数据模型、`currentMood()` 调用方、`life` 的 `moodOverride` 都要改，属于公开 API 变更 |
| 两个 World 并装 | 单独装 feeling，与 humanlike 并存 | 否决：两套情绪、两套提醒、两份前缀；README 已写明重复启用会产生双份状态 |

1a 的许可判决：feeling 是 MIT、黄档（可改，无公开仓库，无法 PR 回上游），当时建议 Extend；后续用框架自带 `authorGuide` 核到「强烈不建议 World 之间互相依赖」，改为内置引擎。`[1a]` + `[FACT]` 14.4

### 3.2 目标结构

```
HumanlikeWorld
 ├─ AffinityWorld ──(delta≥1.2)──┐
 ├─ LifeWorld ← moodOverride ────┤
 ├─ PulseWorld ← shiftMood ──────┤
 ├─ FeelingModule (新增适配器)    │
 │   ├─ inner: FeelingWorld ─────┘
 │   ├─ tools() 改名 humanlike_feeling_*
 │   ├─ envPromptVars() 词化输出
 │   ├─ snapshot() 给 studio
 │   └─ feelFromAffinity() / syncPulse()
 ├─ Together / Mind / Learn / Clock / Real / Voice
 └─ RhythmScheduler ← nudge 闸门
```

### 3.3 文件清单

**新增**

| 文件 | 内容 | 预估 |
|---|---|---|
| `src/modules/feeling/config.ts` | 从依赖导入 `FEELING_CONFIG_GROUP`/`FEELING_DEFAULTS`；剥掉 `enabled`；补 `promptMode`/`bridgePulse`/`affinityBridge`；覆盖提醒默认值 | 120 行 |
| `src/modules/feeling/world.ts` | `FeelingModule implements World`；工具改名；提示词词化；快照；pulse 桥；affinity 桥；备份导入 | 300 行 |
| `tsconfig.json` | strict、NodeNext、`allowImportingTsExtensions`、`noEmit`、`types: ["node"]` | 15 行 |
| `test/feeling.test.ts` | 纯函数与适配器测试，`tsx --test` | 220 行 |

适配器从 `cortico-world-feeling/src/world.ts` 与 `cortico-world-feeling/src/config.ts` 深导入，避开包根入口拉进 `definition.ts` 与 `cortico/world.ts`。这样单测只依赖 Node 内建模块，不需要宿主或 `cortico` 运行时。代价是依赖包的 `src/` 布局，版本必须精确锁 `0.3.12`。`[FACT]` 本机探针即按这个路径跑通。

**修改**

| 文件 | 改动 | 位置 |
|---|---|---|
| `src/config.ts` | 加 `feeling` 到模块名、接口、默认值、三个 preset、配置组 | 16-117、270-279 |
| `src/definition.ts` | 默认值、preflight、describe 工具、`feeling.nudge` 事件 | 30-142 |
| `src/world.ts` | 合并 cfg、构造、affinity 桥、render 分支、doctor、ENV_PROMPT_VARS、nudge 闸门、备份 | 多段，见第 4 节 |
| `package.json` | 依赖、`test`/`build:console` 脚本、版本 0.6.0、tags | 16-58 |
| `describe.json` | 重新生成（40 → 43 个工具） | 全量 |
| `README.md` / `CHANGELOG.md` / `src/panel-guide.ts` | 模块说明、互斥说明、配置教程 | 文档段 |
| `src/console/client.ts` + `dist/console.js` | M3 才动：状态页加一张情绪卡 | 28-70、200-320 |

### 3.4 配置设计

上游 13 个键原样保留，另外加 3 个本包自己的键。默认值只在两处偏离上游，理由是与现有主动推送配额共存。

| 键（`worlds.humanlike.feeling.*`） | 默认 | 说明 |
|---|---|---|
| `halfLifeScale` | 1 | 上游默认 |
| `promptFloor` | 0.03 | 上游默认；低于它不进行为提示词 |
| `keepNotes` / `noteDays` / `keepGoodNotes` | 12 / 7 / 200 | 上游默认 |
| `ruminationOn` / `ruminationAfterHours` / `ruminationSlowdown` | true / 3 / 3 | 上游默认 |
| `cheerOn` / `cheerAt` / `cheerFastest` | true / 0.25 / 0.5 | 上游默认 |
| `nudgeAfterHours` | **4** | 上游 1；`mind` 的静默时段是 23:00-09:00，1 小时一次会在夜里反复触发闸门 |
| `nudgeMaxPerDay` | **3** | 上游 12；`mind.dailyPushes` 默认 8，是三个模块共享的总额度，feeling 不能吃掉大半 |
| `promptMode` | `'axes'` | `'axes'`：隐藏 pulse 心情行与 affinity 余波块；`'coexist'`：保留旧行为 |
| `bridgePulse` | true | 把当前语气写进 `pulse.mood`，供精力、`life` 语气、`rhythm` 复用 |
| `affinityBridge` | true | `affinity` 的明显加减分映射到 2 条轴 |

配置组由 `rebaseGroup(FEELING_CONFIG_GROUP, 'feeling')` 得到，路径从 `worlds.feeling.*` 改到 `worlds.humanlike.feeling.*`。配置组本身没有 `enabled`，但 `FEELING_DEFAULTS` 有；`completeConfig()` 会遍历 defaults，把嵌套的 `feeling.enabled` 兜进「其他配置」，变成一个点了没用的开关。适配时的默认值对象要先剥掉这个键。

### 3.5 工具设计

| 工具 | tags | 来源 | 说明 |
|---|---|---|---|
| `humanlike_feeling_now` | read | `feeling_now` 改名 | 描述保留上游语义，补一句「同一轮看过就不用反复看」 |
| `humanlike_feeling_feel` | write | `feeling_feel` 改名 | `changes` 对象、`why` 可选；单轴 ±0.6 |
| `humanlike_feeling`（compact） | write | `COMPACT_MODULE_SPECS.feeling` | `action=now|feel`；`compactTools` 默认开，所以工具表只多 1 条 |

`describe.json` 由 `pnpm describe:extension` 重新生成，40 → 43 条（2 条独立 + 1 条 compact）。`buildCompactModuleToolDecls()` 现在不写 `required`，`action` 缺失时会落到 handler 的兜底文本；本次顺手补 `required: ['action']`，见 B6。

### 3.6 提示词裁决

| 来源 | feeling 关 | feeling 开 + `axes` | feeling 开 + `coexist` |
|---|---|---|---|
| `affinity.emotions` | 原样输出 | 隐藏（数据仍记录，`affinity_get` 可查） | 原样输出 |
| `pulse.mood` 行 | 原样输出 | 隐藏（精力、执念、纸条、日子保留） | 原样输出 |
| `life` 语气行 | 由 pulse 标签驱动 | 由桥接后的 pulse 标签驱动 | 同左 |
| feeling 段 | 无 | 语气词 + 最多 3 条轴，**不带百分比** | 同左 |

`axes` 模式下 `pulse` 段的标题从「生物钟精力、心境余韵与内心碎碎念」改成「精力与心里的事」，避免标题还挂着一个被隐藏的「心境余韵」。

feeling 段的目标形态（约 60 字，不含数字）：

```
## 内在情绪（她自己的状态）
此刻心慌：怕说错，会往回缩。
难过明显，喜悦有一点。
```

`axes` 模式用快照里的 `word`（很强/明显/有一点）替代上游的 `40%`，与 `pulse` 的「不暴露百分比」写法一致。快照走 `inner.webUi('zh').invoke('live','snapshot')`，返回的 `tone.word`、`axes[].word`、`mix` 都是结构化字段；拿不到时退回上游 `feeling.bars` 原文，宁可短暂出现数字，也不静默丢状态。

适配器的 `webUi()` 返回空对象，不声明独立面板。`panels` 留给 M3，等 studio 卡片与构建链就位后再加。

### 3.7 数据与迁移

- 落盘：`<dataDir>/humanlike/feeling.json`。上游类自己写 `feeling.json`，适配器把 `dataDir` 指到 `humanlike/` 即可，格式不变。
- 不自动读取独立包的 `<dataDir>/feeling.json`。理由与 `migrateLegacyData` 的设计一致：同名文件属于另一个 World，自动读会把两边状态搅在一起。需要迁移时手动复制，文档写清。
- 不把 `feeling.json` 加进 `migrate.ts` 的 `MODULE_FILES`。
- 卸载：删依赖与模块代码，`feeling.json` 留着不读，重装后可续。
- 备份导入顺序：先 `await inner.stop()` 把 300ms 防抖缓冲落盘，再写导入文件，再重建 inner 并 `start(host)`。反过来做，旧实例的延迟写会在导入后覆盖新文件。

## 4. 关键集成点

| ID | 位置 | 改动 | 不做会怎样 |
|---|---|---|---|
| I1 | `src/config.ts:16-44` | 模块名、接口、默认值加 `feeling` | 构造时读不到开关 |
| I2 | `src/config.ts:95-117` | 三个 preset 补 `feeling: false` | 类型报错；若补 true 会改变老用户行为 |
| I3 | `src/config.ts:270-279` | 配置组加 `rebaseGroup(FEELING_CONFIG_GROUP,'feeling')` | 面板看不到 13 个键 |
| I4 | `src/definition.ts:30-142` | 默认值、preflight、工具声明、`feeling.nudge` 事件 | 工具不出现，事件未声明 |
| I5 | `src/world.ts:233-255` | `cfg` 合并 `feeling` | 老配置下 `cfg.feeling` 为 undefined |
| I6 | `src/world.ts:256-314` | 构造 `FeelingModule`，把 `pulseMod` 传进去；affinity 的 `onMoodImpact` 改走 feeling | 桥接断，pulse 仍由 affinity 直接写 |
| I7 | `src/world.ts:328-350` | 工具改名后进 `tools()`；`COMPACT_MODULE_SPECS.feeling` | 重名抛错或工具表多 2 条 |
| I8 | `src/world.ts:520-621` | `case 'feeling'`；affinity/pulse 两段按 `promptMode` 隐藏 | 前缀三段心情 |
| I9 | `src/world.ts:636-697` | `moduleHost.pushEvent` 对 `feeling.nudge` 走 `rhythm.reserve()` | 夜里推送，或吃掉 mind 的额度 |
| I10 | `src/world.ts:425-439` | doctor 的 `moduleIds` 与 `fileSpecs` 加 feeling | 自检静默漏掉新模块 |
| I11 | `src/world.ts:917-1095` | `overview.feeling`、`feelingAction`、备份导入导出 | 面板看不到，换机丢状态 |
| I12 | `package.json` / `describe.json` / 文档 | 依赖、脚本、重新生成、说明 | `check:extension` 与市场卡片不一致 |

`I9` 的具体写法，插在现有 `moduleHost.pushEvent` 的最前面：

```ts
if (modId === 'feeling' && event.type === 'feeling.nudge') {
  const reservation = this.rhythm.reserve({})
  if (!reservation.allowed) {
    host.log.debug(`人味：feeling 提醒被节律闸门跳过（${reservation.reason}）`)
    return
  }
  try {
    const result = await host.pushEvent({
      ...event,
      source: this.id,
      meta: { ...event.meta, component: world.id },
    }, options)
    reservation.commit()
    return result
  } catch (error) {
    reservation.cancel()
    throw error
  }
}
```

闸门拒绝时返回 `undefined`，上游 `nudgeTick` 会当成推送成功并记账。代价是它的当日次数被消耗一次，收益是夜里不会反复重试。这个取舍写进配置说明。

`affinity` 的 `onMoodImpact` 是同步回调（`modules/affinity/world.ts:763`）。适配器用 `void this.feelFromAffinity(...).catch(...)` 包一层，异步异常只进日志，不冒到分数保存路径。

## 5. 冲突与替代

| 冲突 | 现状 | 处理 | 替代掉的部分 |
|---|---|---|---|
| `pulse.mood` 单槽 vs 八轴 | 两套都在描述「此刻心情」 | feeling 写入 pulse 单槽；`axes` 模式隐藏 pulse 心情行 | pulse 的心情描述行，数据与工具保留 |
| `affinity.emotions` vs 八轴 | 按账号的余波，带 ID 与百分比 | `axes` 模式隐藏该块；分数与记录不动 | 前缀里的余波块，`affinity_get` 仍可查 |
| `life.tone` | 只认 pulse 标签 | 桥接词汇表限定在 `TONE_OF` 已有的词 | 无 |
| `mind` / `life.reach` / `feeling.nudge` 三条主动推送 | 各有各的节奏 | feeling 走同一个 `RhythmScheduler` | 无 |
| 独立 feeling 包同时安装 | 两套 World | 工具名不撞（`feeling_*` vs `humanlike_feeling_*`）；文档建议二选一 | 无 |
| 旧版「感受模块联动」措辞 | CHANGELOG 0.4.2 用「感受模块」指 affinity↔pulse↔life | 文档改称「心境联动」，新模块统一叫「内在情绪（feeling）」 | 仅文案 |

桥接词汇表，全部是 `life/content.ts` 的 `TONE_OF` 里已有的键：

| feeling 语气词 | 写入 pulse 的标签 | life 的语气键 |
|---|---|---|
| 开心 / 舒服 / 轻松 | 开心 | 开心 |
| 有点来劲 | 有点来劲 | 有点来劲 |
| 烦躁 / 烦闷 | 有点烦 | 有点烦 |
| 心慌 | 有点焦虑 | 有点焦虑 |
| 郁闷 / 有点烦闷 | 莫名有点丧 | 莫名有点丧 |
| 懒散 / 平常 | 不写 | 不写 |

## 6. 兼容性与回归影响

| 场景 | 预期 |
|---|---|
| 从 0.5.0 升级，feeling 不开 | 工具表、前缀、定时器、数据文件与 0.5.0 一致；只多出配置项 |
| 只开 feeling，pulse 关 | 无桥接；前缀只有 feeling 段；`life` 无 `moodOverride` |
| feeling + pulse 开 | 桥接写单槽；`axes` 模式只保留 feeling 段与 `life` 语气行 |
| feeling + affinity 开 | 分数逻辑不变；明显加减分额外拨 2 条轴；余波块隐藏 |
| 三个 preset | `feeling: false`，行为不变 |
| 旧 `pulse.json` | 结构不变，桥接只调用现有 `shiftMood` |
| 旧独立 `feeling.json` | 不自动读；手动复制到 `humanlike/` 才生效 |
| 同时装独立 feeling | 两套状态各写各的；无工具重名；文档劝退 |
| 卸载 | 删依赖后模块不再加载；`feeling.json` 保留 |

工具表体积：`compactTools` 默认开，只多 1 条 `humanlike_feeling`；关闭时多 2 条。前缀常驻增加约 60-100 字，`doctor` 的分段统计会多一段。

## 7. 缺陷清单与纳入计划

> 本节由主理人本地复核。reviewer 因 429 未产出，未做第二双眼睛的交叉复核。

| ID | 级别 | 位置 | 证据与影响 | 一行修法 | 纳入 |
|---|---|---|---|---|---|
| B1 | P1 | `src/world.ts:1013-1057` | 备份只导出/导入 `affinity`、`pulse`、`custom` 三个文件；`humanlike/` 下还有 `learn`、`life`、`together`、`mind`、`voice`、`agency`、`rhythm` 七份状态。换机或重装会丢关系记忆、作息、心事、口风样本、推送配额 | 导出补七个文件；导入前先取消各模块待写定时器，写 `.bak` 后落盘，能 reload 的 reload，其余提示重启 | M2 |
| B2 | P1 | `package.json:39-41`、包根 | 包内没有 `tsconfig.json`。实跑 `npx tsc --noEmit` 打印帮助并退出 1；补 strict 配置后退出 0 | 新增 `tsconfig.json`，strict + NodeNext + `allowImportingTsExtensions` + `noEmit` | M0 |
| B3 | P1 | `src/world.ts:520-621`、`modules/affinity/world.ts:388-406`、`modules/pulse/world.ts:545-573` | 三套情绪同时进前缀：pulse 的「此刻心情」、affinity 的「账号 12345：类型 upset，当前强度 62%」、feeling 的八轴。数值与账号 ID 直接进模型，和 `RP_BOOST_TEXT` 的「不念任何内部数值」冲突 | 加 `promptMode`，`axes` 模式隐藏前两段；feeling 词化输出 | M2 |
| B4 | P1 | `modules/affinity/world.ts:388-406` | 余波块泄露账号 ID、百分比、英文枚举 `upset/happy`，中文前缀里夹英文类型 | 改为不含 ID 与数字的短句；多人场景用「某个人」 | M2，可单独回滚 |
| B5 | P2 | `modules/pulse/world.ts:618-632` | `load()` 只检查 `mood` 是对象，不校验字段。`decayMinutes` 缺失时 `currentMood()` 得到 `NaN`，面板显示 `精力 NaN%` | 校验 `intensity/decayMinutes/setAt` 均为有限数并夹取范围，坏值丢弃 | M2 |
| B6 | P2 | `src/world.ts:181-207` | compact 声明不写 `required`，`action` 可缺失；多 action 同名参数合并时先到先得（`text`、`id`） | 补 `required:['action']`；handler 对每个 action 校验自己的必填项 | M2 |
| B7 | P2 | `src/world.ts:458`、`520-621` | `renderModuleSection()` 无 default；新增模块漏 case 时返回 `undefined`，doctor 与 `previewPrompt` 的 `Buffer.byteLength(undefined)` 抛 TypeError。补 tsconfig 后 switch 穷尽性会在编译期报错 | 加 default `return ''`，并在 switch 末尾用 `never` 兜底 | M1 |
| B8 | P2 | `src/world.ts:425-439` | doctor 的模块清单与文件清单是手写数组，新增模块不会报错，只会静默漏检 | 加 feeling 条目；加一条测试断言「每个 module 都有 fileSpec」 | M1 |
| B9 | P2 | `src/console/client.ts:1`、`dist/console.js` | 客户端注释写明 esbuild 打包，`package.json` 没有 esbuild、没有 build 脚本。`dist` 无法从 `src` 复现，任何 UI 改动只能手改压缩产物 | 加 `esbuild` devDep 与 `build:console` 脚本，重建后比对行为 | M3 |
| B10 | P2 | `src/world.ts:716-744` | `stop()` 逐模块 `Promise.race` 3 秒，串行。10 个模块最坏 30 秒，卸载会像卡死 | 改成 `Promise.allSettled` + 全局 5 秒预算 | M2，可选 |
| B11 | P2 | `src/world.ts:786`、`1091-1098` | `anyStream` 只看模块有没有 `webUi`，所有模块都有，恒为 true；对没有 stream 的面板发起 WS 会抛错 | 改为检查 `decl.stream` 是否存在 | M3，随面板一起 |
| B12 | P2 | `package.json:44` | `cortico: ^0.2.0` 能装到 0.2.20，但模板钉的是 `^0.2.16`。更老的 0.2.x 是否提供 `describeTools`/`promptVarsOf` 未逐个核验 | 改成 `^0.2.16` 并锁 lockfile | M0 |
| B13 | P3 | `src/migrate.ts:18` | `MODULE_FILES` 里有 `real.json`，但没有任何模块写这个文件（`grep` 只命中 migrate） | 删掉该项或加注释 | M2 |
| B14 | P3 | `src/world.ts:94` | `RP_BOOST_TEXT` 仍列「不是 A 而是 B / 不仅…更 / 一方面…另一方面」的反面清单，与 CHANGELOG 0.4.2 宣布的「移除反面词列表以防反向暗示」不一致 | 改成正向句式（「一句话说不完就分两句，别对仗」），用 A/B 验证 | 延后，见理由 |
| B15 | P3 | `src/panel-runtime.ts:24` | `labels` 表里有 `modelUnet`、`mumuDir`、`vmIndex` 等与本包无关的键，属于复制残留 | 裁到本包实际用到的键 | 延后，不影响行为 |
| B16 | P3 | `package.json:16-31`、`README.md:6` | 清单缺 `displayName`/`locales`/`icon`（按 profile 都是可选）；README 说「八件」，实际 9 个模块，漏了 voice | 发布前补清单字段与文档数字 | M4 |
| B17 | P3 | `src/world.ts:710-714` | `onEvent` 只喂 agency，不转发给模块。当前没有模块实现 `onEvent`，属于潜在陷阱 | 文档标注；将来有模块需要时再加转发 | 不修，记录 |

**为什么这样排**

- B1 与 B2 放最前：一个会在换机时丢数据，一个让所有类型门禁失效。两者都是改动前就该修的基础设施，不修后面的验证没有意义。
- B3 与 B4 是本次接入的直接副作用。先仲裁，再接模块，否则等于把已知冲突带进新版本。
- B5 至 B12 是「新模块会踩到」的边界：pulse 是桥接目标，doctor 与 render 是注册路径，compact 是新工具必经之路，stop 与 stream 会被第 10 个模块放大。
- B14 延后的理由：它影响所有用户的输出风格，需要 A/B 或至少两版对比；本次没有模型侧验收条件，硬改会把「修缮」变成「换风格」。B15、B17 没有行为影响，按「避免无关重构」不做。

**打不穿的部分**

- 宿主能否从 `node_modules` 加载另一个扩展的 TS 入口（`main: ./src/index.ts`）。本机只验证了 Node 22.22 类型剥离能跑，没验证宿主加载链。
- 宿主装配层会不会把依赖里的 `cortico` 块当成第二个 World 挂载。静态阅读没有找到扫描 `node_modules` 的代码，但没有运行宿主。
- `pnpm check:extension` 是否接受对一个 world 包的运行时依赖。
- 面板 `live` 在没有客户端 mount 时如何渲染。v1 用 studio，绕开这个未知。
- 第三方模型在真实对话里的效果，属于用户侧验收。

## 8. humanizer 资料复核与写作约束

用户给的 `humanizer资源合集-2026-12-02.md` 已逐条对照公开源。能核到的写在这里，核不到的保留「未核验」。

### 8.1 勘误与补充

| 资料里的说法 | 复核结果 | 来源 |
|---|---|---|
| humanizer-zh 是 24 种痕迹 | **已过时**。2026-09-23 重写后是 31 个检查点，A-F 六类；并明确「普通的排比、破折号和连接词不再一律修改」 | `op7418/Humanizer-zh` SKILL.md 镜像、GitCode 横评 |
| blader/humanizer 42k+ star | 星数是时点值。2026-09 约 43.8k，2026-10 镜像显示 53.8k，版本已到 v2.11.x/v3.0.0 | 多个镜像与横评，具体日期见来源 |
| blader 35 种模式、MIT、基于 Wikipedia Signs of AI writing | 成立。35 条 pattern，作者 Siqi Chen，MIT，纯 SKILL.md | 镜像 README、clauday 文章 |
| 283 万字研究「skill 名待查」 | **已找到**：`larashero3-dotcom/lieflat-less-ai-tone`，MIT，629 篇 / 2,826,972 字 / 95,551 句；26 项候选筛出 11 项 | 项目 Q&A、微信长文、CSDN 复述 |
| 「破折号一律删」 | 不成立为通则。R=3.0 是跨模型均值，GPT 每千字只有 0.11；humanizer-zh 也改为按作用判断 | lieflat 研究、Humanizer-zh 更新说明 |
| 「设问、比喻要删」 | 方向相反。人类设问是生成侧的 17 倍，比喻是 2.4 倍；句长均匀度修正后 R=0.87，无差异 | lieflat 研究 |
| 「AI 腔指数 10 条、DeepSeek 2.8 分」 | 视频里 18 篇样本的自制量表，不是经过检验的指标。可以当讨论素材，不能当结论 | 原视频转述，n=18 |

对本次计划的影响：第 8.2 节只保留能落到代码与测试的约束，不把「零破折号」「零排比」这类通则写进新提示词。

### 8.2 对 feeling 段与新增文案的硬约束

1. 提示词段只写状态，不写禁令。`不要…` 会在模型侧先激活被禁的模式，也容易和 `rpBoost` 打架。
2. 不出现百分比、账号 ID、英文枚举。状态用「明显/有一点/很强」这类等级词。
3. 不出现对举句、破折号、三项排比、客服收尾、结尾升华。短句可以，两项就停。
4. `why` 不进提示词。上游已经这么做，适配时不要为了「更有人味」把原因塞回去。
5. 不扩写 `styleFatigueHint()`。新增检测项会让约束越堆越多，差评那期提到的 skill 互斗就是这个风险。
6. 工具描述保持自描述，不依赖对话历史；不写「你是…」的人设句。

### 8.3 文案验收

新增的 `feeling` 段与工具描述跑一遍正则与人工检查：

```text
禁：——|不是.{1,12}而是|不仅.{1,12}更|一方面.{1,15}另一方面|希望对你有帮助|赋能|闭环|底层逻辑
禁：\d+%|账号\s*\d+
限：段落 ≤ 4 行；连续三项并列 ≤ 0
```

人工检查两条：把这段读给一个没看过源码的人，他能不能说出「她现在什么状态」；把数字全部遮住，意思有没有丢。

## 9. 验证方式与重点测试场景

### 9.1 命令

```bash
# 依赖与类型
corepack pnpm install
npx tsc --noEmit                       # 期望 EXIT=0

# 单元测试
npx tsx --test test/*.test.ts          # 期望全绿，含下面的用例

# 官方两道闸（在 Cortico 检出根目录跑，参数为扩展包目录）
corepack pnpm describe:extension <包目录>   # 期望写出 describe.json，tools 43
corepack pnpm check:extension <包目录>      # 期望 EXIT=0，无 fail
```

### 9.2 单元测试用例

| # | 用例 | 断言 |
|---|---|---|
| 1 | 半衰期 | 记录值 0.6、base 0.1、半衰期 30 分钟，30 分钟后为 0.35 |
| 2 | 时钟回拨/坏时间 | `at` 非法或未来时间不产生负衰减，回退 base |
| 3 | 反刍触发 | 负面轴高于基线 + 3 小时前的负面 note → scale>1 |
| 4 | 反刍边界 | 好事 note 不触发；超过 24 小时不触发；`ruminationOn=false` 不触发 |
| 5 | 心情加速 | joy 高时负面轴衰减更快；`cheerFastest=1` 不加速 |
| 6 | 写入夹取 | 单轴 +1.0 只加 0.6；0.9 加 0.6 后封顶 1.0 |
| 7 | 键顺序 | `{joy,sadness}` 与 `{sadness,joy}` 结果一致 |
| 8 | 坏输入 | 未知键、NaN、0 不写入；回执含可用键列表 |
| 9 | 原因两池 | 普通池按天数/条数清；好池按条数留；合并后按时间有序 |
| 10 | 提醒 | 空账本 4 小时触发；一天 3 次封顶；跨天归零；推送失败不计次 |
| 11 | 节律闸门 | `rhythm.reserve` 拒绝时不推、不写 `nudgeAt`、不占额度 |
| 12 | 工具改名 | compact 开/关都不重名；`humanlike_feeling` 的 action 分发正确 |
| 13 | 提示词 | 段内无 `%`、无账号、无禁用句式；空状态有兜底句 |
| 14 | 关闭态 | feeling 关闭时无工具、无变量、无定时器、不建 `feeling.json` |
| 15 | 配置 rebase | 所有键以 `worlds.humanlike.feeling.` 开头；没有 `.enabled` |
| 16 | 备份 | 导出含 feeling；导入后旧写入不覆盖新文件；损坏 JSON 走 `.corrupt-` |
| 17 | 桥接 | 7 个语气词映射正确；`bridgePulse=false` 不写 pulse |
| 18 | 自检 | doctor 含 feeling 段与 `feeling.json`，不抛 TypeError |
| 19 | preflight | 非法 `halfLifeScale`/`promptFloor` 在启用时被拒 |
| 20 | 描述 | `describeTools` 输出 43 条，工具名与运行时一致 |

### 9.3 集成场景

| 场景 | 步骤 | 通过标准 |
|---|---|---|
| 升级零变化 | 用 0.5.0 的配置启动 0.6.0，feeling 关 | `previewPrompt` 除版本号外无差异；工具表无新增 |
| 三情绪共存 | feeling + pulse + affinity 全开，`promptMode=axes` | 前缀只有一条心情描述；无账号/百分比 |
| 夜间静默 | 把系统时间放到 02:00，账本空 10 小时 | 不推送；日志有闸门跳过记录 |
| 桥接链路 | `feeling_feel({joy:0.5})` 后调 `life_now` | `life` 的语气行变成开心向；`pulse` 面板心境同步 |
| 状态持久化 | 拨动后 1 秒重启进程 | 读数按半衰期续算，不回基线 |
| 备份恢复 | 导出 → 清空 `humanlike/` → 导入 → 重启 | 八轴、原因、历史都回来 |
| 卸载 | 停用 → 卸载 → 重启 | 无工具、无定时器、日志无报错 |
| 双包并存 | 同时装独立 feeling | 工具不撞；两套状态各自增长（文档已知） |

### 9.4 手工验收

1. 打开 studio，状态页能看到一行语气词与最多 3 条轴，数字不出现。
2. 连续聊 10 轮，前缀里的情绪行随对话变化，不重复同一句。
3. 静置半天，情绪按半衰期回落，不靠重启。
4. 把 `halfLifeScale` 调到 0.2，看一轮完整起落，再调回 1。

## 10. 里程碑

| 阶段 | 交付 | 依赖 |
|---|---|---|
| M0 基线 | tsconfig、lockfile 版本、contract 准奏记录、基线前缀快照 | 无 |
| M1 骨架 | `config.ts`、`world.ts` 适配器、注册点、render 分支、关闭态测试 | M0 |
| M2 桥接 | pulse 桥、affinity 桥、`promptMode`、nudge 闸门、备份、B1/B4/B5/B6/B7/B8 | M1 |
| M3 面板 | 完成：studio 情绪卡、esbuild 构建、`dist` 重建、jsdom 挂载测试 | M2 |
| M4 发布 | describe 已重生成、README/CHANGELOG 已更新、版本 0.6.0；`check:extension` 与契约审议待补 | M2/M3 |

## 11. 未核验与需确认

| 项 | 位置 | 为什么不确定 | 怎么确认 |
|---|---|---|---|
| 宿主能否加载依赖的 TS 入口 | 已消除 | 改为内置 `inner/`，不再有跨包 TS 入口 | 无需确认 |
| 依赖会不会被当第二个 World 挂载 | 已消除 | 包内没有第二个 `cortico` 清单 | `GET /api/extensions` 只会看到本包 |
| `check:extension` 是否接受 world 依赖 | 已消除 | 无依赖；官方 `checkDescribe` 已过（24 条测试内） | 无需确认 |
| 面板 `live` 无 mount 时的行为 | `dist/console.js` 导出 | 客户端只挂了 studio | 宿主里手动打开该面板 |
| `WorldHost.log.debug` 是否存在 | `src/world.ts:701` 已用 `warn` | 类型检查通过，运行时未逐一验证 | 启动后看日志级别 |
| 0.2.20 是否覆盖上游用到的全部 API | `cortico` devDep | 只做了类型检查 | 在宿主同版本跑一次 |
| 模型侧效果 | 提示词 | 只有用户能看 | 真实对话 A/B |

假设：

- 依赖按精确版本 `0.3.12` 锁住，0.3.x 的面板 JSON 形状视为稳定；适配器仍加形状守卫，缺 `axes` 时回退 `feeling.bars`。
- 宿主安装链与 `pnpm add` 一致，能把 `dependencies` 装进扩展工作区。
- `life` 的语气词表在 0.6.0 不扩充；桥接只使用已有键。

## 12. 需要你定的三件事

1. **Extend 还是 Fork 已定**：Fork。框架作者指南不鼓励 World 间依赖，内置后包自包含；代价是 `inner/` 约 1200 行副本，上游 0.3.x 更新时手工 diff。
2. **M3 面板已做**。esbuild 构建链、状态页情绪卡、jsdom 挂载测试都在；真实浏览器的样式与点击还差你打开养成台看一眼。
3. **`companion` 预设要不要默认开 feeling**。计划里保持关闭，升级不惊动老用户。新装用户想要八轴情绪，需要手动开 `modules.feeling`。

---

## 13. 情绪研究素材吸收（2026-12-02 补充）

用户给的 `情绪项目深度研究-2026-12-02.md` 已并入本节。它从接口回执反推 feeling，缺源码；本计划有 0.3.12 源码，先按代码校正，再决定哪些进 0.6.0。

### 13.1 与源码对照后的勘误

| 研究里的判断 | 源码事实 | 处理 |
|---|---|---|
| 「只有 emotion 层，没有 mood 背景层」 | 已有 `layer: 'emotion' \| 'mood'`：trust 720 分钟、sadness 300、disgust 150 属 mood；joy 30、fear 25、surprise 6、anger 12、anticipation 25 属 emotion | 勘误；不新增层 |
| 「PAD 三维不单独建模」 | 面板已做 PAD 投影（`padOf`）与语气词（`toneOf`），只是不进提示词 | 保持现状 |
| 「显示阈值三档 0.1-0.3 / 0.4-0.6 / 0.7+」 | 提示词门槛是 `promptFloor`（默认 0.03）；面板等级词用 `dev` 的 0.45 / 0.25 / floor 三档 | 以代码为准，文案不改 |
| 「条目没有名字」 | 只有八轴与 8 个相邻 dyad 名，没有具名条目 | 成立，列为 0.7 备选 |
| 「只有衰减，没有上升沿」 | 写入是一次阶跃（单轴最多 +0.6），没有秒级 ramp-up 参数 | 成立，0.7 备选 |
| 「事件→条目没有映射表」 | `feeling_feel` 由模型当场判断 `changes`，无 OCC 式触发表 | 成立，0.7 备选 |
| 「影响域没写死」 | 原 ENV_PROMPT 只说「不改记忆与承诺」，提示词段没有边界句 | 本次补一句「只影响语气和话量，事实、数字、承诺照旧」 |
| 「joy+sadness＝宽恕、fear+disgust＝愧疚」 | 普拉契克的一阶 dyad 取轮上相邻两条；对轴组合不是标准一阶 dyad，代码只收 8 对相邻组合 | 不扩表，避免把对立轴硬凑成情绪名 |

### 13.2 本次真正吸收的部分

1. **影响域白名单**：feeling 段新增一句边界，允许改语气与话量，事实、数字、承诺不动。对应研究里的「高情绪只改怎么说，不改说什么」。
2. **分层说法统一**：文档与配置说明统一写「心境（小时级）／情绪（分钟级）」，不再说「只有一层」。
3. **条目命名保留为下一步**：现有 dyad 名（亲近、服从、敬畏、失望、后悔、轻蔑、好斗、乐观）继续用；12 条具名条目需要新数据模型与两周真实记录校准，放进 0.7，不在 0.6.0 硬塞。
4. **PAD 只进面板**：维持上游设计，不把三个坐标写进提示词。研究里「Arousal 折进话量、Dominance 折进敢不敢反驳」需要模型侧 A/B，先记录，不改。
5. **记忆挂钩已有雏形**：`notes` 存 `why + moved`，就是「被谁伤过、被谁哄好」的最小版本；Generative Agents 那种按记忆检索强度带出情绪，等有检索层再接。

### 13.3 0.7 备选（不进本次）

| 备选 | 价值 | 前置条件 |
|---|---|---|
| 具名条目层 | 「愧疚 0.4」比「fear 0.3 + disgust 0.35」好读、好存档 | 定义 12 条 id／轴向量／触发条件；旧 axes 继续做底层 |
| 上升沿参数 | 被骂的瞬间几秒冲顶，和缓慢累积区分开 | 给 `feeling_feel` 加 `ramp` 可选参数；面板与提示词不用改 |
| OCC 触发分类 | 同一类事件拨同一组轴，减少漂移 | 只取「后果／行动／对象」三焦点，不抄 22 类 |
| mood 背景行 | 「今天整体低气压」与「刚被戳到」分开 | 先解决与 pulse 精力、life 语气的重复，再决定是否单独一行 |
| 关系进度独立状态 | 小冰把关系进度当独立状态量，不每次重算 | `affinity` 已有分数、档位、称呼与雷点，够用；不另建账 |

研究里的 12 条清单可以当 0.7 的条目种子，但半衰期与触发阈值它自己标了「拍的」，需要 `feeling.json` 的 `notes` 与真实对话跑两周再定。

---

## 14. 实施进度（2026-12-03 07:45）

工作副本：`humanlike-feeling/`，基线是 0.5.0 tarball，改动文件与第 3.3 节一致；`dist/console.js` 已用 esbuild 重建。

### 14.1 已落地

| 项 | 证据 |
|---|---|
| `tsconfig.json` strict + `noImplicitReturns`，含 src/test/scripts | `npx tsc --noEmit` EXIT=0 |
| `src/modules/feeling/config.ts` / `world.ts` | 13 个上游键 + 3 个本包键；工具改名、词化、桥接、备份重建 |
| `src/modules/feeling/inner/` | 上游 `world.ts` / `config.ts` / `ENV_PROMPT.md` / `LICENSE` 内置，MIT 署名保留 |
| 注册点 9 处（config/definition/world） | 干装载与工具列表测试通过 |
| 提示词仲裁 `axes` / `coexist` | 测试断言 axes 模式无 pulse 心情行、无账号块、无 `%` |
| pulse 单槽桥接 + affinity 拨轴 | 探针写入 `pulse.json` 为 `开心/3/60`；affinity +3 拨 joy/trust |
| `feeling.nudge` 过 `RhythmScheduler` | 代码路径 + 干装载；真实夜间未跑 |
| `pulse.load()` 字段校验 | 24 条测试中的损坏 mood 用例 |
| compact 声明 `required: ['action']` | describe 测试 |
| `renderModuleSection` default | 代码 + 干装载 |
| doctor 模块/文件清单 | doctor 测试 |
| 备份补齐 11 份状态 + 6 个 `flushPending/reload` | 备份测试：导入 learn/voice 后导出深比较一致 |
| 养成台情绪卡 + esbuild 构建链 | `npm run build:console`；jsdom 挂载测试匹配语气词、轴名、原因 |
| 面板 `invoke` / `stream` 分开判断 | 代码：按 decl 是否存在对应函数设置 |
| `describe.json` 重新生成 | `npm run describe:local`：tools 43 / events 8 / prompts 1 |
| 测试 | `npm test`：24 pass / 0 fail |
| 宿主干装载 | `npx tsx --test test/dry-mount.test.ts`：2 pass（默认 + feeling 开） |

实跑输出：

```text
$ npx tsc --noEmit
EXIT=0

$ npm test
# tests 24
# pass 24
# fail 0

$ npx tsx --test test/dry-mount.test.ts
# tests 2
# pass 2
# fail 0

$ npm run build:console
dist\console.js  24.5kb

$ npm run describe:local
describe.json: tools 43, events 8, prompts 1

$ npm pack --dry-run
package size: 204.9 kB
total files: 45
```

### 14.2 本次没做

| 项 | 原因 | 下一步 |
|---|---|---|
| B4 改写 affinity 余波块 | 影响所有未开 feeling 的用户，需要单独 A/B | 与 promptMode 解耦后单独发 |
| B10 stop 串行改并行 | 生命周期改动，风险高于收益 | 观察真实卸载耗时再定 |
| B13/B15/B14/B16 | 与本次接入无关或属文案/风格债 | 按第 7 节优先级另排 |
| 真实浏览器里的面板 | 本机没有宿主控制台，jsdom 只验证 DOM 挂载 | 用户侧打开养成台看一次 |

### 14.3 门禁状态

- 1a：已过，判决 Extend。
- contract：**未过**。reviewer 与后续 agent 都受 429 额度影响，没有落盘 `contract-approval.json`；本次实现按用户「开始」指令先行，发布前需补契约审议。
- 运行时：干装载过了构造与声明层；控制台 bundle 过了 jsdom 挂载；真实宿主加载、工具调用、模型侧效果都没跑。

### 14.4 为什么从 Extend 切到 Fork

用框架自带的 `authorGuide()` 核发布清单时，标签段给出原文：

> `requires-extension` … Note: we strongly advise against dependencies between World extensions. Integrate one outside environment into a single World; where truly necessary, pass signals indirectly, for example by subscribing to the event stream.

`cortico-world-feeling` 是 World，本包也是 World。依赖它会让包多一个 `requires-extension` 语义，并且把「宿主能否加载依赖的 TS 入口」「依赖会不会被当第二个 World 挂载」两个未核验项带进发布。Fork 之后这两个风险直接消失，包也回到 0.5.0 的自包含形态。

同一次核验的结果：

```text
$ npx tsx _official-check.ts
OK: 3 WARN: 0 FAIL: 0
manifest: true no-issues

$ npx tsx _author-guide.ts
✓ Declared: im, qq, internet, companion, memory, internal-state, sensitive-data, high-cost
✓ CHANGELOG.md has a "## 0.6.0" section.
✓ cortico.describe: describe.json
```

代价与同步方式：`inner/` 是上游 0.3.12 的副本，约 1200 行。上游出新版时，把 npm tarball 的 `src/world.ts`、`src/config.ts` 与本包 `inner/` 做一次 diff，按需合并；`inner/LICENSE` 与 README 的署名不能删。适配层接口没有变，所以同步只影响 `inner/` 两个文件。

---

附：本次实跑证据

```text
$ npx tsc --noEmit                    # 有 strict tsconfig
EXIT=0

$ mv tsconfig.json tsconfig.check.json && npx tsc --noEmit
Version 5.9.3
tsc: The TypeScript Compiler - Version 5.9.3
EXIT_NO_TSCONFIG=1

$ node --experimental-strip-types .tmp-probe.ts
tools=feeling_now,feeling_feel
vars=feeling.bars,feeling.mix
feel=动了：喜悦 72%
bars=喜悦 52%

$ node --experimental-strip-types .tmp-probe2.ts
tone={"word":"开心","hint":"话会多，愿意接梗，也愿意自己起头。"}
axes=8 pad={"valence":0.3,"arousal":0.2,"dominance":0.17}
top=joy dev=0.4 word=明显
receipt=动了：喜悦 72%。
after={"word":"开心","hint":"话会多，愿意接梗，也愿意自己起头。"}
```
