/**
 * 声明式数据集合（#60）：模块清单里的 `collections` 声明、字段规则与上限。
 *
 * 一份声明只描述「这个模块要保存什么样的表」：
 * - name：模块命名空间内的名字；
 * - fields：字段名、类型（boolean / string / number / enum）、是否必填与类型约束；
 *   行里出现未声明的字段一律拒绝（未知字段不猜、不透传）；
 * - operations：允许的操作子集（add / get / update / remove / list）；
 * - panel：是否在面板显示；
 * - retentionDays：可选保留期；过期由读 / 导出判定，只有显式 sweep 才真删；
 * - limits：对壳的硬上限逐项降低（只能降低，不能升高）。
 *
 * 壳侧硬上限（`COLLECTION_HARD_LIMITS`）覆盖票面要求的六项：每集合行数、
 * 每行字节、每包总量、索引条数、单页条数与导出总量。包只能在声明里写更小的值。
 *
 * 这里只做纯数据校验：不读环境、不写盘、不依赖宿主。落盘布局、作用域判定、
 * 墓碑与导出审计由壳负责；模型入口只经声明式工具 / 动作（#53 / #54）。
 */
import { ERROR_CODES, type ErrorCode } from './constants.ts'
import { isRecord } from './guards.ts'
import { utf8Length } from './measure.ts'

/* ── 常量与上限 ─────────────────────────────────────────────────── */

/** 字段类型：与面板字段、状态类型同一组四类。 */
export const COLLECTION_FIELD_TYPES = ['boolean', 'string', 'number', 'enum'] as const
export type CollectionFieldType = (typeof COLLECTION_FIELD_TYPES)[number]

/** 允许的操作（封闭词表）。 */
export const COLLECTION_OPERATIONS = ['add', 'get', 'update', 'remove', 'list'] as const
export type CollectionOperation = (typeof COLLECTION_OPERATIONS)[number]

/** 集合名：与状态名同一类字符集，最长 24。 */
export const COLLECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,23}$/

/** 字段名：同一字符集，最长 24。 */
export const COLLECTION_FIELD_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,23}$/

/** 行 id：壳生成的 16 位十六进制，作者与模型都不能指定。 */
export const COLLECTION_ROW_ID_PATTERN = /^[0-9a-f]{16}$/

/** 一个模块最多声明多少个集合。 */
export const COLLECTION_MAX_PER_MODULE = 16

/** 一个集合最多多少个字段。 */
export const COLLECTION_FIELDS_MAX = 32

/** enum 字段最多多少个取值。 */
export const COLLECTION_ENUM_VALUES_MAX = 32

/** string 字段的缺省最大长度（字符）；字段可以声明更小的 maxLength。 */
export const COLLECTION_STRING_MAX = 4096

/** label / description 的长度上限（与状态声明同一口径）。 */
export const COLLECTION_LABEL_MAX = 80
export const COLLECTION_DESCRIPTION_MAX = 500

/** 保留期上限（天）：与状态、家族包的保留期设置同一量级。 */
export const COLLECTION_RETENTION_MAX_DAYS = 3650

/** 列表不传 limit 时的缺省页长（仍受声明与硬上限约束）。 */
export const COLLECTION_DEFAULT_PAGE_SIZE = 50

/** 六项硬上限的键名：就是声明里 limits 的字段名。 */
export const COLLECTION_LIMIT_KEYS = [
  'maxRows',
  'maxRowBytes',
  'maxTotalBytes',
  'maxIndexEntries',
  'maxPageSize',
  'maxExportBytes',
] as const
export type CollectionLimitKey = (typeof COLLECTION_LIMIT_KEYS)[number]

/** 六项上限：每集合行数、每行字节、每包总量、索引条数、单页条数、导出总量。 */
export interface CollectionLimits {
  readonly maxRows: number
  readonly maxRowBytes: number
  readonly maxTotalBytes: number
  readonly maxIndexEntries: number
  readonly maxPageSize: number
  readonly maxExportBytes: number
}

