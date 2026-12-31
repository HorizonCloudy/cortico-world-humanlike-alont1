/**
 * YAML 源码编辑（工坊开发者模式 / #65）。
 *
 * 三条铁律：
 * - YAML 的解析与写回只用 yaml 的 Document API：结构化改动只动被编辑的节点，
 *   注释、键序与未知字段原样保留；浏览器不引 yaml，也不写第二套解析器。
 * - 每个问题都带定位：语法错误给行/列，字段错误给字段路径（能定位时再给行/列）。
 * - 写回后整份重新解析并逐路径比对：除了被编辑的路径，其它值必须一字不差。
 *
 * 本文件不碰文件系统，也不执行包内内容：World 进程与任何纯 TS 调用方共用。
 */
import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { MAX_FILE_BYTES } from './constants.ts'
import { MAX_ALIAS_COUNT, sameValue } from './form.ts'
import type { ParsedDocument } from './form.ts'
import { utf8Length } from './measure.ts'
import { deleteAtPath, hasAliasCycle, writeEditedYaml } from './yaml-write.ts'
import { nodePathText } from './node.ts'
import type { NodePath, NodePathSegment } from './node.ts'
import type { PackFile } from './types.ts'

/* ── 上限、错误码与问题形状 ─────────────────────────────────────── */

/** 一次最多提交的源码改动数（面板 RPC 的自设上限）。 */
export const SOURCE_EDIT_LIMIT = 100

/** 一次改动里所有值的字节上限（面板 RPC 的自设上限）。 */
export const SOURCE_VALUE_BYTES = 256 * 1024

/** 源码大纲最多列多少个节点；超出的标 truncated。 */
export const SOURCE_MAX_NODES = 500

/** 源码大纲最大嵌套深度。 */
export const SOURCE_MAX_DEPTH = 16

/** 一条源码路径最多多少段（与节点编辑器同一上限）。 */
export const SOURCE_PATH_MAX = 64

/** 源码层的稳定错误码：调用方按码分支，不按 reason 文案分支。 */
export const SOURCE_ERROR_CODES = {
  /** YAML 解析失败。 */
  YAML: 'E_SOURCE_YAML',
  /** 同一映射里出现重复键。 */
  DUP_KEY: 'E_SOURCE_DUP_KEY',
  /** 文本、改动数或字节超过上限（含别名展开上限）。 */
  LIMIT: 'E_SOURCE_LIMIT',
  /** 文件或路径不合法 / 不存在。 */
  PATH: 'E_SOURCE_PATH',
  /** 操作或操作数不合法（op / value）。 */
  OP: 'E_SOURCE_OP',
  /** 值不是可序列化的 JSON。 */
  VALUE: 'E_SOURCE_VALUE',
  /** 写回自检失败：读回来与预期不一致，整批放弃。 */
  CHECK: 'E_SOURCE_CHECK',
} as const

export type SourceErrorCode = (typeof SOURCE_ERROR_CODES)[keyof typeof SOURCE_ERROR_CODES]

/** 一处源码级问题：码 + 人话原因 + 定位（字段路径与行/列）。 */
export interface SourceProblem {
  readonly code: SourceErrorCode
  readonly reason: string
  readonly file?: string
  /** 字段路径文本（`modules[0].when`）。 */
  readonly field?: string
  /** 1 起的行号。 */
  readonly line?: number
  /** 1 起的列号。 */
  readonly column?: number
}

/** 文本内的一处位置（1 起）。 */
export interface SourcePosition {
  readonly line: number
  readonly column: number
}

const oneLine = (text: string): string => text.split('\n')[0]?.trim() ?? text

/** 偏移量 → 行/列（1 起）。按 \n 计行，\r\n 里的 \r 不算多一行。 */
export function positionAt(text: string, offset: number): SourcePosition {
  const safe = Math.max(0, Math.min(offset, text.length))
  let line = 1
  let lineStart = 0
  for (let index = 0; index < safe; index += 1) {
    if (text[index] === '\n') {
      line += 1
      lineStart = index + 1
    }
  }
  return { line, column: safe - lineStart + 1 }
}

