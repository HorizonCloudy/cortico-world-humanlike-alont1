# 交付记录与回滚（#27）

- 仓库：`HorizonCloudy/cortico-world-humanlike-alont1`
- 文档日期：2026-12-19
- 覆盖：GitHub issue #1–#27
- 版本：壳 `cortico-world-humanlike-remake` 0.1.0；工坊 `cortico-world-humanlike-workshop` 0.1.0；共享包 `humanlike-playbook-schema` 0.1.0（各 `package.json`）
- 证据口径：只写跑过的命令与退出码，或带日期的 issue 交付评论。没跑过的写「未测」。
- 本文的 `#N` 指 GitHub issue N：`https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/N`

要回滚的读者，直接从 §6 开始。要核验收的读者，先读 §0 与 §2。

## 0. 先读结论

1. #2–#26 每张票都有交付评论，记录的命令退出码为 0。有两处要说明：1 条 Windows 测试跳过；#2 交付时 2 条与本票无关的根测试失败。
2. 2026-12-19 本轮复跑：共享包、壳、工坊与根仓全部通过，度量脚本退出码 0（见 §1.2）。
3. 宿主实机验证一次都没跑。spec 的 Seam 4（隔离沙箱真实冒烟）整体未测。本交付只算包内验收通过，不算宿主验收通过。
4. 回滚步骤见 §6。数据位置、恢复顺序、签名密钥与基线重建见 §6.3–§6.4；写权检查见 §6.5。
5. 与 spec 的 Out of Scope 对齐见 §5：七项全部未做，每项都有书面理由。

## 1. 状态口径与本轮复跑

### 1.1 状态定义

| 状态 | 含义 | 允许的证据 |
|---|---|---|
| 已通过 | 该票交付范围内的命令退出码为 0，且无票面未做项 | 带日期的 issue 交付评论；本轮复跑输出 |
| 已通过（保留） | 有命令证据，但票面还有明确的未做项 | 同上；未做项写进「未测/保留」列 |
| 未测 | 没有任何可引用的运行证据 | 无 |
| 失败 | 有命令返回非零 | 命令、退出码、输出 |

2026-12-19 读取 GitHub：issue #1–#27 全部为 OPEN。本文按交付评论判定状态，不按 issue 开关判定。

### 1.2 本轮复跑（2026-12-19）

在仓库根依次运行。计数是当前累计值，不是每张票交付时的值。

| 命令 | 退出码 | 输出末段 |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | `Done in 181ms using pnpm v12.29.0`（另有一条 pnpm store 切换提示，不是错误） |
| `pnpm --filter humanlike-playbook-schema typecheck` | 0 | 无输出（tsc 成功） |
| `pnpm --filter humanlike-playbook-schema test` | 0 | `tests 47` / `pass 47` / `fail 0` |
| `pnpm --filter cortico-world-humanlike-remake typecheck` | 0 | 无输出 |
| `pnpm --filter cortico-world-humanlike-remake test` | 0 | `tests 568` / `pass 567` / `fail 0` / `skipped 1` |
| `pnpm --filter cortico-world-humanlike-workshop typecheck` | 0 | 无输出 |
| `pnpm --filter cortico-world-humanlike-workshop test` | 0 | `tests 139` / `pass 139` / `fail 0` |
| `pnpm --filter cortico-world-humanlike-remake metrics` | 0 | `退出码: 0`；误触发 0.00%（期望 189，实际 189）；漏挂 0.00%；缓存命中 100.00%（36/36）；越权读取 0；只读写入尝试 0；旧版对照未测 |
| `pnpm typecheck`（根） | 0 | 无输出 |
| `pnpm test`（根） | 0 | `tests 218` / `pass 218` / `fail 0` |

跳过的 1 条是「Windows 无法稳定制造目录不可读」（#15 评论）。它不是失败。

#33 复跑（2026-12-19，只跑本票验收的四条）：`pnpm --filter cortico-world-humanlike-remake typecheck` 0；
`pnpm --filter cortico-world-humanlike-remake test` 0（`tests 667` / `pass 666` / `fail 0` / `skipped 1`）；
`pnpm typecheck` 0；`pnpm test` 0（`tests 218` / `pass 218` / `fail 0`）。上表其余行是更早一轮的值，本次未重跑。

### 1.3 契约覆盖

六份准奏记录的 `decision` 都是 `approved`。覆盖范围按各票交付评论的自述列出。

