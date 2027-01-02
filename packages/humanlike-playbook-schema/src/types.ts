/** 共享类型：清单、模块、面板、测试用例与校验结果。 */
import type { ErrorCode, InjectionChannel } from './constants.ts'
import type { NetworkHostDeclaration } from './capability.ts'
import type { CollectionDeclaration } from './collections.ts'
import type { DerivationRecord } from './derivation.ts'
import type { EventLimits, ModuleEvents } from './events.ts'
import type { MachineDeclaration } from './machine.ts'
import type { PackMeta } from './meta.ts'
import type { RuleAction, RuleDeclaration, RuleLimits } from './rules.ts'
import type { StateDeclaration } from './state.ts'
import type { ModuleStartup } from './startup.ts'
import type { TemplateDeclaration } from './templates.ts'
import type { TimeLimits, TimeRule } from './time.ts'
import type { ToolLimits } from './tools.ts'
import type { UiLimits, UiView } from './ui.ts'

/** hostApi 接受数字或范围字符串（'6'、'>=6'、'>=6 <7'），语法见 validate。 */
export type HostApi = number | string

export type JsonObject = Record<string, unknown>

/**
 * 触发表达（ADR 0006）：when 支持布尔树，unless 仍是触发词数组。
 *
 * - 字符串：一个触发原子；
 * - 数组：全部满足（AND，保持旧语义）；数组为空时恒真；
 * - 对象：`all` / `any` / `none` 三个子句可以并存（并存即 AND），可任意嵌套。
 *   子句的操作数可以是字符串、数组或另一个节点。
 *
 * 空数组按数学语义：all 为真、any 为假、none 为真。
 * 触发词表仍然封闭：树里出现的每个原子都必须来自 TRIGGER_VOCABULARY。
 */
export type WhenOperand = string | readonly WhenOperand[] | WhenNode

export interface WhenNode {
  readonly all?: WhenOperand
  readonly any?: WhenOperand
  readonly none?: WhenOperand
}

/** 规范化后的顶层 when：字符串在解析时归一成单元素数组。 */
export type WhenExpr = readonly string[] | WhenNode

/**
 * 根清单的声明。
 * author / credits / license / homepage 是包元信息（见 meta.ts）：校验器原样带回，
 * 数组已去重；没声明就没有对应键。
 */
export interface Playbook extends PackMeta {
  id: string
  version: string
  schemaVersion: number
  hostApi: HostApi
  modules: readonly string[]
  panel?: string
  tests?: string
  always?: string
  /**
   * 基础语感文件：包提供的内置表达风格。
   * 壳决定是否注入、以及它与其它提示词如何合并；没有这个字段的包不提供基础语感。
   */
  style?: string
  /**
   * 测试用例语法方言（根清单的可选字段 testsSyntax）。
   * 缺省是封闭语法（closed）；旧包显式写 legacy 才退回只查 id。
   */
  testsSyntax?: 'closed' | 'legacy'
  /** 受审代码文件（.js/.mjs）：根清单显式列出，包内不得有未声明的代码。 */
  code?: readonly string[]
  /** 脚本类文件（.sh/.ps1/.py…）：按脚本包处理，同样必须显式列出。 */
  scripts?: readonly string[]
  /** 沙箱 UI 文件（.html/.svg）：只在 iframe 沙箱里显示，必须显式列出。 */
  ui?: readonly string[]
  /**
   * 派生记录（#62）：父包身份、版本与元信息快照。可选；成品包用独立包 id，
   * 记录只说明来源，不代表运行时依赖父包，也不代表获得再分发授权。
   */
  derived?: DerivationRecord
  /**
   * 模板版柜的声明：这个包自带的起稿版。可选；只读登记，不执行包内任何内容。
   * 每条带整份文件集合的指纹——认版靠指纹，版号只给人看。
   */
  templates?: readonly TemplateDeclaration[]
}

/** runState 的访问模式：read 只能 keep；update 才可 replace。 */
export type RunStateAccess = 'read' | 'update'

/** 受控状态替换绑定：绑本模块一个已声明的声明式状态。 */
export interface RunStateBinding {
  readonly name: string
  readonly access: RunStateAccess
}

/** 工具调用方：模型经 humanlike_exec 调用，或自动流程的步骤调用（#74、ADR 0008）。 */
export type ToolCaller = 'model' | 'flow'

export interface ToolBinding {
  id: string
  implementation: string
  permissions: readonly string[]
  /** 解析后始终是显式数组：未声明时归一化为 ['model']。 */
  callers: readonly ToolCaller[]
  input?: JsonObject
  output?: JsonObject
  /** 仅 pack.run 绑定：每次调用最多绑定并替换本模块这一个声明式状态。 */
  runState?: RunStateBinding
}