/**
 * 壳的硬上限：包只能降低。
 * 取值理由：
 * - 8 MiB 总量 / 导出量与宿主单个 storage 账本同一量级，也远低于 V8 最大串长；
 * - 16 KiB 单行足够放下结构化字段，又保证一份索引不会把内存撑爆；
 * - 200 条一页是面板 RPC 的舒适区（回执与 JSON 都在几十 KB 量级）；
 * - 20000 条索引与 8 MiB / 16 KiB 相容：全部塞满也不超过总量。
 */
export const COLLECTION_HARD_LIMITS: CollectionLimits = {
  maxRows: 10_000,
  maxRowBytes: 16 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxIndexEntries: 20_000,
  maxPageSize: 200,
  maxExportBytes: 8 * 1024 * 1024,
}

/* ── 声明 ───────────────────────────────────────────────────────── */

/** 一个字段的声明（校验器归一化后的形状）。 */
export interface CollectionFieldDeclaration {
  readonly name: string
  readonly type: CollectionFieldType
  readonly required: boolean
  /** 只有 number：范围。 */
  readonly min?: number
  readonly max?: number
  /** 只有 string：最大长度（字符）。 */
  readonly maxLength?: number
  /** 只有 enum：封闭取值。 */
  readonly values?: readonly string[]
  readonly label?: string
  readonly description?: string
}

/** 一条集合声明。limits 只是包声明的那几项；有效值见 collectionLimitsOf。 */
export interface CollectionDeclaration {
  readonly name: string
  readonly fields: readonly CollectionFieldDeclaration[]
  readonly operations: readonly CollectionOperation[]
  readonly panel: boolean
  readonly label?: string
  readonly description?: string
  readonly retentionDays?: number
  readonly limits?: Partial<CollectionLimits>
}

/** 声明里的一个问题：错误码 + 给人看的原因 + 字段。 */
export interface CollectionProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
}

/** 一行的值：只允许三种标量，没有嵌套对象或数组。 */
export type CollectionValue = boolean | string | number

/** 一行已校验的字段表：键按声明顺序。 */
export type CollectionRow = Readonly<Record<string, CollectionValue>>

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 字符数（码点），不是 UTF-16 码元数。 */
export function codePointLengthOf(value: string): number {
  let count = 0
  for (const _ of value) count += 1
  return count
}

/**
 * limits：包只能把六项上限降到硬常量以下。
 * 省略的键不写进结果；高于硬常量、非正整数、未知键都报错（fail-closed，不悄悄夹取）。
 */
export function readCollectionLimits(
  raw: unknown,
  field: string,
): { limits?: Partial<CollectionLimits>; problems: CollectionProblem[] } {
  if (raw === undefined) return { problems: [] }
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.COLLECTION_LIMIT, message: 'limits 必须是对象', field }] }
  }
  const problems: CollectionProblem[] = []
  for (const key of Object.keys(raw).sort()) {
    if (!(COLLECTION_LIMIT_KEYS as readonly string[]).includes(key)) {
      problems.push({ code: ERROR_CODES.COLLECTION_LIMIT, message: `limits 不支持字段 ${key}`, field })
    }
  }
  const limits: Partial<Record<CollectionLimitKey, number>> = {}
  for (const key of COLLECTION_LIMIT_KEYS) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    const max = COLLECTION_HARD_LIMITS[key]
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
      problems.push({
        code: ERROR_CODES.COLLECTION_LIMIT,
        message: `${key} 必须是 1–${max} 的整数（包只能降低壳的硬上限）`,
        field,
      })
    } else {
      limits[key] = value as number
    }
  }
  return problems.length === 0 ? { limits, problems } : { problems }
}

/** 一条声明的有效上限：硬上限与包声明取逐项更小值（包只能降低）。 */
export function collectionLimitsOf(declaration: CollectionDeclaration): CollectionLimits {
  const effective: Record<CollectionLimitKey, number> = { ...COLLECTION_HARD_LIMITS }
  for (const key of COLLECTION_LIMIT_KEYS) {
    const declared = declaration.limits?.[key]
    if (declared !== undefined) effective[key] = Math.min(declared, COLLECTION_HARD_LIMITS[key])
  }
  return effective
}