| 文件 | 覆盖 | 备注 |
|---|---|---|
| `contract-approval.json` | #2 共享 schema 包 | scope：共享包、workspace 文件、lockfile |
| `contract-approval-shell.json` | #3–#12 | 壳基线、写权、授权、回执、主动联系 |
| `contract-approval-packs.json` | #13–#21、#26 | 默认包、家族包、度量 |
| `contract-approval-workshop.json` | #22–#25 | 工坊 World 与打包 |
| `contract-approval-learn.json` | 默认包 learn 模块的补充 | 字面指针、满额拒绝、同主题提示、人物档案只读端口 |
| `contract-approval-ffa-pairing.json` | #33 FFA 安装配对与内容分发 | scope：`packages/cortico-world-humanlike-remake/**`；硬约束见文件里的 verdict |

## 2. 票表

每行一票。证据列的 `#N 评论` 是 issue N 的交付评论，日期为评论日期（UTC）。

### 2.1 基础与壳（#1–#11）

| 票 | 标题 | 状态 | 证据 | 未测/保留 |
|---|---|---|---|---|
| #1 | 人味重制：壳 + 默认包 + 五家族包 + 工坊 | 未测（不适用） | #1 是父票，无交付评论 | 验收由 #2–#27 汇总 |
| #2 | 共享 schema 包与校验器最小闭环 | 已通过 | #2 评论（2026-12-17）：install 0；包内 typecheck 0；schema test 9/9；根 typecheck 0（根 test 208 条：206 通过、2 失败，均为 describe.json 漂移，与本票无关） | 2026-12-19 复跑：schema 47/47；根 test 218/218，未复现漂移 |
| #3 | 共享触发匹配与注入规划纯函数 | 已通过 | #3 评论（2026-12-17）：包内 typecheck 0；test 25/25（规划 16 + 校验 9） | 无 |
| #4 | 壳最小 World：list / exec 与一个预审实现 | 已通过（保留） | #4 评论（2026-12-17）：壳 typecheck 0；test 34/34；共享 25/25；install 0 | 宿主实机未测；`describe:extension` / `check:extension` 未跑；`LegacyGate` 口径已在 #7 复核 |
| #5 | 注入通道最小闭环 | 已通过（保留） | #5 评论（2026-12-17）：壳 typecheck 0；test 52/52；共享 30/30；install 0 | 宿主实机未测；GLOSSARY 缺「当轮事件附注」词条 |
| #6 | 只读查梗样包端到端 | 已通过（保留） | #6 评论（2026-12-17）：壳 typecheck 0；test 78/78；共享 30/30；install 0 | 宿主实机未测；引用信封字段为 Speculative；历史窗口上限 500 条 |
| #7 | 写权互斥与运行中复查 | 已通过（保留） | #7 评论（2026-12-17）：壳 typecheck 0；test 96/96；共享 30/30；install 0 | 宿主实机未测；`check:extension` / `describe:extension` 未跑 |
| #8 | 授权三级与升级失效 | 已通过（保留） | #8 评论（2026-12-17）：壳 typecheck 0；test 122/122；共享 30/30；install 0 | 面板导入/恢复未实现（§6.3 给手工步骤）；宿主实机未测 |
| #9 | 包覆盖与升级策略 | 已通过（保留） | #9 评论（2026-12-17）：壳 typecheck 0；test 151/151；共享 30/30；install 0 | 面板无包管理入口；回滚失败分支未强制触发；宿主实机未测 |
| #10 | 写超时与回执查询 | 已通过（保留） | #10 评论（2026-12-17）：壳 typecheck 0；test 174/174；共享 30/30；install 0 | 扁平 v2 旧回执按损坏拒绝（有意）；宿主实机未测 |
| #11 | 主动联系调度与硬限制 | 已通过（保留） | #11 评论（2026-12-18）：壳 typecheck 0；test 217/217；共享 30/30；工坊 37/37；install 0 | 宿主实机未测 |

### 2.2 默认包（#12–#15）

| 票 | 标题 | 状态 | 证据 | 未测/保留 |
|---|---|---|---|---|
| #12 | 默认包：custom 五模块 | 已通过（保留） | #12 评论（2026-12-18）：壳 typecheck 0；test 246/246；共享 30/30；工坊 37/37；install 0 | 宿主实机未测；用例运行器当时未做（#25 已补） |
| #13 | 默认包：其余五模块 | 已通过（保留） | #13 评论（2026-12-18）：壳 typecheck 0；test 270/270；共享 typecheck 0、test 32/32；工坊 37/37；install 0 | 宿主实机未测；8s 超时路径无自动化测试 |
| #14 | 默认包：八预设与面板 | 已通过（保留） | #14 评论（2026-12-18）：壳 typecheck 0；test 293/293；共享 33/33；工坊 37/37；install 0 | 宿主实机未测；撤销不跨重启 |
| #15 | 旧配置与旧档一次性导入 | 已通过（保留） | #15 评论（2026-12-18）：壳 typecheck 0；test 320 条：319 通过、1 跳过；共享 33/33；工坊 37/37；install 0 | 旧模块状态只归档 + 映射，不做格式转换；`humanlike-lite` / `humanlike-legacy` 只列不导；跳过的 1 条是 Windows 目录不可读 |

