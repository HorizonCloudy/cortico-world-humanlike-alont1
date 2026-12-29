/** Document 负责编辑与转义。原文中未编辑的字段不经过 JS 数字转换或 YAML 重新排版。 */
import {
  CST,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Document,
  type Node,
  type YAMLMap,
} from 'yaml'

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

interface Splice {
  readonly start: number
  readonly end: number
  readonly value: string
}

/** 校验器把对象键都转成了字符串；按原文键的类型或文本匹配同一个键。 */
function mapKeyMatches(key: unknown, segment: string | number): boolean {
  if (!isScalar(key)) return false
  const value = key.value
  if (value !== null && typeof value === 'object') return false
  if (typeof segment === 'number') return typeof value === 'number' && value === segment
  return String(value) === segment
}

function resolveAliases(node: unknown, doc: Document): unknown {
  let current = node
  for (let depth = 0; isAlias(current); depth += 1) {
    if (depth > 100) return undefined
    current = current.resolve(doc)
  }
  return current
}

function childNode(node: unknown, segment: string | number, doc: Document): unknown {
  const resolved = resolveAliases(node, doc)
  if (isMap(resolved)) {
    const pair = resolved.items.find(item => mapKeyMatches(item.key, segment))
    return pair?.value
  }
  if (isSeq(resolved)) {
    if (typeof segment !== 'number' || !Number.isInteger(segment) || segment < 0) return undefined
    return resolved.items[segment]
  }
  return undefined
}

function nodeAt(doc: Document, path: readonly (string | number)[]): unknown {
  let current: unknown = doc.contents
  for (const segment of path) current = childNode(current, segment, doc)
  return current
}

/** 按原文键类型删除一个映射键或列表项；路径中的字符串同时匹配数值键与文本键。 */
export function deleteAtPath(doc: Document, path: readonly (string | number)[]): boolean {
  if (path.length === 0) return false
  let parent: unknown = doc.contents
  for (const segment of path.slice(0, -1)) {
    parent = childNode(parent, segment, doc)
    if (parent === undefined || parent === null) return false
  }
  parent = resolveAliases(parent, doc)
  const last = path[path.length - 1]
  if (last === undefined) return false
  if (isMap(parent)) {
    const index = parent.items.findIndex(item => mapKeyMatches(item.key, last))
    if (index === -1) return false
    parent.items.splice(index, 1)
    return true
  }
  if (isSeq(parent)) {
    if (typeof last !== 'number' || !Number.isInteger(last) || last < 0 || last >= parent.items.length) {
      return false
    }
    parent.items.splice(last, 1)
    return true
  }
  return false
}

/** 块映射里的一项原文范围（从键开头到本项行尾 / 值结尾）。 */
function blockPairInfo(
  source: string,
  pair: YAMLMap['items'][number] | undefined,
): { readonly keyStart: number; readonly end: number } | string {
  const key = pair?.key
  if (pair === undefined || !isScalar(key) || !key.range) return '要删除的键没有原文位置'
  if (pair.srcToken === undefined) return '要删除的键没有原文标记'
  const keyStart = key.range[0]
  if (pair.srcToken.value === undefined) {
    // 空值没有值 token，CST 会把下一行的注释并入本项；只删到本行行尾，保留后面的注释。
    const newline = source.indexOf('\n', keyStart)
    return { keyStart, end: newline < 0 ? source.length : newline + 1 }
  }
  const body = CST.stringify({ ...pair.srcToken, start: [] })
  if (!source.startsWith(body, keyStart)) return '无法按原文定位要删除的键'
  return { keyStart, end: keyStart + body.length }
}

function flowPairInfo(
  source: string,
  pair: YAMLMap['items'][number] | undefined,
): { readonly start: number; readonly end: number } | string {
  const key = pair?.key
  if (pair === undefined || !isScalar(key) || !key.range) return '要删除的键没有原文位置'
  if (pair.srcToken === undefined) return '要删除的键没有原文标记'
  const start = pair.srcToken.start[0]?.offset ?? key.range[0]
  const body = CST.stringify(pair.srcToken)
  if (!source.startsWith(body, start)) return '无法按原文定位行内映射里的删除范围'
  return { start, end: start + body.length }
}

