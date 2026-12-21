/**
 * 工坊开发者模式（#65 / 18c）：
 * YAML 源码、受审代码 SDK、受审代码清单、日志、测试、签名与审核准备。
 *
 * 边界（契约 C2–C12）：
 * - YAML 解析 / 写回只在共享包（Document API）；这里不写第二套解析器。
 * - 受审代码只分类、列清单、展示、签名与打包：**绝不** import / eval / vm 包内代码，
 *   不起 worker 或子进程；不写壳的 reviewed-trust.json / isolation.json；
 *   不自称完成审核或批准。
 * - 签名私钥只经宿主 secret 读、storeSecret 写；回执只给公钥与指纹，
 *   绝不回传私钥或它的编码。
 * - 外部日志必须显式给 allowedRoots；回执只给 basename 与错误码。
 * - 草稿路径沿用 drafts root 的 realpath 前缀守卫；外部日志路径沿用 dataDir /
 *   allowedRoots 的同一守卫，且 .env 永远不当普通文件读。
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import {
  BUNDLE_FORMAT_VERSION,
  FILE_KINDS,
  ISOLATION_OPTIONS,
  MAX_ALIAS_COUNT,
  MODULE_FILE_PATTERN,
  SOURCE_EDIT_LIMIT,
  applySourceEdits,
  bundleManifestText,
  bundleText,
  classifyFile,
  documentRecord,
  fileManifest,
  isRecord,
  manifestEntriesOf,
  nodePathText,
  packContentHash,
  parseBundle,
  parseSourceDocument,
  replaceSourceText,
  reviewedSdk,
  sortBundleFiles,
  sourceOutline,
  sourcePathProblem,
  utf8Length,
  validatePack,
  verifyBundleSignature,
  type Bundle,
  type FileKind,
  type FileManifestEntry,
  type FormProblem,
  type IsolationLevel,
  type NodePath,
  type PackFile,
  type SignatureVerifier,
  type SourceEdit,
  type SourceOutline,
  type SourceProblem,
} from 'humanlike-playbook-schema'
import { writeAtomically } from './bundle-files.ts'
import { resolveBundleTarget } from './bundle-pipeline.ts'
import { prepareBundle } from './bundle-pipeline.ts'
import { readDraft } from './draft.ts'
import { checkDraftName, commitDraft } from './editor.ts'
import type { DraftSaved, EditorFailure } from './editor.ts'
import { WORKSHOP_IMPLEMENTATIONS } from './implementations.ts'
import { isInsideRoot, realOrUndefined } from './paths.ts'
import type { WorkshopPaths } from './config.ts'
import { renderTestRun, runPackTests } from './test-runner.ts'
import type { TestRunSummary } from './test-runner.ts'

/* ── 错误码与回执形状 ───────────────────────────────────────────── */

export const DEVELOPER_ERROR_CODES = {
  /** 参数形状不对。 */
  ARG: 'E_DEV_ARG',
  /** 一次提交的数量 / 字节超过上限。 */
  LIMIT: 'E_DEV_LIMIT',
  /** 工坊未启用：不读写草稿。 */
  DISABLED: 'E_DEV_DISABLED',
  /** 签名密钥没有配置。 */
  KEY_MISSING: 'E_DEV_KEY_MISSING',
  /** 签名密钥不合法（格式 / 算法）。 */
  KEY_INVALID: 'E_DEV_KEY_INVALID',
  /** 密钥写入失败。 */
  KEY_STORE: 'E_DEV_KEY_STORE',
  /** 签名失败（含自验失败）。 */
  SIGN: 'E_DEV_SIGN',
  /** 外部日志路径不在显式 allowedRoots 里，或不是普通文件。 */
  LOG_ROOT: 'E_DEV_LOG_ROOT',
  /** 外部日志读取失败。 */
  LOG_FILE: 'E_DEV_LOG_FILE',
} as const

export interface DeveloperFailure {
  readonly ok: false
  readonly code: string
  readonly reason: string
  readonly problems?: readonly { readonly code: string; readonly reason: string }[]
  readonly issues?: readonly { readonly code: string; readonly message: string; readonly file?: string; readonly field?: string }[]
}

export type DeveloperResult<T> = T | DeveloperFailure

const failure = (code: string, reason: string, extra: Omit<DeveloperFailure, 'ok' | 'code' | 'reason'> = {}): DeveloperFailure => ({
  ok: false,
  code,
  reason,
  ...extra,
})

/* ── 草稿读取 ───────────────────────────────────────────────────── */

type DraftFiles = { readonly ok: true; readonly files: PackFile[] } | DeveloperFailure

function draftFiles(paths: WorkshopPaths, name: unknown): DraftFiles {
  const checked = checkDraftName(name)
  if (typeof checked !== 'string') return checked
  const read = readDraft(paths.draftsRoot, checked)
  if (!read.ok) return failure(read.code, read.reason)
  return { ok: true, files: read.files }
}

const isYamlPath = (path: string): boolean => /\.ya?ml$/i.test(path)

/* ── 1. YAML 源码编辑器 ────────────────────────────────────────── */

/** 一个 YAML 文件的源码视图：原文 + 节点大纲（行/列）。 */
export interface SourceFileView {
  readonly file: string
  readonly bytes: number
  readonly text: string
  readonly outline: SourceOutline
}

export interface SourceRead {
  readonly ok: true
  readonly name: string
  readonly hash: string
  readonly files: readonly SourceFileView[]
  /** 超过文件数或总字节上限：只给前一部分，不静默假装完整。 */
  readonly truncated: boolean
  readonly note: string
}