### 2.3 家族包（#16–#21）

| 票 | 标题 | 状态 | 证据 | 未测/保留 |
|---|---|---|---|---|
| #16 | memory-1 文本记忆闭环 | 已通过（保留） | #16 评论（2026-12-18）：壳 typecheck 0；test 359 条：358 通过、1 跳过；共享 33/33；工坊 58/58；install 0 | 宿主实机未测；声明式用例的预置记忆要壳运行时 |
| #17 | memory-2 图片 / 关系向量 / 审核与维护面板 | 已通过（保留） | #17 评论（2026-12-18）：壳 typecheck 0；test 398 条：397 通过、1 跳过；共享 33/33；工坊 66/66；install 0 | 宿主实机未测；部分 RPC 无 UI 按钮；导入上限淘汰分支无专门测试 |
| #18 | social | 已通过（保留） | #18 评论（2026-12-18）：壳 typecheck 0；test 424 条：423 通过、1 跳过；共享 33/33；工坊 66/66；install 0 | 宿主实机未测；测试夹具参数化与 store 拆分留后续 |
| #19 | emotion | 已通过（保留） | #19 评论（2026-12-18）：壳 typecheck 0；test 460 条：459 通过、1 跳过；共享 33/33；工坊 66/66；install 0 | 宿主实机未测；声明式用例运行器当时未做（#25 已补） |
| #20 | corpus | 已通过（保留） | #20 评论（2026-12-18）：壳 typecheck 0；test 497 条：496 通过、1 跳过；共享 33/33；工坊 89/89；install 0 | 宿主实机未测；完全按人隔离未做（折中已写进 README）；FFA Hub 联网流程未移植 |
| #21 | humanizer | 已通过（保留） | #21 评论（2026-12-18）：壳 typecheck 0；test 525 条：524 通过、1 跳过；共享 33/33；工坊 111/111；install 0 | 宿主实机未测；历史模型名只能靠事件 meta |

### 2.4 工坊与度量（#22–#27）

| 票 | 标题 | 状态 | 证据 | 未测/保留 |
|---|---|---|---|---|
| #22 | 工坊 World：schema / template / validate | 已通过（保留） | #22 评论（2026-12-17）：共享 typecheck 0、test 25/25；工坊 typecheck 0、test 20/20；install 0 | 宿主实机未测；`describe:extension` / `check:extension` 未跑；预览与导出/导入按票拆分（#23/#24 已完成） |
| #23 | 工坊：预览 | 已通过（保留） | #23 评论（2026-12-17）：共享 typecheck 0、test 30/30；工坊 typecheck 0、test 37/37；install 0 | 宿主实机未测；list/目录渲染未收进共享 |
| #24 | 工坊：导出 / 导入与跨包往返 | 已通过（保留） | #24 评论（2026-12-18）：工坊 typecheck 0、test 66/66；共享 typecheck 0、test 33/33；install 0 | 宿主实机未测；导出覆盖有极短 TOCTOU 窗口；完整 Seam 3 生命周期未在真实宿主跑 |
| #25 | 工坊：测试运行器与打包（v1.1） | 已通过（保留） | #25 评论（2026-12-18）：工坊 typecheck 0、test 139/139；共享 typecheck 0、test 47/47；壳 test 551 条：550 通过、1 跳过；install 0 | 宿主实机未测；`tool_implementation` / `turn_note_provider` 两类未绑定在打包路径不可达 |
| #26 | 度量与验收脚本 | 已通过（保留） | #26 评论（2026-12-18）：壳 typecheck 0；test 568 条：567 通过、1 跳过；共享 47/47；工坊 139/139；metrics 退出码 0（越权 0、只读写入 0、缓存命中 100%） | 宿主实机未测；旧版对照未测（无旧版运行通道与基线文件） |
| #27 | 交付记录与回滚文档 | 已通过（保留） | 本文档；契约门禁见 §7 | 回滚步骤未在真实宿主演练 |

### 2.5 FFA 配对与内容分发（#33）

| 票 | 标题 | 状态 | 证据 | 未测/保留 |
|---|---|---|---|---|
| #33 | FFA bot 安装配对与内容分发接入 | 已通过（保留） | 本轮复跑（2026-12-19）：包 typecheck 0；包 test 0（tests 667 / pass 666 / fail 0 / skipped 1）；根 typecheck 0；根 test 0（tests 218 / pass 218 / fail 0） | 宿主实机未测；`describe:extension` / `check:extension` 未跑；真实 FFA Hub 与内容服务未联调（全程假 Hub / 假 fetch）；FFA 市场与在线分发按 spec 不在此票 |

