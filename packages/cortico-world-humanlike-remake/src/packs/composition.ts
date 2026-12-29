/** 只读兼容一个发布周期。迁移后不再访问旧档。 */
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseComposition } from 'humanlike-playbook-schema'
import { DATA_NAMESPACE } from '../identity.ts'
import type { RecordIntegrity } from '../integrity.ts'
import { integrityError } from '../integrity.ts'
import { readJsonFile } from '../io.ts'
import { isRecord, issuesText } from '../util.ts'
import { realOrUndefined, realTargetInside } from '../loader.ts'

/** 组合档的默认文件名（在壳的数据命名空间里）。 */
const COMPOSITION_FILE_NAME = 'composition.json'

type LegacyChoice = { primary: string } | { error: string } | undefined

interface CompositionInput {
  readonly dataDir: string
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

/** 路径必须在数据目录内：组合档不能从数据目录外读入。 */
function pathProblem(dataDir: string, path: string): string | undefined {
  const dataDirReal = realOrUndefined(dataDir)
  if (dataDirReal === undefined) return `数据目录不可读：${dataDir}`
  // 目标还不存在时也要逐级探真实路径：不能通过父目录链接读取数据目录外的文件。
  const target = realTargetInside(dataDirReal, path)
  if (!target.ok) {
    return `组合档不在数据目录内，拒绝读取：${path}`
  }
  return undefined
}

/** 缺失基线时只判断旧档是否存在。路径守卫与正式迁移相同，不信任越界目标。 */
export function hasLegacyComposition(dataDir: string, configured?: string): boolean {
  const path = compositionPath(dataDir, configured)
  return pathProblem(dataDir, path) === undefined && existsSync(path)
}

/**
 * 旧组合档是否落在待删包目录里（135-03）。
 * 卸载按整个包目录递归删除，旧档在里面就会被一起删掉，而 README 承诺旧档保留一个发布周期。
 * 返回真实路径表示「存在且在包目录内」；旧档不存在时不挡卸载。
 */
export function legacyInsidePackDir(dataDir: string, configured: string | undefined, packDir: string): string | undefined {
  const path = compositionPath(dataDir, configured ?? '')
  const real = realOrUndefined(path)
  if (real === undefined) return undefined
  const root = realOrUndefined(packDir) ?? resolve(packDir)
  const offset = relative(root, real)
  // 相等（旧档路径就是包目录本身）也算重叠；`..foo` 这种同级名字不算越界。
  if (offset === '' || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`))) {
    return real
  }
  return undefined
}

export function readLegacyChoice(input: CompositionInput): LegacyChoice {
  const path = compositionPath(input.dataDir, input.compositionFile ?? '')
  const invalid = (error: string): LegacyChoice => ({ error })
  const guard = pathProblem(input.dataDir, path)
  if (guard !== undefined) return invalid(guard)

  const read = readJsonFile(path)
  if (!read.ok) {
    if (read.missing) return undefined
    return invalid(`组合档不可读：${read.reason}`)
  }
  if (!isRecord(read.value)) return invalid('组合档不是对象')

  const verdict = input.integrity.verify(read.value)
  if (verdict === 'missing') {
    return invalid(
      integrityError(
        '组合档缺少 HMAC 签名（可能是手写或从别处拷来的文件）',
        '恢复原始备份或在面板手动选择一个包',
      ),
    )
  }
  if (verdict === 'invalid') {
    return invalid(
      integrityError(
        '组合档的 HMAC 签名不符（文件被改过或换了密钥）',
        '恢复原始备份或在面板手动选择一个包',
      ),
    )
  }

  const checked = parseComposition(read.value)
  if (!checked.ok) return invalid(`组合档形状不合法：${issuesText(checked.issues)}`)
  const { primary, extensions } = checked.composition
  if (!primary && extensions.some(item => item.enabled)) {
    return { error: '旧组合只有启用的扩展，没有主包。请手动选择一个包。' }
  }
  return { primary }
}
