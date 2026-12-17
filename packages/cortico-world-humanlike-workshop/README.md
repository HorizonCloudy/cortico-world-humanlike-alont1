# cortico-world-humanlike-workshop

人味工坊：独立的 Cortico World，给包作者提供 schema 说明、包骨架、静态校验与一轮预览。
它与壳（`cortico-world-humanlike-remake`）引用同一份 `humanlike-playbook-schema`、同一个
`validatePack` 入口与同一个 `planTurn` 规划器；跳过原因文案、路径归一化与字节口径也从共享包取。
在两边使用同一张实现表时，同一份包得到同一结果。
两包之间零 import：工坊不引用壳的任何实现。

- World id：`humanlike-workshop`
- World API：6（`cortico.api`）
- 包名：`cortico-world-humanlike-workshop`

## 工具（v1）

| 工具 | 作用 |
|---|---|
| `workshop_schema` | 只读返回共享包的版本常量、触发词表、注入通道、面板字段类型与错误码表。 |
| `workshop_template` | `kind=minimal` 给最小可校验包，`kind=family` 给家族模块骨架；返回路径与内容。 |
| `workshop_validate` | 对 `files`（路径 + 文本）或 `draft`（草稿目录）跑共享校验器，返回「通过」或逐条 code、文件、字段与原因。 |
| `workshop_preview` | 对 `files` 或 `draft` 加一轮事件事实（`triggers`，可选 `disabled` / `unauthorized`）跑共享 `planTurn`：`static_prefix` 按开包事实单独规划，`turn_event` / `tool_receipt` 按本轮事实；返回挂载模块、各通道会注入的文本、成本估计、冲突与跳过原因。 |

`export` / `import`（#24）不在本版本，也不写进 `describe`。

## 预览与成本口径

`workshop_preview` 先把包交给共享校验器；不通过就只回校验错误，不做规划。通过后：

- 触发匹配、冲突组、去重全部由共享 `planTurn` 决定，工坊不复制壳的逻辑。
- 规划分两次，口径与壳一致：
  - `static_prefix`：开包时组装（壳的 `StaticPrefixCache`），事实是 `always` + `speaker_unknown` +
    当前停用/未授权；同一启用期内逐字节不变，不随本轮触发词变化。声明 `static_prefix` 的模块
    如果只在当轮触发词下挂载，预览会显式警告：本轮它不会进前缀，要等重新开包。
  - `turn_event` 与 `tool_receipt`：用本轮事实（`triggers`，可选 `disabled` / `unauthorized`）。
- 只有挂载的模块才会去文件集合里取提示词正文；未触发、停用、未授权、冲突落选的模块不加载正文。
- 每条通道的文本按壳实际注入的量：每段 `trim()`，`static_prefix` 与 `turn_event` 以 `\n\n`
  连接（连接符也计成本）；`tool_receipt` 只计提示词正文，工具返回正文未计入，预览显示摘要。
- 成本算法：字符数按 Unicode 码点；近似 token = `round(UTF-8 字节数 / 2.2)`。这个估算沿用
  旧世界养成台的字节 / 2.2 口径（不是壳的能力，壳没有 footprint）。`BYTES_PER_TOKEN` 只在共享
  `humanlike-playbook-schema` 里定义一次。通道与合计先累加字节再除一次，避免逐条四舍五入的漂移。
- 基线与 `list` 回执：即使没有模块挂载，模块目录、`list` 回执与冷启动仍然计成本。`list` 没有
  当轮上下文，按开包事实规划。预览给出目录与 `list` 回执的字符数 / 字节数 / 近似 token；
  冷启动没有可估算的固定正文，只说明、不编数字。

## 草稿目录

- 缺省：`<dataDir>/humanlike-workshop/drafts`。
- 配置项 `worlds.humanlike-workshop.draftsRoot`：留空用缺省；相对路径按数据目录解析，且解析后必须仍在数据目录内；
  绝对路径视为用户明确给定的目录，原样使用。
- 只有工坊启用（`worlds.humanlike-workshop.enabled=true`）时才读草稿目录；未启用时 `workshop_validate`
  与 `workshop_preview` 仍可处理直接传入的 `files`，但不碰磁盘。

## 安全边界

- 草稿只当数据读：只读取数据类扩展名（`.md`、`.markdown`、`.txt`、`.yaml`、`.yml`、`.json`），
  其余文件以空文本交给校验器报 `E_FILE_TYPE`。
- 绝不 `import` / `eval` / `vm` 包内文件。
- 相对草稿根的名字走两段路径守卫：先词法前缀（拒 `..`），再 realpath 前缀（拒符号链接越界）。
- 用户明确给定的绝对目录以自身为根，内部每个条目仍逐个走 realpath 前缀守卫；
  UNC 与设备路径（`\\server\share`、`\\?\`、`\\.\`）在解析前拒绝，避免触发网络访问。
- 路径守卫失败返回稳定错误码（`E_DRAFT_ROOT`、`E_DRAFT_PATH`、`E_DRAFT_NOT_FOUND` 等）与原因。
- 本 World 不调模型、不出网、不写文件。

## 开发

```bash
pnpm install
pnpm --filter cortico-world-humanlike-workshop typecheck
pnpm --filter cortico-world-humanlike-workshop test
```