issue #27 的 blocked-by 列出 #17、#18、#19、#20、#21、#26。上表这六票都有交付评论，没有一票标失败。

## 3. 未绑定能力

「未绑定」指包声明了能力，但没有执行方、没有读取方，或面板没有入口。工坊 `workshop_pack` 的回执也会列出其中三类（实现不在共享预审表、附注提供者被当工具绑、面板键没有读取方）。

| 类型 | 项 | 位置 | 现状 | 影响 |
|---|---|---|---|---|
| 面板入口缺失 | 包管理（替换/升级） | `PackManager`（#9） | 已导出，无面板按钮 | 只能从 RPC 或测试调用 |
| 面板入口缺失 | 授权备份的恢复 | 授权面板（#8） | 只能导出；`restore` 未实现 | 按 §6.3 手工恢复 |
| 面板入口缺失 | memory 的部分 RPC | memory 面板（#17） | 有 RPC，无按钮 | 只能从 RPC 调用 |
| 只声明未接线 | `migrateLegacyData` | 默认包面板（#14/#15） | 只记录选择 | 勾选不触发导入；导入走独立的旧档流程 |
| 只声明未接线 | `compactTools` | 默认包面板（#14） | 旧配置兼容 | 不增加壳的顶层工具 |
| 只声明未接线 | 各模块的细参数 | `panel/fields.yaml`（#13） | 没有读取方，所以未列 | 等壳接上读取方再加 |
| 未实现工具 | FFA Hub 的票据/列表/下载/用量 | corpus 包（#20） | 未移植 | 只解析 FFA 内容包 JSON；安装配对与自有服务内容导入见 #33 |
| 未实现来源 | 工坊导入的 `url` 来源 | 工坊（#29，不在本表范围） | 返回 `E_BUNDLE_UNSUPPORTED`，不发请求 | 等共享网址守卫落地 |
| 未绑定打包类型 | `tool_implementation` / `turn_note_provider` | 工坊打包路径（#25） | 不可达；有单测 | 打包回执不覆盖这两类 |
| 工具面限制 | 没有 `update` / `switch` | 壳（spec 首版决定） | 只有 `humanlike_list` / `humanlike_exec`（#56 起另有只读 `humanlike_debug`） | 模型不能改包或切包 |
| 范围外 | 形象包、桌宠 | 契约 #13–#21 | 不在本批 | 无 |

## 4. 已知差异

每条都来自对应票的交付评论或包 README。影响写的是「没有这项证据，能确定什么、不能确定什么」。

| 来源 | 遗留 | 影响 | 后续票 |
|---|---|---|---|
| #4 | 宿主实机验证未做 | 无法证明真实宿主能加载、开面板 | 无；需有 Cortico 检出的机器 |
| #4 | `describe:extension` / `check:extension` 未跑 | 官方脚本未验收清单 | 同上 |
| #4 | `LegacyGate` 把「段缺失」当未启用 | 这是对契约的解释；#7 复核后保留并写进 README | 已复核，无后续 |
| #5 | GLOSSARY 缺「当轮事件附注」 | 术语无词表条目 | 词表维护（本文不改 GLOSSARY.md） |
| #6 | `EventEnvelope` 无 session id；`ToolCallContext` 无 sender 字段 | 按 meta/`senderKey` 分组，不一致时 fail-closed | 有真实信封样例后收紧 |
| #6 | 引用字段是 Speculative | 引用解析可能不准 | 同上 |
| #6 | 历史窗口上限 500 条 | 更早的提问不参与过滤 | 无（接受） |
| #8 | 面板导入/恢复推迟到 #27 | 只能手工恢复 | #27（本文 §6） |
| #9 | 面板无包管理入口 | 用户不能从面板替换或升级包 | 无 |
| #9 | 回滚失败分支未用测试强制触发 | `partial` 恢复路径只有代码与单测推理 | 故障注入票（无） |
| #10 | 扁平 v2 旧回执按损坏拒绝 | 旧回执不能静默迁移，要人工核对 | 无（有意） |
| #13 | 8s 超时路径无自动化测试 | 超时行为未由测试钉住 | 补测试（无票） |
| #14 | 撤销不跨重启 | 重启后不能撤销上一次预设 | 无（已披露） |
| #15 | 旧模块状态只归档 + 配置映射 | 新壳运行时不读归档；旧模块细项状态丢失，原字节在 `import/humanlike/` | 状态转换票（无） |
| #15 | `humanlike-lite` / `humanlike-legacy` 只列不导 | 更早的旧档不迁移 | 无 |
| #17 | 部分 RPC 无 UI 按钮 | 只能从 RPC 调用 | 无 |
| #17 | 导入上限淘汰分支无专门测试 | 该分支未由测试钉住（2 万条夹具成本过高） | 性能夹具票（无） |
| #18 | 测试夹具参数化与 store 拆分留后续 | 维护成本；不是功能缺口 | 无 |
| #20 | 完全按人隔离未做 | 召回共享；导出/删除只限自己导入的部分 | 无（有意折中） |
| #20 | FFA Hub 流程未移植 | 只导入内容包；Hub 市场/票据流程仍不做。#33 另做安装配对与自有服务内容导入 | 无（有意缩减） |
| #21 | 历史模型名只能靠事件 meta | 拿不到时旧样本归到当前家族 | 无 |
| #23 | list/目录渲染未收进共享 | 壳与工坊两处渲染可能漂移 | 无 |
| #24 | 导出覆盖有极短 TOCTOU 窗口 | 并发下可能覆盖刚出现的文件 | 无（注释已写） |
| #24 | 完整 Seam 3 生命周期未在真实宿主跑 | 跨包往返只在测试里闭环 | 宿主冒烟票（无） |
| #25 | 两类未绑定在打包路径不可达 | 打包回执不覆盖它们 | 无（有单测） |
| #26 | 旧版对照未测 | 没有新旧量化对照；复现步骤已写在 README | 有旧版运行通道后补 |
| 跨票 | 宿主实机验证全部未做 | Seam 4 未过；只能算包内验收 | 需有宿主与检出的机器 |
| 跨票 | 1 条测试跳过 | Windows 上目录不可读分支未测 | 在 Linux 上跑 |