/** 校验一个字段声明并归一化。names 是本集合已出现过的字段名。 */
export function readCollectionField(
  raw: unknown,
  names: Set<string>,
  field: string,
): { declaration?: CollectionFieldDeclaration; problems: CollectionProblem[] } {
  const problems: CollectionProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.COLLECTION_FIELD, message: '字段声明必须是对象', field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (
      !['name', 'type', 'required', 'min', 'max', 'maxLength', 'values', 'label', 'description'].includes(key)
    ) {
      problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: `字段声明不支持 ${key}`, field })
    }
  }

  const name = raw['name']
  if (typeof name !== 'string' || !COLLECTION_FIELD_NAME_PATTERN.test(name)) {
    problems.push({
      code: ERROR_CODES.COLLECTION_FIELD,
      message: '字段 name 必须是 1–24 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
      field,
    })
  } else if (names.has(name)) {
    problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: `同一集合里的字段名重复：${name}`, field })
  } else {
    names.add(name)
  }

  const type = raw['type']
  if (typeof type !== 'string' || !(COLLECTION_FIELD_TYPES as readonly string[]).includes(type)) {
    problems.push({
      code: ERROR_CODES.COLLECTION_TYPE,
      message: `字段 type 必须是 ${COLLECTION_FIELD_TYPES.join('、')}`,
      field,
    })
  }
  const fieldType = (COLLECTION_FIELD_TYPES as readonly string[]).includes(type as string)
    ? (type as CollectionFieldType)
    : undefined

  const required = raw['required']
  if (required !== undefined && typeof required !== 'boolean') {
    problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: 'required 必须是布尔值', field })
  }

  const min = raw['min']
  const max = raw['max']
  if (min !== undefined && !isFiniteNumber(min)) {
    problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: 'min 必须是有限数字', field })
  }
  if (max !== undefined && !isFiniteNumber(max)) {
    problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: 'max 必须是有限数字', field })
  }
  if (isFiniteNumber(min) && isFiniteNumber(max) && min > max) {
    problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: 'min 不能大于 max', field })
  }
  if (fieldType !== undefined && fieldType !== 'number' && (min !== undefined || max !== undefined)) {
    problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: '只有 number 字段可以声明 min / max', field })
  }

  const maxLength = raw['maxLength']
  if (maxLength !== undefined) {
    if (fieldType !== 'string') {
      problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: '只有 string 字段可以声明 maxLength', field })
    } else if (
      !Number.isInteger(maxLength) ||
      (maxLength as number) < 1 ||
      (maxLength as number) > COLLECTION_STRING_MAX
    ) {
      problems.push({
        code: ERROR_CODES.COLLECTION_FIELD,
        message: `maxLength 必须是 1–${COLLECTION_STRING_MAX} 的整数`,
        field,
      })
    }
  }

  const values = raw['values']
  if (fieldType === 'enum') {
    if (!Array.isArray(values) || values.length === 0) {
      problems.push({ code: ERROR_CODES.COLLECTION_TYPE, message: 'enum 字段必须有非空的 values', field })
    } else if (values.length > COLLECTION_ENUM_VALUES_MAX) {
      problems.push({
        code: ERROR_CODES.COLLECTION_TYPE,
        message: `enum 字段最多 ${COLLECTION_ENUM_VALUES_MAX} 个取值`,
        field,
      })
    } else {
      const seen = new Set<string>()
      for (const item of values) {
        if (typeof item !== 'string' || item.trim() === '') {
          problems.push({ code: ERROR_CODES.COLLECTION_TYPE, message: 'enum 的 values 必须是非空字符串', field })
          break
        }
        if (seen.has(item)) {
          problems.push({ code: ERROR_CODES.COLLECTION_TYPE, message: `enum 的 values 有重复项：${item}`, field })
          break
        }
        seen.add(item)
      }
    }
  } else if (values !== undefined) {
    problems.push({ code: ERROR_CODES.COLLECTION_TYPE, message: '只有 enum 字段可以声明 values', field })
  }

  const label = raw['label']
  if (label !== undefined) {
    if (typeof label !== 'string' || label.trim() === '') {
      problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: 'label 必须是非空字符串', field })
    } else if (label.trim().length > COLLECTION_LABEL_MAX) {
      problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: `label 不能超过 ${COLLECTION_LABEL_MAX} 字符`, field })
    }
  }
  const description = raw['description']
  if (description !== undefined) {
    if (typeof description !== 'string' || description.trim() === '') {
      problems.push({ code: ERROR_CODES.COLLECTION_FIELD, message: 'description 必须是非空字符串', field })
    } else if (description.trim().length > COLLECTION_DESCRIPTION_MAX) {
      problems.push({
        code: ERROR_CODES.COLLECTION_FIELD,
        message: `description 不能超过 ${COLLECTION_DESCRIPTION_MAX} 字符`,
        field,
      })
    }
  }

  if (problems.length > 0 || fieldType === undefined || typeof name !== 'string') return { problems }
  return {
    declaration: {
      name,
      type: fieldType,
      required: required === true,
      ...(isFiniteNumber(min) ? { min } : {}),
      ...(isFiniteNumber(max) ? { max } : {}),
      ...(Number.isInteger(maxLength) ? { maxLength: maxLength as number } : {}),
      ...(fieldType === 'enum'
        ? { values: (values as unknown[]).filter((item): item is string => typeof item === 'string') }
        : {}),
      ...(typeof label === 'string' ? { label: label.trim() } : {}),
      ...(typeof description === 'string' ? { description: description.trim() } : {}),
    },
    problems,
  }
}