const MAX_SOURCE_FILES = 200
/** 一次源码读取的总字节上限（面板回执的自设闸门）。 */
const MAX_SOURCE_BYTES = 8 * 1024 * 1024

/** 列草稿里的 YAML 文件原文与大纲；坏文件带行/列问题，不中断其它文件。 */
export function readSource(paths: WorkshopPaths, name: unknown): DeveloperResult<SourceRead> {
  const read = draftFiles(paths, name)
  if (!read.ok) return read
  const files: SourceFileView[] = []
  let total = 0
  let truncated = false
  for (const file of read.files) {
    if (!isYamlPath(file.path)) continue
    const bytes = utf8Length(file.text)
    if (files.length >= MAX_SOURCE_FILES || total + bytes > MAX_SOURCE_BYTES) {
      truncated = true
      continue
    }
    total += bytes
    files.push({
      file: file.path,
      bytes,
      text: file.text,
      outline: sourceOutline(file.path, file.text),
    })
  }
  return {
    ok: true,
    name: String(name),
    hash: packContentHash(read.files),
    files,
    truncated,
    note: truncated
      ? `超过 ${MAX_SOURCE_FILES} 个文件或 ${MAX_SOURCE_BYTES} 字节上限：只列出一部分；改动仍按单文件提交。YAML 的解析与写回在共享包（yaml Document API），浏览器不解析 YAML。`
      : 'YAML 的解析与写回在共享包（yaml Document API）：结构化改动保留注释、键序与未知字段；浏览器不解析 YAML。',
  }
}

const SOURCE_EDIT_KEYS = ['file', 'path', 'op', 'value'] as const
const SOURCE_EDIT_OPS = ['set', 'remove', 'insert'] as const

/** 面板传来的源码改动：形状、条数与路径在这里拦；值与写回由共享包判。 */
export function parseSourceEdits(raw: unknown): { readonly ok: true; readonly edits: SourceEdit[] } | DeveloperFailure {
  if (raw === undefined || raw === null) return { ok: true, edits: [] }
  if (!Array.isArray(raw)) return failure(DEVELOPER_ERROR_CODES.ARG, 'edits 必须是数组')
  if (raw.length > SOURCE_EDIT_LIMIT) {
    return failure(DEVELOPER_ERROR_CODES.LIMIT, `一次最多 ${SOURCE_EDIT_LIMIT} 个源码改动`)
  }
  const edits: SourceEdit[] = []
  for (const [index, item] of raw.entries()) {
    if (!isRecord(item)) return failure(DEVELOPER_ERROR_CODES.ARG, `edits[${index}] 必须是对象`)
    const extra = Object.keys(item).filter(
      (key) => !(SOURCE_EDIT_KEYS as readonly string[]).includes(key),
    )
    if (extra.length > 0) {
      return failure(DEVELOPER_ERROR_CODES.ARG, `edits[${index}] 有未知键：${extra.join('、')}`)
    }
    const file = item['file']
    if (typeof file !== 'string' || file.trim() === '') {
      return failure(DEVELOPER_ERROR_CODES.ARG, `edits[${index}].file 必须是非空字符串`)
    }
    const pathProblem = sourcePathProblem(item['path'])
    if (pathProblem !== undefined) {
      return failure(DEVELOPER_ERROR_CODES.ARG, `edits[${index}]：${pathProblem}`)
    }
    const op = item['op']
    if (typeof op !== 'string' || !(SOURCE_EDIT_OPS as readonly string[]).includes(op)) {
      return failure(
        DEVELOPER_ERROR_CODES.ARG,
        `edits[${index}].op 必须是 ${SOURCE_EDIT_OPS.join(' / ')}`,
      )
    }
    if ((op === 'set' || op === 'insert') && !Object.hasOwn(item, 'value')) {
      return failure(DEVELOPER_ERROR_CODES.ARG, `edits[${index}].value 必须给出`)
    }
    edits.push({
      file,
      path: item['path'] as NodePath,
      op: op as SourceEdit['op'],
      ...(Object.hasOwn(item, 'value') ? { value: item['value'] } : {}),
    })
  }
  return { ok: true, edits }
}

/** 用结构化改动（Document API）写回并保存：与表单 / 节点共用同一条保存通道。 */
export function saveSourceEdits(
  paths: WorkshopPaths,
  name: unknown,
  editsArg: unknown,
  expectedHash: unknown,
): DeveloperResult<DraftSaved> {
  const read = draftFiles(paths, name)
  if (!read.ok) return read
  if (typeof expectedHash !== 'string' || expectedHash.trim() === '') {
    return failure(DEVELOPER_ERROR_CODES.ARG, 'expectedHash 必须是读草稿时拿到的内容哈希')
  }
  const parsed = parseSourceEdits(editsArg)
  if (!parsed.ok) return parsed
  const applied = applySourceEdits(read.files, parsed.edits)
  if (!applied.ok) {
    const first = applied.problems[0]
    return failure(first?.code ?? 'E_SOURCE_YAML', first?.reason ?? '源码改动无法写回', {
      problems: applied.problems,
    })
  }
  const committed = commitDraft(paths, String(name), read.files, applied.files, expectedHash)
  return committed
}

