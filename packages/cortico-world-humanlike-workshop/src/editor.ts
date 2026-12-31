/**
 * 工坊表单编辑器的服务端：列草稿 / 读草稿 / 取模型 / 校验字段 / 内存预览 / 保存。
 *
 * 边界：
 * - 只读写草稿目录：读取沿用 draft.ts 的 realpath 前缀守卫，写入沿用 writeDraft 的
 *   staging → 复核 → 备份 → rename → 回滚；不原地覆写，也不碰壳的 packs/。
 * - 保存前必跑共享校验器；保存带读时内容哈希（乐观并发），冲突就整批拒绝。
 * - 面板 invoke 没有 signal：这里用改动数、单项字节与整体字节上限做自己的闸门，
 *   每一步都是同步文件操作，不存在「先查哈希再被别人插进来改」的 await 间隙。
 */
import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  ERROR_CODES,
  FORM_EDIT_LIMIT,
  FORM_ERROR_CODES,
  FORM_VALUE_BYTES,
  NODE_EDIT_LIMIT,
  NODE_ERROR_CODES,
  NODE_PATH_MAX,
  NODE_VALUE_BYTES,
  SOURCE_EDIT_LIMIT,
  applyFormEdits,
  applyNodeEdits,
  applySourceEdits,
  buildFormModel,
  buildNodeModel,
  declaredModulePaths,
  formFieldSpec,
  packContentHash,
  sortBundleFiles,
  utf8Length,
  validateFormValue,
  validatePack,
  type FormEdit,
  type FormModel,
  type FormProblem,
  type FormValue,
  type NodeEdit,
  type NodeEditOp,
  type NodeModel,
  type NodePath,
  type NodeProblem,
  type PackFile,
  type SourceEdit,
  type SourceProblem,
  type ValidationIssue,
} from 'humanlike-playbook-schema'
import { BUNDLE_ERROR_CODES, bundleFailure } from './bundle.ts'
import type { BundleFailure } from './bundle.ts'
import type { WorkshopPaths } from './config.ts'
import { readDraft } from './draft.ts'
import { writeDraft } from './draft-write.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { isInsideRoot, isUncOrDevicePath, realOrUndefined } from './paths.ts'

/** 编辑器自己的稳定错误码（草稿路径错误仍用 E_DRAFT_*，包内容错误仍用共享错误码）。 */
export const EDITOR_ERROR_CODES = {
  /** 读草稿之后内容变了：本次保存不覆盖。 */
  CONFLICT: 'E_EDITOR_CONFLICT',
  /** 参数形状不对。 */
  ARG: 'E_EDITOR_ARG',
  /** 草稿名不合法。 */
  NAME: 'E_EDITOR_NAME',
  /** 一次提交的改动数或字节超过上限。 */
  LIMIT: 'E_EDITOR_LIMIT',
  /** 字段不在普通模式的表里。 */
  UNKNOWN_FIELD: 'E_EDITOR_UNKNOWN_FIELD',
  /** 工坊未启用：不读写草稿。 */
  DISABLED: 'E_EDITOR_DISABLED',
} as const

/** 面板回执里的一处问题：表单问题与节点问题同形展示（code + reason + 定位）。 */
export type EditorProblem = FormProblem | NodeProblem | SourceProblem

/** 面板 RPC 的失败回执：码 + 原因，能带上就带上当前哈希与逐条问题。 */
export interface EditorFailure {
  readonly ok: false
  readonly code: string
  readonly reason: string
  readonly currentHash?: string
  readonly issues?: readonly ValidationIssue[]
  readonly problems?: readonly EditorProblem[]
}

/** 草稿根下一个可编辑草稿。 */
export interface DraftEntry {
  readonly name: string
  readonly path: string
}

export interface DraftList {
  readonly ok: true
  readonly drafts: readonly DraftEntry[]
  readonly skipped: readonly { readonly name: string; readonly reason: string }[]
}