/**
 * 校验一条集合声明并归一化。
 * names 是模块内已出现过的集合名：合法名字加进去，重复报 E_DUP_COLLECTION_NAME。
 * 有问题的声明不返回 declaration（fail-closed：坏声明不会被悄悄当成空表用）。
 */
export function readCollectionDeclaration(
  raw: unknown,
  names: Set<string>,
  field: string,
): { declaration?: CollectionDeclaration; problems: CollectionProblem[] } {
  const problems: CollectionProblem[] = []
  if (!isRecord(raw)) {
    return { problems: [{ code: ERROR_CODES.COLLECTION_SHAPE, message: '集合声明必须是对象', field }] }
  }
  for (const key of Object.keys(raw).sort()) {
    if (
      !['name', 'fields', 'operations', 'panel', 'label', 'description', 'retentionDays', 'limits'].includes(key)
    ) {
      problems.push({ code: ERROR_CODES.COLLECTION_SHAPE, message: `集合声明不支持字段 ${key}`, field })
    }
  }

  const name = raw['name']
  if (typeof name !== 'string' || !COLLECTION_NAME_PATTERN.test(name)) {
    problems.push({
      code: ERROR_CODES.COLLECTION_NAME,
      message: 'name 必须是 1–24 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
      field,
    })
  } else if (names.has(name)) {
    problems.push({ code: ERROR_CODES.DUP_COLLECTION_NAME, message: `同一模块里的集合名重复：${name}`, field })
  } else {
    names.add(name)
  }

  const fields: CollectionFieldDeclaration[] = []
  const rawFields = raw['fields']
  if (!Array.isArray(rawFields) || rawFields.length === 0) {
    problems.push({ code: ERROR_CODES.COLLECTION_SHAPE, message: 'fields 必须是非空数组', field: 'fields' })
  } else {
    if (rawFields.length > COLLECTION_FIELDS_MAX) {
      problems.push({
        code: ERROR_CODES.COLLECTION_SHAPE,
        message: `一个集合最多 ${COLLECTION_FIELDS_MAX} 个字段，现在有 ${rawFields.length} 个`,
        field: 'fields',
      })
    }
    const fieldNames = new Set<string>()
    rawFields.forEach((item, index) => {
      const result = readCollectionField(item, fieldNames, `fields[${index}]`)
      problems.push(...result.problems)
      if (result.declaration !== undefined) fields.push(result.declaration)
    })
  }

  let operations: CollectionOperation[] = [...COLLECTION_OPERATIONS]
  const rawOperations = raw['operations']
  if (rawOperations !== undefined) {
    if (!Array.isArray(rawOperations) || rawOperations.length === 0) {
      problems.push({
        code: ERROR_CODES.COLLECTION_OP,
        message: 'operations 必须是非空数组（add / get / update / remove / list 的子集）',
        field,
      })
    } else {
      const seen: CollectionOperation[] = []
      for (const item of rawOperations) {
        if (typeof item !== 'string' || !(COLLECTION_OPERATIONS as readonly string[]).includes(item)) {
          problems.push({
            code: ERROR_CODES.COLLECTION_OP,
            message: `operations 里有未知的操作：${JSON.stringify(item)}（可用：${COLLECTION_OPERATIONS.join('、')}）`,
            field,
          })
          continue
        }
        if (seen.includes(item as CollectionOperation)) {
          problems.push({ code: ERROR_CODES.COLLECTION_OP, message: `operations 里有重复项：${item}`, field })
          continue
        }
        seen.push(item as CollectionOperation)
      }
      if (seen.length > 0) operations = seen
    }
  }

  const panel = raw['panel']
  if (panel !== undefined && typeof panel !== 'boolean') {
    problems.push({ code: ERROR_CODES.COLLECTION_SHAPE, message: 'panel 必须是布尔值', field })
  }

  const label = raw['label']
  if (label !== undefined) {
    if (typeof label !== 'string' || label.trim() === '') {
      problems.push({ code: ERROR_CODES.COLLECTION_SHAPE, message: 'label 必须是非空字符串', field })
    } else if (label.trim().length > COLLECTION_LABEL_MAX) {
      problems.push({ code: ERROR_CODES.COLLECTION_SHAPE, message: `label 不能超过 ${COLLECTION_LABEL_MAX} 字符`, field })
    }
  }
  const description = raw['description']
  if (description !== undefined) {
    if (typeof description !== 'string' || description.trim() === '') {
      problems.push({ code: ERROR_CODES.COLLECTION_SHAPE, message: 'description 必须是非空字符串', field })
    } else if (description.trim().length > COLLECTION_DESCRIPTION_MAX) {
      problems.push({
        code: ERROR_CODES.COLLECTION_SHAPE,
        message: `description 不能超过 ${COLLECTION_DESCRIPTION_MAX} 字符`,
        field,
      })
    }
  }

  const retentionDays = raw['retentionDays']
  if (
    retentionDays !== undefined &&
    (!Number.isInteger(retentionDays) ||
      (retentionDays as number) < 1 ||
      (retentionDays as number) > COLLECTION_RETENTION_MAX_DAYS)
  ) {
    problems.push({
      code: ERROR_CODES.COLLECTION_SHAPE,
      message: `retentionDays 必须是 1–${COLLECTION_RETENTION_MAX_DAYS} 的整数`,
      field,
    })
  }

  const limits = readCollectionLimits(raw['limits'], field)
  problems.push(...limits.problems)

  if (problems.length > 0 || typeof name !== 'string' || fields.length === 0) return { problems }
  return {
    declaration: {
      name,
      fields,
      operations,
      panel: panel !== false,
      ...(typeof label === 'string' ? { label: label.trim() } : {}),
      ...(typeof description === 'string' ? { description: description.trim() } : {}),
      ...(typeof retentionDays === 'number' ? { retentionDays } : {}),
      ...(limits.limits === undefined ? {} : { limits: limits.limits }),
    },
    problems,
  }
}