/** 用提交的原文替换一个文件的文本；先经共享 Document 解析器，再走同一条保存通道。 */
export function saveSourceText(
  paths: WorkshopPaths,
  name: unknown,
  file: unknown,
  text: unknown,
  expectedHash: unknown,
): DeveloperResult<DraftSaved> {
  const read = draftFiles(paths, name)
  if (!read.ok) return read
  if (typeof expectedHash !== 'string' || expectedHash.trim() === '') {
    return failure(DEVELOPER_ERROR_CODES.ARG, 'expectedHash 必须是读草稿时拿到的内容哈希')
  }
  if (typeof file !== 'string' || file.trim() === '') {
    return failure(DEVELOPER_ERROR_CODES.ARG, 'file 必须是非空字符串')
  }
  if (typeof text !== 'string') {
    return failure(DEVELOPER_ERROR_CODES.ARG, 'text 必须是字符串')
  }
  const replaced = replaceSourceText(read.files, file, text)
  if (!replaced.ok) {
    const first = replaced.problems[0]
    return failure(first?.code ?? 'E_SOURCE_YAML', first?.reason ?? '源码无法解析', {
      problems: replaced.problems,
    })
  }
  const committed = commitDraft(paths, String(name), read.files, replaced.files, expectedHash)
  return committed
}

/* ── 2. SDK 文档与类型 ─────────────────────────────────────────── */

/** 受审代码 SDK：与壳实际传入的上下文一致（reviewedSdk 在共享包）。 */
export function sdkInfo(): Record<string, unknown> {
  const sdk = reviewedSdk()
  return { ok: true, ...sdk }
}

/* ── 3. 受审代码入口：只分类、列清单、展示 ─────────────────────── */

export interface ReviewedInventoryEntry extends FileManifestEntry {
  /** 根清单 / 模块清单里把它声明成了什么；没有声明白名单外的引用。 */
  readonly declaredAs: readonly string[]
}

export interface ReviewedInventory {
  readonly ok: true
  readonly files: readonly ReviewedInventoryEntry[]
  readonly counts: Readonly<Record<FileKind, number>>
  /** 代码 + 脚本数（需要隔离询问的项）。 */
  readonly runnable: number
  readonly declared: {
    readonly code: readonly string[]
    readonly scripts: readonly string[]
    readonly ui: readonly string[]
    readonly moduleCode: readonly string[]
  }
  readonly permissions: readonly string[]
  readonly problems: readonly string[]
  /** 只做分类与展示，不执行、不审核、不批准。 */
  readonly notice: string
  readonly text: string
}

const REVIEWED_NOTICE =
  '工坊只做分类、清单与展示：不导入、不执行、不审核、不批准。安装确认、隔离选择与信任固定只在壳的安装弹窗里发生。'

interface Declarations {
  readonly code: string[]
  readonly scripts: string[]
  readonly ui: string[]
  readonly moduleCode: string[]
  readonly problems: string[]
}

function stringListOf(record: Record<string, unknown>, key: string, file: string, problems: string[]): string[] {
  const raw = record[key]
  if (raw === undefined) return []
  if (typeof raw === 'string' && raw.trim() !== '') return [raw.trim()]
  if (Array.isArray(raw) && raw.every((item) => typeof item === 'string')) {
    return raw.map((item) => (item as string).trim()).filter((item) => item !== '')
  }
  problems.push(`${file} 的 ${key} 必须是字符串或字符串列表`)
  return []
}

function declarationsOf(files: readonly PackFile[]): Declarations {
  const problems: string[] = []
  const code: string[] = []
  const scripts: string[] = []
  const ui: string[] = []
  const moduleCode: string[] = []
  for (const file of files) {
    const isRoot = file.path === 'playbook.yaml'
    if (!isRoot && !MODULE_FILE_PATTERN.test(file.path)) continue
    const parsed = parseSourceDocument(file.path, file.text)
    if (!parsed.ok) {
      problems.push(`${file.path}：${parsed.problem.reason}`)
      continue
    }
    const read = documentRecord(parsed.doc, file.path)
    if (!read.ok) {
      problems.push(`${file.path}：${read.problem.reason}`)
      continue
    }
    if (isRoot) {
      code.push(...stringListOf(read.record, 'code', file.path, problems))
      scripts.push(...stringListOf(read.record, 'scripts', file.path, problems))
      ui.push(...stringListOf(read.record, 'ui', file.path, problems))
    } else {
      const entry = read.record['code']
      if (typeof entry === 'string' && entry.trim() !== '') moduleCode.push(entry.trim())
    }
  }
  return { code, scripts, ui, moduleCode, problems }
}

