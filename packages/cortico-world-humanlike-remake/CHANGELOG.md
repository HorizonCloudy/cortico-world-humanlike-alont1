# CHANGELOG

## Unreleased

- 写权互斥（#7）：`writerBlocked()` 统一判定，`preflight`、`start` 与每个写点前（`exec` 入口、实现调用前、回执、授权台账、事件推送）都复读 `worlds.humanlike.enabled`；只读时同时停写、停注入（`envPromptVars()` 返回 null、静态前缀不更新）、停推事件。
- 在途写：检查通过后写权被转走时，未执行副作用就拒绝；已执行则回「结果未知」，不回滚、不重试、不落回执，并记内存去重标记（operationId + 去重键），同一 id 重试只回人工核对。
- 写权面板：徽标显示持有者（重制版/旧世界/未知），状态灯给切换方式与只读原因。
- 写权判定、文案与面板映射收敛到 `src/writer.ts`（原 `legacy.ts` 并入）；`world.ts` 只调用。
- 测试补齐两种启用顺序、切换瞬间的在途写、阶段注入复读、带回执完成、只读停注入/停附注、授权台账 grant/revoke 守卫与面板持有者映射；`LegacyGate` 三态口径不变（段缺失=未启用，段存在但形状不对=未知并 fail-closed），README 写明这是对契约的解释。
- 当轮事实按会话分区（`TurnContext`）：`list` / `exec` 只取当前会话的那一份，多会话不再串用；切包、游标回退、无来信批次、断开宿主都会清空。
- 引用与本人正文：去掉引用的全部出现；引用被截断/找不到/只剩括号时不把整段当本人正文。`direct_request` 不再因私聊放行，也不再认裸的「呢」「吗」「什么」。
- 本地词典：按当前会话的发送者键过滤，排除早先的提问与 bot 自己的事件；历史上界为开区间，缺省时拒绝读取；先过滤历史窗口再截断。
- 样包改为 `packs/idiom-session/`（与共享样例 `idiom-local` 明确区分）：去掉不可达的 `unless: [quoted_only]`、没有解释器的 `tests/cases.yaml`，输出声明改为真实的 `{text: string}`。
- 测试脚手架抽到 `test/helpers/world.ts`：包根、工具调用与附注消费只有一份；授权台账夹具从 `ShellSettingsFile` 派生。
- 初版壳：`humanlike_list` / `humanlike_exec` 两个工具。
- 从数据目录加载 Playbook 包，realpath 前缀守卫，静态校验后挂载。
- A 级授权台账（设置文件 + 内存）与最小回执去重。
- 双写权最小检查：旧世界启用位读不到即 fail-closed。
- `turn_event` 通道：随轮投递的延迟附注（piggyback），零工具调用的一轮也能拿到触发模块正文；没有新来信或没有命中时不投递。
- `tool_receipt` 通道：模块详细正文随 `humanlike_exec` 回执按需返回。
- 极简纯提示词包夹具（无工具、只声明 `turn_event`）。
- 引用了当轮无法评估的触发词（如 `history_only`）的模块不再挂载，并在目录里说明原因；此前 `unless` 永不命中等于放行。
- 当轮附注：一批多封来信合并事实；游标不越过尚未投递的事件；重挂后旧队列项不重复投递；长积压从末尾按 limit 读取。
- 随包分发的只读样包 `packs/idiom-session/`：本地查梗模块（`direct_request`、`turn_event` + `tool_receipt`、`builtin.local_dictionary`、面板开关 `lookup.enabled`）。
- 来信归一化补上引用与本人正文：`direct_request` 只认带问句/请求标记或 @ 的正文，`quoted_only` 在整批只有引用时成立。
- 工具入口按会话取当轮触发事实；没有该会话的上下文时用无上下文词表（fail-closed）。
- 本地词典只查当前会话、本批来信之前且不是早先提问的内容；未命中明确回「本地没查到」，不推断词义不存在。
- 壳内往返测试（导入、启用、授权、触发、执行、返回、重装后档案仍在）与反例（只引用、普通闲聊、模块关闭、包未启用、未授权、跨会话）全部走假宿主与合成词典。

## 0.1.0

- 首个开发版本，内容见上；发版时整体归入 0.1.0。
