/**
 * 声明式状态变量（#52）：模块清单里的 `state` 声明、校验规则与运行期取值规则。
 *
 * 一份声明只描述「这个模块要保存什么」：
 * - name：模块命名空间内的名字（每包每模块一个命名空间，不同模块可以同名）；
 * - type：boolean / string / number / enum；
 * - default：缺省值，必须满足类型与范围（校验器保证，运行期不再猜）；
 * - min / max：只有 number 有；values：只有 enum 有；
 * - scope：五词模型（pack / group / private / session / person）的子集，
 *   决定这份状态按哪些轴存取。缺省是全部五词，也就是最窄的范围（默认最小）；
 * - label / description / panel：只影响面板展示，不参与判定；
 * - retentionDays：可选保留期；过期由读/导出判定，清理另行进行。
 *
 * 取值规则与面板 reads 同一套（reads.ts）：存了合法值就用它；number 越界夹到
 * min–max；类型不对或 enum 不在 values 里就退回默认值。写入是另一回事：
 * 写路径不猜，类型不对或 enum 非法直接拒绝，number 越界夹取并明确告知。
 *
 * 作用域推导只复制请求里真实存在的轴，绝不放宽：
 * - 声明是纯 pack：包级数据，判定时按 packLevel 只比包；
 * - 声明了 group/private：只有请求的位置同类时才取它（群声明在私聊里对不上，反之亦然）；
 * - 声明了 session/person 却没声明位置：仍带上当前位置作上下文（更窄，不是更宽）；
 * - 声明了某轴而请求里没有：记进 missing；写路径拒绝，读路径只用于诊断。
 *
 * 纯函数：不读环境、不写盘、不依赖宿主。
 */
import { ERROR_CODES, type ErrorCode } from './constants.ts'
import { resolvePanelValue, type PanelFieldSpec } from './reads.ts'
import type { ScopeDescriptor } from './scope.ts'

/** 状态类型：与面板字段类型同一组（boolean / string / number / enum）。 */
export const STATE_TYPES = ['boolean', 'string', 'number', 'enum'] as const
export type StateType = (typeof STATE_TYPES)[number]

/** 五词模型的五个词：声明的作用域是它的子集。 */
export const STATE_SCOPE_WORDS = ['pack', 'group', 'private', 'session', 'person'] as const
export type StateScopeWord = (typeof STATE_SCOPE_WORDS)[number]

/**
 * 状态名：小写字母数字开头，允许点、下划线、连字符，最长 24。
 * 与 PACK_ID_PATTERN 同一类字符集（它能安全进状态文件名）；
 * 上限更短是因为壳的状态文件名还要接一段作用域哈希。
 */
export const STATE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,23}$/

/** 一个模块最多声明多少个状态变量。 */
export const STATE_MAX_PER_MODULE = 64

/** label / description 的长度上限。 */
export const STATE_LABEL_MAX = 80
export const STATE_DESCRIPTION_MAX = 500

/** 保留期上限（天）：与家族包的保留期设置同一量级。 */
export const STATE_RETENTION_MAX_DAYS = 3650

/**
 * 缺省作用域：全部五词 = 最窄（按谈话位置、会话与主体各存一份）。
 * 「默认最小」是数据原则：要更宽必须由制作者显式少写几个词。
 */
export const DEFAULT_STATE_SCOPE: readonly StateScopeWord[] = STATE_SCOPE_WORDS

/** 一条状态声明（校验器归一化后的形状）。 */
export interface StateDeclaration {
  readonly name: string
  readonly type: StateType
  readonly default: boolean | string | number
  readonly min?: number
  readonly max?: number
  readonly values?: readonly string[]
  readonly scope: readonly StateScopeWord[]
  readonly label?: string
  readonly description?: string
  /** 面板可见；缺省 true。 */
  readonly panel: boolean
  readonly retentionDays?: number
}

/** 声明里的一个问题：错误码 + 给人看的原因 + 字段。 */
export interface StateProblem {
  readonly code: ErrorCode
  readonly message: string
  readonly field?: string
}

/** 推导作用域时缺的轴：请求里没有这个轴，写路径据此拒绝。 */
export type StateScopeAxis = 'location' | 'session' | 'person'

/** 一条声明在某个请求范围下推导出的数据范围。 */
export interface DerivedStateScope {
  readonly scope: ScopeDescriptor
  /** 纯包级：判定时只按包隔离（同 #48 的 packLevel）。 */
  readonly packLevel: boolean
  /** 声明了、但请求里没有的轴（诊断与写路径拒绝用）。 */
  readonly missing: readonly StateScopeAxis[]
}