/* ── 行值 ───────────────────────────────────────────────────────── */

/** 一个字段值的问题；合法返回 undefined。 */
export function collectionFieldValueProblem(
  field: CollectionFieldDeclaration,
  value: unknown,
): string | undefined {
  switch (field.type) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `${field.name} 必须是布尔值`
    case 'string': {
      if (typeof value !== 'string') return `${field.name} 必须是字符串`
      const length = codePointLengthOf(value)
      const max = field.maxLength ?? COLLECTION_STRING_MAX
      return length > max ? `${field.name} 不能超过 ${max} 字符（现在 ${length}）` : undefined
    }
    case 'number': {
      if (!isFiniteNumber(value)) return `${field.name} 必须是有限数字`
      if (field.min !== undefined && value < field.min) return `${field.name} 不能小于 ${field.min}`
      if (field.max !== undefined && value > field.max) return `${field.name} 不能大于 ${field.max}`
      return undefined
    }
    case 'enum':
      return typeof value === 'string' && (field.values ?? []).includes(value)
        ? undefined
        : `${field.name} 必须是 ${field.values?.join('、') ?? '（未声明）'} 之一`
  }
}

/**
 * 校验一行原始值并归一化：
 * - 必须是普通对象，值只能是 boolean / string / number（没有嵌套对象、数组或 null）；
 * - 未声明字段一律拒绝；
 * - 必填字段必须出现；可选字段缺省就不写进结果；
 * - 类型、范围、枚举与长度逐项核对，不做任何静默转换。
 */
