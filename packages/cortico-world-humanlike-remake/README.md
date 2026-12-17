# cortico-world-humanlike-remake

人味·重制的执行壳：一个通用 World，对模型只暴露 `humanlike_list` 与 `humanlike_exec`。

- World id：`humanlike-remake`（npm 包名 `cortico-world-humanlike-remake`）
- World API：6
- 数据命名空间：`<dataDir>/humanlike-remake/`
  - `packs/<包 id>/`：Playbook 包（只读）
  - `settings.json`：A 级授权台账（`authorizedTools`）
  - `receipts.json`：最小回执（operationId + 去重键）

## 本票（#4）已做

- 从数据目录读包，经共享校验器 `validatePack` 静态校验；路径用 realpath 前缀守卫，只读、只在数据目录下，包外引用一律拒绝。
- `humanlike_list` 只列当前可用能力；`humanlike_exec` 每次重新校验会话、发言人（当前无法确认即不挂载）、包版本、实现、参数与授权。
- 静态前缀（`worlds.humanlike-remake.envPrompt`）只收 `static_prefix` 模块与 `playbook.always`；同一启用期内逐字节稳定，瞬时读取失败沿用上一份好前缀。
- A 级授权台账：键 = 包 id + 包版本 + 工具 id + 范围（`session:<会话 id>`）+ 级别，24 小时上限。
- 最小回执：同一会话内同一 `operationId` 重复调用返回同一回执；同一 id 换参数则拒绝。回执读不了就拒绝执行。
- 双写权最小检查：`<botDir>/config.json` 读不到旧世界启用位就 fail-closed；旧世界已启用则拒绝启动。

## 未做（后续票）

- `turn_event` 注入通道（#5）。
- 三级授权与面板确认/撤销（#8）。
- 完整回执与超时处理（#10）。
- 两种启用顺序的完整测试（#7）。

## 开发

```sh
pnpm install
pnpm --filter cortico-world-humanlike-remake typecheck
pnpm --filter cortico-world-humanlike-remake test
```