## 5. 与 spec 的 Out of Scope 对齐

spec 的七项 Out of Scope（`.scratch/humanlike-remake/spec.md`）在本交付里全部未做。

| spec 条目 | 本交付的处理 | 证据 |
|---|---|---|
| 接入 Persona 的记忆库（World 不可见） | 未接入。memory 包只写 `<dataDir>/humanlike-remake/state/humanlike-memory/` | 壳 README「家族包：文本记忆」；`contract-approval-packs.json` 的数据命名空间约束 |
| Playbook 市场或任何在线分发 | 未做。只有文件导入/导出与工坊单文件 bundle | 工坊 README「单文件包与跨包往返」；#24 评论 |
| 宿主动态配置组 | 未做。配置组是静态 `ConfigGroup`（如 proactive） | `contract-approval-packs.json`「ConfigGroup 在 api 6 能力面内」；壳 README 配置组 |
| 0.7.x、ffahub、refactor 等历史分支的合并 | 未合并。交付分支不并入这些分支 | 本仓 `git branch -a` 仍列出 `variant/*`、`variant/ffahub-0.7.7`、`refactor/voice-affinity-dedup`；spec 原文 |
| 形象包（figure.json）与桌宠 | 未做。交付物是 Playbook 数据包，不是形象包 | `contract-approval-packs.json`「形象包/桌宠不在本批」 |
| 多人服务器部署与跨用户数据 | 未做。单实例 World，按人/会话作用域键 | spec「数据与并行」；壳 README 作用域 |
| 对 0.9.4 变体的功能重写 | 未做。家族包按原逻辑移植，`-scene` 作为同包面板预设 | 壳 README 五个家族包；#18/#19 评论 |

## 6. 回滚步骤

适用：把重制版（壳 0.1.0、工坊 0.1.0）退回升级前的旧版，并让旧世界 `humanlike` 继续工作。

- 本文把旧世界 `humanlike` 叫主线，把重制版 `humanlike-remake` 叫分支。
- 命令按 Git Bash 写。变量按你的部署替换。
- 预计总用时：60–90 分钟，不含观察期。
- 每一步都可以停。停下时不要删除旧数据。

### 6.0 先记录（5 分钟）

```sh
REPO="E:/Users/54301/Downloads/cortico-world-humanlike-alont1-0.7.7/cortico-world-humanlike-alont1"
BOT_DIR="/path/to/cortico/config"     # 含 config.json
DATA_DIR="/path/to/cortico/data"      # 含 humanlike-remake/
BACKUP_DIR="/path/to/backup"
OLD_TGZ="/path/to/old/humanlike-remake.tgz"
STAMP=$(date +%Y%m%d-%H%M%S)

git -C "$REPO" rev-parse --abbrev-ref HEAD
git -C "$REPO" rev-parse HEAD
cd "$REPO"
node -e 'for (const p of ["packages/cortico-world-humanlike-remake/package.json","packages/cortico-world-humanlike-workshop/package.json","packages/humanlike-playbook-schema/package.json"]) { const j = require(`${process.cwd()}/${p}`); console.log(`${j.name} ${j.version}`); }'
sha256sum "$OLD_TGZ"
```

记录：分支名、提交、三个版本、旧 tgz 的 sha256。2026-12-19 的当前值是壳 0.1.0、工坊 0.1.0、共享包 0.1.0；当前检出分支是 `feat/learn-canonical-dedupe`。

