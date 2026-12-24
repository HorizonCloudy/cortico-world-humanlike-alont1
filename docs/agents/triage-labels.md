# Triage Labels

各 skill 用五个规范化的 triage 角色说话。本文件把角色映射到本仓 issue tracker 里实际使用的标签字符串。

| 规范角色 | 本仓标签 | 含义 |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | 维护者需要评估这条 issue |
| `needs-info` | `needs-info` | 等待报告者补充信息 |
| `ready-for-agent` | `ready-for-agent` | 已完全写清，可交给离线 agent |
| `ready-for-human` | `ready-for-human` | 需要人工实现 |
| `wontfix` | `wontfix` | 不会处理 |

当某个 skill 提到一个角色（例如「打上 AFK-ready 标签」），就用上表对应的标签字符串。

要换词表时，只改「本仓标签」这一列，并同步在 GitHub 上创建/改名标签。