/** 受审代码清单：分类、sha256、大小、声明核对；不读也不执行代码内容。 */
export function reviewInventory(files: readonly PackFile[]): ReviewedInventory {
  const manifest = fileManifest(files)
  const declared = declarationsOf(files)
  const declaredByPath = new Map<string, string[]>()
  const add = (path: string, role: string): void => {
    const list = declaredByPath.get(path)
    if (list === undefined) declaredByPath.set(path, [role])
    else if (!list.includes(role)) list.push(role)
  }
  for (const path of declared.code) add(path, 'code')
  for (const path of declared.scripts) add(path, 'script')
  for (const path of declared.ui) add(path, 'ui')
  for (const path of declared.moduleCode) add(path, 'module-code')

  const problems = [...declared.problems]
  const known = new Set(manifest.map((entry) => entry.path))
  for (const [path, roles] of declaredByPath) {
    if (!known.has(path)) problems.push(`清单声明了 ${path}（${roles.join('、')}），但草稿里没有这个文件`)
  }
  for (const entry of manifest) {
    const roles = declaredByPath.get(entry.path) ?? []
    if (entry.kind === 'code' && !roles.includes('code')) {
      problems.push(`${entry.path} 是代码，却没有在根清单 code 里声明`)
    }
    if (entry.kind === 'script' && !roles.includes('script')) {
      problems.push(`${entry.path} 是脚本，却没有在根清单 scripts 里声明`)
    }
    if (entry.kind === 'ui' && !roles.includes('ui')) {
      problems.push(`${entry.path} 是 UI 文件，却没有在根清单 ui 里声明`)
    }
    if (entry.kind === 'binary' || entry.kind === 'unknown') {
      problems.push(`${entry.path} 是 ${entry.kind} 类型：二进制、程序与未知类型不能进包`)
    }
    if (roles.includes('module-code') && !roles.includes('code')) {
      problems.push(`${entry.path} 被模块 code 引用，却没有在根清单 code 里声明`)
    }
  }

  const counts = Object.fromEntries(FILE_KINDS.map((kind) => [kind, 0])) as Record<FileKind, number>
  for (const entry of manifest) counts[entry.kind] += 1
  const runnable = counts['code'] + counts['script']

  const validation = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS })
  const permissions = validation.ok
    ? validation.modules.flatMap((module) =>
        module.tools.map((tool) => {
          const implementation =
            'implementation' in tool && typeof tool.implementation === 'string'
              ? ` (${tool.implementation})`
              : ''
          return `${module.id}:${tool.id}${implementation}`
        }),
      )
    : []

  const lines = [
    '受审代码清单（只分类与展示，不执行）',
    ...manifest.map((entry) => {
      const roles = declaredByPath.get(entry.path) ?? []
      return `- ${entry.path}｜${entry.kind}｜sha256 ${entry.sha256}｜${entry.size} 字节${
        roles.length === 0 ? '' : `｜声明：${roles.join('、')}`
      }`
    }),
    `统计：${FILE_KINDS.map((kind) => `${kind} ${counts[kind]}`).join('，')}`,
    `需要隔离询问的代码 / 脚本：${runnable} 个`,
    ...(problems.length === 0 ? [] : ['问题：', ...problems.map((item) => `- ${item}`)]),
    REVIEWED_NOTICE,
  ]

  return {
    ok: true,
    files: manifest.map((entry) => ({ ...entry, declaredAs: declaredByPath.get(entry.path) ?? [] })),
    counts,
    runnable,
    declared: {
      code: declared.code,
      scripts: declared.scripts,
      ui: declared.ui,
      moduleCode: declared.moduleCode,
    },
    permissions,
    problems,
    notice: REVIEWED_NOTICE,
    text: lines.join('\n'),
  }
}

/* ── 4. 日志入口 ───────────────────────────────────────────────── */

/** 工坊自己的运行记录：只有操作、结果码与文件数，没有路径、值或正文。 */
export interface DeveloperLogEntry {
  readonly at: string
  readonly op: string
  readonly ok: boolean
  readonly code?: string
  readonly files?: number
}

export interface ExternalLogEntry {
  readonly ok: true
  /** 只有 basename：目录与他人的路径不回传。 */
  readonly basename: string
  readonly bytes: number
  readonly lines: number
  /** 从脱敏后的行里提取的错误码（去重排序）。 */
  readonly codes: readonly string[]
  /** 看起来含密钥 / 授权头 / 邮箱而被脱敏的行数。 */
  readonly sensitiveLines: number
}

export interface ExternalLogRefusal {
  readonly ok: false
  readonly basename: string
  readonly code: string
  readonly reason: string
}

export interface LogsRead {
  readonly ok: true
  readonly workshop: readonly DeveloperLogEntry[]
  readonly external: readonly (ExternalLogEntry | ExternalLogRefusal)[]
  readonly note: string
}

export interface LogReadOptions {
  readonly dataDir: string
  /** worlds.humanlike-workshop.allowedRoots 配置的目录。 */
  readonly configuredRoots: readonly string[]
}

/** 单个外部日志的读取上限。 */
const MAX_LOG_BYTES = 1024 * 1024
const MAX_EXTERNAL_LOGS = 20

/**
 * 一行日志的脱敏：密钥值、token、授权头、cookie、常见令牌与邮箱。
 * 只作诊断与计数，不把脱敏后的整行回传给面板。
 */
