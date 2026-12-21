/**
 * 脚本包的隔离级别（ADR 0006 / 契约硬约束二、三）。
 *
 * 三级：
 * - worker（默认，b）：与壳同进程的 worker 线程。它**不是安全边界**：文件、网络与
 *   密钥都不隔离，只是故障隔离与取消方便。
 * - subprocess（c）：子进程加 Node 权限模型。只宣称它实际挡住的：越界文件读写、
 *   再起子进程与 worker；**不挡网络**，环境变量按白名单清洗后传入。
 * - block（d）：不运行包内代码，只用数据与提示词。
 *
 * 选择按「包 id + 内容哈希」保存：包内容一变，旧选择作废，必须重新询问。
 * 本文件是纯逻辑，存哪里由壳决定。
 */

export const ISOLATION_LEVELS = ['worker', 'subprocess', 'block'] as const
export type IsolationLevel = (typeof ISOLATION_LEVELS)[number]

/** 没有保存过选择时的默认项（仍然要弹窗确认）。 */
export const DEFAULT_ISOLATION_LEVEL: IsolationLevel = 'worker'

export function isIsolationLevel(value: unknown): value is IsolationLevel {
  return typeof value === 'string' && (ISOLATION_LEVELS as readonly string[]).includes(value)
}

/** worker 的如实说明：弹窗与文档逐字使用这一句。 */
export const WORKER_ISOLATION_NOTICE =
  'worker 不隔离文件、网络、密钥：包代码与壳在同一进程里，能读到壳能读到的文件和密钥。它只做故障隔离，不是安全边界。'

/** 子进程只宣称它实际挡住的。 */
export const SUBPROCESS_ISOLATION_NOTICE =
  '子进程加 Node 权限模型：拦截越界的文件读写、再起子进程与 worker；不拦截网络。环境变量按白名单清洗后传入。'

/** 阻断。 */
export const BLOCK_ISOLATION_NOTICE = '阻断：不运行包内任何代码，只使用包里的数据和提示词。'

/** 弹窗标题与一句话后果（选项按 b/c/d 的顺序）。 */
export interface IsolationOption {
  readonly level: IsolationLevel
  readonly letter: 'b' | 'c' | 'd'
  readonly title: string
  readonly notice: string
  readonly recommended: boolean
}

export const ISOLATION_OPTIONS: readonly IsolationOption[] = [
  {
    level: 'worker',
    letter: 'b',
    title: 'worker（默认）',
    notice: WORKER_ISOLATION_NOTICE,
    recommended: true,
  },
  {
    level: 'subprocess',
    letter: 'c',
    title: '子进程 + Node 权限模型',
    notice: SUBPROCESS_ISOLATION_NOTICE,
    recommended: false,
  },
  {
    level: 'block',
    letter: 'd',
    title: '阻断代码',
    notice: BLOCK_ISOLATION_NOTICE,
    recommended: false,
  },
]

/** 某个级别的如实说明：从 ISOLATION_OPTIONS 派生，不在 switch 里再抄一遍。 */
export function isolationNotice(level: IsolationLevel): string {
  const option = ISOLATION_OPTIONS.find((item) => item.level === level)
  if (option === undefined) throw new Error(`未知隔离级别：${String(level)}`)
  return option.notice
}

/** 保存下来的一条选择：内容哈希 + 级别。 */
export interface IsolationRecord {
  readonly hash: string
  readonly level: IsolationLevel
}

/** 包 id → 上次的选择。 */
export type IsolationBook = Readonly<Record<string, IsolationRecord>>

/** 弹窗要不要再问：没有记录、或包内容哈希变了。 */
export interface IsolationLookup {
  readonly level: IsolationLevel
  readonly needsPrompt: boolean
  /** 有旧记录但哈希不同：弹窗要说明「新版本重新选择」。 */
  readonly changed: boolean
}

/**
 * 查一个包当前该用哪级：
 * - 没有记录：默认 worker，仍要询问；
 * - 哈希一致：沿用保存的选择，不再询问；
 * - 哈希不同：默认 worker，重新询问（旧的确认不能代表新内容）。
 */
export function isolationFor(book: IsolationBook, packId: string, hash: string): IsolationLookup {
  // 包 id 可以叫 constructor：只看自有键，否则空表会查到原型上的函数。
  const record = Object.hasOwn(book, packId) ? book[packId] : undefined
  if (record === undefined) return { level: DEFAULT_ISOLATION_LEVEL, needsPrompt: true, changed: false }
  if (record.hash === hash) return { level: record.level, needsPrompt: false, changed: false }
  return { level: DEFAULT_ISOLATION_LEVEL, needsPrompt: true, changed: true }
}

/** 记下选择（返回新表，不改入参）。 */
export function recordIsolation(
  book: IsolationBook,
  packId: string,
  hash: string,
  level: IsolationLevel,
): IsolationBook {
  return { ...book, [packId]: { hash, level } }
}

/**
 * 从落盘 JSON 读出选择表：只收形状正确的条目，坏条目丢弃。
 * 权限/隔离确认是安全相关的，读不懂就当作没选过（重新询问），不当成已确认。
 */
export function parseIsolationBook(value: unknown): IsolationBook {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, IsolationRecord> = {}
  for (const [packId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    if (typeof record['hash'] !== 'string' || record['hash'] === '') continue
    if (!isIsolationLevel(record['level'])) continue
    out[packId] = { hash: record['hash'], level: record['level'] }
  }
  return out
}