/* ── 解析与定位 ─────────────────────────────────────────────────── */

export type SourceParseResult =
  | { readonly ok: true; readonly doc: ParsedDocument }
  | { readonly ok: false; readonly problem: SourceProblem }

interface DuplicateKey {
  readonly key: string
  readonly path: NodePath
  readonly offset: number
}

/** 递归找重复键；返回第一个重复键的路径与文本偏移。 */
function duplicateKeyAt(node: unknown, path: NodePath = []): DuplicateKey | undefined {
  if (isMap(node)) {
    const seen = new Set<string>()
    for (const pair of node.items) {
      const key = pair.key
      let name: string | undefined
      if (isScalar(key) && typeof key.value !== 'object') {
        name = String(key.value)
        if (seen.has(name)) {
          return { key: name, path: [...path, name], offset: key.range?.[0] ?? 0 }
        }
        seen.add(name)
      }
      const nested = duplicateKeyAt(pair.value, name === undefined ? path : [...path, name])
      if (nested !== undefined) return nested
    }
    return undefined
  }
  if (isSeq(node)) {
    for (const [index, item] of node.items.entries()) {
      const nested = duplicateKeyAt(item, [...path, index])
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/**
 * 解析一份 YAML 源码：大小上限、语法错误与重复键都统一成带码的问题。
 * 语法错误尽量带行/列（yaml 的 linePos，没有就按偏移算）。
 */
export function parseSourceDocument(file: string, text: string): SourceParseResult {
  if (utf8Length(text) > MAX_FILE_BYTES) {
    return {
      ok: false,
      problem: {
        code: SOURCE_ERROR_CODES.LIMIT,
        reason: `文件超过 ${MAX_FILE_BYTES} 字节上限`,
        file,
      },
    }
  }
  const doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false })
  const first = doc.errors[0]
  if (first !== undefined) {
    const fromLinePos = first.linePos?.[0]
    const position =
      fromLinePos === undefined
        ? first.pos?.[0] === undefined
          ? undefined
          : positionAt(text, first.pos[0])
        : { line: fromLinePos.line, column: fromLinePos.col }
    return {
      ok: false,
      problem: {
        code: SOURCE_ERROR_CODES.YAML,
        reason: oneLine(first.message),
        file,
        ...(position === undefined ? {} : { line: position.line, column: position.column }),
      },
    }
  }
  if (text.includes('*') && hasAliasCycle(doc)) {
    return { ok: false, problem: { code: SOURCE_ERROR_CODES.LIMIT, reason: 'YAML 别名不能形成循环引用', file } }
  }
  const duplicate = duplicateKeyAt(doc.contents)
  if (duplicate !== undefined) {
    const position = positionAt(text, duplicate.offset)
    return {
      ok: false,
      problem: {
        code: SOURCE_ERROR_CODES.DUP_KEY,
        reason: `重复键：${duplicate.key}`,
        file,
        field: nodePathText(duplicate.path),
        line: position.line,
        column: position.column,
      },
    }
  }
  return { ok: true, doc }
}

/** 一条路径在文本里的位置；文件解析失败或路径不存在时返回 undefined。 */
export function lineOfPath(text: string, path: NodePath): SourcePosition | undefined {
  const doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false })
  if (doc.errors.length > 0) return undefined
  const node: unknown = doc.getIn(path as unknown[], true)
  if (node === null || typeof node !== 'object' || !('range' in node)) return undefined
  const range = (node as { range?: readonly number[] }).range
  if (range === undefined || range[0] === undefined) return undefined
  return positionAt(text, range[0])
}

/* ── 源码大纲 ───────────────────────────────────────────────────── */

export type SourceNodeKind = 'map' | 'seq' | 'scalar' | 'alias'

