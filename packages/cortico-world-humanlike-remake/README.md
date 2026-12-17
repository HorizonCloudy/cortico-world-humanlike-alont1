# cortico-world-humanlike-remake

人味·重制的执行壳：一个通用 World，对模型只暴露 `humanlike_list` 与 `humanlike_exec`。

- World id：`humanlike-remake`（npm 包名 `cortico-world-humanlike-remake`）
- World API：6
- 数据命名空间：`<dataDir>/humanlike-remake/`
  - `packs/<包 id>/`：Playbook 包（只读）
  - `settings.json`：A 级授权台账（`authorizedTools`）
  - `receipts.json`：最小回执（operationId + 去重键）

## 本票（#4、#5）已做

- 从数据目录读包，经共享校验器 `validatePack` 静态校验；路径用 realpath 前缀守卫，只读、只在数据目录下，包外引用一律拒绝。
- `humanlike_list` 只列当前可用能力；`humanlike_exec` 每次重新校验会话、发言人（当前无法确认即不挂载）、包版本、实现、参数与授权。
- 三条注入通道：
  - 静态前缀（`worlds.humanlike-remake.envPrompt`）只收 `static_prefix` 模块与 `playbook.always`；同一启用期内逐字节稳定，瞬时读取失败沿用上一份好前缀。
  - 当轮事件附注经 `pushDeferred`（`piggyback`）随轮投递：渲染时读最新来信、归一化成 `TurnFacts`、调共享 `planTurn`，只给声明 `turn_event` 且已挂载的模块正文；没有新来信或没有命中时返回 null，不投递、不唤醒模型。
  - `tool_receipt` 模块的详细正文随 `humanlike_exec` 回执按需返回，不写前缀、不进附注。
- A 级授权台账：键 = 包 id + 包版本 + 工具 id + 范围（`session:<会话 id>`）+ 级别，24 小时上限。
- 最小回执：同一会话内同一 `operationId` 重复调用返回同一回执；同一 id 换参数则拒绝。回执读不了就拒绝执行。
- 双写权最小检查：`<botDir>/config.json` 读不到旧世界启用位就 fail-closed；旧世界已启用则拒绝启动。

## 本票（#6）已做

- 随包分发的只读样包 `packs/idiom-session/`：模块 `lookup` 带 `when: [direct_request]`、`inject: [turn_event, tool_receipt]`，工具绑定 `builtin.local_dictionary`（权限 `dictionary.read_current_session`，`output: {text: string}`），面板开关 `lookup.enabled`。
  - 它**不是**共享样例 `minimalPackFiles()`（`idiom-local`）的副本：id 故意不同，内容也不同（没有 `tests` 文件、双注入通道、更详细的提示词与面板说明）。共享样例是通用合规样例，本包是壳内实际分发的演示包，不随共享样例漂移。
  - 样包不再带 `tests/cases.yaml`：在 #25 的声明式测试运行器落地前，不发行没有解释器的第二套语法。
- 当轮事实按会话分区（`TurnContext`：`sessionKey`、`fromCursor`、`triggers`、`evaluable`、`senderKeys`）：`list` / `exec` 只取 `ToolCallContext.role` 对应的那一份，A 的提问不会被 B 的闲聊挤掉，B 也拿不到 A 的触发事实。切包 `refresh`、游标回退、无来信批次、断开宿主都会清空。
  - 宿主的事件信封没有 session id；会话键先取 meta 的显式会话字段（`sessionKey` / `sessionId` / `session` / `conv`），再退到 `senderKey`（会话/频道键）。两者都与工具调用的 `role` 不一致时按无上下文处理（fail-closed），不借用别的会话。
- 来信归一化补上引用与本人正文：引用原话从信封的 `quote` / `quoted` / `reply` 字段读（字符串，或对象里的 `text` / `messageText` / `content`），正文去掉引用的**全部**出现再判定。
  - 引用被截断（带省略号）、只剩括号或在正文里找不到时，本人正文记为空并标记 ambiguous：既不把别人的提问当成本人的请求，也不假装只剩引用。
  - 这些信封形状是当前已知的假设（Speculative），由 `test/turn.test.ts` 钉住；拿到真实信封样例（可脱敏）后再校准。
- `direct_request` 收紧：必须有问号、明确的疑问/请求用词或显式 @；不再因为是私聊就算请求，也不再把裸的「呢」「吗」「什么」当疑问标记（「今天天气不错呢」「没什么」不算）。
- 本地词典只在当前会话的事件里查：壳把该会话的发送者键与历史上界交给实现。
  - 上界是开区间（`cursor === beforeCursor` 的条目被排除），缺省或游标回退时拒绝读取，不退化成整库可读。
  - 早先的提问/请求用同一套问句判定排除，不只排本批；bot 自己与内部来源的事件也排除。
  - 先取历史窗口再过滤，最后才截断到 5 条：更早的噪声不会挤掉真正的词条。
  - 未命中明确回「本地没查到」，不推断词义不存在。
- 测试与反例（只引用、普通闲聊、模块关闭、包未启用、未授权、跨会话、会话隔离、早先提问、边界、历史窗口）全部用假宿主与合成词典，不调模型、不出网。
- 壳内往返测试：导入→启用→授权→触发→执行→返回→卸载后档案仍在；跨包往返（工坊导出 → 壳导入）等 #24。

## 未做（后续票）

- 三级授权与面板确认/撤销（#8）：面板控件目前只有声明，没有真实点击测试；`dictionary.read_current_session` 的权限名与 A/B/C 级别也还没按宿主字段重定。
- 完整回执与超时处理（#10）。
- 两种启用顺序的完整测试（#7）。
- 转发、历史等更细的来信归一化：还没有真实事件形状，模块引用这些词时按不可评估不挂载。
- 跨包往返（#24）与声明式测试运行器（#25）。

## 开发

```sh
pnpm install
pnpm --filter cortico-world-humanlike-remake typecheck
pnpm --filter cortico-world-humanlike-remake test
```