export function redactLogLine(line: string): string {
  return line
    .replace(/\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: [已隐去]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, '$1 [已隐去]')
    .replace(/([?&](?:token|access_token|refresh_token|key|api_key|secret|password|code)=)[^&\s#]+/gi, '$1[已隐去]')
    .replace(
      /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[已隐去]',
    )
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[令牌已隐去]')
    .replace(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '[邮箱已隐去]')
}

const ERROR_CODE_PATTERN = /\bE_[A-Z0-9_]{2,}\b/g

/** `.env` 与它的变体永远不当普通文件读。 */
const isEnvFile = (name: string): boolean => /^\.env(?:\.|$)/i.test(name)

function summariseLog(name: string, text: string): ExternalLogEntry {
  const lines = text.split(/\r?\n/)
  const codes = new Set<string>()
  let sensitiveLines = 0
  for (const line of lines) {
    const redacted = redactLogLine(line)
    if (redacted !== line) sensitiveLines += 1
    for (const match of redacted.matchAll(ERROR_CODE_PATTERN)) codes.add(match[0])
  }
  return {
    ok: true,
    basename: name,
    bytes: utf8Length(text),
    lines: lines.length,
    codes: [...codes].sort(),
    sensitiveLines,
  }
}

/**
 * 读日志：
 * - 工坊自己的运行记录总是显示（内存里的安全字段）；
 * - 外部日志必须由用户显式给 allowedRoots；路径还必须落在 dataDir 或工坊配置的
 *   allowedRoots 内，并经过 realpath 前缀守卫；.env、目录、非普通文件一律拒绝；
 * - 回执只有 basename、字节数、行数、错误码与脱敏计数，绝无正文。
 */
export function readLogs(records: readonly DeveloperLogEntry[], requestsArg: unknown, options: LogReadOptions): DeveloperResult<LogsRead> {
  const external: (ExternalLogEntry | ExternalLogRefusal)[] = []
  if (requestsArg !== undefined) {
    if (!Array.isArray(requestsArg)) {
      return failure(DEVELOPER_ERROR_CODES.ARG, 'external 必须是 [{ path, allowedRoots }] 数组')
    }
    if (requestsArg.length > MAX_EXTERNAL_LOGS) {
      return failure(DEVELOPER_ERROR_CODES.LIMIT, `外部日志一次最多 ${MAX_EXTERNAL_LOGS} 个`)
    }
    const configured = [resolve(options.dataDir), ...options.configuredRoots.map((root) => resolve(root))]
    // realpath 后的配置范围：allowedRoots 里的符号链接不能把读取带出用户配置的目录。
    const configuredReal = configured.map((allowed) => realOrUndefined(allowed) ?? allowed)
    for (const [index, item] of requestsArg.entries()) {
      const label = `external[${index}]`
      if (!isRecord(item)) {
        return failure(DEVELOPER_ERROR_CODES.ARG, `${label} 必须是 { path, allowedRoots }`)
      }
      const rawPath = item['path']
      if (typeof rawPath !== 'string' || rawPath.trim() === '') {
        return failure(DEVELOPER_ERROR_CODES.ARG, `${label}.path 必须是非空字符串`)
      }
      const rawRoots = item['allowedRoots']
      if (
        !Array.isArray(rawRoots) ||
        rawRoots.length === 0 ||
        !rawRoots.every((root) => typeof root === 'string' && root.trim() !== '')
      ) {
        return failure(
          DEVELOPER_ERROR_CODES.ARG,
          `${label}.allowedRoots 必须是非空的目录字符串数组（用户显式给出，不接受默认值）`,
        )
      }
      const target = resolve(rawPath.trim())
      const name = basename(target)
      if (isEnvFile(name) || name.startsWith('.')) {
        external.push({
          ok: false,
          basename: name,
          code: DEVELOPER_ERROR_CODES.LOG_FILE,
          reason: '.env 与隐藏文件不当普通日志读',
        })
        continue
      }
      if (rawPath.trim().replace(/\//g, '\\').startsWith('\\\\')) {
        external.push({
          ok: false,
          basename: name,
          code: DEVELOPER_ERROR_CODES.LOG_ROOT,
          reason: '不支持 UNC 或设备路径',
        })
        continue
      }

      let refusal: ExternalLogRefusal | undefined
      for (const rawRoot of rawRoots as string[]) {
        const root = resolve(rawRoot.trim())
        if (!configured.some((allowed) => isInsideRoot(allowed, root))) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_ROOT,
            reason: 'allowedRoots 只能在数据目录或工坊配置的 allowedRoots 内',
          }
          continue
        }
        const rootReal = realOrUndefined(root)
        if (rootReal === undefined) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_ROOT,
            reason: 'allowedRoots 里的目录不存在或不可读',
          }
          continue
        }
        if (!configuredReal.some((allowed) => isInsideRoot(allowed, rootReal))) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_ROOT,
            reason: 'allowedRoots 经符号链接指向配置范围之外，拒绝读取',
          }
          continue
        }
        if (!isInsideRoot(root, target)) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_ROOT,
            reason: '日志路径不在显式给的 allowedRoots 内',
          }
          continue
        }
        const targetReal = realOrUndefined(target)
        if (targetReal === undefined) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_FILE,
            reason: '日志文件不存在或不可读',
          }
          continue
        }
        if (!isInsideRoot(rootReal, targetReal)) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_ROOT,
            reason: '日志路径经符号链接指向 allowedRoots 之外，拒绝读取',
          }
          continue
        }
        // 解开链接之后再查一次名字：audit.log 指向同目录的 .env 也不能读。
        const realName = basename(targetReal)
        if (isEnvFile(realName) || realName.startsWith('.')) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_FILE,
            reason: '.env 与隐藏文件不当普通日志读（符号链接指向的也算）',
          }
          continue
        }
        let stats
        try {
          stats = statSync(targetReal)
        } catch {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_FILE,
            reason: '日志文件不可读',
          }
          continue
        }
        if (!stats.isFile()) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_FILE,
            reason: '只读普通文件，不读目录或设备',
          }
          continue
        }
        if (stats.size > MAX_LOG_BYTES) {
          refusal = {
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LIMIT,
            reason: `日志超过 ${MAX_LOG_BYTES} 字节上限`,
          }
          continue
        }
        try {
          external.push(summariseLog(name, readFileSync(targetReal, 'utf8')))
        } catch {
          external.push({
            ok: false,
            basename: name,
            code: DEVELOPER_ERROR_CODES.LOG_FILE,
            reason: '日志读取失败',
          })
        }
        refusal = undefined
        break
      }
      if (refusal !== undefined) external.push(refusal)
    }
  }
  return {
    ok: true,
    // 快照：调用方随后记下本次调用时，不能改到已经返回的这份回执。
    workshop: records.map((entry) => ({ ...entry })),
    external,
    note: '外部日志只给 basename 与错误码：正文、密钥值、.env 内容、授权头与他人数据都不回传。',
  }
}

