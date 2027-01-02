/** 清单准入只看实际声明的位置。字段值里的同名数据并不是声明。 */
import { isAlias, isMap, isNode, isPair, isScalar, isSeq, visit, type Document, type Node } from 'yaml'
import { ERROR_CODES } from './constants.ts'
import { unknownKeys } from './guards.ts'
import { utf8Length } from './measure.ts'
import { PACK_META_KEYS } from './meta.ts'
import type { ModuleManifest, Playbook, ToolBinding, ValidationIssue } from './types.ts'

const ROOT_KEYS = [
  'id', 'version', 'schemaVersion', 'hostApi', 'modules', 'panel', 'tests', 'testsSyntax',
  'always', 'style', 'code', 'scripts', 'ui', 'derived', 'templates', ...PACK_META_KEYS,
] satisfies (keyof Playbook)[]

const MODULE_KEYS = [
  'id', 'when', 'unless', 'inject', 'priority', 'conflictGroup', 'prompt', 'enabledBy',
  'reads', 'credentials', 'requires', 'startup', 'group', 'usesIfActive',
  'code', 'ui', 'uiScript', 'state', 'collections', 'rules', 'ruleLimits',
  'machine', 'machineLimits', 'events', 'eventLimits', 'timeRules', 'timeLimits', 'tools',
  'toolLimits', 'recommendedTimeoutMs', 'run', 'network', 'model', 'uiView', 'uiLimits',
] satisfies (keyof ModuleManifest)[]

const BINDING_KEYS = [
  'id', 'implementation', 'permissions', 'callers', 'input', 'output', 'runState',
] satisfies (keyof ToolBinding)[]

const PANEL_FIELD_KEYS = [
  'type', 'label', 'description', 'storage', 'privacy', 'recover', 'default', 'default_reason',
  'min', 'max', 'values', 'dependsOn',
]

const KEYS = { root: ROOT_KEYS, module: MODULE_KEYS, binding: BINDING_KEYS, panel: PANEL_FIELD_KEYS }

/** 每份清单的备注共用一份额度。别名按展开后的值计，不能把一个大对象反复借来。 */
const NOTE_BYTES = 64 * 1024
const NOTE_VALUES = 500
const NOTE_DEPTH = 16

function resolveNode(node: unknown, doc: Document): unknown {
  let current = node
  for (let depth = 0; isAlias(current); depth += 1) {
    if (depth > 100) return undefined
    current = current.resolve(doc)
  }
  return current
}

/** 顶层键按解析后的名称算：别名键 `? *field` 与直接写键名是同一条备注。 */
function noteKeyOf(pair: unknown, doc: Document): string | undefined {
  if (!isPair(pair)) return undefined
  const key = pair.key
  let name: string | undefined
  if (isScalar(key) && typeof key.value === 'string') name = key.value
  else if (isAlias(key)) {
    const resolved = resolveNode(key, doc)
    if (isScalar(resolved) && typeof resolved.value === 'string') name = resolved.value
  }
  return name !== undefined && name.startsWith('x-') ? name : undefined
}

