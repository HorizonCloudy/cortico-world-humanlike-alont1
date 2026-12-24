# Domain Docs

工程类 skill 探索代码库时，怎样消费本仓的领域文档。

## Before exploring, read these

- 仓库根的 **`GLOSSARY.md`**，或
- 如果存在仓库根的 **`GLOSSARY-MAP.md`**：它指向每个上下文各自的 `GLOSSARY.md`，按需读相关的那份。
- **`docs/adr/`**：读与你即将改动的领域相关的 ADR。多上下文仓库还要看 `src/<context>/docs/adr/`。

这些文件不存在就**安静继续**：不提示缺失，也不建议提前创建。`/domain-modeling`（经 `/grill-with-docs` 与 `/improve-codebase-architecture` 触达）会在术语或决定真正定下来时按需创建。

## File structure

单上下文仓库（大多数仓库）：

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

多上下文仓库（根目录存在 `GLOSSARY-MAP.md`）：

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← 系统级决定
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← 上下文级决定
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

本仓是单上下文。

## Use the glossary's vocabulary

输出里提到领域概念时（issue 标题、重构提案、假设、测试名），用 `GLOSSARY.md` 定义过的那个词，不要漂到它明确列在 `_Avoid_` 里的同义词。

如果你要的概念还不在词表里，这是一个信号：要么你在发明项目不用的语言（重新考虑），要么确实有缺口（记下来交给 `/domain-modeling`）。

## Flag ADR conflicts

如果你的输出与现有 ADR 矛盾，明确指出来，不要悄悄覆盖：

> _与 ADR-0007（event-sourced orders）矛盾，但值得重开，因为……_
