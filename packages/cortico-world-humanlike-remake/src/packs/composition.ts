/**
 * 组合档：壳自有设置里的 Playbook 组合（#61），不放进 worlds.<id> 配置段。
 *
 * 为什么在壳自己的文件里（ADR 0003）：宿主配置页只能编辑 boolean/string/integer/number
 * 与两个数字的数组，字符串数组只读；组合清单与每包开关写进配置段用户就改不了。
 * worlds.humanlike-remake 段只留字符串/布尔（activePack、packsRoot、compositionFile…）。
 *
 * 文件：<dataDir>/humanlike-remake/composition.json（可经配置段 compositionFile 换路径，
 * 相对路径按数据目录解析，且必须落在数据目录内）。
 *
 * 完整性：整份文档一个 HMAC（与授权台账同一把密钥、同一个 RecordIntegrity）。
 * 签名不符、缺签名、读不懂、形状非法一律 fail-closed：不部分应用，退回 activePack 的单包路径
 * （这正是旧配置的语义，也是回滚路径），并在原因里写清怎么修、怎么回退。
 *
 * activePack 的语义（至少保留一个发布周期）：
 * - 组合档不存在时：activePack 就是 primary（旧配置原样工作）；
 * - 组合档存在且合法时：组合档是权威，activePack 只作回滚路径；
 * - 组合档坏了时：退回 activePack 的单包（空串仍表示不挂载任何包）。
 */
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { CompositionDocument, CompositionIssue } from 'humanlike-playbook-schema'
import {
  COMPOSITION_FORMAT_VERSION,
  compositionPackIds,
  legacyComposition,
  parseComposition,
} from 'humanlike-playbook-schema'
import { DATA_NAMESPACE } from '../identity.ts'
import type { RecordIntegrity } from '../integrity.ts'
import { integrityError } from '../integrity.ts'
import { readJsonFile, writeJsonFile } from '../io.ts'
import { isRecord, messageOf } from '../util.ts'
import { realOrUndefined, realTargetInside } from '../loader.ts'

/** 组合档的默认文件名（在壳的数据命名空间里）。 */
export const COMPOSITION_FILE_NAME = 'composition.json'

/** 组合从哪来：用户组合档、旧 activePack 迁移、还是坏档后的单包回退。 */
export type CompositionSource = 'file' | 'legacy' | 'fallback'

export interface ResolvedComposition {
  readonly document: CompositionDocument
  readonly source: CompositionSource
  /** 诊断用路径。 */
  readonly path: string
  /** 回退/迁移时的原因；正常读档为 undefined。 */
  readonly error?: string
  /** 坏档时给用户的下一步（怎么修、怎么回退单包）。 */
  readonly advice?: string
  /** 旧的单包配置值（回滚路径）；空串表示没有主包。 */
  readonly legacyActivePack: string
}

export interface CompositionInput {
  readonly dataDir: string
  readonly activePack: string
  /** 配置段 compositionFile：空 = 默认位置；相对路径按数据目录解析。 */
  readonly compositionFile?: string
  readonly integrity: RecordIntegrity
}

/** 组合档路径：空配置用默认位置；相对路径按数据目录解析。 */
export function compositionPath(dataDir: string, configured = ''): string {
  const trimmed = configured.trim()
  if (trimmed === '') return join(dataDir, DATA_NAMESPACE, COMPOSITION_FILE_NAME)
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(dataDir, trimmed)
}

/** 路径必须在数据目录内：组合档不能从数据目录外读入（也不往那里写）。 */
function pathProblem(dataDir: string, path: string): string | undefined {
  const dataDirReal = realOrUndefined(dataDir)
  if (dataDirReal === undefined) return `数据目录不可读：${dataDir}`
  // 目标还不存在时也要逐级探真实路径：父目录上的 junction 会把写入带出数据目录。
  const target = realTargetInside(dataDirReal, path)
  if (!target.ok) {
    return `组合档不在数据目录内，拒绝读取：${path}`
  }
  return undefined
}

