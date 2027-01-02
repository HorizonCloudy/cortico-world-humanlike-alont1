# 作者 SDK 参考 · 第 2 版设计

**维护者已在 [#75 的裁决](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/75#issuecomment-8124369634)中确定能力范围。** 下表整理这份裁决。其中**受控状态替换（`runState`）与每包 data 空间（`context.data`）已按 [#123](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/123) 落地，凭据面板字段、超时/取消、壳生成审计、模型/联网与一次/常驻模式已按 [#124](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/124) 落地**。规格见 [#113](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/113)。

写现行包请看[共享 SDK](../packages/humanlike-playbook-schema/src/sdk.ts)。启用检查只拿到 `panel`；工具调用有 `tool` 和 `args`，并在执行环境中挂载 `context.data` 端口（绑定 `runState` 的工具另有 `state` 键）。工具运行时完整键见 `reviewedSdk().toolRuntimeKeys` 与 `runStateToolKeys`。现行执行器时限取 `min(宿主剩余, 用户设置（默认 10 秒）, 作者推荐值)`：用户设置在壳配置 `packCodeTimeoutMs`（100–60000 毫秒），作者在模块清单写 `recommendedTimeoutMs`（100–10000，只能缩短，安装预览展示不强制），宿主剩余由 `HumanlikeRemakeOptions.hostRemainingMs` 注入（未提供视为不限；≤0 视为无剩余、不启动）。cortico 现有 `ToolCallContext` 只提供中止信号：`ctx.signal` 中止即取消，启动前中止不启动且不消费令牌，运行中中止则终止执行器、丢弃迟到结果并按结果未知收尾；`context` 不携带 `AbortSignal`、进程或计时器句柄。[隔离默认阻断](adr/0010-isolation-default-to-block.md)已生效。

**模型与联网（#124 slice 4，#75 §2）现行实现：**
- 模块清单可选声明：`network: [{ host, purpose }]`（主机允许清单 + 每主机用途；每模块最多 16 个主机、用途不超过 200 字）与 `model: true`。只有带 `code` 的模块可声明；不声明就是不使用。
- 两项均为可选能力、**默认阻断**：声明了联网或模型代理的模块在用户显式允许前不加载代码、`pack.run` 预检确定失败（不启动、不写任何台账）；授权面板新增「模型与联网能力」区（RPC `capabilities` 只读快照、`setCapabilities` 保存），壳列出声明主机与用途、固定说明和上限，用户逐项允许或撤销。
- 允许按「包 id + 内容哈希」存入 `capabilities.json`（签名保护，纳入启动基线）；包内容一变旧允许作废。未声明能力的模块，`context` 中没有 `network` / `model` 键；只有声明且获准时才挂载 `context.network.fetch(url, options?)` 与 `context.model.complete(prompt)`。
- 联网只经壳的 `guardedText`：只允许 https；主机必须在模块声明清单（精确匹配）；命中阻止名单一律拒绝（壳内置 `NETWORK_BLOCKLIST_BUILTIN`，宿主/用户可经配置 `networkBlocklist` 追加，逗号或空白分隔、子域一并命中）；拒绝私网与回环地址（DNS 解析前后各核一次）；单次超时 10 秒、响应最多 64 KiB、请求体最多 8 KiB、请求头最多 16 项（禁改 Host/Content-Length 等）；禁重定向、不重试；只支持 GET/POST，返回 `{ status, ok, text }`。
- 模型只走宿主配置的模型端口（`WorldHost.cognition`，经 `context.model.complete(prompt)` 转为 `cognition.request({ brief: prompt })`），不用作者地址或密钥；每次运行最多 3 次调用、累计请求 4000 字、累计返回 8000 字（单次超限直接拒绝，返回超限丢弃并报错）；失败不重试。宿主未提供 `cognition` 时，允许可以保存但 `pack.run` 预检确定失败（不启动）。取消或超时只让沙箱不再等待结果：`CognitionHost.request` 目前不收取消信号，已派发的宿主模型调用可能继续跑完（不回滚、不重试）。
- 撤销即时生效：每次联网/模型调用在宿主派发前重读当前允许，运行中途撤销后后续调用直接拒绝（不计数、不发请求）；已发出的请求不回收。
- 用量计入回执摘要（如「联网 1 次」「模型调用 1 次（发送 2 字，返回 5 字）」），并累计进本地用量台账 `capability-usage.json`（只记次数与字数，不记提示词与返回正文、不是安全台账）。
- 两个端口在 worker 与 subprocess 两档都可用：宿主经受控消息通道逐项复核参数，沙箱侧校验只作提早报错，不是信任边界。

**一次与常驻（#124 slice 5，#75 §3；#159 P1 修订）现行实现：**
- 模块清单可选声明 `run: once | resident`（只允许带 `code` 的模块）：`once` 每次调用新建执行环境；`resident` 是常驻实例——壳在 `start` / 保存隔离级别或能力时建立一个并保留，`pack.run` 工具调用复用同一实例（模块级内存跨调用保留）。停用、换包 / 内容哈希变化、崩溃、超时或取消即销毁；`stop` 销毁实例但保留计时器台账，重启按台账重新建立（仍需满足隔离与授权）。
- **常驻模块的模块级内存跨所有会话与人物共享**：上一次调用（无论来自哪个会话或哪次计时器触发）留在模块变量里的内容——包括凭据、`panel` 值与 `args`——之后的任何一次调用都可能读到并作为输出返回。模块不得把调用上下文留在模块级变量里；凭据回显由壳按「该包全部已配置凭据」脱敏（不只本次获准的键），其余内容的隔离靠模块自律。安装预览会就这两点给出壳固定警告。
- 未声明 `run` 时壳自动判定：模块入口源码提到 `timers` 字样（含注释与字符串里的出现；如 `context.timers.set`、解构 / 别名引用）即按常驻处理；否则按一次性处理（启用检查上下文仍只有 `panel`，工具调用无 `timers` 键）。判定按源码文本进行，想表达「不是常驻」就别在入口文件任何位置写出 `timers`。
- 常驻能力是受控的计时器端口 `context.timers`（只在常驻模块的上下文出现；`run: once` 模块没有该键）：`set(id, everyMs)` 登记 / 更新周期计时器、`cancel(id)` 取消并返回布尔、`list()` 返回 `{ id, everyMs, nextAt }` 数组；三者都是异步方法，需要 `await` 并处理 reject。`id` 以字母或数字开头，之后 0–31 个字母数字下划线连字符；`everyMs` 为 1000–604800000 毫秒的整数；每模块最多 8 个。计时器存 `resident-timers.json`（签名保护，按包 id + 内容哈希 + 模块记录）；换包或停用即清除；写权不在本世界时拒绝写入。
- 计时器由壳的周期性刷新驱动（5 秒一次，由壳时钟计算到点）：到点时壳体以 `{ panel, timer: { id }, timers }` 再调用 `run(context)`（模块声明且获准的 `network` / `model` 端口也会一并挂载——即「工具调用时可用」的允许延伸到了后台触发；没有 `data`、凭据或 `state`），那次运行的返回值不交付为回执，也不进 `pack-audit.json`（审计只覆盖工具调用路径）；同一模块的触发与工具调用在常驻实例里串行。错过多个周期只补一次后对齐未来。触发前与排队真正开始前都复核隔离级别、能力允许、模块启用与写权；任一不满足即销毁实例与计时器（写权不在时不触发、不写台账，实例保留待写权恢复）。回调里改了同一个计时器（`set` 新周期）时，本次触发不再覆盖新周期。
- **选择非阻断隔离即允许该包后台运行**：计时器到点自动执行 `run(context)`，无需每次确认。预算按次计：每次后台启用检查与每次计时器触发各有独立的 8 次联网 / 3 次模型上限，且不与工具调用共享计数——预算没有跨周期总量，最小周期 1 秒 × 每模块 8 个计时器意味着持续的后台流量是可能的。用户可在授权面板「常驻计时器」区查看全部已登记的计时器（id / 周期 / 下次到点）并一键清除。
- `once` 的启用检查与工具调用行为不变（启用检查只给 `{ panel }`）；常驻实例的启用检查给 `{ panel, timers }`（可选 `network` / `model`），工具调用在原有键之外多 `timers`（计时器触发那次多 `timer` 与 `timers`，可选 `network` / `model`）。常驻不额外授予数据、凭据、模型或网络权限：`context.data`、凭据、`network`、`model` 仍按各自规则与授权出现。

## 已定的能力与限制

| 用途 | 谁能做什么 | 失败时怎么办 |
| --- | --- | --- |
| 更新一个数值，例如好感值 | 第 2 版的 `pack.run` 工具可用 `runState` 绑定本模块一个声明式状态。读取 `context.state.value` 需 `session.read.<模块>`，只读时只能返回 `keep`。要返回 `replace`，还需 `update` 和 `state.write.<模块>` | 读取失败不能当成初值。壳复核范围、授权、写权和旧值版本，任何一项不符都不提交 |
| 长期保存档案 | `context.data` 的 `get`、`set`、`list`、`delete` 管理 JSON 或文本档案。每包独立，包内模块可互读，每份档案记写入模块。壳按 `pack`、`group`、`private`、`session`、`person` 隔离并按工作场景裁剪。读用 `session.read.<模块>`（A 级），写用 `state.write.<模块>`（B 级），删除或清空用 `data.delete.<模块>`（C 级，每次确认） | 条数或字节超限就拒绝。写入失败按结果未知处理，不重试 |
| 读取设置和凭据 | `context.panel` 只给本模块声明读取的设置。凭据存宿主密钥，只给声明模块，需 B 级授权，用户在面板确认一次，本次启用期内有效。不得回显或写入提示词、回执、日志、导出 | 没声明设置时给 `{}`，解析失败且无合法默认值则不启动。凭据授权撤销即失效 |
| 联网或调用模型 | 两项均可选，默认阻断，须用户明示允许。联网走壳的网络守卫，逐个声明主机和用途并征得同意。模型只用宿主配置，限制次数和字数，记录回执与用量 | 未授权、主机不在允许清单、命中阻止名单或超限都拒绝。只允许 HTTPS，限 10 秒、64 KiB，禁私网、回环和重定向。失败不重试 |
| 一次性或常驻执行 | 入口仍为 `run(context)`。作者可声明 `once` 或 `resident`，未声明时按是否使用常驻能力判断。常驻计时器由壳管理，可跨重启 | 停用、换包或崩溃时销毁常驻实例。重启后重新建立，仍须满足隔离与授权条件 |
| 超时与取消 | 默认取宿主剩余时间和 10 秒中的较短者。用户可调，安装时显示作者推荐值。包只能缩短自身时限。壳管理取消，不向包传递取消或计时器句柄 | 启动前已取消就不调用。超时、取消、停用或撤销时终止执行，丢弃迟到结果 |

壳为上述所有能力记录审计信息，包括结果码、耗时、包与工具标识和必要的回执引用。记录只供本地审计和用户面板查看，SDK 不提供 `context.log`。现行实现：到达执行日志（`OperationJournal.execute`）的 `pack.run` 调用结束时由壳在 `pack-audit.json`（`<dataDir>/humanlike-remake/`，签名保护、保留最近 500 条）追加一条，结果码 `succeeded` / `refused`（执行前被拒）/ `unknown`（启动后失败，或回执没写成——回执缺失时一律记 `unknown`，即使执行并未开始）；不记参数、输出或凭据。**授权待确认、授权被拒、参数不合法等在进入执行日志之前就返回的路径不产生审计条目**，所以没有审计记录不等于没有调用过。面板可在「回执」抽屉点「受审代码审计」（RPC `receipts.packAudit`）查看。

壳在安装预览和授权面板列出全部风险操作，作者不能改写警示。类型限制不能充当沙箱。没有可靠隔离时只允许静态预览。按 [#74](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/74#issuecomment-8086104982) 的分档规则，聊天时用户主动选 worker，仍按 worker 运行，模型调用仍须逐次确认。

例如，模型首次调用带 `runState` 的写入工具，面板先请求 B 级数据授权。用户同意后，下一次调用会请求本次运行包代码的 C 级确认。之后每次执行都要重新确认，B 级数据授权在本次启用期内可复用。已经要求 C 级的工具只用一份单次确认。只回放已有回执时不会再执行代码，也不会消耗新的执行许可。

按 [#122](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/122)，自动流程运行包代码须有用户的[事前明示](adr/0009-pack-code-in-flows-prior-consent.md)，且只有子进程档能运行包代码。选 worker 时，即使用户已明示允许，流程也会跳过运行包代码的那一步，给出回执说明原因，不挂起等待确认。选阻断时不加载包代码。

执行前被拒为确定失败，改正条件后可重新调用。启动后抛错、超时、中止或输出非法，结果未知，先人工核对，不自动重试。字段名与上限按 #124 实现（见上文与共享 SDK 的 `CAPABILITY_LIMITS`）；联网阻止名单内置一份示例名单，宿主/用户只能经 `networkBlocklist` 追加、不能移除内置条目。

按 [#77](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476)，模块仍是可独立启停的行为单元。多个模块可以共用同一工具实现。[#131](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/131) 已在[词表](../GLOSSARY.md)中保留「模块」并补入「实现」。

## 原提案的阅读范围

下文保留 [#93](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/93) 与 [ADR 0011](adr/0011-author-sdk-state.md) 的讨论底稿，基线为 `21aa6b7`。其中只支持一次性运行、不给数据端口、凭据、联网或模型的限制已由上表取代。版本支持范围与工坊模型入口分别以 [#80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721) 和 [#79](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79#issuecomment-8134848489) 为准。示例字段、面板文案与验收步骤仍供讨论。

## 一个例子

作者希望在本人私聊时把本模块的好感值加 2。模块先声明 `bond` 为 0 到 100 的数字，按私聊位置和本人保存。工具只绑定这个状态。壳确认这次调用确实属于这个人、这个包、这个模块，读取快照交给包。包返回新值，壳再次核对后保存。即便作者把字段也叫 `bond`，它也没有修改内置交情档案的权限。

以下是第 2 版 `runState` 清单的局部示例（该字段已可用）。它假定包本身已具备合法的元数据、版本、文件清单和模块入口（`callers` 已随 #120 可用，省略时归一化为只对模型开放，示例从简不写）。

```yaml
id: garden
code: code/garden.js
state:
  - name: bond
    type: number
    default: 0
    min: 0
    max: 100
    scope: [private, person]
tools:
  - id: mark_visit
    implementation: pack.run
    permissions: [session.read.garden, state.write.garden]
    runState: { name: bond, access: update }
```

```js
export async function run(context) {
  if (context.tool !== "mark_visit") return
  const current = context.state.value
  if (current === 100) return { op: "keep" }
  return { op: "replace", value: Math.min(100, current + 2) }
}
```

例如，初值 41 时，确认并成功保存后的值是 43。同一操作重复投递后仍为 43。换发言人、转入群聊、进入工作场景或撤销授权后，旧结果不能作为新一轮的回复。作者拿不到目标人物 ID、存档路径、会话凭据或通用写入函数。

## 原提案的入口与兼容

原提案中，每个模块只导出 `run(context)`。同步结果与 Promise 均可。一次调用新建一次执行环境，结束、超时、撤销或停用后回收。没有 `handler(ctx, input)` 别名，没有常驻对象、定时器、订阅、跨次内存、后台队列或停用回调。跨次只认壳已提交的数据。停用不删档。

| 触发 | 交给作者 | 如何处理返回值 |
| --- | --- | --- |
| 壳启动或保存隔离选择后对符合条件的模块做启用检查 | `{panel}` | 只进入本地运行诊断，不写状态、不触发工具或流程。重复启用开关本身不触发新检查 |
| 第 2 版未绑定 `runState` 的工具 | `{panel, tool, args}` | 字符串作文本，其他可序列化值转 JSON 文本，缺失值用旧版占位。形似 `{op:"replace"}` 也只作文本 |
| 第 2 版显式绑定 `runState` 的工具 | `{panel, tool, args, state:{value}}` | 按下表逐项校验返回值。不能降级到旧文本模式。模型和流程用相同的解析器与执行入口 |
| 工坊预览 | 无 | 静态展示字段、权限和结果示例。无可靠隔离时到此为止，绝不加载作者代码 |

`runState` 只允许出现在第 2 版的 `implementation: pack.run` 实现绑定上。形状严格为 `{name: string, access: "read" | "update"}`，每个工具最多绑定同模块一个已声明的状态。实现绑定继续拒绝声明式工具的 `actions`、`result` 和 `description`，也不借既有 `output` 反推写权限。已有 `output` 与 `runState` 同时声明时拒绝，避免两套输出约定。

**版本边界。** 清单格式第 1 版已退役，现行校验器只支持第 2 版。文件收集与 YAML 解析后，根清单先检查 `schemaVersion`：非正整数报 `E_ROOT_FIELD`；第 1 版与更高或未知版本报 `E_VERSION_SCHEMA`，并跳过当前版本的逐字段形状校验；此前发现的文件错误（如重复路径或路径越界）仍会一并返回。第 1 版包只可查看，或用 `workshop_export` 的 `verbatim` 按原字节另存为只读备份（不改写、不重签，也不能安装）；`verbatim` 只在整包校验仅剩 `E_VERSION_SCHEMA` 且根清单的 `id`、`version`、`schemaVersion`、`hostApi` 可读时可用，其它错误（包括缺少根清单）报 `E_BUNDLE_PACK`，根清单存在但读不到可用的 `id`、`version`、`schemaVersion`、`hostApi` 时报 `E_BUNDLE_SHAPE`。安装或启用被拒，并提示先升级到第 2 版。第 1 版按[流程触发与执行 #73](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/73#issuecomment-8014111525)和[调用方与工具可见性 #74](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/74#issuecomment-8086104982)对根/模块清单 `flows` 与工具 `callers` 的显式拒绝随之退场。见[版本及字段规则 #80](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721)与[清单格式第 2 版 #114](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/114)。

## 原提案的字段与能力

下表记录当时的设想。设置、存储、联网和模型等能力以[维护者的裁决](#已定的能力与限制)为准。

| 字段或动作 | 来源和签名 | 范围与授权 | 不可用时 |
| --- | --- | --- | --- |
| 设置 | `context.panel: Readonly<Record<string, Json>>` | 壳按本模块 `reads` 解析声明的设置与合法默认值，只读副本。禁止敏感值、原始配置、账户资料和授权记录 | 没声明读取时为 `{}`。非法键在校验期拒绝，运行时解析失败且无合法默认值则不启动 |
| 工具及入参 | `tool: string`、`args: Readonly<JsonObject>` | 工具名由已选绑定提供。当前壳核对输入 schema 和字节上限。调用方检查将随 #74 落地，尚未实现。参数不能决定授权、身份或目标范围 | 启用检查不含这两键。工具无参数时给 `{}`，格式错误先拒绝 |
| 状态读取 | `state: {readonly value: Scalar}` | 仅 `runState` 绑定，值取自本模块声明式状态，枚举按字符串。需 `session.read.<模块>`。本次授权、范围和保留期都通过才读取 | 未绑定无此键。合法范围内首次未建档给声明默认值，不顺手落盘。缺轴、过期、墓碑、损坏或端口不可用时拒绝，不能把读失败当初值 |
| 只读结果 | `{op:"keep", text?:string}` | `read` 和 `update` 都可返回，不改状态。文本仅为本次获准的工具结果，不能解释为行动指令，流程不得自动转发 | 缺少必需字段、有未知键、非 JSON 或超限的结果均拒收，不合并半份 |
| 状态替换 | `{op:"replace", value:Scalar}` | 只限 `update`，还需 `state.write.<模块>`。壳重新核授权、写权、目标和旧值版本，走原声明式状态写入。作者不能选别的名字、路径、包或主体 | `read` 返回替换、无权限、目标变更、二次校验失败均不提交。禁止新增键、删档、批量动作、任意事件或其他工具 |
| 日志 | 壳生成结果码、耗时、包及工具标识、必要的回执引用 | 只在本地审计和用户面板查看。无 `context.log`，不把密钥、入参、私聊、状态原文或 stderr 写入普通日志 | 无日志接口。必需的回执账本不可写时不启动，启动后无法收尾则按未知处理 |
| 取消与超时 | 宿主中止信号、停用、撤销和运行时限由壳管理 | 不把 `AbortSignal`、进程或计时器句柄传进 JSON。执行器终止本次 Worker 或子进程，丢弃迟到结果，提交前复核 | 启动前已取消则不调用。无法落实终止或资源约束时不启动。启动后中断按未知处理 |
| 模型、联网与宿主资源 | 不提供模型代理、HTTP、密钥、环境、文件系统、数据库、工具总线和宿主对象 | 模型和网络的 SDK 调用额度均为 0，不创建计费请求。工坊混搭另见 [#79](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79#issuecomment-8134848489)，不得借包代码开通 | 上述字段始终缺席。清单索要这些能力时拒绝，不提供透传或自定义地址 |

`Scalar` 仅包含布尔值、有限数字和字符串。所有输入均为与宿主脱离的 JSON 副本。接收端在结构化克隆或 JSON 解析**之后**递归冻结，再交给 `run`。只读类型和冻结只能防误改，无法承担进程隔离。保留工具参数硬上限 4,096 字节、回执 8,192 字符、执行输出合计 1 MiB。

基线和当前执行器都默认限时 10 秒（`DEFAULT_TIMEOUT_MS`）。第 2 版已按 #124 落地：取宿主剩余时间、用户设置（壳配置 `packCodeTimeoutMs`，默认 10 秒）与作者推荐值（`recommendedTimeoutMs`，只能缩短）三者中的最小值。先完整解析和校验结构化结果，再按文本回执上限处理展示，不从截断的 JSON 中提取写入建议。

## 写入与重放

以下为候选步骤。工具调用方判定（`callers`）的模型视角可见性分层已随 #120 落地；事前明示的壳侧台账、授权面板与共享判定已随 #122 落地，流程执行器的步骤跳过接线仍待 #119/#121。隔离检查与流程事前明示的先后顺序仍属提案。

1. **先校验声明和身份。** `callers` 缺省仅模型，流程必须显式列出。模型不可见的工具不能通过 `humanlike_exec` 绕过目录，拒绝前不登记授权、回执或事件。入口不接受作者传来的身份。壳或 Persona 从可信来源绑定包、模块、调用方、操作号和当前上下文。
2. **先过隔离和受审代码检查。** 检查人工审核、签名与首次信任记录、清单、内容哈希、用户隔离选择和可执行环境。对同一份经核对的包再核授权。模型仍需 C 级逐次确认。流程的事前明示只解决代码能否执行，状态读写分别核对对应作用域内覆盖 A、B 的有效授权。没有合法的授权载体就跳过，不能以代码确认代替数据许可。
3. **先确定最小范围。** 宿主按 `pack / group / private / session / person` 的位置与主体规则求交集。首版 `runState` 只接当前谈话面内可确定位置和主体的声明，禁用包级共享写及跨会话聚合。对已知会话的同一人私聊，按声明决定是否再按会话细分。工作场景、群聊和缺少可信主体时不读写私聊档案。定时触发缺少所需会话或人物时跳过，绝不借上一轮。写目标、源版本和本次授权凭据留在宿主。
4. **再判断是否重复。** 同一操作并发或重投时，副作用最多执行一次。旧内容只在调用方、目标范围、当前权限与内容版本均匹配时返回。范围无法核对的旧回执仍用于去重，用户可在面板核对。通过去重后才读取快照。新执行须先落 `running`，模型的逐次确认凭据在执行前消费。
5. **一次提交。** 只接受声明的标量类型和枚举。数值沿用现有状态写路径的上下限夹取，由壳报告实际提交值和夹取事实。提交前复核内容哈希、启用状态、有效授权、撤销、最新范围、写权与快照版本。版本不符不覆盖。更新索引和状态须走壳已有的数据面和通知，不能直接写文件。成功回执由壳生成，作者文字不能充当已保存的证据。

## 隔离选择和流程明示

### 已有裁决

[流程事前明示](adr/0009-pack-code-in-flows-prior-consent.md)与[默认阻断](adr/0010-isolation-default-to-block.md)规定了以下边界。默认阻断已在安装与授权面板生效；事前明示的授权面板、签名保护台账与共享判定函数已随 #122 落地壳侧，自动流程执行器尚未实现。

- 按 [#74 的默认档裁决](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/74#issuecomment-8086104982)，默认和推荐均改为阻断。没选过或包内容已变时阻断，旧选择只在同包同哈希时适用。
- 聊天时，用户主动选了 worker 的包仍按 worker 运行，模型调用仍需逐次确认。worker 只提供有限的故障隔离，不隔离文件、网络或密钥。
- 自动流程里，选阻断就不加载代码，选 worker 则跳过运行包代码的那一步，不挂起。回执说明原因和更改隔离级别的方法。只有子进程档可进入自动流程的包代码执行路径，Node 权限模型本身仍不拦网络。无可靠执行隔离时，未受信代码只允许静态预览。
- 流程明示绑定包 ID 与内容哈希，可随时撤销。模型入口不能使用流程明示。流程缺明示时跳过并回执，不登记逐次确认。其他 C 级步骤仍静态拒绝。界面仍限受约束的 iframe，不能作为另一条执行路径。

「不隔离密钥」指不可把同进程或可访问文件中的凭据视为已隔绝。当前引导代码会按白名单传环境，剔除常见密钥类变量，且上下文不提供 `secret`。这两件事没有消除同进程和可读文件的风险。签名校验只能确认来源及内容一致性。

### 面板与检查顺序的候选方案

以下面板入口的固定文案与检查顺序已在 #122 的壳侧落地：授权面板「自动流程中的包代码（事前明示）」段按壳下发文案展示，展开说明并勾选二次确认；前置条件不满足时说明原因并禁用肯定按钮；已允许或旧记录仍在（含内容变化后失效的 stale 记录、包改为纯数据后的旧记录）时都在当前包该段内提供撤销按钮；共享判定为 `decideFlowPackRun`。候选里的独立「记录 → 已授权」撤销入口与授权 / 撤销 / 失败的用户可见历史仍延后。是否增设作者填写的通用风险说明字段及自动流程执行器接线亦待后续。联网时必须声明主机与用途，不能靠包说明代替。

**风险说明**　建议不在清单新增风险说明字段。作者可在包说明里补充背景。壳的警示仍由壳提供，作者不能改写或隐藏。

**面板位置**　壳的「设置 → 隔离级别」先选档。「等你 → 授权 → 自动流程中的包代码」列包名、版本、作者、内容哈希、隔离级别、工具与读写范围。未满足前置条件时说明原因，禁用肯定按钮。明示默认关闭，必须展开详情并二次确认。撤销入口常驻「记录 → 已授权」，撤销后未开始的任务跳过，在途终止并拒收迟到结果。选择、撤销和失败均留用户可查的记录。

- 固定标签为 **高风险 · 自动运行包代码**。
- 壳的固定警示为「此包可在没有聊天提示时运行代码。子进程权限模型本身不阻止联网。请确认你信任作者，并核对这次允许读取和写入的数据。」
- 壳的固定说明为「签名和隔离不能保证代码没有风险。此选择只适用于当前包和当前内容，不能代替其他授权。你可以随时撤销。已经完成的操作不会自动撤回。」
- 按钮使用「保持阻断」和「我已了解风险，允许此版本在自动流程中运行」。撤销按钮为「撤销自动运行许可」。

**候选检查顺序**　明示保存在用户侧，不随包导入或导出。自动流程拟先查阻断与隔离能力，再查明示，加载前重验内容。部署环境须满足执行所需的文件、凭据和网络隔离。条件无法验证时只预览，不自动换档。

## 失败行为和验收

| 时点或条件 | 期望结果 | 是否重试 |
| --- | --- | --- |
| 第 2 版工具形状混用、绑定非法、未声明权限 | 校验时报文件和字段，工坊与壳一致拒绝 | 修正声明后重新校验 |
| 模型请求仅流程工具、缺少作用域事实或隔离未满足 | 不加载代码，不提供快照。流程跳过时回执说明原因。因隔离级别跳过时，还要写明如何更改级别 | 不自动重试 |
| 仅缺模型的有效授权 | 走现有面板确认，本次不执行 | 确认后由新调用重新校验 |
| 确定未启动，如取消、无写权或校验失败 | 前置拒绝或 `failed`，执行前拒绝不消费逐次确认凭据，业务状态不变 | 修复条件后按已有回执策略处理 |
| 启动后抛错、超时、中止、输出非法、权限变化或写入冲突 | 不接收新建议，已启动的代码有无其他影响无法保证，记 `unknown`。不展示成功 | 先人工核对，不换号重发 |
| 状态已提交但回执写失败 | 保留已知事实和未完成记录，不假装回滚 | 按未知处理，禁止补写一次 |
| 成功后同范围重投、换人重投、版本变更 | 同范围有效授权可复用。范围不明不回显，内容变化重新审核及授权 | 不重复副作用 |

落地测试至少覆盖旧字符串与形似动作的 JSON、启用检查不写状态、两种传输后的深冻结、绑定不存在或越权、缺主体及跨群、两次并发替换、撤销和迟到完成、重复操作、崩溃重启、代际切换、阻断、Worker、子进程无明示、子进程有明示以及明示被撤销。工坊静态校验与壳运行期都要有拒绝用例。流程和模型按相同规则验证，不能把当前冒烟脚本的成功当作新版协议已经通过。

## 原提案的基线与后续交接

这里的路径相对仓库，`R` 为 `packages/cortico-world-humanlike-remake`，`S` 为 `packages/humanlike-playbook-schema`。

| 基线证据 | `21aa6b7` 时的行为 |
| --- | --- |
| `S/src/sdk.ts:16–53`，`R/src/world.ts:4033–4040,4554–4639,4654–4671` | 启用和工具各有一次性入口。面板值来自 `reads`。没有作者状态、日志、撤销或模型端口 |
| `R/src/reviewed/entry.ts:394–420`，`R/src/reviewed/isolation.ts:90–141,243–263,331–348` | 构造时深冻结，传输接收端未重冻。子进程从参数取上下文。新状态快照不得放进命令行，使用受控的单次消息通道 |
| `R/src/reviewed/pack-tool.ts:39–95`，`R/src/operation-journal.ts:239–365`，`S/src/tools.ts:80–98` | 当前结果只转工具回执。已有开始前失败、开始后结果未知及大小限制。外层中止不等于已终止实际执行环境 |
| `S/src/types.ts:84–126`，`S/src/validate.ts:574–644`，`S/src/state.ts:1–33` | 旧实现绑定有 `input/output`，没有 `runState`。现有声明式状态提供类型、范围和读写规则 |
| `S/src/isolation.ts:19,45–66,99–104` 与 `R/src/reviewed/isolation.ts:174–187` | 当时标 Worker 默认且推荐，未确认选择会阻止执行。[#98](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/pull/98) 已将默认和推荐改为阻断 |

### 后续裁决

- [#77 模块与实现](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/77#issuecomment-8133525476) 保留包和模块身份，沿用现有存储键，不涉及拆分或迁移。
- [#78 使用者设置与预览](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/78#issuecomment-8134093509) 沿用 [ADR 0009](adr/0009-pack-code-in-flows-prior-consent.md)。`pack.run` 的流程事前明示按包 id 与内容哈希保存。内容一变，旧明示即失效。无需引入全局 `revision`。
- [#79 混搭](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/79#issuecomment-8134848489) 单独规定工坊只能使用宿主提供且明确授权的模型入口。含代码的混搭包由作者在工坊审核后显式签名。
- [#80 未知字段](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/80#issuecomment-8135409721) 要求第 2 版校验器拒绝工具绑定里的未知键。顶层 `x-` 备注只作数据，不能给工具增加权限。

流程读取哪份挂载视图仍是 [#113](https://github.com/HorizonCloudy/cortico-world-humanlike-alont1/issues/113) 留下的开放问题。
