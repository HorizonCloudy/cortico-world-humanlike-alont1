# AGENTS.md

本仓的 agent 协作约定。

## 默认范围

根包与 packages/ 下的三个包（remake、workshop、playbook-schema）共四个包受 CI 覆盖。历史变体已从 main 移除：内容见远端 variant 开头的分支与 docs/variants-thoughts.md；按目标形态合成的草稿包已随清单格式第 1 版退役退出内置目录。各分支不合并，见 docs/variants-thoughts.md:38。

## 按场景读文档

- 建票、查票、认领、加阻塞、关票前读 docs/agents/issue-tracker.md。
- 跑 pnpm pr:ready、合并 PR 或 resolve review thread 前读 docs/agents/issue-tracker.md 的「PR 就绪核验与合并」一节。
- 打 triage 标签前读 docs/agents/triage-labels.md。
- 探索代码库、写领域术语或 ADR 前读 docs/agents/domain.md。
- 改公开文本或排查公开文本闸 error 前读 docs/agents/public-text-gate.md。
- 用 pnpm gate --red-proof 或排查它的退出码前读 docs/agents/red-proof-gate.md。
- 改正则、启发式、分类规则或做多镜头核实前读 CODING_STANDARDS.md。
- 跑完一轮多代理核实后读 CODING_STANDARDS.md 的台账一节。
- 报版本、重启或验收实例前读 docs/agents/instances.md。

## 验证与发布

- 提交或开 PR 前跑 `pnpm gate`。
- 合并前跑 `pnpm pr:ready`。
- 查日历炸弹前跑 `pnpm check:calendar`。
- 装 git 钩子时跑 `pnpm setup:hooks`。

## 部署与子代理预检

- 报部署版本前运行 `node scripts/deployment-facts.mjs <部署根目录>`。版本取 `resources/app/package.json`，不要按目录名或上游指针猜。
- 派子代理前运行 `node scripts/agent-preflight.mjs`，把输出贴进 brief。
- brief 里写明：干完切回 `main`。