const issuesText = (issues: readonly CompositionIssue[]): string =>
  issues.map((issue) => `${issue.code}${issue.field === undefined ? '' : ` ${issue.field}`}：${issue.message}`).join('；')

/** 坏档时的统一建议：两条路都写清（修好，或显式回退单包）。 */
function adviceFor(dataDir: string, path: string): string {
  const rel = relative(dataDir, path)
  return (
    `修好或删除 ${rel === '' ? path : rel}（它必须是带 HMAC 的组合档），` +
    '或把 worlds.humanlike-remake.activePack 设成要回滚的单包后重启（空串 = 不挂载任何包）。' +
    'activePack 至少一个发布周期内仍是 primary 的迁移来源与回滚路径。'
  )
}

/**
 * 读出本次生效的组合。不写盘：迁移在内存里完成，用户不改文件就不会被悄悄改写。
 * 任何读档/签名/形状问题都退回 activePack 单包，不部分应用。
 */
export function resolveComposition(input: CompositionInput): ResolvedComposition {
  const path = compositionPath(input.dataDir, input.compositionFile ?? '')
  const legacyActivePack = input.activePack.trim()
  const fallback = (error: string): ResolvedComposition => ({
    document: legacyComposition(legacyActivePack),
    source: 'fallback',
    path,
    error,
    advice: adviceFor(input.dataDir, path),
    legacyActivePack,
  })

  const guard = pathProblem(input.dataDir, path)
  if (guard !== undefined) return fallback(guard)

  const read = readJsonFile(path)
  if (!read.ok) {
    if (read.missing) {
      return {
        document: legacyComposition(legacyActivePack),
        source: 'legacy',
        path,
        legacyActivePack,
      }
    }
    return fallback(`组合档不可读：${read.reason}`)
  }
  if (!isRecord(read.value)) return fallback('组合档不是对象')

  const verdict = input.integrity.verify(read.value)
  if (verdict === 'missing') {
    return fallback(
      integrityError(
        '组合档缺少 HMAC 签名（可能是手写或从别处拷来的文件）',
        '用壳写回一份带签名的组合档，或删除它退回 activePack 单包',
      ),
    )
  }
  if (verdict === 'invalid') {
    return fallback(
      integrityError(
        '组合档的 HMAC 签名不符（文件被改过或换了密钥）',
        '恢复备份，或删除它退回 activePack 单包后重新保存组合',
      ),
    )
  }

  const checked = parseComposition(read.value)
  if (!checked.ok) return fallback(`组合档形状不合法：${issuesText(checked.issues)}`)
  return {
    document: checked.composition,
    source: 'file',
    path,
    legacyActivePack,
  }
}

/**
 * 写回组合档：先校验、再过路径守卫，最后签名并原子落盘（临时文件 + rename）。
 * 写失败抛错，调用方决定要不要显示原因；不会留下半份文件。
 */
export function writeComposition(
  dataDir: string,
  document: CompositionDocument,
  integrity: RecordIntegrity,
  configured = '',
): string {
  const checked = parseComposition(document)
  if (!checked.ok) throw new Error(`组合档不合法：${issuesText(checked.issues)}`)
  const path = compositionPath(dataDir, configured)
  const guard = pathProblem(dataDir, path)
  if (guard !== undefined) throw new Error(guard)
  const signed = integrity.sign({
    formatVersion: COMPOSITION_FORMAT_VERSION,
    primary: checked.composition.primary,
    extensions: checked.composition.extensions.map((item) => ({ ...item })),
    overrides: checked.composition.overrides.map((item) => ({ ...item })),
  })
  try {
    writeJsonFile(path, signed)
  } catch (error) {
    throw new Error(`组合档写入失败：${messageOf(error)}`)
  }
  return path
}

/** 组合档里声明的包 id（诊断与面板用）。 */
export function declaredPackIds(document: CompositionDocument): string[] {
  return compositionPackIds(document)
}
