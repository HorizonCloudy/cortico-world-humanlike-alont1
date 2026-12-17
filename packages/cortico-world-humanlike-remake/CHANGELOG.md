# CHANGELOG

## Unreleased

- 初版壳：`humanlike_list` / `humanlike_exec` 两个工具。
- 从数据目录加载 Playbook 包，realpath 前缀守卫，静态校验后挂载。
- A 级授权台账（设置文件 + 内存）与最小回执去重。
- 双写权最小检查：旧世界启用位读不到即 fail-closed。
- `turn_event` 通道：随轮投递的延迟附注（piggyback），零工具调用的一轮也能拿到触发模块正文；没有新来信或没有命中时不投递。
- `tool_receipt` 通道：模块详细正文随 `humanlike_exec` 回执按需返回。
- 极简纯提示词包夹具（无工具、只声明 `turn_event`）。
- 引用了当轮无法评估的触发词（如 `quoted_only`）的模块不再挂载，并在目录里说明原因；此前 `unless` 永不命中等于放行。
- 当轮附注：一批多封来信合并事实；游标不越过尚未投递的事件；重挂后旧队列项不重复投递；长积压从末尾按 limit 读取。

## 0.1.0

- 首个开发版本，内容见上；发版时整体归入 0.1.0。