/** 源码大纲里的一个节点：路径、行/列与一行摘要。 */
export interface SourceNode {
  readonly path: NodePath
  readonly pathText: string
  readonly kind: SourceNodeKind
  readonly line: number
  readonly column: number
  readonly summary: string
  readonly depth: number
}

/** 一个 YAML 文件的源码视图：原文不在这里（原文由草稿读取给），只给大纲与问题。 */
export interface SourceOutline {
  readonly file: string
  readonly nodes: readonly SourceNode[]
  readonly truncated: boolean
  readonly problem?: SourceProblem
}

const summaryOf = (node: unknown): string => {
  if (isMap(node)) return `${node.items.length} 个键`
  if (isSeq(node)) return `${node.items.length} 项`
  if (isAlias(node)) return `别名 → ${node.source}`
  if (isScalar(node)) {
    const value = node.value
    if (value === null || value === undefined) return '空值'
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
    return text.length > 120 ? `${text.slice(0, 120)}…` : text
  }
  return '节点'
}

const kindOf = (node: unknown): SourceNodeKind => {
  if (isMap(node)) return 'map'
  if (isSeq(node)) return 'seq'
  if (isAlias(node)) return 'alias'
  return 'scalar'
}

/**
 * 一个 YAML 文件的节点大纲：深度优先，路径与 getIn 同一口径。
 * 坏文件返回空大纲 + 带行/列的问题，不抛异常。
 */
export function sourceOutline(file: string, text: string): SourceOutline {
  const parsed = parseSourceDocument(file, text)
  if (!parsed.ok) return { file, nodes: [], truncated: false, problem: parsed.problem }

  const nodes: SourceNode[] = []
  let truncated = false
  const walk = (node: unknown, path: NodePath, depth: number): void => {
    if (nodes.length >= SOURCE_MAX_NODES || depth > SOURCE_MAX_DEPTH) {
      truncated = true
      return
    }
    const range =
      node !== null && typeof node === 'object' && 'range' in node
        ? (node as { range?: readonly number[] }).range
        : undefined
    const position = positionAt(text, range?.[0] ?? 0)
    nodes.push({
      path,
      pathText: nodePathText(path),
      kind: kindOf(node),
      line: position.line,
      column: position.column,
      summary: summaryOf(node),
      depth,
    })
    if (isMap(node)) {
      for (const pair of node.items) {
        const key =
          isScalar(pair.key) && typeof pair.key.value !== 'object'
            ? String(pair.key.value)
            : String((pair.key as { value?: unknown }).value ?? '')
        walk(pair.value, [...path, key], depth + 1)
      }
    } else if (isSeq(node)) {
      for (const [index, item] of node.items.entries()) walk(item, [...path, index], depth + 1)
    }
  }
  walk(parsed.doc.contents, [], 0)
  return { file, nodes, truncated }
}

/* ── 原文替换（用户直接编辑文本） ───────────────────────────────── */

export type SourceFilesResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly problems: readonly SourceProblem[] }

const fileByPath = (files: readonly PackFile[], path: string): PackFile | undefined =>
  files.find((file) => file.path === path)

/**
 * 用用户提交的原文替换一个文件：
 * - 先按共享 Document 解析器解析（语法错误与重复键带行/列）；
 * - 别名展开按 MAX_ALIAS_COUNT 限一次（防 billion laughs）；
 * - 通过后原样保留用户写的格式（不重新序列化，注释与键序自然是用户的）。
 */
export function replaceSourceText(
  files: readonly PackFile[],
  file: string,
  text: string,
): SourceFilesResult {
  if (fileByPath(files, file) === undefined) {
    return {
      ok: false,
      problems: [
        { code: SOURCE_ERROR_CODES.PATH, reason: `草稿里没有这个文件：${file}`, file },
      ],
    }
  }
  const parsed = parseSourceDocument(file, text)
  if (!parsed.ok) return { ok: false, problems: [parsed.problem] }
  try {
    parsed.doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT })
  } catch (error) {
    return {
      ok: false,
      problems: [
        {
          code: SOURCE_ERROR_CODES.LIMIT,
          reason: `YAML 别名展开失败（超过 ${MAX_ALIAS_COUNT} 次或成环）：${oneLine(
            error instanceof Error ? error.message : String(error),
          )}`,
          file,
        },
      ],
    }
  }
  return {
    ok: true,
    files: files.map((item) => (item.path === file ? { path: item.path, text } : item)),
  }
}