/** 一次草稿读取：内容哈希、文件清单、校验问题、表单模型与节点模型。 */
export interface DraftFormRead {
  readonly ok: true
  readonly name: string
  readonly hash: string
  readonly files: readonly { readonly path: string; readonly bytes: number }[]
  readonly issues: readonly (ValidationIssue & { readonly canRemoveUnknown?: boolean })[]
  readonly model: FormModel
  readonly nodeModel: NodeModel
}

/** 内存预览：不落盘，只回传问题、真正变了的文件与改动后的节点模型。 */
export interface DraftPreview {
  readonly ok: boolean
  readonly name: string
  readonly hash: string
  readonly problems: readonly EditorProblem[]
  readonly issues: readonly ValidationIssue[]
  readonly changed: readonly PackFile[]
  readonly nodeModel: NodeModel
}

export interface DraftSaved {
  readonly ok: true
  readonly name: string
  readonly hash: string
  readonly replaced: boolean
  readonly leftoverBackup?: string
}

const failure = (
  code: string,
  reason: string,
  extra: Omit<EditorFailure, 'ok' | 'code' | 'reason'> = {},
): EditorFailure => ({ ok: false, code, reason, ...extra })

/** 草稿名上限：路径守卫之外的自设闸门。 */
const MAX_DRAFT_NAME = 512
/** 单个字段值序列化后的字节上限。 */
const MAX_VALUE_BYTES = 64 * 1024
/** 一次列出的草稿上限。 */
const MAX_LISTED_DRAFTS = 1000

const short = (hash: string): string => `${hash.slice(0, 12)}…`

export function checkDraftName(name: unknown): string | EditorFailure {
  if (typeof name !== 'string') {
    return failure(EDITOR_ERROR_CODES.NAME, '草稿名必须是字符串')
  }
  const trimmed = name.trim()
  if (trimmed === '') return failure(EDITOR_ERROR_CODES.NAME, '草稿名不能为空')
  if (trimmed.length > MAX_DRAFT_NAME) {
    return failure(EDITOR_ERROR_CODES.NAME, `草稿名超过 ${MAX_DRAFT_NAME} 字符上限`)
  }
  // 草稿名是草稿根下的相对路径：绝对路径会让 readDraft 拿它自己当边界，读到任意目录。
  if (isAbsolute(trimmed) || isUncOrDevicePath(trimmed)) {
    return failure(
      EDITOR_ERROR_CODES.NAME,
      `草稿名只能是草稿根下的相对路径，不接受绝对路径或 UNC 路径：${trimmed}`,
    )
  }
  return trimmed
}

/** 读一个草稿；失败回执照原样带 E_DRAFT_* 码。 */
function readForEditor(
  paths: WorkshopPaths,
  name: string,
): { readonly ok: true; readonly files: PackFile[] } | EditorFailure {
  const read = readDraft(paths.draftsRoot, name)
  if (!read.ok) return failure(read.code, read.reason)
  return { ok: true, files: read.files }
}

/**
 * 列草稿根下的草稿目录：跳过隐藏项、staging / 备份目录、符号链接越界项与非目录。
 * 草稿根还不存在时返回空列表（不为了列目录去建目录）。
 */