/** 一条状态声明在某个范围下的取值结果：值 + 是否退回了默认值。 */
export interface ResolvedStateValue {
  readonly value: unknown
  readonly usedDefault: boolean
}

/** 写路径的取值结果：合法值与需要告知的调整；不合法时给出原因。 */
export type StateWriteResult =
  | { readonly ok: true; readonly value: boolean | string | number; readonly note?: string }
  | { readonly ok: false; readonly reason: string }

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * 读作用域子集（五词模型）。缺省是全部五词（最窄）。
 * 状态（#52）与状态机（#58）共用这一份，不各写一套词表校验。
 */
export function readStateScopeWords(raw: unknown): { words?: StateScopeWord[]; problem?: string } {
  if (raw === undefined) return { words: [...DEFAULT_STATE_SCOPE] }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { problem: 'scope 必须是非空数组（pack / group / private / session / person 的子集）' }
  }
  const words: StateScopeWord[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !(STATE_SCOPE_WORDS as readonly string[]).includes(item)) {
      return { problem: `scope 里有未知的词：${JSON.stringify(item)}（可用：${STATE_SCOPE_WORDS.join('、')}）` }
    }
    if (words.includes(item as StateScopeWord)) {
      return { problem: `scope 里有重复的词：${item}` }
    }
    words.push(item as StateScopeWord)
  }
  return { words }
}

/**
 * 校验一条原始声明并归一化。
 * names 是模块内已出现过的名字集合：本函数会把合法的名字加进去，重复名字报 E_DUP_STATE_NAME。
 * 有问题的声明不返回 declaration（fail-closed：坏声明不会被悄悄当成默认值用）。
 */