export function checkCollectionRow(
  declaration: CollectionDeclaration,
  raw: unknown,
): { readonly ok: true; readonly value: CollectionRow } | { readonly ok: false; readonly problems: readonly string[] } {
  if (!isRecord(raw)) return { ok: false, problems: ['一行必须是对象'] }
  const fields = new Map(declaration.fields.map((field) => [field.name, field] as const))
  const problems: string[] = []
  for (const key of Object.keys(raw).sort()) {
    if (!fields.has(key)) problems.push(`未知字段：${key}（只能写声明过的字段）`)
  }
  const value: Record<string, CollectionValue> = {}
  for (const field of declaration.fields) {
    // 字段可以叫 constructor：只认自有键，否则没写的字段会查到原型上的函数。
    const item = Object.hasOwn(raw, field.name) ? raw[field.name] : undefined
    if (item === undefined) {
      if (field.required) problems.push(`缺少必填字段：${field.name}`)
      continue
    }
    const problem = collectionFieldValueProblem(field, item)
    if (problem !== undefined) problems.push(problem)
    else value[field.name] = item as CollectionValue
  }
  return problems.length === 0 ? { ok: true, value } : { ok: false, problems }
}

/** 一行（字段表）的字节数：稳定键序的紧凑 JSON 的 UTF-8 长度。 */
export function collectionRowBytes(value: unknown): number {
  const ordered =
    isRecord(value) && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value
  return utf8Length(JSON.stringify(ordered) ?? 'null')
}

/** 一行里所有文本值的长度合计：面板搜索与预览的预算用。 */
export function collectionRowTextLength(row: CollectionRow): number {
  let total = 0
  for (const value of Object.values(row)) total += typeof value === 'string' ? value.length : String(value).length
  return total
}

/* ── 动作里的值规格（#53 / #54） ───────────────────────────────── */

/**
 * 动作里一个值的写法：
 * - 字面量：boolean / string / number，静态校验时按字段类型核对；
 * - `{ input: <参数名> }`：取声明式工具的入参（只有工具里有）；
 * - `{ state: <状态名> }`：取本模块声明的状态当前值；
 * - `{ template: <文本> }`：文本模板，`{{state.x}}` / `{{input.y}}` 在运行时替换。
 */
export type CollectionValueSpec =
  | boolean
  | string
  | number
  | { readonly input: string }
  | { readonly state: string }
  | { readonly template: string }

/** 模板占位符：与工具结果模板同一套语法（state / input 两种来源）。 */
export const COLLECTION_TEMPLATE_REF = /\{\{(state|input)\.([^{}\s]+)\}\}/g

/** 模板里引用的状态名与输入名（去重，按出现顺序）。 */
export function collectionTemplateRefs(text: string): { states: string[]; inputs: string[] } {
  const states: string[] = []
  const inputs: string[] = []
  for (const match of text.matchAll(COLLECTION_TEMPLATE_REF)) {
    const kind = match[1]
    const name = match[2]
    if (name === undefined) continue
    const list = kind === 'state' ? states : inputs
    if (!list.includes(name)) list.push(name)
  }
  return { states, inputs }
}