### 6.1 停用与卸载（5 分钟）

1. 先停重制版，再启用旧世界。顺序不能反：旧世界启用时，重制版拒绝启动；重制版先启用、旧世界后启用时，重制版下一轮转只读，但它无权停用旧世界。
2. 在宿主扩展页停用 `cortico-world-humanlike-remake`。需要回退代码时再卸载。工坊 `cortico-world-humanlike-workshop` 同样处理。
3. 如果宿主把启用位写在部署配置里，确认 `worlds.humanlike-remake.enabled` 为 `false` 或已删除。
4. 启用旧世界：`worlds.humanlike.enabled` 为 `true`。
5. 重启宿主。

### 6.2 重装旧版（10 分钟）

1. 优先用升级前保留的旧 tgz。先核 sha256 与 §6.0 的记录一致。
2. 在宿主扩展页选「手动安装 → 从文件安装 → World」，选旧 tgz；或按你的部署方式在扩展目录安装。
3. 没有旧 tgz 时，从旧提交打包：

```sh
git -C "$REPO" worktree add "$BACKUP_DIR/old-src" <旧提交或 tag>
cd "$BACKUP_DIR/old-src"
pnpm install --frozen-lockfile
cd packages/cortico-world-humanlike-remake
pnpm pack --pack-destination "$BACKUP_DIR/old-tgz"
sha256sum "$BACKUP_DIR/old-tgz"/*.tgz
```

  注意：壳依赖私有工作区包 `humanlike-playbook-schema`（`workspace:*`，`private: true`）。独立 tgz 安装前，这个依赖必须可解析。工坊契约已把这条列为硬约束。优先用原部署里能用的 tgz，不要在没有验证的情况下重打。
4. 重启宿主，确认扩展卡片显示旧版本。

### 6.3 数据快照与恢复（20 分钟）

先在宿主停止时快照。运行中复制的数据可能不一致。

```sh
mkdir -p "$BACKUP_DIR/$STAMP"
cp -a "$BOT_DIR/config.json" "$BACKUP_DIR/$STAMP/config.json"
cp -a "$DATA_DIR/humanlike-remake" "$BACKUP_DIR/$STAMP/humanlike-remake"
[ -d "$DATA_DIR/humanlike-workshop" ] && cp -a "$DATA_DIR/humanlike-workshop" "$BACKUP_DIR/$STAMP/humanlike-workshop"
[ -d "$DATA_DIR/humanlike" ] && cp -a "$DATA_DIR/humanlike" "$BACKUP_DIR/$STAMP/humanlike"
find "$BACKUP_DIR/$STAMP" -type f -exec sha256sum {} + | sort > "$BACKUP_DIR/$STAMP/MANIFEST.sha256"
```

如果部署没有配置宿主 secret，备份里会含 `integrity.key`。按密钥对待这份备份：离线保存、加密、只给运行账户。

#### 数据位置

| 路径（相对 `<dataDir>/humanlike-remake/`） | 内容 | 恢复顺序 |
|---|---|---|
| `integrity.key` | 本地 HMAC 密钥（只有没有宿主 secret 时存在） | 1 |
| `packs/` | 用户导入的 Playbook 包 | 2 |
| `overrides.json` | 内置包替换台账（指纹、内置包版本） | 3 |
| `settings.json` | 授权台账 + 模块开关 + 面板值 | 4 |
| `pending.json` | 待确认队列 | 5 |
| `receipts.json` | 回执账本 | 6 |
| `proactive.json` | 主动联系台账 | 7 |
| `import/` | 旧档副本与 `snapshot.json` | 8 |
| `state/` | 模块状态（memory、social、emotion、corpus、humanizer 等） | 9 |
| `baseline.json` | 启动基线（五项哈希 + 签名） | 10（最后） |
| `guard.json` | `[WL-GUARD]` 计数 | 随目录 |

#### 整目录恢复（推荐）

整目录恢复没有顺序问题。

```sh
mv "$DATA_DIR/humanlike-remake" "$DATA_DIR/humanlike-remake.before-restore-$STAMP"
cp -a "$BACKUP_DIR/$STAMP/humanlike-remake" "$DATA_DIR/humanlike-remake"
cp -a "$BACKUP_DIR/$STAMP/config.json" "$BOT_DIR/config.json"
```

#### 逐文件恢复（只在要保留部分新数据时）