export function readStateDeclaration(
  raw: unknown,
  names: Set<string>,
  field: string,
): { declaration?: StateDeclaration; problems: StateProblem[] } {
  const problems: StateProblem[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      problems: [{ code: ERROR_CODES.STATE_SHAPE, message: '状态声明必须是对象', field }],
    }
  }
  const record = raw as Record<string, unknown>

  for (const key of Object.keys(record).sort()) {
    if (
      ![
        'name',
        'type',
        'default',
        'min',
        'max',
        'values',
        'scope',
        'label',
        'description',
        'panel',
        'retentionDays',
      ].includes(key)
    ) {
      problems.push({ code: ERROR_CODES.STATE_SHAPE, message: `状态声明不支持字段 ${key}`, field })
    }
  }

  const name = record['name']
  if (typeof name !== 'string' || !STATE_NAME_PATTERN.test(name)) {
    problems.push({
      code: ERROR_CODES.STATE_NAME,
      message: 'name 必须是 1–24 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
      field,
    })
  } else if (names.has(name)) {
    problems.push({ code: ERROR_CODES.DUP_STATE_NAME, message: `同一模块里的状态名重复：${name}`, field })
  } else {
    names.add(name)
  }

  const type = record['type']
  if (typeof type !== 'string' || !(STATE_TYPES as readonly string[]).includes(type)) {
    problems.push({
      code: ERROR_CODES.STATE_TYPE,
      message: `type 必须是 ${STATE_TYPES.join('、')}`,
      field,
    })
  }
  const stateType = (STATE_TYPES as readonly string[]).includes(type as string)
    ? (type as StateType)
    : undefined

  const min = record['min']
  const max = record['max']
  if (min !== undefined && !isFiniteNumber(min)) {
    problems.push({ code: ERROR_CODES.STATE_RANGE, message: 'min 必须是有限数字', field })
  }
  if (max !== undefined && !isFiniteNumber(max)) {
    problems.push({ code: ERROR_CODES.STATE_RANGE, message: 'max 必须是有限数字', field })
  }
  if (isFiniteNumber(min) && isFiniteNumber(max) && min > max) {
    problems.push({ code: ERROR_CODES.STATE_RANGE, message: 'min 不能大于 max', field })
  }
  if (stateType !== undefined && stateType !== 'number' && (min !== undefined || max !== undefined)) {
    problems.push({ code: ERROR_CODES.STATE_RANGE, message: '只有 number 类型可以声明 min / max', field })
  }

  const values = record['values']
  if (stateType === 'enum') {
    if (!Array.isArray(values) || values.length === 0) {
      problems.push({ code: ERROR_CODES.STATE_ENUM, message: 'enum 必须有非空的 values 字符串数组', field })
    } else {
      const seen = new Set<string>()
      for (const item of values) {
        if (typeof item !== 'string' || item.trim() === '') {
          problems.push({ code: ERROR_CODES.STATE_ENUM, message: 'enum 的 values 必须是非空字符串', field })
          break
        }
        if (seen.has(item)) {
          problems.push({ code: ERROR_CODES.STATE_ENUM, message: `enum 的 values 有重复项：${item}`, field })
          break
        }
        seen.add(item)
      }
    }
  } else if (values !== undefined) {
    problems.push({ code: ERROR_CODES.STATE_ENUM, message: '只有 enum 类型可以声明 values', field })
  }

  const hasDefault = Object.hasOwn(record, 'default')
  const fallback = record['default']
  if (!hasDefault) {
    problems.push({ code: ERROR_CODES.STATE_DEFAULT, message: '必须声明 default', field })
  } else if (stateType === 'boolean') {
    if (typeof fallback !== 'boolean') {
      problems.push({ code: ERROR_CODES.STATE_DEFAULT, message: 'boolean 的 default 必须是布尔值', field })
    }
  } else if (stateType === 'string') {
    if (typeof fallback !== 'string') {
      problems.push({ code: ERROR_CODES.STATE_DEFAULT, message: 'string 的 default 必须是字符串', field })
    }
  } else if (stateType === 'number') {
    if (!isFiniteNumber(fallback)) {
      problems.push({ code: ERROR_CODES.STATE_DEFAULT, message: 'number 的 default 必须是有限数字', field })
    } else if (
      (isFiniteNumber(min) && fallback < min) ||
      (isFiniteNumber(max) && fallback > max)
    ) {
      problems.push({
        code: ERROR_CODES.STATE_DEFAULT,
        message: `number 的 default 必须在 ${String(min ?? '-∞')}–${String(max ?? '∞')} 之间`,
        field,
      })
    }
  } else if (stateType === 'enum') {
    const list = Array.isArray(values) ? values.filter((item): item is string => typeof item === 'string') : []
    if (typeof fallback !== 'string' || !list.includes(fallback)) {
      problems.push({ code: ERROR_CODES.STATE_DEFAULT, message: 'enum 的 default 必须是 values 里的字符串', field })
    }
  }

  const scope = readStateScopeWords(record['scope'])
  if (scope.problem !== undefined) {
    problems.push({ code: ERROR_CODES.STATE_SCOPE, message: scope.problem, field })
  }

  const label = record['label']
  if (label !== undefined) {
    if (typeof label !== 'string' || label.trim() === '') {
      problems.push({ code: ERROR_CODES.STATE_SHAPE, message: 'label 必须是非空字符串', field })
    } else if (label.trim().length > STATE_LABEL_MAX) {
      problems.push({ code: ERROR_CODES.STATE_SHAPE, message: `label 不能超过 ${STATE_LABEL_MAX} 字符`, field })
    }
  }
  const description = record['description']
  if (description !== undefined) {
    if (typeof description !== 'string' || description.trim() === '') {
      problems.push({ code: ERROR_CODES.STATE_SHAPE, message: 'description 必须是非空字符串', field })
    } else if (description.trim().length > STATE_DESCRIPTION_MAX) {
      problems.push({
        code: ERROR_CODES.STATE_SHAPE,
        message: `description 不能超过 ${STATE_DESCRIPTION_MAX} 字符`,
        field,
      })
    }
  }
  const panel = record['panel']
  if (panel !== undefined && typeof panel !== 'boolean') {
    problems.push({ code: ERROR_CODES.STATE_SHAPE, message: 'panel 必须是布尔值', field })
  }
  const retentionDays = record['retentionDays']
  if (
    retentionDays !== undefined &&
    (!Number.isInteger(retentionDays) || (retentionDays as number) < 1 || (retentionDays as number) > STATE_RETENTION_MAX_DAYS)
  ) {
    problems.push({
      code: ERROR_CODES.STATE_SHAPE,
      message: `retentionDays 必须是 1–${STATE_RETENTION_MAX_DAYS} 的整数`,
      field,
    })
  }

  if (
    problems.length > 0 ||
    stateType === undefined ||
    typeof name !== 'string' ||
    scope.words === undefined
  ) {
    return { problems }
  }
  return {
    declaration: {
      name,
      type: stateType,
      default: fallback as boolean | string | number,
      ...(isFiniteNumber(min) ? { min } : {}),
      ...(isFiniteNumber(max) ? { max } : {}),
      ...(stateType === 'enum'
        ? { values: (values as unknown[]).filter((item): item is string => typeof item === 'string') }
        : {}),
      scope: scope.words,
      ...(typeof label === 'string' ? { label: label.trim() } : {}),
      ...(typeof description === 'string' ? { description: description.trim() } : {}),
      panel: panel !== false,
      ...(typeof retentionDays === 'number' ? { retentionDays } : {}),
    },
    problems,
  }
}