/* ── 5. 测试入口：复用 workshop_test 的静态子集解释器 ─────────── */

export interface DeveloperTestResult {
  readonly ok: true
  /** 用例是否全通过（与 RPC 成功分开）。 */
  readonly passed: boolean
  readonly summary: TestRunSummary
  /** 因运行时键跳过的用例数（继续跳过，不假装跑过）。 */
  readonly skippedForRuntime: number
  readonly text: string
}

/** 跑草稿的测试用例：同一份 runPackTests，运行时键继续跳过。 */
export function runDeveloperTests(
  files: readonly PackFile[],
  options: { readonly counterexamples?: boolean } = {},
): DeveloperTestResult {
  const result = runPackTests(files, {
    ...(options.counterexamples === true ? { counterexamples: true } : {}),
  })
  return {
    ok: true,
    passed: result.ok,
    summary: result.summary,
    skippedForRuntime: result.cases.filter(
      (item) => item.status === 'skipped' && item.runtimeKeys.length > 0,
    ).length,
    text: renderTestRun(result),
  }
}

/* ── 6. 签名入口 ───────────────────────────────────────────────── */

/** 宿主提供的密钥端口：私钥只经它读、只经它写。 */
export interface DeveloperSecrets {
  secret(name: string): string
  storeSecret(name: string, value: string): void
}

/** 签名私钥的环境变量名（单行编码存放）。 */
export const SIGNING_SECRET_NAME = 'HUMANLIKE_WORKSHOP_SIGNING_KEY'

export interface SigningStatus {
  readonly ok: true
  readonly configured: true
  readonly algorithm: 'ed25519'
  readonly secretName: string
  readonly publicKey: string
  readonly fingerprint: string
  readonly text: string
}

type KeyRead =
  | { readonly ok: true; readonly key: KeyObject; readonly pem: string }
  | { readonly ok: false; readonly reason: string }

/** 私钥输入：PEM（可带字面 \n）或单行 base64（PEM 或 PKCS8 DER）。只认 Ed25519。 */
function readPrivateKey(raw: string): KeyRead {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: '密钥为空' }
  const normalized = trimmed.replace(/\\n/g, '\n')
  const candidates: string[] = []
  let der: Buffer | undefined
  if (normalized.includes('-----BEGIN')) {
    candidates.push(normalized)
  } else if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
    try {
      const bytes = Buffer.from(trimmed, 'base64')
      const text = bytes.toString('utf8')
      if (text.includes('-----BEGIN')) candidates.push(text)
      else der = bytes
    } catch {
      // 不是 base64：下面统一报错。
    }
  }
  for (const pem of candidates) {
    try {
      const key = createPrivateKey(pem)
      if (key.asymmetricKeyType !== 'ed25519') {
        return { ok: false, reason: `只支持 Ed25519，现在是 ${String(key.asymmetricKeyType)}` }
      }
      return { ok: true, key, pem }
    } catch {
      // 继续试下一种编码。
    }
  }
  if (der !== undefined) {
    try {
      const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
      if (key.asymmetricKeyType !== 'ed25519') {
        return { ok: false, reason: `只支持 Ed25519，现在是 ${String(key.asymmetricKeyType)}` }
      }
      return { ok: true, key, pem: key.export({ type: 'pkcs8', format: 'pem' }).toString() }
    } catch {
      // 统一报错。
    }
  }
  return {
    ok: false,
    reason: '不是可解析的 Ed25519 私钥（接受 PEM，或单行 base64 的 PEM / PKCS8 DER）',
  }
}

/**
 * 公钥与指纹：指纹是公钥 PEM 文本的 sha256（小写十六进制），
 * 与壳的 keyFingerprint 同一口径，面板与审核入口不会对同一把键显示两个指纹。
 */
function publicInfoOf(key: KeyObject): { publicKey: string; fingerprint: string } {
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString()
  return {
    publicKey,
    fingerprint: createHash('sha256').update(publicKey, 'utf8').digest('hex'),
  }
}

const KEY_MISSING_REASON = [
  `没有签名私钥（${SIGNING_SECRET_NAME} 为空）。`,
  '配置办法（任选一种，密钥只放在部署的 .env / 宿主密钥里，不进包、草稿、日志或面板）：',
  `1. 在部署目录的 .env 里写一行 ${SIGNING_SECRET_NAME}=<单行 base64 私钥>（文件仅本人可读）；`,
  '2. 或在开发者面板粘贴一次单行私钥，由宿主 storeSecret 写入（不落明文、不回显）。',
  '生成密钥请在你自己信任的机器上用 OpenSSL：openssl genpkey -algorithm ed25519 -out key.pem，再把 key.pem 转成单行 base64。',
  '工坊不会替你生成默认密钥，也不会把私钥写到任何地方。',
].join('\n')

type SigningKey =
  | {
      readonly ok: true
      readonly key: KeyObject
      readonly publicKey: string
      readonly fingerprint: string
    }
  | { readonly ok: false; readonly failure: DeveloperFailure }

/** 读私钥并导出公钥信息；失败只带原因，绝不带私钥或它的编码。 */
function signingKeyOf(secrets: DeveloperSecrets | undefined): SigningKey {
  if (secrets === undefined) {
    return {
      ok: false,
      failure: failure(
        DEVELOPER_ERROR_CODES.KEY_MISSING,
        `宿主没有提供密钥读写入口。\n${KEY_MISSING_REASON}`,
      ),
    }
  }
  const raw = secrets.secret(SIGNING_SECRET_NAME)
  if (raw.trim() === '') {
    return { ok: false, failure: failure(DEVELOPER_ERROR_CODES.KEY_MISSING, KEY_MISSING_REASON) }
  }
  const read = readPrivateKey(raw)
  if (!read.ok) {
    return {
      ok: false,
      failure: failure(
        DEVELOPER_ERROR_CODES.KEY_INVALID,
        `${SIGNING_SECRET_NAME} 不合法：${read.reason}。修好或清空后重新配置（面板只显示公钥与指纹）。`,
      ),
    }
  }
  return { ok: true, key: read.key, ...publicInfoOf(read.key) }
}

