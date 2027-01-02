/**
 * 模型与联网能力（#124 / #75 裁决 §2）：可选能力、默认阻断、用户显式允许才生效。
 *
 * 本文件是纯逻辑与壳固定文案（安装预览与授权面板共用同一份）：
 * - 模块声明的形状与上限：联网的主机允许清单 + 每主机用途；模型只声明布尔开关；
 * - 能力允许表按「包 id + 内容哈希」保存：包内容一变，旧允许作废、重新询问；
 * - 阻止名单：内置一份，宿主/用户可追加；匹配主机本身及子域；
 * - 风险警告：按权限声明与能力声明自动生成的壳固定文案，作者不能改写。
 *
 * 壳执行时仍以自己的守卫为准（联网只走 guardedText、模型只走宿主模型端口），
 * 本文件不承诺任何绕过守卫的入口。
 */

export const PACK_CAPABILITIES = ['network', 'model'] as const
export type PackCapability = (typeof PACK_CAPABILITIES)[number]

/** 一门主机声明：允许连接的主机 + 作者写的用途（给用户看，决定是否同意）。 */
export interface NetworkHostDeclaration {
  readonly host: string
  readonly purpose: string
}

export const CAPABILITY_LIMITS = {
  /** 单个模块最多声明多少个主机。 */
  maxHostsPerModule: 16,
  /** 单个主机声明的用途字数上限（按 UTF-16 字符计）。 */
  maxPurposeChars: 200,
  /** 主机名长度上限（DNS 名标准上限）。 */
  maxHostLength: 253,
  /** 联网：单次请求超时（毫秒）。 */
  networkTimeoutMs: 10_000,
  /** 联网：响应正文字节上限（64 KiB）。 */
  networkMaxResponseBytes: 64 * 1024,
  /** 联网：请求正文字节上限（8 KiB）。 */
  networkMaxRequestBytes: 8 * 1024,
  /** 模型：每次运行最多调用次数。 */
  modelMaxCallsPerRun: 3,
  /** 模型：每次运行发送的提示总字数上限。 */
  modelMaxRequestCharsPerRun: 4000,
  /** 模型：每次运行收到的返回总字数上限。 */
  modelMaxResponseCharsPerRun: 8000,
} as const

/** 联网的壳固定说明（安装警告与授权面板逐字使用）。 */
export const NETWORK_CAPABILITY_NOTICE =
  '联网（可选能力，默认阻断）：获准后只能连接模块声明的主机；清单外一律拒绝，命中阻止名单一律拒绝。只允许 https，单次超时 10 秒，响应最多 64 KiB，不跟随重定向、不重试，拒绝私网与回环地址。'

/** 模型代理的壳固定说明（安装警告与授权面板逐字使用）。 */
export const MODEL_CAPABILITY_NOTICE =
  '模型代理（可选能力，默认阻断）：获准后经宿主配置的模型端口调用文本补全，不使用作者自带地址或密钥。每次运行有调用次数与字数上限，计入回执与用量，失败不重试。'

/**
 * 内置联网权限（network.*）的壳固定说明：与模块声明的联网能力（context.network.fetch）不是同一套限制，
 * 不能套用 NETWORK_CAPABILITY_NOTICE 的承诺（内置工具允许 http、逐跳重定向、512 KiB 响应等由各自实现决定）。
 */
export const NETWORK_PERMISSION_NOTICE =
  '内置联网（network.*）：相关内置工具会访问网络并可能把获取到的内容带回上下文；地址限制、超时与响应大小按各内置工具自己的守卫执行，联网次数受每包预算限制。'

/** 内置阻止名单：预留域名示例条目；宿主 / 用户可经配置追加。 */
export const NETWORK_BLOCKLIST_BUILTIN: readonly string[] = [
  'scam.invalid',
  'phishing.test',
  'malware.example',
]

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * 规范化并校验一个主机名：只接受小写 DNS 名（至少两段），拒绝协议、路径、端口、
 * 通配符、IP 字面量与 localhost。非法返回 undefined。
 */
export function normalizeDeclaredHost(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const host = raw.trim().toLowerCase().replace(/\.$/, '')
  if (host === '' || host.length > CAPABILITY_LIMITS.maxHostLength) return undefined
  if (!host.includes('.') || host.includes(':') || host.includes('/')) return undefined
  if (/^\d+(?:\.\d+){3}$/.test(host)) return undefined
  const labels = host.split('.')
  if (!labels.every((label) => HOST_LABEL.test(label))) return undefined
  const tld = labels[labels.length - 1] ?? ''
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(tld)) return undefined
  return host
}

