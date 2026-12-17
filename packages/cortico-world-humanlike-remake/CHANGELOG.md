# CHANGELOG

## Unreleased

- 包覆盖与升级（#9）：内置包（`<packageDir>/packs`）与用户包（数据目录）分开；同 id 默认内置优先，只有 `overrides.json` 里显式批准且内容指纹一致的用户包才替换。
- `PackManager` 两步式服务：`plan` 只读预览权限/工具差异（新增、移除、扩大、缩小与工具变化）并返回确认令牌；`apply` 核对令牌与包快照后才写盘。同 id 覆盖内置包默认拒绝，版本相同不算升级。
- 替换/升级成功后按包 id 让旧授权失效、旧待确认请求作废；拒绝或取消不改任何文件。`AuthorizationLedger.revokeWhere` 一次撤销一组授权。
- 包覆盖审查修复：`apply` 改为可回滚提交（先 staging 并复核，再备份、按「旧授权/待确认 → 替换台账 → 包目录 → 清理」提交；失败反向恢复）。`ok:false` 不带 `partial` 时保证无文件改动；回滚失败才返回 `partial` 与恢复步骤。
- 确认令牌改为服务端一次性 nonce（内存、5 分钟过期、消费一次即作废），重算/伪造的令牌被拒；`plan`/`apply` 明确只供面板 RPC，不给模型。
- `PackManager` 的写权守卫、授权台账与待确认队列改为必填依赖；每个写点前复读写权；先 realpath 守卫再建目录。
- 替换台账记录内置包版本与指纹：内置包升级后旧批准失效，必须重新预览；`overrides.json` 改用 `formatVersion`/`packVersion` 并校验 semver 与指纹格式。
- 版本比较改为严格 semver（预发布、数字段按规范，不再 `parseInt||0`）；`plan`/`apply` 校验工具 id 字符集；当前包清单 id 必须与请求 id 一致。
- 同 id 用户包被内置包挡住时，`list` 与面板状态灯显示原因与替换入口；已批准的用户包校验失败时不静默回退内置包，报错并给出恢复办法。
- `loader` 路径守卫与「内置胜出」返回块收拢；`diff` 删掉无用字段与中间人；`tryVoidWhere` 返回 `{removed,error?}`，需要作废必须成功的调用方据此中止。

- 三级授权（#8）：A 会话级、B 启用级、C 逐次。级别策略只有一张表（`src/authorization/levels.ts`）：排名、TTL、待确认寿命、范围种类、是否免重问、用途文案。权限 → 级别的映射也在这张表里，未知权限最严；`maxLevel([])` 返回 C，不再 fail-open 成 A。
- 授权范围改为判别联合 `{kind:'session'|'enablement', …}`；授权键改为结构化 JSON 编码，替代可碰撞的 `|` 拼接；工具 id 的字符集在加载期与建键时检查。
- 包与工具身份统一为 `PackIdentity` / `ToolRef`，台账、待确认队列、授权目标共用，不再各拼一份字段。
- 启用期（enablement）在 `start` 生成、`stop` 失效；B 级范围与 B/C 的单调过期锚点都绑它，同一进程 stop→start 也是新启用期。
- A 级有生产授权入口：待确认队列可确认 A 请求，面板 `grant` 可直接授予（显式会话范围 + TTL，按 A 级封顶，只接受 A 级工具）；`exec` 无授权时返回待授权回执，不是永久拒绝。
- 授权面板可达：`webUi()` 声明 `authorization` 面板，随包提供预构建的 `webui/client.js`（待确认、确认/拒绝、授权列表、撤销、A 级授予、导出备份），manifest 声明 `webUiClient` 并带进 `files`。
- 未授权模块不再挂载或注入提示词；`list` 把未授权项单独标为「待授权」，不当作可用能力。
- C 级令牌移到最终写权检查之后、执行之前焚毁：写权被切走时令牌保留，恢复后仍可用。
- 待确认队列每次操作重读文件；过期同时看墙上时钟与单调锚点；确认/拒绝/执行共用同一套状态检查。`markConfirmed` / `deny` 落盘前补写权守卫。
- 授权台账契约统一：读方法只看快照，写方法各自 refresh → 守卫 → 落盘成功后才更新内存；`isGrantLive` 只判时间，身份匹配由键查找或谓词完成。
- 面板方法分派收敛到 `AuthorizationService.invoke`（含 `grants`、`grant`、`export`）；`authorization.ts` 拆成 `authorization/{levels,scope,panel,service}.ts`。
- 测试夹具合并到 `test/helpers/grants.ts`（包 id/版本、工具、级别、范围、时间参数化）；新增只读 confirm/deny、A 级 RPC 授予、队列外部改动、待确认单调过期、C 令牌保留、B 启用期、未授权不注入、面板产物等用例。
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
