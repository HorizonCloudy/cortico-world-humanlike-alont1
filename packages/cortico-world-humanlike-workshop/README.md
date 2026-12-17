# cortico-world-humanlike-workshop

人味工坊：独立的 Cortico World，给包作者提供 schema 说明、包骨架与静态校验。
它与壳（`cortico-world-humanlike-remake`）引用同一份 `humanlike-playbook-schema` 与同一个
`validatePack` 入口；在两边使用同一张实现表时，同一份包得到同一结果。

- World id：`humanlike-workshop`
- World API：6（`cortico.api`）
- 包名：`cortico-world-humanlike-workshop`

## 工具（v1 / #22）

| 工具 | 作用 |
|---|---|
| `workshop_schema` | 只读返回共享包的版本常量、触发词表、注入通道、面板字段类型与错误码表。 |
| `workshop_template` | `kind=minimal` 给最小可校验包，`kind=family` 给家族模块骨架；返回路径与内容。 |
| `workshop_validate` | 对 `files`（路径 + 文本）或 `draft`（草稿目录）跑共享校验器，返回「通过」或逐条 code、文件、字段与原因。 |

`preview`（#23）与 `export` / `import`（#24）不在本版本，也不写进 `describe`。

## 草稿目录

- 缺省：`<dataDir>/humanlike-workshop/drafts`。
- 配置项 `worlds.humanlike-workshop.draftsRoot`：留空用缺省；相对路径按数据目录解析，且解析后必须仍在数据目录内；
  绝对路径视为用户明确给定的目录，原样使用。
- 只有工坊启用（`worlds.humanlike-workshop.enabled=true`）时才读草稿目录；未启用时 `workshop_validate`
  仍可校验直接传入的 `files`，但不碰磁盘。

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
