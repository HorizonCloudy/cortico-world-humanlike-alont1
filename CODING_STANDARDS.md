# 编码标准

本仓的判断类约定。机械类规则不写成约定，只用检查兜底。

## 改判定规则前起红队

改正则、启发式或分类规则前，先起一个全新上下文的红队代理。修复者不能自审新规则。

红队只找新反例。每条反例附可复现命令与实际输出。红队不确认已有结论。

确认式核实不产生信息。本轮两轴审查的 2 个确认式核实代理花 8.52M 总处理 token，18 条 finding 全部 CONFIRMED，推翻 0 条。核实代理必须是攻击式，不是确认式。

本轮数字：

- 四轮 CodeRabbit 共报 9 条。PR #85 的 8 条全部是上一轮修复引入的回归。
- 第 3 轮对抗核实产出 35 条 REFUTED。其中 2 个真缺陷由修复者本轮引入。
- 红队 3 个 Attack 代理产出 39 条新候选，耗 24.96M 总处理 token 与 470,681 输出 token，约 38 分钟。39 条中 23 条是已确认限制，18 条未证。
- 12-21 基线 11 个核实代理花 178.94M 总处理 token，只推翻 6 条。三轮护栏核实的核实阶段占 59% 总处理 token。

修复者先跑入库回归用例与夹具，再请红队。

## 核实轮次收口

同一目标默认最多两轮自动核实，第三轮起要用户点名。HEAD 未变时只跑入库夹具，不派代理。

每轮开始记录 lastVerifiedCommit。每轮报告开头给台账表。REFUTED 条目的过半落到 knownLimits 时，停止扩规则。

本轮数字：

- 三轮护栏核实共 26 个代理、2,863,519 harness token、68.91M 总处理 token、1,760,180 输出 token、1,190 次工具。核实阶段占 14 个代理、40.81M 总处理 token（59%）、1,232,122 输出 token（70%）与 694 次工具（58%），得 52 条 REFUTED。
- 第 4 轮用盘上夹具复验，零子代理。
- #73 耗 118.92M 总处理 token，是第二贵 run（calendar 73.59M）的 1.62 倍，是 #74（1.43M）的 83 倍。

### 台账

每轮核实结束后跑 `pnpm ledger <run 目录> --out ../.scratch-audit/<round>/ledger.json`。把表贴进报告。

示例：`pnpm ledger <run 目录> --out ../.scratch-audit/retro2/ledger.json`。不给 `--out` 时，脚本写到当前目录的 `ledger.json`。默认路径在仓库内时脚本报错，请用 `--out` 指定仓库外路径。

## 多镜头核实用现成模板

做多镜头核实前读并调用现成模板，不要每轮手写脚本。现成模板在 `~/.claude/workflows/component-review.js`。仓内模板放 `.claude/workflows/`。

模板为 27,027 字节，带 Facts、Scope、Find、Cluster、Verify、Plan、Gap 阶段与 reportPath 参数。模板只在 anchors、verify 与 lens 设 effort: high。多镜头核实默认让 Attack、Verify、Reproduce 用 effort: high，Cluster 与 Synthesize 用 medium 或 low。返回只给不超过 1,000 字的摘要、reportPath 与 counts。全文写报告文件。

本轮数字：

- 本会话手写至少 6 份核实或审查脚本，每份 165 到 237 行，返回形态各不相同。
- 9 个 run 的 92 个代理全部跑 effort=high。11 个脚本里 0 处 effort 设置。
- 两轴脚本在 return 里直接给 33,322 字符的对象。#73 写了 report.md，return 仍有 49,190 字符，其中 refuted 22,279 字符。

## 机械类检查

机械类规则用确定性检查兜底，不写进本文件。已知反例写入 `test/` 的入库测试与夹具。检查入口见 AGENTS.md 的验证与发布命令。公开文本闸的 error 依据与已知限制见 `docs/agents/public-text-gate.md`。