export interface CollectionValueSpecContext {
  /** 本模块已声明的状态名。 */
  readonly stateNames: ReadonlySet<string>
  /** 工具入参名；不在工具上下文里时不给，`{ input }` 与 `{{input.x}}` 一律拒绝。 */
  readonly inputNames?: ReadonlySet<string>
}

/**
 * 校验一个值规格。
 * field 给了就按字段类型核对字面量；不给则只做通用形状检查（id / cursor / limit）。
 */
export function readCollectionValueSpec(
  raw: unknown,
  field: CollectionFieldDeclaration | undefined,
  fieldPath: string,
  context: CollectionValueSpecContext,
): { spec?: CollectionValueSpec; problems: CollectionProblem[] } {
  const problems: CollectionProblem[] = []
  if (isRecord(raw)) {
    const keys = Object.keys(raw).sort()
    const kinds = keys.filter((key) => key === 'input' || key === 'state' || key === 'template')
    if (kinds.length !== 1 || keys.length !== 1) {
      return {
        problems: [
          {
            code: ERROR_CODES.COLLECTION_VALUE,
            message: '值规格对象只能写 input / state / template 之一，不能混用或带其它字段',
            field: fieldPath,
          },
        ],
      }
    }
    const kind = kinds[0]
    const value = raw[kind as string]
    if (typeof value !== 'string' || value.trim() === '') {
      problems.push({ code: ERROR_CODES.COLLECTION_VALUE, message: `${kind} 必须是非空字符串`, field: fieldPath })
    } else if (kind === 'input') {
      if (context.inputNames === undefined) {
        problems.push({
          code: ERROR_CODES.COLLECTION_VALUE,
          message: `{ input } 只能在声明式工具的动作里用：${value}`,
          field: fieldPath,
        })
      } else if (!context.inputNames.has(value)) {
        problems.push({
          code: ERROR_CODES.COLLECTION_VALUE,
          message: `工具没有声明输入参数：${value}`,
          field: fieldPath,
        })
      }
    } else if (kind === 'state') {
      if (!context.stateNames.has(value)) {
        problems.push({ code: ERROR_CODES.COLLECTION_VALUE, message: `引用了未声明的状态：${value}`, field: fieldPath })
      }
    } else {
      const refs = collectionTemplateRefs(value)
      for (const name of refs.states) {
        if (!context.stateNames.has(name)) {
          problems.push({ code: ERROR_CODES.COLLECTION_VALUE, message: `模板引用了未声明的状态：${name}`, field: fieldPath })
        }
      }
      for (const name of refs.inputs) {
        if (context.inputNames === undefined) {
          problems.push({
            code: ERROR_CODES.COLLECTION_VALUE,
            message: `模板里的 {{input.${name}}} 只能在声明式工具里用`,
            field: fieldPath,
          })
        } else if (!context.inputNames.has(name)) {
          problems.push({ code: ERROR_CODES.COLLECTION_VALUE, message: `模板引用了未声明的输入：${name}`, field: fieldPath })
        }
      }
    }
    if (problems.length > 0) return { problems }
    return { spec: raw as CollectionValueSpec, problems }
  }

  // 字面量
  if (field !== undefined) {
    const problem = collectionFieldValueProblem(field, raw)
    if (problem !== undefined) {
      return { problems: [{ code: ERROR_CODES.COLLECTION_VALUE, message: problem, field: fieldPath }] }
    }
  } else if (typeof raw !== 'boolean' && typeof raw !== 'string' && typeof raw !== 'number') {
    return {
      problems: [
        {
          code: ERROR_CODES.COLLECTION_VALUE,
          message: '值必须是字面量（boolean / string / number）或 input / state / template 规格',
          field: fieldPath,
        },
      ],
    }
  }
  return { spec: raw as CollectionValueSpec, problems }
}