/** 声明式工具的一个参数：type 是 checkArgs 会执行的类型名（可用 | 组合）。 */
export interface ToolInputField {
  readonly type: string
  readonly description?: string
}

/**
 * 声明式工具的输入 schema（#54）：checkArgs 能执行的子集。
 * 其余关键字（enum / min / max / pattern / items …）由校验器静态拒绝。
 */
export interface ToolInputSchema {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, ToolInputField>>
  readonly required: readonly string[]
  readonly additionalProperties: boolean
}

/**
 * 声明式工具（#54）：模块自己声明的工具，不绑定实现。
 *
 * - actions：复用 #53 的动作序列，每步独立过权限核对；
 * - input：参数子集校验；result：只引用已声明状态与已声明输入的模板；
 * - 模型仍只经 humanlike_exec 调用它，id 在 humanlike_list 里列出。
 */
export interface DeclarativeTool {
  readonly id: string
  readonly description: string
  readonly permissions: readonly string[]
  /** 解析后始终是显式数组：未声明时归一化为 ['model']。 */
  readonly callers: readonly ToolCaller[]
  readonly input?: ToolInputSchema
  readonly actions: readonly RuleAction[]
  readonly result?: string
}

/** 模块里的一个工具条目：实现绑定或声明式工具，二选一。 */
export type ModuleTool = ToolBinding | DeclarativeTool

/** 模块运行模式（#124）：一次性或常驻。 */
export type ModuleRunMode = 'once' | 'resident'