/** 当前签名密钥的公钥与指纹；没有密钥时明确拒绝并给配置办法。 */
export function signingStatus(secrets: DeveloperSecrets | undefined): DeveloperResult<SigningStatus> {
  const got = signingKeyOf(secrets)
  if (!got.ok) return got.failure
  return {
    ok: true,
    configured: true,
    algorithm: 'ed25519',
    secretName: SIGNING_SECRET_NAME,
    publicKey: got.publicKey,
    fingerprint: got.fingerprint,
    text: [
      '签名密钥：已配置（Ed25519）',
      `密钥来源：${SIGNING_SECRET_NAME}（私钥不显示、不回传）`,
      `公钥指纹（公钥 PEM 的 sha256）：${got.fingerprint}`,
      '公钥：',
      got.publicKey,
    ].join('\n'),
  }
}

/**
 * 保存签名密钥：先本地解析校验，再经宿主 storeSecret 写单行编码。
 * 回执只有公钥与指纹；私钥与它的编码不进返回值、日志或面板。
 */
export function storeSigningKey(secrets: DeveloperSecrets | undefined, raw: unknown): DeveloperResult<SigningStatus> {
  if (secrets === undefined) {
    return failure(DEVELOPER_ERROR_CODES.KEY_MISSING, '宿主没有提供密钥读写入口。')
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    return failure(DEVELOPER_ERROR_CODES.ARG, '私钥必须是非空字符串')
  }
  const read = readPrivateKey(raw)
  if (!read.ok) {
    return failure(DEVELOPER_ERROR_CODES.KEY_INVALID, `私钥不合法：${read.reason}`)
  }
  const singleLine = Buffer.from(read.pem, 'utf8').toString('base64')
  try {
    secrets.storeSecret(SIGNING_SECRET_NAME, singleLine)
  } catch (error) {
    return failure(
      DEVELOPER_ERROR_CODES.KEY_STORE,
      `宿主写入密钥失败：${error instanceof Error ? error.message : String(error)}（没有回显密钥）`,
    )
  }
  return signingStatus(secrets)
}

