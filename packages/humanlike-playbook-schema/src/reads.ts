/**
 * 面板读取绑定（reads，ADR 0006）：模块声明读哪些面板键，值怎么进提示词与工具。
 *
 * 解析规则（类型 / 范围 / 默认值）只有这一份，壳与工坊共用：
 * - 存了值：按面板字段声明的类型核对。
 *   越界处理按类型统一成一条规则：number 有连续范围，夹到 min–max（保留最接近的合法值）；
 *   enum 没有「最接近」，不在 values 里就算不合法；类型不对也算不合法。
 * - 没存、类型不对或值不合法：用字段声明的 default（校验器已保证 default 合法）。
 *
 * 提示词模板的 `{{panel.<key>}}` 只替换已解析的键：
 * - 值单行化（所有空白折成一个空格并去首尾）；
 * - 每个值限长，超长截断并加省略号；模板块本身的正文不截断。
 * 未知键原样保留（作者能在提示词里看到自己写错了），不悄悄吞掉。
 */
import { isUnsafePanelKey } from './guards.ts'

/** 面板字段声明里读取绑定用得到的部分。 */
export interface PanelFieldSpec {
  readonly type?: string
  readonly default?: unknown
  readonly min?: number
  readonly max?: number
  readonly values?: readonly string[]
}

/** 面板键 → 字段声明。 */
export type PanelSpecs = Readonly<Record<string, PanelFieldSpec>>

/** 一个绑定值解析后的结果；usedDefault 用于面板与测试诊断。 */
export interface ResolvedPanelValue {
  readonly key: string
  readonly value: unknown
  readonly usedDefault: boolean
}

/** 单个值的提示词上限。 */
export const PANEL_TEMPLATE_VALUE_MAX = 200

/** 值是否满足字段声明的类型（不合法时调用方退回默认值）。 */
function typedValue(spec: PanelFieldSpec, raw: unknown): { ok: boolean; value?: unknown } {
  switch (spec.type) {
    case 'boolean':
      return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false }
    case 'string':
      return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false }
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return { ok: false }
      const min = typeof spec.min === 'number' ? spec.min : Number.NEGATIVE_INFINITY
      const max = typeof spec.max === 'number' ? spec.max : Number.POSITIVE_INFINITY
      if (min > max) return { ok: false }
      return { ok: true, value: Math.min(Math.max(raw, min), max) }
    }
    case 'enum':
      return typeof raw === 'string' && (spec.values ?? []).includes(raw)
        ? { ok: true, value: raw }
        : { ok: false }
    default:
      return raw === null || ['string', 'number', 'boolean'].includes(typeof raw)
        ? { ok: true, value: raw }
        : { ok: false }
  }
}

/** 解析一个 reads 键：存的合法值优先，否则用字段默认值。 */
export function resolvePanelValue(
  key: string,
  spec: PanelFieldSpec | undefined,
  stored: Readonly<Record<string, unknown>>,
): ResolvedPanelValue {
  if (!Object.hasOwn(stored, key)) {
    return { key, value: spec?.default, usedDefault: true }
  }
  const raw = stored[key]
  if (spec === undefined) return { key, value: raw, usedDefault: false }
  const checked = typedValue(spec, raw)
  return checked.ok
    ? { key, value: checked.value, usedDefault: false }
    : { key, value: spec.default, usedDefault: true }
}

/** 解析模块声明的全部 reads；键顺序就是声明顺序。 */
export function resolvePanelReads(
  reads: readonly string[],
  specs: PanelSpecs,
  stored: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of reads) {
    // __proto__ 不是可赋值的数据键：校验期已拒绝，运行期再跳过一次。
    if (isUnsafePanelKey(key)) continue
    out[key] = resolvePanelValue(key, specs[key], stored).value
  }
  return out
}

/** 提示词模板里的 `{{panel.key}}` 键（去重，按出现顺序）。 */
export function panelTemplateKeys(template: string): string[] {
  const keys: string[] = []
  for (const match of template.matchAll(/\{\{\s*panel\.([A-Za-z0-9_.-]+)\s*\}\}/g)) {
    const key = match[1] ?? ''
    if (key !== '' && !keys.includes(key)) keys.push(key)
  }
  return keys
}

/** 单行化：所有空白折成一个空格并去首尾。 */
export function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** 值转提示词文本：单行、限长、超长加省略号。按码点算，不切出半个 emoji。 */
export function panelValueText(value: unknown, max: number = PANEL_TEMPLATE_VALUE_MAX): string {
  const text = singleLine(value === undefined ? '' : String(value))
  const points = [...text]
  return points.length <= max ? text : `${points.slice(0, Math.max(0, max - 1)).join('')}…`
}

/**
 * 渲染 `{{panel.key}}`：
 * - values 里有的键按上面规则替换（单行化、每个值限长）；
 * - 没有的键原样保留；
 * - 只限制替换值，不截断整段正文：模板块本身再长也不动，一个占位符不会把整段提示词截短。
 */
export function renderPanelTemplate(
  template: string,
  values: Readonly<Record<string, unknown>>,
  options: { readonly valueMax?: number } = {},
): string {
  const valueMax = options.valueMax ?? PANEL_TEMPLATE_VALUE_MAX
  return template.replace(
    /\{\{\s*panel\.([A-Za-z0-9_.-]+)\s*\}\}/g,
    (whole, key: string) => (Object.hasOwn(values, key) ? panelValueText(values[key], valueMax) : whole),
  )
}