/* ── 结构化改动（Document API） ─────────────────────────────────── */

/** 源码改动的一种操作：设值、删除、在列表里插入。 */
export type SourceEditOp = 'set' | 'remove' | 'insert'

/** 一条源码改动：文件、绝对路径与操作数。 */
export interface SourceEdit {
  readonly file: string
  readonly path: NodePath
  readonly op: SourceEditOp
  readonly value?: unknown
}

export type SourceApplyResult =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly problems: readonly SourceProblem[] }

function isPathSegment(value: unknown): value is NodePathSegment {
  return (
    (typeof value === 'string' && value.length <= MAX_FILE_BYTES) ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  )
}

/** 路径形状：1–SOURCE_PATH_MAX 段，每段是字符串或非负整数（空串键也是合法 YAML 键）。 */
export function sourcePathProblem(path: unknown): string | undefined {
  if (!Array.isArray(path) || path.length === 0) return '路径必须是至少一段的数组'
  if (path.length > SOURCE_PATH_MAX) return `路径最多 ${SOURCE_PATH_MAX} 段`
  for (const [index, segment] of path.entries()) {
    if (!isPathSegment(segment)) return `路径第 ${index + 1} 段必须是字符串或非负整数`
  }
  return undefined
}

/** 值必须是可序列化的 JSON（不接受 undefined、函数、符号、BigInt 与循环引用）。 */
function jsonValueProblem(value: unknown): string | undefined {
  if (value === undefined) return '缺少 value'
  try {
    return JSON.stringify(value) === undefined ? '值必须是可序列化的 JSON' : undefined
  } catch {
    return '值不能含循环引用'
  }
}

/** 从已解析的 JS 值里按路径取值；路径不存在返回 undefined。 */
function valueAtPath(value: unknown, path: NodePath): unknown {
  let current = value
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return undefined
      current = current[segment]
      continue
    }
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
    if (!Object.hasOwn(current as Record<string, unknown>, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/** 路径在 JS 值里是否存在（set 成 null 也算存在）。 */
function hasPath(value: unknown, path: NodePath): boolean {
  let current = value
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return false
      current = current[segment]
      continue
    }
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return false
    if (!Object.hasOwn(current as Record<string, unknown>, segment)) return false
    current = (current as Record<string, unknown>)[segment]
  }
  return true
}

/** 路径以段数组作键：空串、点号与方括号键不会和别的路径撞在一起。 */
const pathKeyOf = (path: NodePath): string => JSON.stringify(path)

/** 把 JS 值摊平成「路径键 → 路径与值」，用于写回后的逐路径比对。 */
function flatten(value: unknown, prefix: NodePath, out: Map<string, { path: NodePath; value: unknown }>): void {
  out.set(pathKeyOf(prefix), { path: prefix, value })
  if (Array.isArray(value)) {
    value.forEach((item, index) => flatten(item, [...prefix, index], out))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      flatten(item, [...prefix, key], out)
    }
  }
}

/** 两个路径是否有祖先关系（相同、或一方在另一方子树里）；根路径 [] 是所有路径的祖先。 */
function relatedPath(a: NodePath, b: NodePath): boolean {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a]
  return shorter.every((segment, index) => longer[index] === segment)
}

/**
 * 把一组结构化改动写回文件集合：
 * - 每个文件只解析一次，改完再序列化；未改的文件原样返回；
 * - 路径 / 操作数 / 字节非法、写回后自检失败都整批拒绝（不做半套）。
 */