/** 解析阻止名单文本：逗号或空白分隔；允许 `*.` / `.` 前缀；非法项丢弃、去重。 */
export function parseBlocklist(text: string | undefined): string[] {
  if (typeof text !== 'string') return []
  const out: string[] = []
  for (const raw of text.split(/[\s,;]+/)) {
    const trimmed = raw.trim().replace(/^\*\./, '').replace(/^\./, '')
    const host = normalizeDeclaredHost(trimmed)
    if (host !== undefined && !out.includes(host)) out.push(host)
  }
  return out
}

/** 内置名单 + 用户追加项（去重，内置优先）。 */
export function mergeBlocklist(userAdded: string | undefined): readonly string[] {
  const out = [...NETWORK_BLOCKLIST_BUILTIN]
  for (const host of parseBlocklist(userAdded)) {
    if (!out.includes(host)) out.push(host)
  }
  return out
}

/** 主机是否命中阻止名单：精确匹配或为名单条目的子域。 */
export function isHostBlocked(host: string, blocklist: readonly string[]): boolean {
  const normalized = normalizeDeclaredHost(host) ?? host.trim().toLowerCase().replace(/\.$/, '')
  if (normalized === '') return false
  return blocklist.some((entry) => {
    const blocked = normalizeDeclaredHost(entry) ?? entry.trim().toLowerCase().replace(/\.$/, '')
    return blocked !== '' && (normalized === blocked || normalized.endsWith(`.${blocked}`))
  })
}

/** 保存下来的一条能力允许：内容哈希 + 两项开关。 */
export interface CapabilityRecord {
  readonly hash: string
  readonly network: boolean
  readonly model: boolean
}

/** 包 id → 上次的能力允许。 */
export type CapabilityBook = Readonly<Record<string, CapabilityRecord>>

/** 一个包当前的能力允许状态：默认全阻断；没有记录或哈希不同都要重新询问。 */
export interface CapabilityLookup {
  readonly network: boolean
  readonly model: boolean
  readonly needsPrompt: boolean
  /** 有旧记录但哈希不同：旧允许作废。 */
  readonly changed: boolean
}

/** 查一个包当前的能力允许：默认全 false；哈希一致才沿用；哈希不同重新询问。 */
export function capabilitiesFor(book: CapabilityBook, packId: string, hash: string): CapabilityLookup {
  const record = Object.hasOwn(book, packId) ? book[packId] : undefined
  if (record === undefined) return { network: false, model: false, needsPrompt: true, changed: false }
  if (record.hash === hash) {
    return { network: record.network, model: record.model, needsPrompt: false, changed: false }
  }
  return { network: false, model: false, needsPrompt: true, changed: true }
}

/** 记下能力允许（返回新表，不改入参）；未给的开关沿用原值（没有记录就是 false）。 */
export function recordCapabilities(
  book: CapabilityBook,
  packId: string,
  hash: string,
  allow: { readonly network?: boolean; readonly model?: boolean },
): CapabilityBook {
  const current = Object.hasOwn(book, packId) && book[packId]?.hash === hash ? book[packId] : undefined
  return {
    ...book,
    [packId]: {
      hash,
      network: allow.network ?? current?.network ?? false,
      model: allow.model ?? current?.model ?? false,
    },
  }
}