export interface ModuleManifest {
  id: string
  /** 触发表达：旧包是触发词数组；新包可用 { all, any, none } 布尔树。 */
  when: WhenExpr
  unless: readonly string[]
  /** 注入通道：static_prefix 固定前缀、turn_event 当轮事件附注、tool_receipt 工具回执。 */
  inject: readonly InjectionChannel[]
  priority?: number
  conflictGroup?: string
  prompt: string
  enabledBy?: string
  /**
   * 面板读取绑定：模块声明它读取哪些面板键（如 social.scene）。
   * 校验期要求键存在；运行期按字段类型、范围与默认值解析，进 `{{panel.key}}`
   * 提示词模板与工具只读参数 ctx.panel。
   */
  reads?: readonly string[]
  /**
   * 凭据绑定（#124）：模块声明它要读的「凭据」面板字段键。
   * 值由用户在面板填写，存宿主密钥、不回显、不进提示词/回执/日志/导出；
   * 运行期经 context.credential 交付（另走独立键，不混进 panel），
   * 读取需 B 级授权（credential.read.<模块>）。校验期要求：键必须是
   * 面板里 type=credential 的字段、一个键只能被一个模块绑定、reads 不得含凭据键。
   */
  credentials?: readonly string[]
  /**
   * 模块依赖：这些模块必须先挂载。缺失或因冲突未挂载时本模块不加载；
   * 依赖成环是校验错误。
   */
  requires?: readonly string[]
  /**
   * 启动策略（清单第 2 版）：必启 required（不能单关，仍需过授权与本轮触发）或
   * 可选 optional + defaultEnabled。未声明时按 enabledBy 面板默认或启用。
   */
  startup?: ModuleStartup
  /** 同启停组：同组模块共用一份开关意愿、同开同关；与互斥的 conflictGroup 分开。 */
  group?: string
  /** 弱关联：对方本轮已挂载才配合；缺失时不摘除、不拉起、不挽留。与 requires 一起查环。 */
  usesIfActive?: readonly string[]
  /** 模块的受审代码入口（包内 .js/.mjs，必须在根清单 code 里声明）。 */
  code?: string
  /**
   * 模块的沙箱 UI 文档（包内 .html/.svg，必须在根清单 ui 里声明）。
   * 只在 iframe sandbox="allow-scripts" 的 srcdoc 里显示，不进入面板 DOM。
   */
  ui?: string
  /**
   * 模块的 .js UI 脚本（包内 .js/.mjs，必须在根清单 code 里声明）。
   * 它只以内联 <script nonce> 的形式进入 srcdoc，绝不 import 进世界进程。
   */
  uiScript?: string
  /**
   * 声明式状态变量（#52）：类型、默认值、范围、作用域与面板展示。
   * 由壳的通用状态管理持久化；模型只能经声明式动作改变它（#53），本字段不开放任意写入。
   */
  state?: readonly StateDeclaration[]
  /**
   * 声明式数据集合（#60）：表结构、允许的操作、保留期、面板可见性与降低后的上限。
   * 存储、作用域、分页、导出与删除由壳统一负责；模型只能经声明式工具 / 动作读写。
   */
  collections?: readonly CollectionDeclaration[]
  /**
   * 声明式规则（#53）：条件命中时对本模块声明的状态执行动作序列。
   * 规则只在本模块工具被调用时由壳解释执行；工坊可纯内存模拟。
   */
  rules?: readonly RuleDeclaration[]
  /** 规则资源上限：只能低于壳的硬常量（校验器拒绝更大的值）。 */
  ruleLimits?: RuleLimits
  /**
   * 状态机（#58）：初始状态、状态集合与迁移图。
   * 机器当前状态并入 state（保留前缀 machine.），由壳的机器解释器维护。
   */
  machine?: MachineDeclaration
  /** 状态机资源上限：与 ruleLimits 同一组键，只能低于壳的硬常量。 */
  machineLimits?: RuleLimits
  /**
   * 模块事件（#57）：本模块能发的事件（emit，带封闭负载字段集）与能收的事件
   * （on，命中后执行本模块的规则或动作）。可选字段，旧包没有它就是没有事件。
   */
  events?: ModuleEvents
  /** 事件资源上限：只能低于壳的硬常量（校验器拒绝更大的值）。 */
  eventLimits?: EventLimits
  /**
   * 时间规则（#59）：每天 / 每周 / 间隔 / 冷却 / 进入状态后多久，到期只产生
   * 「想联系」的意图，是否发送仍由壳的主动联系调度决定。
   */
  timeRules?: readonly TimeRule[]
  /** 时间规则资源上限：只能低于壳的硬常量（校验器拒绝更大的值）。 */
  timeLimits?: Partial<TimeLimits>
  /** 工具资源上限（#54）：只能低于壳的硬常量（校验器拒绝更大的值）。 */
  toolLimits?: ToolLimits
  /**
   * 作者推荐的 pack.run 运行时限（#124，毫秒）：安装预览展示，不强制。
   * 只能缩短自身时限：范围 100–10000，实际执行取它与用户设置、宿主剩余时间中的最小值。
   */
  recommendedTimeoutMs?: number
  /**
   * 运行模式（#124 / #75 §3）：`once` 一次调用一个执行环境；`resident` 常驻实例
   * （壳启动时建立并保留，停用 / 换包 / 崩溃即销毁，重启重新来）。不声明时壳按启用检查里
   * 是否使用常驻能力（如 `context.timers.set` 注册常驻计时器）自动判定。
   */
  run?: ModuleRunMode
  /**
   * 联网能力（#124 / #75）：可选能力、默认阻断，用户在授权面板显式允许后才生效。
   * 列出允许连接的主机与每台主机的用途；清单外一律拒绝，命中阻止名单也拒绝。
   * 只允许声明在带 code 的模块上；运行期经 context.network.fetch 走壳的网络守卫。
   */
  network?: readonly NetworkHostDeclaration[]
  /**
   * 模型代理（#124 / #75）：可选能力、默认阻断，用户在授权面板显式允许后才生效。
   * 只写 true；运行期经 context.model.complete 走宿主的模型端口，受次数与字数上限约束。
   * 只允许声明在带 code 的模块上。
   */
  model?: true
  /**
   * 声明式 UI（#55）：组件树。组件类型封闭，绑定只引用本模块已声明的
   * 面板 reads 键、状态名与规则 id；壳渲染成只含文本节点的面板。
   */
  uiView?: UiView
  /** UI 资源上限（#55）：只能低于壳的硬常量。 */
  uiLimits?: UiLimits
  /** 工具条目：实现绑定或声明式工具，共用 pack 级 id 集合。 */
  tools: readonly ModuleTool[]
}

/** 一个包文件：相对包根的路径与原文。 */
export interface PackFile {
  path: string
  text: string
}

export interface PackSource {
  files: readonly PackFile[]
}

/**
 * 实现目录的一项，键是实现 id。permissions 是实现真正需要的权限；
 * 宿主按实现核定，包自报的权限不作数。
 */
export interface ImplementationInfo {
  permissions?: readonly string[]
}

export interface ValidateOptions {
  /** 预审实现目录。必填：不传就无从判断未知实现与必备权限，宁可编译期报错也不 fail-open。 */
  implementations: ReadonlyMap<string, ImplementationInfo>
}

export interface ValidationIssue {
  code: ErrorCode
  message: string
  file?: string
  field?: string
  /** 未给出时按错误处理，兼容已有调用方。 */
  severity?: 'error' | 'warning'
  relatedIds?: readonly string[]
  remedy?: string
  /** 未知键的原始路径段。面板键可以含点，不能从给人看的 field 反推删除路径。 */
  fieldPath?: readonly (string | number)[]
}

export type ValidationResult =
  | { ok: true; playbook: Playbook; modules: readonly ModuleManifest[] }
  | { ok: false; issues: readonly ValidationIssue[] }
