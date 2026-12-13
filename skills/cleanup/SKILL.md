---
name: cleanup
description: 整理与清理。审计仓库里给智能体看的散装文本（AGENTS.md、skills、cursor rules、架构/规范 Markdown），把能机械执行的规则换成代码、类型、lint 和测试，再用盲测消融证明剩下的文本值得占上下文。触发词：整理与清理、cleanup、清理文档、文本审计、消融实验。
---

# 整理与清理（cleanup）

面向一个仓库里的 agent-facing 文本做减法：能写成检查的就不留散文，留下的必须有证据。

## 怎么用

1. 在目标仓库根目录开工，先把下面的英文原版 Prompt 完整交给执行它的智能体。
2. 第 1 步只做清单与分类，不改文件；第 2 步才动代码和删除。
3. 第 3 步的盲测消融需要多次独立运行和单独的评审模型。没有这个条件时，只做到第 2 步，并在报告里写明消融未执行，不要伪造分数。
4. 第 4 步的 scorecard 按「文件 / 字节数 / 分类 / 处置 / 证据」逐条写出。
5. 任何被删掉的规则，要么已经变成 lint/test，要么明确记为「判断类、保留」并给出理由。

## 英文原版 Prompt（可直接复制）

Audit all unstructured agent-facing text in this repo (AGENTS.md, skills, cursor rules, architecture/spec markdown docs) and replace as much of it as possible with executable code, types, lints, and tests. Then prove empirically what text actually earns its context window.

1. Inventory: list every doc, rule, and skill file, its byte size, and classify each claim into:
   - Restates code or types (delete)
   - Mechanically enforceable (convert into a linter, compiler check, typed API, or test, then delete the prose)
   - Irreducible judgment call (candidate to keep, only if concise)

2. Prune and enforce: move enforceable rules into CI/lints/tests first, delete the dead prose, and shrink root instructions to only what automated checks cannot catch.

3. Run a blinded ablation eval before keeping any remaining instructions/skills:
   - Pick 1 to 2 representative real tasks from this repo with an objective rubric and stress tests.
   - Pre-register a prune rule before running (for example: drop the larger text set unless its median beats the smaller set by at least 2 points).
   - Run 3 fresh isolated replicates per condition on clean commits that differ ONLY in the text under test:
     - A: full current instructions/skills
     - B: domain-only instructions
     - C: minimal root instructions only (0 skills/extra docs)
   - Audit transcripts for leaks (verify which files were actually opened vs just sitting in the system prompt).
   - Grade blinded diffs + built artifacts only (strip branch names, SHAs, and notes) using a separate judge model + automated probe tests.

4. Report the scorecard, which docs/skills were never opened, where extra text hurt or helped, and delete everything that fails the pre-registered prune rule. Turn any recurring failure modes into tests or lints, not new prose.

## 边界

- 这份文档只描述流程，不代表已经对任何包执行过审计或消融。
- 删除任何内容前先确认它不是运行时契约（schemas、describe.json 的字段说明、API 文档中的行为承诺）。
- 不把「判断类」规则改写成新的散文；要么保留原文，要么不做。