export function listDrafts(paths: WorkshopPaths): DraftList | EditorFailure {
  const root = resolve(paths.draftsRoot)
  const rootReal = realOrUndefined(root)
  if (rootReal === undefined) return { ok: true, drafts: [], skipped: [] }

  let isDirectory: boolean
  try {
    isDirectory = statSync(rootReal).isDirectory()
  } catch (error) {
    return failure('E_DRAFT_READ', `草稿根不可读：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isDirectory) return failure('E_DRAFT_NOT_DIRECTORY', `草稿根不是目录：${root}`)

  let entries: string[]
  try {
    entries = readdirSync(rootReal).sort()
  } catch (error) {
    return failure('E_DRAFT_READ', `草稿根不可读：${error instanceof Error ? error.message : String(error)}`)
  }

  const drafts: DraftEntry[] = []
  const skipped: { name: string; reason: string }[] = []
  for (const name of entries) {
    if (drafts.length >= MAX_LISTED_DRAFTS) {
      skipped.push({ name, reason: `超过 ${MAX_LISTED_DRAFTS} 个草稿的上限，未列出` })
      continue
    }
    if (name.startsWith('.')) continue
    if (name.includes('.backup-')) continue
    const full = join(rootReal, name)
    const real = realOrUndefined(full)
    if (real === undefined) {
      skipped.push({ name, reason: '不可读或坏链接' })
      continue
    }
    if (!isInsideRoot(rootReal, real)) {
      skipped.push({ name, reason: '指向草稿根之外，拒绝列出' })
      continue
    }
    let stats
    try {
      stats = statSync(real)
    } catch {
      skipped.push({ name, reason: '不可读' })
      continue
    }
    if (!stats.isDirectory()) continue
    drafts.push({ name, path: full })
  }
  return { ok: true, drafts, skipped }
}

/** 读草稿并组装模型；校验不通过的草稿仍返回模型与问题（表单要能修它）。 */
export function readDraftForm(paths: WorkshopPaths, name: unknown): DraftFormRead | EditorFailure {
  const checked = checkDraftName(name)
  if (typeof checked !== 'string') return checked
  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const validation = validatePack({ files: read.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  return {
    ok: true,
    name: checked,
    hash: packContentHash(read.files),
    files: read.files.map((file) => ({ path: file.path, bytes: utf8Length(file.text) })),
    issues: validation.ok ? [] : validation.issues.map(issue =>
      issue.fieldPath ? { ...issue, canRemoveUnknown: canRemoveUnknown(issue) } : issue),
    model: buildFormModel(read.files),
    nodeModel: buildNodeModel(read.files),
  }
}

/** 只取模型与哈希（刷新用）。 */
export function formModelOf(
  paths: WorkshopPaths,
  name: unknown,
):
  | {
      readonly ok: true
      readonly name: string
      readonly hash: string
      readonly model: FormModel
      readonly nodeModel: NodeModel
    }
  | EditorFailure {
  const read = readDraftForm(paths, name)
  if (!read.ok) return read
  return {
    ok: true,
    name: read.name,
    hash: read.hash,
    model: read.model,
    nodeModel: read.nodeModel,
  }
}

const issueKey = (issue: ValidationIssue): string =>
  `${issue.code}\u0000${issue.file ?? ''}\u0000${issue.field ?? ''}\u0000${issue.message}`

/** 只报这次改动「新带来」的问题：原有问题不重复刷屏。 */
function freshIssue(
  before: ReturnType<typeof validatePack>,
  after: ReturnType<typeof validatePack>,
): ValidationIssue | undefined {
  if (after.ok) return undefined
  const known = new Set((before.ok ? [] : before.issues).map(issueKey))
  return after.issues.find((issue) => !known.has(issueKey(issue)))
}

/** 校验一个字段：先过字段表，再把这一处改动放进内存跑共享校验器，只报新出现的问题。 */
export function checkDraftField(
  paths: WorkshopPaths,
  name: unknown,
  file: unknown,
  key: unknown,
  value: unknown,
): { readonly ok: true } | EditorFailure {
  const checked = checkDraftName(name)
  if (typeof checked !== 'string') return checked
  if (typeof file !== 'string' || file.trim() === '') {
    return failure(EDITOR_ERROR_CODES.ARG, 'file 必须是非空字符串')
  }
  if (typeof key !== 'string' || key.trim() === '') {
    return failure(EDITOR_ERROR_CODES.ARG, 'key 必须是非空字符串')
  }
  const formValue = asFormValue(value)
  if (!formValue.ok) return failure(EDITOR_ERROR_CODES.ARG, formValue.reason)

  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const spec = formFieldSpec(file, key, declaredModulePaths(read.files))
  if (spec === undefined) {
    return failure(EDITOR_ERROR_CODES.UNKNOWN_FIELD, `普通模式的字段表里没有 ${file} 的 ${key}`)
  }
  const valueProblem = validateFormValue(spec, formValue.value)
  if (valueProblem !== undefined) {
    return failure(valueProblem.code, valueProblem.reason, { problems: [valueProblem] })
  }

  const before = validatePack({ files: read.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const applied = applyFormEdits(read.files, [{ file, key, value: formValue.value }])
  if (!applied.ok) {
    const first = applied.problems[0]
    return failure(first?.code ?? FORM_ERROR_CODES.TYPE, first?.reason ?? '改动无法写回', {
      problems: applied.problems,
    })
  }
  const after = validatePack({ files: applied.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const fresh = freshIssue(before, after)
  if (fresh === undefined) return { ok: true }
  return failure(fresh.code, fresh.message, { issues: [fresh] })
}

/**
 * 校验一条节点改动：先过路径 / 操作数形状，再把这一条放进内存跑共享校验器，
 * 只报新出现的问题。与字段校验同一条判据。
 */
export function checkDraftNode(
  paths: WorkshopPaths,
  name: unknown,
  edit: unknown,
): { readonly ok: true } | EditorFailure {
  const checked = checkDraftName(name)
  if (typeof checked !== 'string') return checked
  const parsed = parseNodeEdits([edit])
  if (!parsed.ok) return parsed

  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const before = validatePack({ files: read.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const applied = applyNodeEdits(read.files, parsed.edits)
  if (!applied.ok) {
    const first = applied.problems[0]
    return failure(first?.code ?? NODE_ERROR_CODES.PATH, first?.reason ?? '节点改动无法写回', {
      problems: applied.problems,
    })
  }
  const after = validatePack({ files: applied.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const fresh = freshIssue(before, after)
  if (fresh === undefined) return { ok: true }
  return failure(fresh.code, fresh.message, { issues: [fresh] })
}

/**
 * 内存预览：应用表单与节点改动、跑共享校验器；不写任何文件。
 * nodeModel 是改动后的节点树（改动无法写回时退回原草稿的树），供节点视图刷新。
 */
export function previewDraftForm(
  paths: WorkshopPaths,
  name: unknown,
  edits: unknown,
  nodeEdits?: unknown,
  removeUnknown?: unknown,
): DraftPreview | EditorFailure {
  const checked = checkDraftName(name)
  if (typeof checked !== 'string') return checked
  const parsed = parseEdits(edits)
  if (!parsed.ok) return parsed
  const parsedNodes = parseNodeEdits(nodeEdits)
  if (!parsedNodes.ok) return parsedNodes
  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const hash = packContentHash(read.files)
  const applied = applyBatch(read.files, parsed.edits, parsedNodes.edits, removeUnknown)
  if (!applied.ok && 'reason' in applied) return applied
  if (!applied.ok) {
    return {
      ok: false,
      name: checked,
      hash,
      problems: applied.problems,
      issues: [],
      changed: [],
      nodeModel: buildNodeModel(read.files),
    }
  }
  const validation = validatePack({ files: applied.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const issues = validation.ok ? [] : validation.issues
  const before = new Map(read.files.map((file) => [file.path, file.text] as const))
  const changed = applied.files.filter((file) => before.get(file.path) !== file.text)
  return {
    ok: issues.length === 0,
    name: checked,
    hash,
    problems: [],
    issues,
    changed,
    nodeModel: buildNodeModel(applied.files),
  }
}

/**
 * 保存：读时哈希 → 应用表单与节点改动 → 共享校验器 → staging → 读回复核 → 备份 → rename → 回滚。
 * 读时哈希与当前内容不符（或保存途中被改）就整批拒绝，绝不覆盖。
 */
export function saveDraftForm(
  paths: WorkshopPaths,
  name: unknown,
  edits: unknown,
  expectedHash: unknown,
  nodeEdits?: unknown,
  removeUnknown?: unknown,
): DraftSaved | EditorFailure {
  const checked = checkDraftName(name)
  if (typeof checked !== 'string') return checked
  if (typeof expectedHash !== 'string' || expectedHash.trim() === '') {
    return failure(EDITOR_ERROR_CODES.ARG, 'expectedHash 必须是读草稿时拿到的内容哈希')
  }
  const parsed = parseEdits(edits)
  if (!parsed.ok) return parsed
  const parsedNodes = parseNodeEdits(nodeEdits)
  if (!parsedNodes.ok) return parsedNodes

  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  // 先核读时哈希：旧哈希的改动不再应用到新内容上（也避免误报字段错误）。
  const currentHash = packContentHash(read.files)
  if (currentHash !== expectedHash) {
    return failure(
      EDITOR_ERROR_CODES.CONFLICT,
      `草稿在读取之后被修改（读时 ${short(expectedHash)}，现在 ${short(currentHash)}）；本次不覆盖，请刷新后重做`,
      { currentHash },
    )
  }

  const applied = applyBatch(read.files, parsed.edits, parsedNodes.edits, removeUnknown)
  if (!applied.ok && 'reason' in applied) return applied
  if (!applied.ok) {
    const first = applied.problems[0]
    return failure(first?.code ?? FORM_ERROR_CODES.TYPE, first?.reason ?? '改动无法写回', {
      problems: applied.problems,
    })
  }
  return commitDraft(paths, checked, read.files, applied.files, expectedHash)
}

/**
 * 把一份已算好的新文件集合落盘（表单、节点与源码编辑共用这一条保存通道）：
 * 读时哈希 → 共享校验器 → staging → 读回复核 → 备份 → rename → 回滚。
 * 读时哈希与当前内容不符（或保存途中被改）就整批拒绝，绝不覆盖。
 */
export function commitDraft(
  paths: WorkshopPaths,
  checked: string,
  current: readonly PackFile[],
  next: readonly PackFile[],
  expectedHash: string,
): DraftSaved | EditorFailure {
  const currentHash = packContentHash(current)
  if (currentHash !== expectedHash) {
    return failure(
      EDITOR_ERROR_CODES.CONFLICT,
      `草稿在读取之后被修改（读时 ${short(expectedHash)}，现在 ${short(currentHash)}）；本次不覆盖，请刷新后重做`,
      { currentHash },
    )
  }

  // 保存前必跑共享校验器：不通过的包不落盘。
  const validation = validatePack({ files: next }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!validation.ok) {
    return failure(BUNDLE_ERROR_CODES.PACK, `包校验失败（${validation.issues.length} 处），拒绝保存`, {
      issues: validation.issues,
    })
  }

  let conflictHash: string | undefined
  const written = writeDraft({
    paths,
    name: checked,
    files: next,
    overwrite: true,
    verify: (stagingDir) => verifyStaging(next, stagingDir),
    confirm: () => {
      const again = readDraft(paths.draftsRoot, checked)
      if (!again.ok) {
        return bundleFailure(BUNDLE_ERROR_CODES.TARGET, `草稿在保存过程中不可读：${again.reason}`)
      }
      const againHash = packContentHash(again.files)
      if (againHash !== expectedHash) {
        conflictHash = againHash
        return bundleFailure(
          BUNDLE_ERROR_CODES.TARGET,
          `草稿在保存过程中被修改（读时 ${short(expectedHash)}，现在 ${short(againHash)}）；本次不覆盖`,
        )
      }
      return undefined
    },
  })
  if (!written.ok) {
    if (conflictHash !== undefined) {
      return failure(EDITOR_ERROR_CODES.CONFLICT, written.reason, { currentHash: conflictHash })
    }
    const issues = written.code === BUNDLE_ERROR_CODES.PACK ? written.issues : []
    return failure(written.code, written.reason, issues.length === 0 ? {} : { issues })
  }
  return {
    ok: true,
    name: checked,
    hash: packContentHash(next),
    replaced: written.replaced,
    ...(written.leftoverBackup === undefined ? {} : { leftoverBackup: written.leftoverBackup }),
  }
}

/** staging 副本的读回复核：逐字节一致，再跑一次共享校验器。 */
function verifyStaging(expected: readonly PackFile[], stagingDir: string): BundleFailure | undefined {
  const readBack = readDraft(dirname(stagingDir), basename(stagingDir))
  if (!readBack.ok) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, `落盘副本不可读：${readBack.reason}`)
  }
  const want = sortBundleFiles(expected)
  const got = sortBundleFiles(readBack.files)
  const same =
    want.length === got.length &&
    want.every((file, index) => file.path === got[index]?.path && file.text === got[index]?.text)
  if (!same) {
    return bundleFailure(BUNDLE_ERROR_CODES.WRITE, '落盘副本与表单结果不一致，已放弃')
  }
  const recheck = validatePack({ files: readBack.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  if (!recheck.ok) {
    return bundleFailure(
      BUNDLE_ERROR_CODES.PACK,
      `落盘副本再次校验失败（${recheck.issues.length} 处），已放弃`,
      recheck.issues,
    )
  }
  return undefined
}

type ParsedEdits =
  | { readonly ok: true; readonly edits: readonly FormEdit[] }
  | EditorFailure

const EDIT_KEYS = ['file', 'key', 'value'] as const

/** 面板传来的改动：形状、条数、单项与整体字节上限都在这里拦。省略是空改动。 */
function parseEdits(raw: unknown): ParsedEdits {
  if (raw === undefined) return { ok: true, edits: [] }
  if (!Array.isArray(raw)) {
    return failure(EDITOR_ERROR_CODES.ARG, 'edits 必须是数组')
  }
  if (raw.length > FORM_EDIT_LIMIT) {
    return failure(EDITOR_ERROR_CODES.LIMIT, `一次最多 ${FORM_EDIT_LIMIT} 个字段改动`)
  }
  const edits: FormEdit[] = []
  let bytes = 0
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return failure(EDITOR_ERROR_CODES.ARG, `edits[${index}] 必须是对象`)
    }
    const record = item as Record<string, unknown>
    const extra = Object.keys(record).filter((key) => !(EDIT_KEYS as readonly string[]).includes(key))
    if (extra.length > 0) {
      return failure(EDITOR_ERROR_CODES.ARG, `edits[${index}] 有未知键：${extra.join('、')}`)
    }
    const { file, key } = record
    if (typeof file !== 'string' || file.trim() === '') {
      return failure(EDITOR_ERROR_CODES.ARG, `edits[${index}].file 必须是非空字符串`)
    }
    if (typeof key !== 'string' || key.trim() === '') {
      return failure(EDITOR_ERROR_CODES.ARG, `edits[${index}].key 必须是非空字符串`)
    }
    if (!Object.hasOwn(record, 'value')) {
      return failure(EDITOR_ERROR_CODES.ARG, `edits[${index}].value 必须给出`)
    }
    const value = asFormValue(record['value'])
    if (!value.ok) return failure(EDITOR_ERROR_CODES.ARG, `edits[${index}].value：${value.reason}`)
    const itemBytes = utf8Length(JSON.stringify({ file, key, value: value.value }) ?? '')
    if (itemBytes > MAX_VALUE_BYTES) {
      return failure(EDITOR_ERROR_CODES.LIMIT, `edits[${index}] 超过 ${MAX_VALUE_BYTES} 字节上限`)
    }
    bytes += itemBytes
    edits.push({ file, key, value: value.value })
  }
  if (bytes > FORM_VALUE_BYTES) {
    return failure(EDITOR_ERROR_CODES.LIMIT, `改动总量超过 ${FORM_VALUE_BYTES} 字节上限`)
  }
  return { ok: true, edits }
}

type ParsedNodeEdits =
  | { readonly ok: true; readonly edits: readonly NodeEdit[] }
  | EditorFailure

const NODE_EDIT_KEYS = ['file', 'path', 'op', 'value', 'from', 'to'] as const
const NODE_EDIT_OPS = ['set', 'remove', 'insert', 'move'] as const

/** 面板传来的节点改动：路径段、操作、操作数与字节上限都在这里拦。省略是空改动。 */
function parseNodeEdits(raw: unknown): ParsedNodeEdits {
  if (raw === undefined) return { ok: true, edits: [] }
  if (!Array.isArray(raw)) {
    return failure(EDITOR_ERROR_CODES.ARG, 'nodeEdits 必须是数组')
  }
  if (raw.length > NODE_EDIT_LIMIT) {
    return failure(EDITOR_ERROR_CODES.LIMIT, `一次最多 ${NODE_EDIT_LIMIT} 个节点改动`)
  }
  const edits: NodeEdit[] = []
  let bytes = 0
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}] 必须是对象`)
    }
    const record = item as Record<string, unknown>
    const extra = Object.keys(record).filter((key) => !(NODE_EDIT_KEYS as readonly string[]).includes(key))
    if (extra.length > 0) {
      return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}] 有未知键：${extra.join('、')}`)
    }
    const file = record['file']
    if (typeof file !== 'string' || file.trim() === '') {
      return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].file 必须是非空字符串`)
    }
    const path = record['path']
    if (!Array.isArray(path) || path.length === 0 || path.length > NODE_PATH_MAX) {
      return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].path 必须是 1–${NODE_PATH_MAX} 段数组`)
    }
    for (const [segmentIndex, segment] of path.entries()) {
      const ok =
        (typeof segment === 'string' && segment !== '' && segment.length <= 512) ||
        (typeof segment === 'number' && Number.isInteger(segment) && segment >= 0)
      if (!ok) {
        return failure(
          EDITOR_ERROR_CODES.ARG,
          `nodeEdits[${index}].path[${segmentIndex}] 必须是非空字符串或非负整数`,
        )
      }
    }
    const op = record['op']
    if (typeof op !== 'string' || !(NODE_EDIT_OPS as readonly string[]).includes(op)) {
      return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].op 必须是 ${NODE_EDIT_OPS.join(' / ')}`)
    }
    if (op === 'set' || op === 'insert') {
      if (!Object.hasOwn(record, 'value')) {
        return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].value 必须给出`)
      }
      try {
        if (JSON.stringify(record['value']) === undefined) {
          return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].value 必须是可序列化的 JSON 值`)
        }
      } catch {
        return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].value 不能含循环引用`)
      }
    }
    if (op === 'move') {
      for (const key of ['from', 'to'] as const) {
        const value = record[key]
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          return failure(EDITOR_ERROR_CODES.ARG, `nodeEdits[${index}].${key} 必须是非负整数`)
        }
      }
    }
    const itemBytes = utf8Length(JSON.stringify(record) ?? '')
    if (itemBytes > MAX_VALUE_BYTES) {
      return failure(EDITOR_ERROR_CODES.LIMIT, `nodeEdits[${index}] 超过 ${MAX_VALUE_BYTES} 字节上限`)
    }
    bytes += itemBytes
    edits.push({
      file,
      path: path as NodePath,
      op: op as NodeEditOp,
      ...(Object.hasOwn(record, 'value') ? { value: record['value'] } : {}),
      ...(typeof record['from'] === 'number' ? { from: record['from'] } : {}),
      ...(typeof record['to'] === 'number' ? { to: record['to'] } : {}),
    })
  }
  if (bytes > NODE_VALUE_BYTES) {
    return failure(EDITOR_ERROR_CODES.LIMIT, `节点改动总量超过 ${NODE_VALUE_BYTES} 字节上限`)
  }
  return { ok: true, edits }
}

type AppliedBatch =
  | { readonly ok: true; readonly files: PackFile[] }
  | { readonly ok: false; readonly problems: readonly EditorProblem[] }

/** 问题的定位不代表允许删除。读取、预览与保存共用同一份未知字段判据。 */
function canRemoveUnknown(issue: ValidationIssue): issue is ValidationIssue & { file: string; fieldPath: NodePath } {
  return (issue.code === ERROR_CODES.UNKNOWN_FIELD || issue.code === ERROR_CODES.TOOL_SHAPE)
    && !!issue.file && !!issue.fieldPath
}

/** 只按这份原稿的校验结果生成删除操作，不把浏览器传来的字符串当作路径。 */
function removeUnknownFields(files: readonly PackFile[], keys: unknown): AppliedBatch | EditorFailure {
  if (!Array.isArray(keys)) {
    return failure(EDITOR_ERROR_CODES.ARG, 'removeUnknown 必须是未知字段标识的数组')
  }
  if (keys.some(key => typeof key !== 'string')) {
    return failure(EDITOR_ERROR_CODES.ARG, '未知字段标识必须是字符串')
  }
  if (utf8Length(JSON.stringify(keys)) > FORM_VALUE_BYTES) {
    return failure(EDITOR_ERROR_CODES.LIMIT, '同时删除的字段过多或键名过长')
  }
  const requested = new Set<string>(keys)
  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const removals: SourceEdit[] = []
  for (const issue of validation.ok ? [] : validation.issues) {
    if (!canRemoveUnknown(issue)) continue
    if (requested.delete(JSON.stringify([issue.file, ...issue.fieldPath]))) {
      removals.push({ file: issue.file, path: issue.fieldPath, op: 'remove' })
    }
  }
  if (removals.length !== keys.length) {
    return failure(EDITOR_ERROR_CODES.ARG, '只能删除当前草稿中校验器明确指出的未知字段，请重新核对。')
  }
  // 单次源码改动仍限 SOURCE_EDIT_LIMIT 条；超出就在内存里分批删完，落盘仍只有 commitDraft 那一次。
  let current: readonly PackFile[] = files
  for (let index = 0; index < removals.length; index += SOURCE_EDIT_LIMIT) {
    const applied = applySourceEdits(current, removals.slice(index, index + SOURCE_EDIT_LIMIT))
    if (!applied.ok) return applied
    current = applied.files
  }
  return { ok: true, files: [...current] }
}

/** 预览和保存都在原稿上核对删除位置，再应用表单与节点改动。 */
function applyBatch(
  files: readonly PackFile[],
  edits: readonly FormEdit[],
  nodeEdits: readonly NodeEdit[],
  removeUnknown?: unknown,
): AppliedBatch | EditorFailure {
  const cleaned = removeUnknown === undefined ? undefined : removeUnknownFields(files, removeUnknown)
  if (cleaned && !cleaned.ok) return cleaned
  const formApplied = applyFormEdits(cleaned?.files ?? files, edits)
  if (!formApplied.ok) return formApplied
  if (nodeEdits.length === 0) return formApplied
  return applyNodeEdits(formApplied.files, nodeEdits)
}

type ValueArg = { readonly ok: true; readonly value: FormValue } | { readonly ok: false; readonly reason: string }

/** 表单值只收标量或字符串数组；对象 / null 等复杂值留给进阶模式。 */
function asFormValue(raw: unknown): ValueArg {
  if (typeof raw === 'string' || typeof raw === 'boolean') return { ok: true, value: raw }
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      ? { ok: true, value: raw }
      : { ok: false, reason: '数字必须是有限值' }
  }
  if (Array.isArray(raw) && raw.every((item) => typeof item === 'string')) {
    return { ok: true, value: [...raw] as string[] }
  }
  return { ok: false, reason: '只接受字符串、有限数字、布尔值或字符串数组' }
}