export function applySourceEdits(
  files: readonly PackFile[],
  edits: readonly SourceEdit[],
): SourceApplyResult {
  if (edits.length > SOURCE_EDIT_LIMIT) {
    return {
      ok: false,
      problems: [
        {
          code: SOURCE_ERROR_CODES.LIMIT,
          reason: `一次最多提交 ${SOURCE_EDIT_LIMIT} 个源码改动`,
        },
      ],
    }
  }

  const byFile = new Map<string, SourceEdit[]>()
  for (const edit of edits) {
    const list = byFile.get(edit.file)
    if (list === undefined) byFile.set(edit.file, [edit])
    else list.push(edit)
  }

  const output = [...files]
  const problems: SourceProblem[] = []
  // 上限是「一次改动里所有值」的总量：按文件各算一份等于放宽上百倍。
  let bytes = 0

  for (const [file, fileEdits] of byFile) {
    const index = output.findIndex((item) => item.path === file)
    if (index === -1) {
      problems.push({ code: SOURCE_ERROR_CODES.PATH, reason: `草稿里没有这个文件：${file}`, file })
      continue
    }
    const source = output[index]
    if (source === undefined) continue
    const parsed = parseSourceDocument(file, source.text)
    if (!parsed.ok) {
      problems.push(parsed.problem)
      continue
    }
    const doc = parsed.doc
    let originalValue: unknown
    try {
      originalValue = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT })
    } catch (error) {
      problems.push({
        code: SOURCE_ERROR_CODES.LIMIT,
        reason: `YAML 别名展开失败（超过 ${MAX_ALIAS_COUNT} 次或成环）：${oneLine(
          error instanceof Error ? error.message : String(error),
        )}`,
        file,
      })
      continue
    }

    let failed = false
    for (const [editIndex, edit] of fileEdits.entries()) {
      const label = `edits[${editIndex}]`
      const pathProblem = sourcePathProblem(edit.path)
      if (pathProblem !== undefined) {
        problems.push({ code: SOURCE_ERROR_CODES.PATH, reason: `${label}：${pathProblem}`, file })
        failed = true
        continue
      }
      if (edit.op !== 'set' && edit.op !== 'remove' && edit.op !== 'insert') {
        problems.push({ code: SOURCE_ERROR_CODES.OP, reason: `${label}.op 不认识：${String(edit.op)}`, file })
        failed = true
        continue
      }
      if (edit.op === 'set' || edit.op === 'insert') {
        const valueProblem = jsonValueProblem(edit.value)
        if (valueProblem !== undefined) {
          problems.push({ code: SOURCE_ERROR_CODES.VALUE, reason: `${label}：${valueProblem}`, file })
          failed = true
          continue
        }
        bytes += utf8Length(JSON.stringify(edit.value) ?? '')
        if (bytes > SOURCE_VALUE_BYTES) {
          problems.push({
            code: SOURCE_ERROR_CODES.LIMIT,
            reason: `改动总量超过 ${SOURCE_VALUE_BYTES} 字节上限`,
            file,
          })
          failed = true
          break
        }
      }
      try {
        if (edit.op === 'set') {
          doc.setIn(edit.path as unknown[], edit.value)
        } else if (edit.op === 'remove') {
          if (!deleteAtPath(doc, edit.path)) {
            problems.push({
              code: SOURCE_ERROR_CODES.PATH,
              reason: `${label}：路径不存在，没有可删除的节点：${nodePathText(edit.path)}`,
              file,
              field: nodePathText(edit.path),
            })
            failed = true
            continue
          }
        } else {
          const parentPath = edit.path.slice(0, -1)
          const position = edit.path[edit.path.length - 1]
          if (typeof position !== 'number') {
            problems.push({ code: SOURCE_ERROR_CODES.OP, reason: `${label}：insert 的最后一段必须是列表下标`, file })
            failed = true
            continue
          }
          const parent = doc.getIn(parentPath as unknown[], true)
          if (!isSeq(parent)) {
            problems.push({ code: SOURCE_ERROR_CODES.PATH, reason: `${label}：insert 的父路径不是列表`, file })
            failed = true
            continue
          }
          if (position < 0 || position > parent.items.length) {
            problems.push({
              code: SOURCE_ERROR_CODES.OP,
              reason: `${label}：insert 下标 ${position} 越界（列表 ${parent.items.length} 项）`,
              file,
            })
            failed = true
            continue
          }
          parent.items.splice(position, 0, doc.createNode(edit.value))
        }
      } catch (error) {
        problems.push({
          code: SOURCE_ERROR_CODES.OP,
          reason: `${label}：无法写回 ${nodePathText(edit.path)}：${oneLine(
            error instanceof Error ? error.message : String(error),
          )}`,
          file,
          field: nodePathText(edit.path),
        })
        failed = true
      }
    }
    if (failed) continue

    const written = writeEditedYaml(source.text, doc, fileEdits)
    if (!written.ok) {
      problems.push({
        code: SOURCE_ERROR_CODES.CHECK,
        reason: `写回失败：${written.reason}，已放弃`,
        file,
      })
      continue
    }
    const text = written.text
    if (utf8Length(text) > MAX_FILE_BYTES) {
      problems.push({
        code: SOURCE_ERROR_CODES.LIMIT,
        reason: `写回后超过 ${MAX_FILE_BYTES} 字节上限`,
        file,
      })
      continue
    }
    const check = parseSourceDocument(file, text)
    if (!check.ok) {
      problems.push({ ...check.problem, reason: `写回后无法重新解析：${check.problem.reason}` })
      continue
    }
    let nextValue: unknown
    try {
      nextValue = check.doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT })
    } catch (error) {
      problems.push({
        code: SOURCE_ERROR_CODES.LIMIT,
        reason: `写回后别名展开失败：${oneLine(error instanceof Error ? error.message : String(error))}`,
        file,
      })
      continue
    }

    // 自检一：除被编辑路径（含其子树与祖先容器）外，每个路径的值都必须一字不差。
    // 列表增删会让同级下标移位，所以把父路径整体算作被编辑；映射删除只豁免被删路径本身。
    const editedPaths = fileEdits.map((edit): NodePath => {
      if (edit.op === 'set') return edit.path
      if (edit.op === 'insert') return edit.path.slice(0, -1)
      const parentPath = edit.path.slice(0, -1)
      return Array.isArray(valueAtPath(originalValue, parentPath)) ? parentPath : edit.path
    })
    const before = new Map<string, { path: NodePath; value: unknown }>()
    const after = new Map<string, { path: NodePath; value: unknown }>()
    flatten(originalValue, [], before)
    flatten(nextValue, [], after)
    const allPaths = new Set([...before.keys(), ...after.keys()])
    const drifted = [...allPaths].find((key) => {
      const path = before.get(key)?.path ?? after.get(key)?.path ?? []
      return (
        !editedPaths.some((edited) => relatedPath(path, edited)) &&
        !sameValue(before.get(key)?.value, after.get(key)?.value)
      )
    })
    if (drifted !== undefined) {
      const path = before.get(drifted)?.path ?? after.get(drifted)?.path ?? []
      problems.push({
        code: SOURCE_ERROR_CODES.CHECK,
        reason: `写回自检失败：未编辑的路径 ${path.length === 0 ? '（根）' : nodePathText(path)} 变了，已放弃`,
        file,
        field: path.length === 0 ? undefined : nodePathText(path),
      })
      continue
    }

    // 自检二：每条改动读回来与提交的值一致。
    const mismatch = fileEdits.find((edit) => {
      if (edit.op === 'remove') return hasPath(nextValue, edit.path)
      return !sameValue(valueAtPath(nextValue, edit.path), edit.value)
    })
    if (mismatch !== undefined) {
      problems.push({
        code: SOURCE_ERROR_CODES.CHECK,
        reason: `写回自检失败：路径 ${nodePathText(mismatch.path)} 读回来与提交的值不一致，已放弃`,
        file,
        field: nodePathText(mismatch.path),
      })
      continue
    }

    output[index] = { path: file, text }
  }

  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, files: output }
}