export function checkNotes(
  doc: Document,
  record: Record<string, unknown>,
  file: string,
  issues: ValidationIssue[],
  source: string,
): void {
  const notes = Object.keys(record).filter(key => key.startsWith('x-'))
  if (notes.length === 0) return
  const reject = (field: string, message: string) => issues.push({
    code: ERROR_CODES.NOTE_DATA, file, field, message,
    remedy: '请缩短备注，只用文本键、有限数字、字符串、布尔值、null、列表或对象。声明应直接填写，不要引用备注。',
  })

  // 转为普通对象后，数字键会变成文本，别名也看不出来源。只在语法树上检查这两个边界。
  const anchors = new Map<string, string | undefined>()
  visit(doc, (key, node, path) => {
    if (!isNode(node)) return
    const pairs = path.filter(part => isPair(part))
    const first = pairs[0]
    const note = noteKeyOf(first, doc)
    if (isAlias(node)) {
      const owner = anchors.get(node.source)
      if (owner && !note) {
        reject(owner, '清单声明不能用 YAML 别名引用备注。')
        return visit.BREAK
      }
    } else if (node.anchor) anchors.set(node.anchor, note)
    if (note && key === 'key' && pairs.length > 1 && (!isScalar(node) || typeof node.value !== 'string')) {
      reject(note, '备注中的对象只能用文本键。')
      return visit.BREAK
    }
    return undefined
  })

  const noteNodes = new Map<string, unknown>()
  if (isMap(doc.contents)) {
    for (const pair of doc.contents.items) {
      const name = noteKeyOf(pair, doc)
      if (name !== undefined) noteNodes.set(name, pair.value)
    }
  }

  let remaining = NOTE_VALUES
  let bytes = 0
  function fitsNode(node: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > NOTE_DEPTH) return false
    const resolved = resolveNode(node, doc)
    if (isScalar(resolved)) {
      const value = resolved.value
      if (
        value !== null &&
        typeof value !== 'boolean' &&
        typeof value !== 'string' &&
        !(typeof value === 'number' && Number.isFinite(value))
      ) {
        return false
      }
      const raw = resolved.range === undefined || resolved.range === null
        ? String(value)
        : source.slice(resolved.range[0], resolved.range[1])
      bytes += utf8Length(raw)
      return bytes <= NOTE_BYTES
    }
    if (isSeq(resolved)) {
      if (resolved.tag !== undefined && resolved.tag !== 'tag:yaml.org,2002:seq') return false
      return resolved.items.every(item => fitsNode(item, depth + 1))
    }
    if (isMap(resolved)) {
      if (resolved.tag !== undefined && resolved.tag !== 'tag:yaml.org,2002:map') return false
      for (const pair of resolved.items) {
        const keyNode = resolveNode(pair.key, doc)
        if (!isScalar(keyNode) || typeof keyNode.value !== 'string') return false
        bytes += utf8Length(keyNode.value)
        if (bytes > NOTE_BYTES || !fitsNode(pair.value, depth + 1)) return false
      }
      return true
    }
    return false
  }
  for (const key of notes) {
    bytes += utf8Length(key)
    const node = noteNodes.get(key)
    if (bytes > NOTE_BYTES || node === undefined || !fitsNode(node, 1)) {
      reject(key, `备注应为纯数据。每份清单最多 ${NOTE_VALUES} 个值、${NOTE_DEPTH} 层，键名与标量共 ${NOTE_BYTES} 字节。`)
      break
    }
  }
}

/** 保留原始路径段，键名中的点和方括号也可以是普通字符。 */
export function unknownField(file: string, key: string, parent?: string | number): ValidationIssue {
  const prefix = typeof parent === 'number' ? `tools[${parent}]` : parent
  return {
    code: ERROR_CODES.UNKNOWN_FIELD,
    file,
    field: prefix === undefined ? key : `${prefix}.${key}`,
    fieldPath: typeof parent === 'number' ? ['tools', parent, key] : parent === undefined ? [key] : [parent, key],
    message: `不支持字段「${key}」。`,
    remedy: parent === undefined
      ? '请核对字段拼写或删除该字段。只作备注时，请给键名加上 x- 前缀。'
      : '请核对字段拼写或删除该字段。备注只能放在根清单或模块清单顶层。',
  }
}

export function checkFields(
  record: Record<string, unknown>,
  kind: keyof typeof KEYS,
  file: string,
  issues: ValidationIssue[],
  parent?: string | number,
): void {
  const manifest = kind === 'root' || kind === 'module'
  for (const key of unknownKeys(record, KEYS[kind])) {
    if (manifest && key.startsWith('x-')) continue
    issues.push(unknownField(file, key, parent))
  }
}
