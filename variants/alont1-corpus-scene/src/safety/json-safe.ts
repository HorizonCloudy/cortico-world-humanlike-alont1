/**
 * 严格 JSON 输出边界。
 *
 * 思路参考 dsh-purge 的 lib/json-safe.js（MIT，上游 YuJunZhiXue），本文件为独立的
 * TypeScript 实现，只保留状态落盘需要的部分：
 * - JSON.stringify 遇到 BigInt 直接抛、遇到 undefined 静默丢字段、遇到循环引用抛、
 *   遇到 accessor 会触发取值副作用；
 * - 状态写盘前先做一次无损投影，坏值当场报错，而不是写出一份「看起来成功」但缺字段的文件。
 *
 * 规则：对象里的 undefined 字段省略、null 保留；数字必须有限且不是 -0；
 * 拒绝 BigInt / Symbol / Function / 循环引用 / accessor / 非普通对象 / 数组空洞 /
 * 带额外属性的数组；深度与节点数有上限，超限报错而不是截断。
 */

export interface JsonProjectOptions {
  maxDepth?: number
  maxNodes?: number
}

const MAX_DEPTH_DEFAULT = 64
const MAX_NODES_DEFAULT = 200000

export class JsonLossError extends TypeError {
  readonly at: string
  constructor(at: string, reason: string) {
    super(`JSON at ${at} is not lossless: ${reason}`)
    this.name = 'JsonLossError'
    this.at = at
  }
}

/** 严格投影：非无损 JSON 就抛 JsonLossError。 */
export function projectJson(value: unknown, opts: JsonProjectOptions = {}): unknown {
  const maxDepth = Number.isFinite(opts.maxDepth) ? (opts.maxDepth as number) : MAX_DEPTH_DEFAULT
  const maxNodes = Number.isFinite(opts.maxNodes) ? (opts.maxNodes as number) : MAX_NODES_DEFAULT
  const ancestors = new WeakSet<object>()
  let nodes = 0

  const visit = (item: unknown, at: string, depth: number): unknown => {
    if (depth > maxDepth) throw new JsonLossError(at, `maximum nesting ${maxDepth} exceeded`)
    nodes += 1
    if (nodes > maxNodes) throw new JsonLossError(at, `maximum node count ${maxNodes} exceeded`)
    if (item === null) return null
    const type = typeof item
    if (type === 'string' || type === 'boolean') return item
    if (type === 'number') {
      const num = item as number
      if (!Number.isFinite(num)) throw new JsonLossError(at, 'non-lossless number')
      return Object.is(num, -0) ? 0 : num
    }
    if (type === 'undefined') return undefined
    if (type !== 'object') throw new JsonLossError(at, `unsupported type ${type}`)

    const obj = item as object
    if (ancestors.has(obj)) throw new JsonLossError(at, 'circular reference')
    ancestors.add(obj)
    try {
      if (Array.isArray(obj)) {
        const out: unknown[] = []
        for (let i = 0; i < obj.length; i++) {
          if (!(i in obj)) throw new JsonLossError(`${at}[${i}]`, 'array hole')
          out.push(visit(obj[i], `${at}[${i}]`, depth + 1))
        }
        const extra = Object.keys(obj).filter((k) => !/^(0|[1-9]\d*)$/.test(k) && k !== 'length')
        if (extra.length) throw new JsonLossError(at, `array has extra properties: ${extra.join(',')}`)
        return out
      }
      const proto = Object.getPrototypeOf(obj)
      if (proto !== Object.prototype && proto !== null) throw new JsonLossError(at, 'non-plain object')
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(obj)) {
        const desc = Object.getOwnPropertyDescriptor(obj, key)
        if (!desc || !('value' in desc)) throw new JsonLossError(`${at}.${key}`, 'accessor or non-data property')
        const projected = visit(desc.value, `${at}.${key}`, depth + 1)
        if (projected !== undefined) out[key] = projected
      }
      return out
    } finally {
      ancestors.delete(obj)
    }
  }

  return visit(value, '$', 0)
}

export type SafeProjectResult = { ok: true; value: unknown } | { ok: false; error: string }

/** 投影失败时降级成带错误说明的结果，永不抛。 */
export function safeProject(value: unknown, opts: JsonProjectOptions = {}): SafeProjectResult {
  try {
    return { ok: true, value: projectJson(value, opts) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