```sh
R="$DATA_DIR/humanlike-remake"
B="$BACKUP_DIR/$STAMP/humanlike-remake"
mkdir -p "$R/packs" "$R/import" "$R/state"
[ -f "$B/integrity.key" ] && cp -a "$B/integrity.key" "$R/integrity.key"
cp -a "$B/packs/." "$R/packs/"
cp -a "$B/overrides.json" "$R/overrides.json"
cp -a "$B/settings.json" "$R/settings.json"
cp -a "$B/pending.json" "$R/pending.json"
cp -a "$B/receipts.json" "$R/receipts.json"
cp -a "$B/proactive.json" "$R/proactive.json"
cp -a "$B/import/." "$R/import/"
cp -a "$B/state/." "$R/state/"
[ -f "$B/baseline.json" ] && cp -a "$B/baseline.json" "$R/baseline.json"
```

顺序的理由：

- 密钥先到位。后面的签名文件都用它校验。
- `packs/` 在 `overrides.json` 之前。替换台账绑定包指纹。
- `settings.json` 在 `pending.json` 之前。待确认项引用授权键。
- `settings.json` 在 `import/` 之前。`import/snapshot.json` 记录导入时的设置原值。
- `baseline.json` 最后。它哈希 config、settings、pending、overrides 与包清单。前面任一项与快照不同，就不要恢复旧基线。

### 6.4 授权台账与基线重建（15 分钟）

#### 签名密钥的作用

`settings.json`、`pending.json`、`receipts.json`、`guard.json` 与 `baseline.json` 里的每条记录都带 HMAC-SHA256（`mac` 字段）。密钥有两个来源，按序取：

1. 宿主 secret：部署 `.env` 的 `HUMANLIKE_INTEGRITY_KEY`。
2. 本地文件：`<dataDir>/humanlike-remake/integrity.key`（0600；缺失时生成），面板会告警。

密钥让「记录被改过、被换过、被混入」可见。它不把同一账户下的人隔开：能读密钥文件的人也能伪造签名。

#### 情况 A：密钥没变

恢复 `integrity.key`，或确认部署里仍是同一个 `HUMANLIKE_INTEGRITY_KEY`。启动后看面板「安全」区：

- 基线 `ok`：完成。
- 基线异常：先核对差异，再重建（情况 C）。

#### 情况 B：密钥丢失或轮换

旧签名全部失效。壳不会静默重签。宿主停止时：

```sh
R="$DATA_DIR/humanlike-remake"
mkdir -p "$R.signed-old-$STAMP"
mv "$R/settings.json" "$R/pending.json" "$R/receipts.json" "$R/baseline.json" "$R.signed-old-$STAMP/" 2>/dev/null
[ -f "$R/guard.json" ] && mv "$R/guard.json" "$R.signed-old-$STAMP/"
```

保留 `packs/`、`state/`、`import/`。设置新的 `HUMANLIKE_INTEGRITY_KEY`，重启。壳以空台账启动，第一次面板写入时创建并签名；基线在首次启动时建立。然后从面板重新授权工具、重设模块与面板值。

不要手改 `mac` 字段，也不要把已签名与未签名记录混在一份文件里：壳会拒绝整份文件。

#### 情况 C：重建基线

1. 打开授权面板的「安全」区，读差异列表。
2. 确认差异是你自己的恢复动作。
3. 点「确认并重建基线」（RPC `acceptBaseline`）。
4. 若不是你的动作，先停用可疑 World，再从备份恢复。不要盲目确认。

重建基线只接受当前状态，不重新签名台账。台账签名由密钥决定。

### 6.5 主线与分支不同时写检查（5 分钟）

#### 部署层：两个 World

回滚后的期望：`humanlike.enabled = true`，`humanlike-remake.enabled = false`。两个都为 `true` 是错误状态。

```sh
BOT_DIR="$BOT_DIR" node - <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const cfg = JSON.parse(fs.readFileSync(path.join(process.env.BOT_DIR, 'config.json'), 'utf8'));
for (const id of ['humanlike', 'humanlike-remake']) {
  const seg = cfg.worlds?.[id];
  const value = seg && typeof seg === 'object' ? seg.enabled : undefined;
  console.log(`${id}.enabled = ${value === undefined ? '缺失' : value}`);
}
NODE
```

退出码 0。输出两行。2026-12-19 在一个合成配置上验证过这条命令。

运行时核对：只运行旧世界一段时间，重制版的数据不应变化。

```sh
find "$DATA_DIR/humanlike-remake" -type f -exec sha256sum {} + | sort > /tmp/remake-before.txt
# 只运行旧世界，发几条消息，等一轮
find "$DATA_DIR/humanlike-remake" -type f -exec sha256sum {} + | sort > /tmp/remake-after.txt
diff -u /tmp/remake-before.txt /tmp/remake-after.txt
```

期望：`diff` 退出码 0，无输出。有差异时先查宿主日志与文件时间，再停重制版。

#### 代码层：git 主线与变体分支

```sh
git -C "$REPO" status --short
git -C "$REPO" rev-parse --abbrev-ref HEAD
git -C "$REPO" branch -a
```

