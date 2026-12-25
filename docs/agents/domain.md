# Domain Docs

工程类 skill 探索代码库时，怎样消费本仓的领域文档。

本仓是单上下文。动手探索前读这两处：

- 仓库根的 **`GLOSSARY.md`**。
- **`docs/adr/`**，读与你即将改动的领域相关的 ADR。

## Use the glossary's vocabulary

输出里提到领域概念时（issue 标题、重构提案、假设、测试名），用 `GLOSSARY.md` 定义过的那个词，不要漂到它明确列在 `_Avoid_` 里的同义词。

如果你要的概念还不在词表里，这是一个信号：要么你在发明项目不用的语言（重新考虑），要么确实有缺口（记下来交给 `/domain-modeling`）。

## Flag ADR conflicts

如果你的输出与现有 ADR 矛盾，明确指出来，不要悄悄覆盖：

> _与 ADR-0007（WASM 与隔离能力评估）矛盾，但值得重开，因为……_