/** 同一映射里删多项时一次性算出互不重叠的删除范围，保留其余项的原始字节。 */
function flowMapRemovals(
  source: string,
  parent: YAMLMap,
  indices: ReadonlySet<number>,
): readonly Splice[] | string {
  const sorted = [...indices].sort((a, b) => a - b)
  const splices: Splice[] = []
  let position = 0
  while (position < sorted.length) {
    const runStart = sorted[position] ?? 0
    let runEnd = runStart
    while (position + 1 < sorted.length && sorted[position + 1] === runEnd + 1) {
      position += 1
      runEnd = sorted[position] ?? runEnd
    }
    if (runStart === 0) {
      const firstKey = parent.items[0]?.key
      if (!isScalar(firstKey) || !firstKey.range) return '要删除的键没有原文位置'
      const nextIndex = runEnd + 1
      if (nextIndex >= parent.items.length) {
        const endToken = parent.srcToken?.type === 'flow-collection' ? parent.srcToken.end[0] : undefined
        if (endToken === undefined || typeof endToken.offset !== 'number') {
          return '无法定位行内映射的结束位置'
        }
        if (endToken.offset <= firstKey.range[0]) return '行内映射的删除范围不合法'
        splices.push({ start: firstKey.range[0], end: endToken.offset, value: '' })
      } else {
        const nextKey = parent.items[nextIndex]?.key
        if (!isScalar(nextKey) || !nextKey.range) return '无法定位行内映射里的下一个键'
        if (nextKey.range[0] <= firstKey.range[0]) return '行内映射的删除范围不合法'
        splices.push({ start: firstKey.range[0], end: nextKey.range[0], value: '' })
      }
    } else {
      let start: number | undefined
      let end: number | undefined
      for (let index = runStart; index <= runEnd; index += 1) {
        const info = flowPairInfo(source, parent.items[index])
        if (typeof info === 'string') return info
        if (index === runStart) start = info.start
        end = info.end
      }
      if (start === undefined || end === undefined || end <= start) return '行内映射的删除范围不合法'
      splices.push({ start, end, value: '' })
    }
    position += 1
  }
  return splices
}

/** 块映射删除：首键删除时保留 `- ` 标记并把下一个保留键提升到首项位置；其余键按整行删。 */
function blockMapRemovals(
  source: string,
  parent: YAMLMap,
  indices: ReadonlySet<number>,
): readonly Splice[] | string {
  const sorted = [...indices].sort((a, b) => a - b)
  const splices: Splice[] = []
  let firstSurvivor = 0
  if (indices.has(0)) {
    while (firstSurvivor < parent.items.length && indices.has(firstSurvivor)) firstSurvivor += 1
    if (firstSurvivor >= parent.items.length) {
      return '列表首项只有一个键时无法在不重排原文的情况下删除'
    }
    const firstKey = parent.items[0]?.key
    if (!isScalar(firstKey) || !firstKey.range) return '要删除的键没有原文位置'
    const firstLineStart = source.lastIndexOf('\n', firstKey.range[0] - 1) + 1
    const firstPrefix = source.slice(firstLineStart, firstKey.range[0])
    if (!/^[ \t]*(?:-[ \t]+)?$/.test(firstPrefix)) return '无法在不重排原文的情况下删除这个键'
    let lastEnd: number | undefined
    for (let index = 0; index < firstSurvivor; index += 1) {
      const info = blockPairInfo(source, parent.items[index])
      if (typeof info === 'string') return info
      if (index > 0) {
        const lineStart = source.lastIndexOf('\n', info.keyStart - 1) + 1
        if (source.slice(lineStart, info.keyStart).trim() !== '') return '无法在不重排原文的情况下删除这个键'
      }
      lastEnd = info.end
    }
    if (lastEnd === undefined) return '无法定位块映射的删除范围'
    const rest = source.slice(lastEnd)
    const lead = /^[ \t]*/.exec(rest)?.[0] ?? ''
    splices.push({ start: firstKey.range[0], end: lastEnd + lead.length, value: '' })
  }
  for (const index of sorted) {
    if (indices.has(0) && index < firstSurvivor) continue
    if (index === 0) return '无法在不重排原文的情况下删除这个键'
    const info = blockPairInfo(source, parent.items[index])
    if (typeof info === 'string') return info
    const lineStart = source.lastIndexOf('\n', info.keyStart - 1) + 1
    if (source.slice(lineStart, info.keyStart).trim() !== '') return '无法在不重排原文的情况下删除这个键'
    splices.push({ start: lineStart, end: info.end, value: '' })
  }
  return splices
}