规则：

- 打包前记下分支与提交（§6.0）。
- 不把 `variant/*`、`variant/ffahub-0.7.7`、`refactor/*` 合进交付分支。spec 把它们列为 Out of Scope。
- 工作区有未提交文件时，先分清哪些是交付物、哪些是数据，再打包。

### 6.6 工坊侧回滚（10 分钟）

工坊是独立的 World，不写壳的数据目录，也不参与写权互斥。它的草稿与导出在 `<dataDir>/humanlike-workshop/`。

1. 停用工坊 World `humanlike-workshop`。
2. 保留数据目录，不删草稿与导出：

```sh
ls -la "$DATA_DIR/humanlike-workshop/drafts" "$DATA_DIR/humanlike-workshop/exports"
```

3. 卸载工坊扩展，安装旧 tgz，重启宿主。旧 tgz 的取得方式同 §6.2。
4. 工坊与壳锁定同一份共享 schema。只回滚工坊、不回滚壳时，先确认两边版本一致：运行 `workshop_schema`，把返回的版本与壳的 `package.json` 对照。版本不同时，同一份包可能被一方拒绝。
5. 验证：打开工坊面板，对一份草稿运行 `workshop_validate`，应返回通过或具体错误码；导出目录仍可写。

工坊数据不带 HMAC 签名，不涉及 §6.4 的密钥与基线。

### 6.7 回滚后验证（10 分钟）

1. 配置位：按 §6.5 的命令，得到 `humanlike.enabled = true`、`humanlike-remake.enabled = false`。
2. JSON 可解析：

```sh
for f in settings.json pending.json receipts.json overrides.json proactive.json baseline.json guard.json; do
  [ -f "$DATA_DIR/humanlike-remake/$f" ] || continue
  node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(process.argv[1]+": OK")' "$DATA_DIR/humanlike-remake/$f"
done
```

   期望：每个文件一行 `OK`，退出码 0。这一条只证明能解析，不证明签名有效。
3. 分支数据未被改写：按 §6.5 的哈希对比，`diff` 无输出。
4. 旧世界可用：在宿主面板打开「人味」，发一条测试消息，确认回复与设置正常。
5. 要重装重制版时，先在源码上跑包内验证：

```sh
pnpm --filter cortico-world-humanlike-remake typecheck
pnpm --filter cortico-world-humanlike-remake test
```

   2026-12-19 的期望值：typecheck 退出码 0；test 568 条，567 通过，1 跳过。

### 6.8 失败分支（全部未演练）

下表来自代码与单元测试，不是真实宿主的演练记录。2026-12-19 标「未测」。

| 现象 | 先查 | 处理 | 证据 |
|---|---|---|---|
| 启动后只读，面板报基线异常 | 当前文件与备份的差异 | 确认是自己的改动才重建；否则再恢复 | 代码 + 单测；未测 |
| 台账完整性异常 | 密钥是否与文件匹配 | 恢复同一密钥，或按 §6.4 情况 B 换新台账 | 代码 + 单测；未测 |
| 同 id 用户包被内置包挡住 | `overrides.json` 的指纹与内置版本 | 重新批准替换，或删掉对应条目 | 代码 + 单测；未测 |
| 包替换返回 `partial` | 回执里的恢复步骤 | 按步骤恢复，或从备份恢复 `packs/` 与 `overrides.json` | 代码；回滚失败分支未强制触发 |
| 旧世界起不来 | 重制版是否仍启用 | 先停重制版 | 代码；未测 |
| 两个 World 同时启用 | 谁先启用 | 立即停一个，先停重制版 | 代码；未测 |

## 7. 本文档的核验

契约门禁命令（在仓库根运行）：

```sh
python C:/Users/54301/.zcode/skills/coopanion-forge/scripts/check_contract_approval.py \
  --approval contract-approval-packs.json \
  packages/cortico-world-humanlike-remake/DELIVERY.md
```

结果：见下方 §7.1。`DELIVERY.md` 不是代码文件；按规矩仍先跑门禁。

### 7.1 门禁结果

```text
ALLOW  packages/cortico-world-humanlike-remake/DELIVERY.md: 非代码文件，不入门禁
结论: 门禁放行（1 项）。
```

退出码 0（2026-12-19）。

### 7.2 风格自查

- 中文长文，按 `style-anti-slop.md` 的中文清单逐条自查。linter 不覆盖中文，所以不报分数。
- 数字带分母与日期：票表用 `N/M` 或「N 条：x 通过、y 跳过」，并写评论日期；本轮复跑写 2026-12-19。
- 没有把未跑过的项写成通过：宿主实机、旧版对照、回滚演练都标「未测」。

本文档记录到 2026-12-19：包内验收通过，宿主验收未测。