/** 生产验签：node:crypto 的 Ed25519。公钥是 PEM（SPKI），签名是 base64。 */
const ed25519Verifier: SignatureVerifier = (message, signature, publicKey) => {
  try {
    return verify(null, Buffer.from(message, 'utf8'), publicKey, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

export interface SignBundleOptions {
  readonly files: readonly PackFile[]
  readonly author: string
  readonly secrets: DeveloperSecrets | undefined
  readonly dataDir: string
  /** 给了就写入该位置（与导出同一套目标守卫）；不给只回签名后的文本。 */
  readonly out?: string
  readonly overwrite?: boolean
}

export interface SignedBundle {
  readonly ok: true
  readonly id: string
  readonly version: string
  readonly files: number
  readonly digest: string
  readonly formatVersion: number
  readonly bytes: number
  readonly publicKey: string
  readonly fingerprint: string
  readonly signature: string
  readonly out?: string
  /** 没有 out 时给完整 bundle 文本；写了文件就只给摘要。 */
  readonly text?: string
}

/**
 * 签名并（可选）导出：与普通模式同一份 bundle 格式（共享包 buildBundle）。
 * 只做签名与打包：不批准、不安装、不写信任锚或隔离选择。
 */
export function signBundle(options: SignBundleOptions): DeveloperResult<SignedBundle> {
  const got = signingKeyOf(options.secrets)
  if (!got.ok) return got.failure
  const prepared = prepareBundle({ files: options.files, author: options.author, action: '签名' })
  if (!prepared.ok) return prepared
  const bundle = prepared.prepared.bundle
  const message = bundleManifestText(bundle)
  const signatureText = sign(null, Buffer.from(message, 'utf8'), got.key).toString('base64')
  const signed: Bundle = {
    ...bundle,
    manifest: {
      ...bundle.manifest,
      signature: {
        algorithm: 'ed25519',
        publicKey: got.publicKey,
        signature: signatureText,
      },
    },
  }
  const verdict = verifyBundleSignature(signed, signed.manifest.signature, ed25519Verifier)
  if (verdict !== 'valid') {
    return failure(DEVELOPER_ERROR_CODES.SIGN, `签名自验失败（${verdict}）：不产出签名包`)
  }
  const text = bundleText(signed)
  const bytes = utf8Length(text)
  // 面板回执的自设上限：大包必须给 out 写盘，不把整段文本塞回浏览器。
  const inlineLimit = 8 * 1024 * 1024
  if ((options.out === undefined || options.out.trim() === '') && bytes > inlineLimit) {
    return failure(
      DEVELOPER_ERROR_CODES.LIMIT,
      `签名后的包有 ${bytes} 字节，超过内联回执上限 ${inlineLimit}；请给 out 写盘`,
    )
  }

  let out: string | undefined
  if (options.out !== undefined && options.out.trim() !== '') {
    const target = resolveBundleTarget({
      dataDir: options.dataDir,
      out: options.out,
      mode: 'file',
      overwrite: options.overwrite === true,
      label: '签名包文件',
    })
    if (!target.ok) return target
    const writeProblem = writeAtomically(target.path, text, options.overwrite === true)
    if (writeProblem !== undefined) return target.fail(writeProblem)
    out = target.path
  }

  return {
    ok: true,
    id: signed.pack.id,
    version: signed.pack.version,
    files: signed.files.length,
    digest: signed.manifest.digest,
    formatVersion: signed.formatVersion,
    bytes,
    publicKey: got.publicKey,
    fingerprint: got.fingerprint,
    signature: signatureText,
    ...(out === undefined ? {} : { out }),
    ...(out === undefined ? { text } : {}),
  }
}

/* ── 7. 审核入口：只做准备与展示 ───────────────────────────────── */

export interface ReviewSignatureReport {
  /** unsigned：没有签名；valid / invalid：密码学结论；unreadable：bundle 不合法。 */
  readonly status: 'unsigned' | 'valid' | 'invalid' | 'unreadable'
  readonly reason?: string
  readonly publicKey?: string
  readonly fingerprint?: string
  /** 信任锚只在壳里判定：工坊不读也不写 reviewed-trust.json。 */
  readonly trust: 'not_judged'
}

export interface ReviewPreparation {
  readonly ok: true
  readonly inventory: ReviewedInventory
  readonly signature?: ReviewSignatureReport
  readonly can: readonly string[]
  readonly cannot: readonly string[]
  readonly isolation: readonly { readonly level: IsolationLevel; readonly title: string; readonly notice: string }[]
  readonly text: string
}

export interface ReviewOptions {
  /** 可选的已签名 bundle 文本：只做验签与展示，不固定信任。 */
  readonly bundleText?: string
}

const fingerprintOfPublicKey = (publicKey: string): string =>
  createHash('sha256').update(publicKey, 'utf8').digest('hex')

function signatureReport(text: string): ReviewSignatureReport {
  const parsed = parseBundle(text)
  if (!parsed.ok) {
    return { status: 'unreadable', reason: parsed.reason, trust: 'not_judged' }
  }
  const signature = parsed.bundle.manifest.signature
  const verdict = verifyBundleSignature(parsed.bundle, signature, ed25519Verifier)
  if (verdict === 'unsigned' || signature === undefined) {
    return { status: 'unsigned', trust: 'not_judged' }
  }
  return {
    status: verdict === 'valid' ? 'valid' : 'invalid',
    publicKey: signature.publicKey,
    fingerprint: fingerprintOfPublicKey(signature.publicKey),
    trust: 'not_judged',
  }
}

/**
 * 审核准备：清单、签名事实与隔离说明。
 * 工坊不新增审核路由、不冒充批准、不写壳的信任锚或隔离选择；隔离文案取共享原文。
 */
export function reviewPreparation(files: readonly PackFile[], options: ReviewOptions = {}): ReviewPreparation {
  const inventory = reviewInventory(files)
  const signature = options.bundleText === undefined ? undefined : signatureReport(options.bundleText)
  const can = [
    '分类与列清单（路径、类型、sha256、大小）',
    '展示代码文件、声明的能力与隔离说明',
    '用作者签名密钥签名并打成成品包',
    '准备审核材料（这份摘要）',
  ]
  const cannot = [
    '批准或拒绝审核',
    '安装包或替用户确认安装',
    '选择或保存隔离级别',
    '固定、替换或删除公钥信任锚（TOFU）',
    '运行包内代码',
  ]
  const isolation = ISOLATION_OPTIONS.map((option) => ({
    level: option.level,
    title: `${option.letter}. ${option.title}`,
    notice: option.notice,
  }))
  const text = [
    '审核准备（工坊只能准备与展示）',
    inventory.text,
    '',
    ...(signature === undefined
      ? ['签名：未提供已签名的包文件，无法判定。']
      : [
          `签名：${signature.status}${
            signature.status === 'unreadable' && signature.reason !== undefined ? `（${signature.reason}）` : ''
          }`,
          ...(signature.publicKey === undefined
            ? []
            : [`公钥指纹：${String(signature.fingerprint)}`, '公钥：', signature.publicKey]),
          '公钥信任：工坊不判定（TOFU 固定只在壳里，工坊不读也不写 reviewed-trust.json）。',
        ]),
    '',
    '隔离级别（安装弹窗的选项，原文来自共享 isolation.ts）：',
    ...isolation.map((item) => `- ${item.title}：${item.notice}`),
    '',
    '工坊能做的：',
    ...can.map((item) => `- ${item}`),
    '工坊不能做的（只在壳里）：',
    ...cannot.map((item) => `- ${item}`),
    '',
    '工坊不读也不写壳的 reviewed-trust.json 与 isolation.json；这两份记录只由壳在安装确认时维护。',
    '结论：这是准备材料，不是审核结论，也不是安装批准。',
  ].join('\n')
  return {
    ok: true,
    inventory,
    ...(signature === undefined ? {} : { signature }),
    can,
    cannot,
    isolation,
    text,
  }
}

/* ── 工具：给 World 的日志记录用 ───────────────────────────────── */

/** 工坊自己的运行记录：只留安全字段，环形缓冲由调用方限制。 */
export function logEntry(op: string, result: { readonly ok: boolean; readonly code?: string }, files?: number): DeveloperLogEntry {
  return {
    at: new Date().toISOString(),
    op,
    ok: result.ok,
    ...(result.code === undefined ? {} : { code: result.code }),
    ...(files === undefined ? {} : { files }),
  };
}
