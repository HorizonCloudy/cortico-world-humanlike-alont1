# variants

同一套「人味 World」在 0.9.4 之后分出的并行实验分支。每个目录是一个完整的可安装包，不是增量补丁。

| 目录 | 版本 | 分支 |
| --- | --- | --- |
| `alont1-memory` | 0.10.0-memory.1 | 记忆与向量 |
| `alont1-memory-scene` | 0.10.1-memory-scene.1 | 记忆与向量 + 情景面板 |
| `alont1-social` | 0.11.0-social.1 | 社交画像（含 memory） |
| `alont1-social-scene` | 0.11.1-social-scene.1 | 社交画像 + 情景面板 |
| `alont1-emotion` | 0.12.0-emotion.1 | 情绪深化 |
| `alont1-emotion-scene` | 0.12.1-emotion-scene.1 | 情绪深化 + 情景面板 |
| `alont1-corpus` | 0.13.0-corpus.1 | 语料与提示词 |
| `alont1-corpus-scene` | 0.13.1-corpus-scene.1 | 语料与提示词 + 情景面板 |
| `alont1-humanizer` | 0.14.0-humanizer.1 | 按模型自动优化 |
| `alont1-humanizer-scene` | 0.14.1-humanizer-scene.1 | 按模型自动优化 + 情景面板 |
| `alont1-ffahub-0.7.7` | 0.7.7 | 经验书库（另一条线，含独立审核服务） |

- 每条的差异、配置键、工具与落盘位置见 [`../docs/variants-report.md`](../docs/variants-report.md)。
- 家族概况与判断见 [`../docs/variants-thoughts.md`](../docs/variants-thoughts.md)。
- 可交互的家族树见 [`../docs/variants-tree.html`](../docs/variants-tree.html)。
- 各目录里带 `skills/cleanup/SKILL.md`：审计 agent-facing 文本、把可机械执行的规则转成 lint/test 的流程说明。

这些包各自保留自己的 MIT 许可与版权声明。