/** 从落盘 JSON 读出能力允许表：只收形状正确的条目，坏条目丢弃（当作未允许）。 */
export function parseCapabilityBook(value: unknown): CapabilityBook {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, CapabilityRecord> = {}
  for (const [packId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    if (typeof record['hash'] !== 'string' || record['hash'] === '') continue
    if (typeof record['network'] !== 'boolean' || typeof record['model'] !== 'boolean') continue
    out[packId] = { hash: record['hash'], network: record['network'], model: record['model'] }
  }
  return out
}

/** 一条壳固定风险警告：key 用于去重与定位，text 是壳文案（作者不能改写）。 */
export interface RiskWarning {
  readonly key: string
  readonly text: string
}

/** 壳固定的单项风险文案（#124：覆盖全部风险操作）。 */
export const FIXED_RISK_NOTICES = {
  code: '这个包含代码或脚本：包代码在所选隔离级别下运行；worker 不隔离文件、网络与密钥，子进程权限模型也不拦截网络。',
  credential:
    '凭据读取：声明了凭据字段的模块获准后能读取你填写的凭据明文（B 级授权）；凭据不进提示词、回执、日志与导出。',
  localFile: '本机文件（local.file）：相关工具会读写本机文件，属 C 级，每次调用都要你确认。',
  localWindow: '本机观察（local.window）：相关工具会读取当前窗口信息，属 C 级，每次调用都要你确认。',
  localEnv: '本机环境（local.env）：相关工具会读取本机环境变量，属 C 级，每次调用都要你确认。',
  localOther: '本机能力（local.*）：相关工具会访问本机资源，属 C 级，每次调用都要你确认。',
  proactive: '主动联系（proactive.*）：相关工具可登记主动联系意图，发送由壳的调度、额度与开关控制。',
  delete: '删除（delete.* / data.delete.* / collection.delete.*）：删除类操作属 C 级，每次调用都要你单独确认。',
  outbound: '对外发送（outbound.* / other_party.* / cross_session.*）：相关工具会把内容发到其它会话、其它方或外部，属 C 级。',
  resident:
    '常驻后台运行（#159）：这个包含常驻模块——选择非阻断隔离即允许它在后台按计时器自动运行 run(context)，到点无需每次确认。',
  residentMemory:
    '常驻内存共享（#159）：常驻模块的模块级内存跨所有会话与人物共享——上一次调用留下的内容（含凭据）任何一次调用都可能读到；模块不得把调用上下文留在模块级变量里。',
} as const

export interface RiskWarningInput {
  /** 包内工具声明的权限并集。 */
  readonly permissions: readonly string[]
  /** 各模块的能力声明（只读取 network 与 model）；resident 由调用方按 run 声明与入口源码判定后传入。 */
  readonly modules: readonly {
    readonly id: string
    readonly network?: readonly NetworkHostDeclaration[]
    readonly model?: boolean
    readonly resident?: boolean
  }[]
  /** 包里是否有代码或脚本文件（有就要提示隔离边界）。 */
  readonly hasRunnableCode: boolean
}

/**
 * 按权限声明与能力声明自动列出的壳固定警告（安装预览与授权面板共用，作者不能改写或隐藏）。
 * 同一项只出现一次。
 */
export function riskWarnings(input: RiskWarningInput): RiskWarning[] {
  const has = (prefix: string): boolean =>
    input.permissions.some((permission) => permission === prefix || permission.startsWith(`${prefix}.`))
  const warnings: RiskWarning[] = []
  const push = (key: string, text: string): void => {
    warnings.push({ key, text })
  }

  if (input.hasRunnableCode) push('code', FIXED_RISK_NOTICES.code)
  if (has('credential.read')) push('credential', FIXED_RISK_NOTICES.credential)

  const networkModules = input.modules.filter((module) => (module.network?.length ?? 0) > 0)
  if (networkModules.length > 0) {
    push('network', NETWORK_CAPABILITY_NOTICE)
    for (const module of networkModules) {
      for (const item of module.network ?? []) {
        push(
          `network-host:${module.id}:${item.host}`,
          `模块 ${module.id} 声明联网主机 ${item.host}：用途「${item.purpose}」。`,
        )
      }
    }
  }
  // 内置工具权限（network.search / network.fetch 等）走各自实现的守卫，不能套用能力端口的说明。
  if (has('network')) push('network-permission', NETWORK_PERMISSION_NOTICE)
  const modelModules = input.modules.filter((module) => module.model === true)
  if (modelModules.length > 0) {
    push('model', MODEL_CAPABILITY_NOTICE)
    for (const module of modelModules) {
      push(`model-module:${module.id}`, `模块 ${module.id} 声明使用模型代理。`)
    }
  }

  // 常驻模块（#159 P1-3）：后台自动运行与跨会话共享内存，两条壳固定警告都要醒目列出。
  const residentModules = input.modules.filter((module) => module.resident === true)
  if (residentModules.length > 0) {
    push('resident', FIXED_RISK_NOTICES.resident)
    for (const module of residentModules) {
      push(`resident-module:${module.id}`, `模块 ${module.id} 是常驻模块（后台按计时器自动运行）。`)
    }
    push('resident-memory', FIXED_RISK_NOTICES.residentMemory)
  }

  if (has('local.file')) push('localFile', FIXED_RISK_NOTICES.localFile)
  if (has('local.window')) push('localWindow', FIXED_RISK_NOTICES.localWindow)
  if (has('local.env')) push('localEnv', FIXED_RISK_NOTICES.localEnv)
  const otherLocal = input.permissions.some(
    (permission) =>
      permission.startsWith('local.') &&
      !permission.startsWith('local.file') &&
      !permission.startsWith('local.window') &&
      !permission.startsWith('local.env'),
  )
  if (otherLocal) push('localOther', FIXED_RISK_NOTICES.localOther)

  if (has('proactive')) push('proactive', FIXED_RISK_NOTICES.proactive)
  if (has('delete') || has('data.delete') || has('collection.delete')) {
    push('delete', FIXED_RISK_NOTICES.delete)
  }
  if (has('outbound') || has('other_party') || has('cross_session')) {
    push('outbound', FIXED_RISK_NOTICES.outbound)
  }
  return warnings
}