function planDirect(
  before: Document,
  after: Document,
  edits: readonly Edit[],
  source: string,
  text: string,
): { readonly kind: 'direct'; readonly splices: readonly Splice[] } | { readonly kind: 'fallback' | 'fail'; readonly reason?: string } {
  const splices: Splice[] = []
  const mapRemovals = new Map<YAMLMap, Set<number>>()
  let needsFallback = false
  let hasMapRemoval = false
  let mapFailure: string | undefined
  for (const { path, op } of edits) {
    if (op === 'remove') {
      const last = path[path.length - 1]
      if (last === undefined) {
        needsFallback = true
        continue
      }
      const parent = resolveAliases(nodeAt(before, path.slice(0, -1)), before)
      if (isMap(parent)) {
        hasMapRemoval = true
        const index = parent.items.findIndex(item => mapKeyMatches(item.key, last))
        if (index === -1) {
          mapFailure = '要删除的键在原文里找不到'
          continue
        }
        let set = mapRemovals.get(parent)
        if (set === undefined) {
          set = new Set<number>()
          mapRemovals.set(parent, set)
        }
        set.add(index)
        continue
      }
      needsFallback = true
      continue
    }
    if (op !== 'set') {
      needsFallback = true
      continue
    }
    const a: unknown = before.getIn(path as unknown[], true)
    const b: unknown = after.getIn(path as unknown[], true)
    if (!isScalar(a) || !isScalar(b) || !a.range || !b.range) {
      needsFallback = true
      continue
    }
    const [start, end] = a.range
    const value = text.slice(b.range[0], b.range[1])
    if (start === end || a.type === 'BLOCK_FOLDED' || a.type === 'BLOCK_LITERAL' || value.includes('\n')) {
      needsFallback = true
      continue
    }
    splices.push({ start, end, value })
  }
  if (mapFailure === undefined) {
    for (const [parent, indices] of mapRemovals) {
      const ranges =
        parent.flow === true
          ? parent.srcToken?.type === 'flow-collection'
            ? flowMapRemovals(source, parent, indices)
            : '行内映射缺少原文标记'
          : blockMapRemovals(source, parent, indices)
      if (typeof ranges === 'string') {
        mapFailure = ranges
        break
      }
      splices.push(...ranges)
    }
  }
  if (mapFailure !== undefined) return { kind: 'fail', reason: mapFailure }
  if (hasMapRemoval && needsFallback) {
    return { kind: 'fail', reason: '删除映射键时还有其它改动无法在不重排原文的情况下写回' }
  }
  if (needsFallback) return { kind: 'fallback' }
  return { kind: 'direct', splices }
}

function applySplices(source: string, splices: readonly Splice[]): string | undefined {
  const sorted = [...splices].sort((a, b) => a.start - b.start)
  let previousEnd = 0
  for (const splice of sorted) {
    if (
      !Number.isInteger(splice.start) ||
      !Number.isInteger(splice.end) ||
      splice.start < previousEnd ||
      splice.end < splice.start ||
      splice.end > source.length
    ) {
      return undefined
    }
    previousEnd = splice.end
  }
  let result = source
  for (const splice of [...sorted].reverse()) {
    result = result.slice(0, splice.start) + splice.value + result.slice(splice.end)
  }
  return result
}

export type YamlWriteResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string }

/** 由调用方重新解析并核对写回结果。结构改动只重排受影响的顶层字段。 */
export function writeEditedYaml(source: string, doc: Document, edits: readonly Edit[]): YamlWriteResult {
  // 删除锚点可能留下失效的别名。让调用方的读回校验统一返回带文件名的错误，避免 stringify 抛出异常。
  const text = doc.toString({ verifyAliasOrder: false })
  const before = parseDocument(source, { keepSourceTokens: true })
  const after = parseDocument(text, { keepSourceTokens: true })
  const direct = planDirect(before, after, edits, source, text)
  if (direct.kind === 'fail') return { ok: false, reason: direct.reason ?? '无法无损写回' }
  if (direct.kind === 'direct') {
    const spliced = applySplices(source, direct.splices)
    return spliced === undefined
      ? { ok: false, reason: '多条改动在原文里重叠，无法无损写回' }
      : { ok: true, text: spliced }
  }

  if (!isMap(before.contents) || !isMap(after.contents)) return { ok: true, text }
  const root = after.contents.srcToken
  if (!root || before.contents.flow !== after.contents.flow) return { ok: true, text }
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
      if (!srcToken) return { ok: true, text }
      if (!isScalar(key) || typeof key.value !== 'string') return { ok: true, text }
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
    return { ok: true, text: source.slice(0, prev.offset) + content + source.slice(end) }
  }
  if (prev?.type !== 'flow-collection' || !prev.end[0]) return { ok: true, text }
  // 行内映射保留原有分隔符和大括号外的字节。首项被删时，新首项前不再需要逗号。
  const items: string[] = []
  for (const { key, srcToken } of after.contents.items) {
    if (!srcToken || !isScalar(key) || typeof key.value !== 'string') return { ok: true, text }
    const old = original.get(key.value)
    const start = old?.start ?? []
    const prefix = items.length ? (old ? CST.stringify({ start }) : ', ')
      : CST.stringify({ start: start.filter(token => token.type !== 'comma') })
    const body = CST.stringify({ ...(!old || changed.has(key.value) ? srcToken : old), start: [] })
    items.push(prefix + (old && !changed.has(key.value) ? body : body.trimEnd()))
  }
  return {
    ok: true,
    text: source.slice(0, prev.offset + 1) + items.join('') + source.slice(prev.end[0].offset),
  }
}
