/** Document 负责编辑与转义。原文中未编辑的字段不经过 JS 数字转换或 YAML 重新排版。 */
import { CST, isAlias, isMap, isNode, isScalar, parseDocument, visit, type Document, type Node } from 'yaml'

/** toJS 的别名次数上限不拦自引用，但编辑自检需要能遍历到叶子。 */
export function hasAliasCycle(doc: Document): boolean {
  const anchors = new Map<string, Node>()
  let circular = false
  visit(doc, (_, node, parents) => {
    if (isAlias(node)) {
      const target = anchors.get(node.source)
      if (target && parents.includes(target)) {
        circular = true
        return visit.BREAK
      }
    } else if (isNode(node) && node.anchor) anchors.set(node.anchor, node)
    return undefined
  })
  return circular
}

interface Edit {
  readonly path: readonly (string | number)[]
  readonly op: string
}

/** 只改现有单行标量或删除独占行的键时，不重排其它行。字段前的注释不属于删除范围。 */
function directChanges(before: Document, after: Document, edits: readonly Edit[], source: string, text: string) {
  const changes = new Map<number, { end: number; value: string }>()
  for (const { path, op } of edits) {
    if (op === 'remove' && typeof path.at(-1) === 'string') {
      const parent = before.getIn(path.slice(0, -1), true)
      if (!isMap(parent) || parent.flow || parent.items.length === 1) return undefined
      const pair = parent.items.find(item => isScalar(item.key) && item.key.value === path.at(-1))
      if (!pair?.srcToken || !isScalar(pair.key) || !pair.key.range) return undefined
      const offset = pair.key.range[0]
      const start = source.lastIndexOf('\n', offset - 1) + 1
      if (source.slice(start, offset).trim() || pair.srcToken.start.some(item => item.type === 'explicit-key-ind')) return undefined
      const empty = isScalar(pair.value) && pair.value.range?.[0] === pair.value.range?.[1]
      const newline = source.indexOf('\n', offset)
      const end = empty ? (newline < 0 ? source.length : newline + 1)
        : offset + CST.stringify({ ...pair.srcToken, start: [] }).length
      changes.set(start, { end, value: '' })
      continue
    }
    if (op !== 'set') return undefined
    const a = before.getIn(path, true)
    const b = after.getIn(path, true)
    if (!isScalar(a) || !isScalar(b) || !a.range || !b.range) return undefined
    const [start, end] = a.range
    const value = text.slice(b.range[0], b.range[1])
    if (start === end || a.type === 'BLOCK_FOLDED' || a.type === 'BLOCK_LITERAL' || value.includes('\n')) return undefined
    changes.set(start, { end, value })
  }
  return changes
}

/** 由调用方重新解析并核对写回结果。结构改动只重排受影响的顶层字段。 */
export function writeEditedYaml(source: string, doc: Document, edits: readonly Edit[]): string {
  // 删除锚点可能留下失效的别名。让调用方的读回校验统一返回带文件名的错误，避免 stringify 抛出异常。
  const text = doc.toString({ verifyAliasOrder: false })
  const before = parseDocument(source, { keepSourceTokens: true })
  const after = parseDocument(text, { keepSourceTokens: true })
  const changes = directChanges(before, after, edits, source, text)
  if (changes) {
    let result = source
    for (const [start, { end, value }] of [...changes].sort(([a], [b]) => b - a)) {
      result = result.slice(0, start) + value + result.slice(end)
    }
    return result
  }

  if (!isMap(before.contents) || !isMap(after.contents)) return text
  const root = after.contents.srcToken
  if (!root || before.contents.flow !== after.contents.flow) return text
  const changed = new Set(edits.map(edit => edit.path[0]))
  const original = new Map<string, CST.CollectionItem>()
  for (const { key, srcToken } of before.contents.items) {
    if (srcToken && isScalar(key) && typeof key.value === 'string') {
      original.set(key.value, srcToken)
    }
  }
  const prev = before.contents.srcToken
  if (root.type === 'block-map' && prev?.type === 'block-map') {
    const end = prev.offset + CST.stringify(prev).length
    const eol = source.includes('\r\n') ? '\r\n' : '\n'
    let content = ''
    for (const { key, srcToken } of after.contents.items) {
      if (!srcToken) return text
      if (!isScalar(key) || typeof key.value !== 'string') return text
      const old = original.get(key.value)
      if (content && !content.endsWith('\n')) content += eol
      if (old && !changed.has(key.value)) content += CST.stringify(old)
      else {
        if (old) content += CST.stringify({ start: old.start })
        content += CST.stringify({ ...srcToken, start: old ? [] : srcToken.start }).replaceAll('\n', eol)
      }
    }
    if (end === source.length && !source.endsWith('\n') && content.endsWith(eol)) {
      content = content.slice(0, -eol.length)
    }
    return source.slice(0, prev.offset) + content + source.slice(end)
  }
  if (prev?.type !== 'flow-collection' || !prev.end[0]) return text
  // 行内映射保留原有分隔符和大括号外的字节。首项被删时，新首项前不再需要逗号。
  const items: string[] = []
  for (const { key, srcToken } of after.contents.items) {
    if (!srcToken || !isScalar(key) || typeof key.value !== 'string') return text
    const old = original.get(key.value)
    const start = old?.start ?? []
    const prefix = items.length ? (old ? CST.stringify({ start }) : ', ')
      : CST.stringify({ start: start.filter(token => token.type !== 'comma') })
    const body = CST.stringify({ ...(!old || changed.has(key.value) ? srcToken : old), start: [] })
    items.push(prefix + (old && !changed.has(key.value) ? body : body.trimEnd()))
  }
  return source.slice(0, prev.offset + 1) + items.join('') + source.slice(prev.end[0].offset)
}
