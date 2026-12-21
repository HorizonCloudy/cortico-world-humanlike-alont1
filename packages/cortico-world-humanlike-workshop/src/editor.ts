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
import { basename, dirname, join, resolve } from 'node:path'
import {
  FORM_EDIT_LIMIT,
  FORM_ERROR_CODES,
  FORM_VALUE_BYTES,
  applyFormEdits,
  buildFormModel,
  formFieldSpec,
  packContentHash,
  previewFormEdits,
  sortBundleFiles,
  utf8Length,
  validateFormValue,
  validatePack,
  type FormEdit,
  type FormModel,
  type FormProblem,
  type FormValue,
  type PackFile,
  type ValidationIssue,
} from 'humanlike-playbook-schema'
import { BUNDLE_ERROR_CODES, bundleFailure } from './bundle.ts'
import type { BundleFailure } from './bundle.ts'
import type { WorkshopPaths } from './config.ts'
import { readDraft } from './draft.ts'
import { writeDraft } from './draft-write.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { isInsideRoot, realOrUndefined } from './paths.ts'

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

/** 面板 RPC 的失败回执：码 + 原因，能带上就带上当前哈希与逐条问题。 */
export interface EditorFailure {
  readonly ok: false
  readonly code: string
  readonly reason: string
  readonly currentHash?: string
  readonly issues?: readonly ValidationIssue[]
  readonly problems?: readonly FormProblem[]
}

export type EditorResult<T> = T | EditorFailure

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

/** 一次草稿读取：内容哈希、文件清单、校验问题与表单模型。 */
export interface DraftFormRead {
  readonly ok: true
  readonly name: string
  readonly hash: string
  readonly files: readonly { readonly path: string; readonly bytes: number }[]
  readonly issues: readonly ValidationIssue[]
  readonly model: FormModel
}

/** 内存预览：不落盘，只回传问题与真正变了的文件。 */
export interface DraftPreview {
  readonly ok: boolean
  readonly name: string
  readonly hash: string
  readonly problems: readonly FormProblem[]
  readonly issues: readonly ValidationIssue[]
  readonly changed: readonly PackFile[]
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

function checkName(name: unknown): string | EditorFailure {
  if (typeof name !== 'string') {
    return failure(EDITOR_ERROR_CODES.NAME, '草稿名必须是字符串')
  }
  const trimmed = name.trim()
  if (trimmed === '') return failure(EDITOR_ERROR_CODES.NAME, '草稿名不能为空')
  if (trimmed.length > MAX_DRAFT_NAME) {
    return failure(EDITOR_ERROR_CODES.NAME, `草稿名超过 ${MAX_DRAFT_NAME} 字符上限`)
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
  const checked = checkName(name)
  if (typeof checked !== 'string') return checked
  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const validation = validatePack({ files: read.files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  return {
    ok: true,
    name: checked,
    hash: packContentHash(read.files),
    files: read.files.map((file) => ({ path: file.path, bytes: utf8Length(file.text) })),
    issues: validation.ok ? [] : validation.issues,
    model: buildFormModel(read.files),
  }
}

/** 只取模型与哈希（刷新用）。 */
export function formModelOf(
  paths: WorkshopPaths,
  name: unknown,
): { readonly ok: true; readonly name: string; readonly hash: string; readonly model: FormModel } | EditorFailure {
  const read = readDraftForm(paths, name)
  if (!read.ok) return read
  return { ok: true, name: read.name, hash: read.hash, model: read.model }
}

/** 校验一个字段：先过字段表，再把这一处改动放进内存跑共享校验器，只报新出现的问题。 */
export function checkDraftField(
  paths: WorkshopPaths,
  name: unknown,
  file: unknown,
  key: unknown,
  value: unknown,
): { readonly ok: true } | EditorFailure {
  const checked = checkName(name)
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
  const spec = formFieldSpec(file, key)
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
  if (after.ok) return { ok: true }

  // 只报这次改动「新带来」的问题：原有问题不重复刷屏。
  const known = new Set(
    (before.ok ? [] : before.issues).map((issue) => `${issue.code}\u0000${issue.file ?? ''}\u0000${issue.field ?? ''}\u0000${issue.message}`),
  )
  const fresh = after.issues.find(
    (issue) => !known.has(`${issue.code}\u0000${issue.file ?? ''}\u0000${issue.field ?? ''}\u0000${issue.message}`),
  )
  if (fresh === undefined) return { ok: true }
  return failure(fresh.code, fresh.message, { issues: [fresh] })
}

/** 内存预览：应用改动、跑共享校验器；不写任何文件。 */
export function previewDraftForm(
  paths: WorkshopPaths,
  name: unknown,
  edits: unknown,
): DraftPreview | EditorFailure {
  const checked = checkName(name)
  if (typeof checked !== 'string') return checked
  const parsed = parseEdits(edits)
  if (!parsed.ok) return parsed
  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const hash = packContentHash(read.files)
  const preview = previewFormEdits(read.files, parsed.edits, {
    implementations: WORKSHOP_IMPLEMENTATIONS,
  })
  return {
    ok: preview.ok,
    name: checked,
    hash,
    problems: preview.problems,
    issues: preview.issues,
    changed: preview.changed,
  }
}

/**
 * 保存：读时哈希 → 应用改动 → 共享校验器 → staging → 读回复核 → 备份 → rename → 回滚。
 * 读时哈希与当前内容不符（或保存途中被改）就整批拒绝，绝不覆盖。
 */
export function saveDraftForm(
  paths: WorkshopPaths,
  name: unknown,
  edits: unknown,
  expectedHash: unknown,
): DraftSaved | EditorFailure {
  const checked = checkName(name)
  if (typeof checked !== 'string') return checked
  if (typeof expectedHash !== 'string' || expectedHash.trim() === '') {
    return failure(EDITOR_ERROR_CODES.ARG, 'expectedHash 必须是读草稿时拿到的内容哈希')
  }
  const parsed = parseEdits(edits)
  if (!parsed.ok) return parsed

  const read = readForEditor(paths, checked)
  if (!read.ok) return read
  const currentHash = packContentHash(read.files)
  if (currentHash !== expectedHash) {
    return failure(
      EDITOR_ERROR_CODES.CONFLICT,
      `草稿在读取之后被修改（读时 ${short(expectedHash)}，现在 ${short(currentHash)}）；本次不覆盖，请刷新后重做`,
      { currentHash },
    )
  }

  const applied = applyFormEdits(read.files, parsed.edits)
  if (!applied.ok) {
    const first = applied.problems[0]
    return failure(first?.code ?? FORM_ERROR_CODES.TYPE, first?.reason ?? '改动无法写回', {
      problems: applied.problems,
    })
  }
  const next = applied.files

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

/** 面板传来的改动：形状、条数、单项与整体字节上限都在这里拦。 */
function parseEdits(raw: unknown): ParsedEdits {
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