/* ── 运行期取值 ───────────────────────────────────────────────── */

/** 声明 → reads 的字段描述：取值规则只有 reads.ts 一处。 */
export function stateFieldSpec(declaration: StateDeclaration): PanelFieldSpec {
  return {
    type: declaration.type,
    default: declaration.default,
    ...(declaration.min === undefined ? {} : { min: declaration.min }),
    ...(declaration.max === undefined ? {} : { max: declaration.max }),
    ...(declaration.values === undefined ? {} : { values: declaration.values }),
  }
}

/**
 * 读一个已存的值：合法就用它；number 夹到范围；类型不对 / enum 非法退回默认值。
 * 与 `{{panel.key}}` 的读取规则完全相同（默认最小、不猜）。
 */
export function resolveStateValue(declaration: StateDeclaration, stored: unknown): ResolvedStateValue {
  const resolved = resolvePanelValue(
    declaration.name,
    stateFieldSpec(declaration),
    stored === undefined ? {} : { [declaration.name]: stored },
  )
  return { value: resolved.value, usedDefault: resolved.usedDefault }
}

/**
 * 写路径的取值：不静默改类型。
 * - 类型不对、enum 不在 values 里：拒绝；
 * - number 越界：夹到 min–max，并在 note 里写明（与读路径同一个夹取规则）。
 */
export function coerceStateValue(declaration: StateDeclaration, raw: unknown): StateWriteResult {
  switch (declaration.type) {
    case 'boolean':
      return typeof raw === 'boolean'
        ? { ok: true, value: raw }
        : { ok: false, reason: '值必须是布尔值' }
    case 'string':
      return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false, reason: '值必须是字符串' }
    case 'enum':
      return typeof raw === 'string' && (declaration.values ?? []).includes(raw)
        ? { ok: true, value: raw }
        : {
            ok: false,
            reason: `值必须是 ${declaration.values?.join('、') ?? '（未声明）'} 之一`,
          }
    case 'number': {
      if (!isFiniteNumber(raw)) return { ok: false, reason: '值必须是有限数字' }
      const min = declaration.min ?? Number.NEGATIVE_INFINITY
      const max = declaration.max ?? Number.POSITIVE_INFINITY
      const value = Math.min(Math.max(raw, min), max)
      return value === raw
        ? { ok: true, value }
        : { ok: true, value, note: `越界值已夹到 ${value}（范围 ${min}–${max}）` }
    }
  }
}

/**
 * 一条声明在请求范围下推导数据范围（规则见文件头）。
 * 只复制请求里真实存在的轴；不凭空造群、私聊、会话或主体。
 */
export function deriveStateScope(
  declaration: StateDeclaration,
  request: ScopeDescriptor,
): DerivedStateScope {
  const words = new Set(declaration.scope)
  if (declaration.scope.every((word) => word === 'pack')) {
    return { scope: { pack: request.pack }, packLevel: true, missing: [] }
  }

  const missing: StateScopeAxis[] = []
  let location = request.location
  if (location !== undefined) {
    const wantsLocation =
      words.has('group') || words.has('private') || words.has('session') || words.has('person')
    const kindDeclared =
      (location.kind === 'group' && words.has('group')) ||
      (location.kind === 'private' && words.has('private'))
    // 声明了位置词却与请求的位置种类不同：不取它，判定时自然对不上（fail-closed）。
    const explicitMismatch =
      (words.has('group') && !words.has('private') && location.kind !== 'group') ||
      (words.has('private') && !words.has('group') && location.kind !== 'private')
    if (!wantsLocation || explicitMismatch) location = undefined
    else if (!kindDeclared && (words.has('group') || words.has('private'))) location = undefined
  } else if (words.has('group') || words.has('private') || words.has('session') || words.has('person')) {
    missing.push('location')
  }

  let session: string | undefined
  if (words.has('session')) {
    if (request.session === undefined) missing.push('session')
    else session = request.session
  }

  let subject: string | undefined
  if (words.has('person')) {
    if (request.subject === undefined) missing.push('person')
    else subject = request.subject
  }

  return {
    scope: {
      pack: request.pack,
      ...(location === undefined ? {} : { location: { ...location } }),
      ...(session === undefined ? {} : { session }),
      ...(subject === undefined ? {} : { subject }),
    },
    packLevel: false,
    missing,
  }
}

/** 一段给人看的作用域说明：声明了哪些词、缺省是最小。 */
export function stateScopeText(declaration: StateDeclaration): string {
  return declaration.scope.join('+')
}
