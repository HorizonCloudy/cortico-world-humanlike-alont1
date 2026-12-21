/**
 * 声明式数据集合的壳侧通用管理（#60）：按 #48 的五词作用域存取、分页、导出、删除与保留期。
 *
 * 存储（只落壳自己的持久层，不碰 worlds.<id> 部署配置，也不依赖宿主 storage）：
 * - 命名空间是 `<dataDir>/humanlike-remake/collections/<包>/<模块>`（World id 开头的路径）；
 * - 每个集合一份索引 `collection-<name>-index`（行键 → 作用域、时刻、字节数），
 *   每行一份值 `collection-<name>-<key>`；
 * - key = sha256(`collection-row/v1\0<集合名>\0<行 id>`) 的前 24 位十六进制：
 *   文件名不含作用域 id，也不含行内容；行 id 由壳生成（16 位十六进制），包与模型都不能指定；
 * - 原始作用域只作为值 / 索引里的字段保存，列表、导出与删除都先过 decideScope 再回显；
 * - 文件带 RecordIntegrity 的 HMAC（索引整份、行连作用域与字段）：坏签名、坏形状整份拒绝，
 *   不静默当空，也不把坏行当成合法行；
 * - 保留期在读取 / 导出时判定；只有 `sweep` 会真的删过期行，过期文件不保证已从磁盘消失
 *   （文档不得写「过期即删」）。
 *
 * 上限（六项硬上限，包只能降低）：
 * - 每集合行数、每行字节、每包总量、索引条数、单页条数、导出总量；
 * - 每包用量由调用方注入（World 扫目录；测试给假计数）：本文件不拼路径扫描，
 *   也不把「包总量」悄悄降成「单集合总量」。
 *
 * 删除与导出纳入 #48：
 * - 删除先记墓碑（HMAC，不含明文），再删索引，最后删值：最坏留下孤儿值，绝不留悬空索引；
 * - 墓碑记不下（无密钥 / 被改 / 截断）时先不删，返回可再试的原因；
 * - 导出先构造导出清单（段范围不得比上限宽），再由面板写 export-audit（只记元数据）。
 *
 * 并发：writeJsonFile 只保证单次写原子，读改写没有锁。面板 RPC 与工具调用都在同一进程里
 * 同步执行，本文件按「后写覆盖、内容相同即幂等」处理；索引在值之后写。
 * dataDir 是部署级共享目录，文件隔离靠命名空间，不声称跨进程锁。
 */
import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  COLLECTION_DEFAULT_PAGE_SIZE,
  COLLECTION_TEMPLATE_REF,
  PACK_ID_PATTERN,
  buildScopeExportManifest,
  checkCollectionRow,
  collectionLimitsOf,
  collectionRowBytes,
  decideScope,
  formatScope,
  parseScope,
  parseScopeObject,
  resolveStateValue,
  scopeLabel,
  type CollectionDeclaration,
  type CollectionLimits,
  type CollectionOperation,
  type CollectionRow,
  type CollectionValueSpec,
  type RuleCollectionAction,
  type ScopeAction,
  type ScopeDecision,
  type ScopeDescriptor,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import { deletionRefusals, type DataPlanePort } from './data-plane.ts'
import { integrityError, type RecordIntegrity } from './integrity.ts'
import type { ImplementationState } from './state.ts'
import { isRecord, stableJson } from './util.ts'

/** 面板 id；webUi 声明与 webui/client.js 共用。 */
export const COLLECTIONS_PANEL = 'collections'

/** 索引格式版本。 */
export const COLLECTION_INDEX_VERSION = 1

/** 行载荷格式版本。 */
export const COLLECTION_ROW_VERSION = 1

/** 行键哈希的长度（十六进制字符）。 */
export const COLLECTION_KEY_HASH_LENGTH = 24

const DAY_MS = 86_400_000

/* ── 形状 ───────────────────────────────────────────────────────── */

/** 一条声明绑定到它的模块：集合名只在模块命名空间内唯一。 */
export interface CollectionBinding {
  readonly moduleId: string
  readonly declaration: CollectionDeclaration
}

/** 索引的一条：行键、行 id、原始作用域、写入时刻与字节数（不含行内容）。 */
export interface CollectionIndexEntry {
  readonly key: string
  readonly id: string
  readonly scope: ScopeDescriptor
  readonly at: number
  readonly bytes: number
}

/** 面板 / 导出用的一行（值已过范围判定）。 */
export interface CollectionRowView {
  readonly id: string
  readonly fields: CollectionRow
  readonly scope: ScopeDescriptor
  readonly scopeLabel: string
  readonly at: number
}

/** 读一行的结果：区分「没有」与「有但不可见」，不可见不带字段。 */
export type CollectionRowRead =
  | { readonly kind: 'missing'; readonly reason?: string }
  | { readonly kind: 'stored'; readonly visible: false; readonly at: number; readonly reason: string }
  | { readonly kind: 'stored'; readonly visible: true; readonly row: CollectionRowView }

/** 一页：行、下一页游标（没有更多就不给）与本次检查过的索引条数。 */
export interface CollectionPage {
  readonly rows: readonly CollectionRowView[]
  readonly nextCursor?: string
  readonly scanned: number
  readonly hasMore: boolean
}

/** 包的用量：行数（保守上界：所有行文件）与字节数（所有文件大小之和）。 */
export interface CollectionUsage {
  readonly rows: number
  readonly bytes: number
}

/** 用量读取器：World 扫目录；单测给假计数。 */
export type CollectionUsageReader = () => CollectionUsage

/** 导出的一段：集合与它导出的行。 */
export interface CollectionExportSection {
  readonly module: string
  readonly collection: string
  readonly rows: readonly CollectionRowView[]
}

/** 导出结果：行、字节数与是否被导出上限截断。 */
export interface CollectionExportResult {
  readonly sections: readonly CollectionExportSection[]
  readonly bytes: number
  readonly truncated: boolean
  readonly reason?: string
}

export interface DeclarativeCollectionOptions {
  readonly packId: string
  readonly moduleId: string
  readonly declarations: readonly CollectionDeclaration[]
  readonly state: ImplementationState
  readonly request: ScopeDescriptor
  readonly dataPlane?: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly now: number
  /** 包级保留期兜底（面板 fields.yaml 的 retentionDays）；声明自己的保留期优先。 */
  readonly retentionDays?: number
  /** 本包当前用量（行数上界与字节数）。 */
  readonly usage: CollectionUsageReader
  /** 来源标签：写进行封装，导出时能说清依据。 */
  readonly sources?: readonly string[]
  /** 行 id 生成器；缺省随机 8 字节。测试可以注入确定性序列。 */
  readonly newId?: () => string
  /**
   * 允许动包级行。只有面板显式 confirmPack 时才给 true。
   * 判据按「这一行的范围」算，所以窄请求不能顺手改包级数据。
   */
  readonly allowPackLevel?: boolean
}

interface CollectionIndexFile {
  version: typeof COLLECTION_INDEX_VERSION
  entries: CollectionIndexEntry[]
  mac?: string
}

interface CollectionRowFile {
  version: typeof COLLECTION_ROW_VERSION
  id: string
  scope: ScopeDescriptor
  sources: string[]
  at: number
  fields: CollectionRow
  mac?: string
}

const badArchive = (reason: string): Error => new Error(`集合存档不可用：${reason}`)

const sameScope = (a: ScopeDescriptor, b: ScopeDescriptor): boolean =>
  formatScope(a) === formatScope(b)

const isPackLevelScope = (scope: ScopeDescriptor): boolean =>
  scope.location === undefined && scope.session === undefined && scope.subject === undefined

/** 拒绝原因只带规则名，不回显作用域里的任何 id。 */
function safeReason(decision: ScopeDecision): string {
  return decision.allowed ? '按作用域不可见' : `按作用域不可见（${decision.rule}）`
}

/* ── 文件名与键 ─────────────────────────────────────────────────── */

/** 行键：集合名 + 行 id 的 sha256 前缀；不含作用域，也不含行内容。 */
export function collectionRowKey(collectionName: string, id: string): string {
  return createHash('sha256')
    .update(`collection-row/v1\u0000${collectionName}\u0000${id}`)
    .digest('hex')
    .slice(0, COLLECTION_KEY_HASH_LENGTH)
}

/** 索引文件名：只含集合名。 */
export function collectionIndexName(collectionName: string): string {
  return `collection-${collectionName}-index`
}

/** 行文件名：集合名 + 行键（不拼作用域 id）。 */
export function collectionValueName(collectionName: string, key: string): string {
  return `collection-${collectionName}-${key}`
}

/** 墓碑用的稳定 id：包/模块/集合/行键，只进 HMAC，不落明文。 */
export function collectionTombstoneId(
  packId: string,
  moduleId: string,
  collectionName: string,
  key: string,
): string {
  return `collection:${packId}:${moduleId}:${collectionName}:${key}`
}

/** 行 id：壳生成的 16 位十六进制。 */
export function newCollectionRowId(): string {
  return randomBytes(8).toString('hex')
}

/**
 * 扫本包集合目录得到用量：行数按行文件名计（保守上界，含孤儿值），字节数按文件大小求和。
 * 目录不存在是 0；读目录失败如实抛错，不把不可读当成空。
 */
export function scanCollectionUsage(rootDir: string, packId: string): CollectionUsage {
  if (!PACK_ID_PATTERN.test(packId)) throw new Error(`包 id 不合法：${JSON.stringify(packId)}`)
  let rows = 0
  let bytes = 0
  const walk = (current: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        bytes += statSync(full).size
      } catch (error) {
        // 扫描与写入并发时文件可能刚好消失：跳过，不把它当成 0 字节之外的结论。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (
        entry.name.startsWith('collection-') &&
        !entry.name.endsWith('-index.json') &&
        /^collection-[a-z0-9._-]+-[0-9a-f]{24}\.json$/.test(entry.name)
      ) {
        rows += 1
      }
    }
  }
  walk(join(rootDir, packId))
  return { rows, bytes }
}

/* ── 游标 ───────────────────────────────────────────────────────── */

interface CursorBody {
  readonly v: 1
  readonly at: number
  readonly key: string
}

/** 游标是不透明串：base64url 的 {v, at, key}，只有行键与时刻，不含作用域或内容。 */
export function encodeCollectionCursor(entry: { at: number; key: string }): string {
  const body: CursorBody = { v: 1, at: entry.at, key: entry.key }
  return Buffer.from(JSON.stringify(body), 'utf8').toString('base64url')
}

/** 解游标：形状不对就拒绝（不猜、不从第一页重来）。 */
export function decodeCollectionCursor(raw: string): CursorBody {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new Error('cursor 不是本壳生成的游标')
  }
  if (!isRecord(parsed) || parsed['v'] !== 1) throw new Error('cursor 版本不受支持')
  const at = parsed['at']
  const key = parsed['key']
  if (typeof at !== 'number' || !Number.isFinite(at)) throw new Error('cursor 的时刻不合法')
  if (typeof key !== 'string' || !/^[0-9a-f]{24}$/.test(key)) throw new Error('cursor 的行键不合法')
  return { v: 1, at, key }
}

/* ── 存储 ───────────────────────────────────────────────────────── */

export class DeclarativeCollectionStore {
  private readonly options: DeclarativeCollectionOptions

  constructor(options: DeclarativeCollectionOptions) {
    this.options = options
  }

  get request(): ScopeDescriptor {
    return this.options.request
  }

  declarationOf(name: string): CollectionDeclaration {
    const declaration = this.options.declarations.find((item) => item.name === name)
    if (declaration === undefined) {
      throw new Error(`模块 ${this.options.moduleId} 没有声明集合：${name}`)
    }
    return declaration
  }

  limitsOf(declaration: CollectionDeclaration): CollectionLimits {
    return collectionLimitsOf(declaration)
  }

  private requireOperation(declaration: CollectionDeclaration, op: CollectionOperation): void {
    if (!declaration.operations.includes(op)) {
      throw new Error(`集合 ${declaration.name} 没有允许操作 ${op}（允许：${declaration.operations.join('、')}）`)
    }
  }

  private retentionOf(declaration: CollectionDeclaration): number | undefined {
    return declaration.retentionDays ?? this.options.retentionDays
  }

  private decide(
    declaration: CollectionDeclaration,
    dataScope: ScopeDescriptor,
    action: ScopeAction,
    extra: {
      readonly id?: string
      readonly at?: number
      readonly fields?: unknown
      readonly packLevel?: boolean
      readonly tombstone?: boolean
    } = {},
  ): ScopeDecision {
    const retentionDays = this.retentionOf(declaration)
    const tombstone =
      extra.tombstone === true
        ? {
            id: collectionTombstoneId(
              this.options.packId,
              this.options.moduleId,
              declaration.name,
              collectionRowKey(declaration.name, extra.id ?? ''),
            ),
            text: stableJson(extra.fields ?? null),
            scope: dataScope,
          }
        : undefined
    if (this.options.dataPlane !== undefined) {
      return this.options.dataPlane.decide(this.options.request, dataScope, action, {
        ...(extra.at === undefined ? {} : { dataAt: extra.at }),
        ...(retentionDays === undefined ? {} : { retentionDays }),
        ...(tombstone === undefined ? {} : { tombstone }),
        ...(extra.packLevel === true ? { packLevel: true } : {}),
      })
    }
    return decideScope(dataScope, this.options.request, {
      action,
      now: this.options.now,
      ...(extra.at === undefined ? {} : { dataAt: extra.at }),
      ...(retentionDays === undefined ? {} : { retentionDays }),
      ...(extra.packLevel === true ? { packLevel: true } : {}),
    })
  }

  private nextId(declaration: CollectionDeclaration): string {
    const generator = this.options.newId ?? newCollectionRowId
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = generator()
      if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('行 id 生成器返回了不合法的 id')
      const key = collectionRowKey(declaration.name, id)
      if (this.options.state.read(collectionValueName(declaration.name, key)) === undefined) {
        return id
      }
    }
    throw new Error('行 id 连续冲突：检查 id 生成器')
  }

  /* ── 索引 ── */

  /** 索引：缺失是空表；坏档整份拒绝（不当空）。 */
  readIndex(declaration: CollectionDeclaration): CollectionIndexEntry[] {
    const name = collectionIndexName(declaration.name)
    const raw = this.options.state.read(name)
    if (raw === undefined) return []
    if (!isRecord(raw)) throw badArchive(`${name} 顶层必须是对象`)
    if (raw['version'] !== COLLECTION_INDEX_VERSION) {
      throw badArchive(`${name} 的版本不受支持：${String(raw['version'])}`)
    }
    const rawEntries = raw['entries']
    if (!Array.isArray(rawEntries)) throw badArchive(`${name} 的 entries 必须是数组`)
    if (this.options.integrity !== undefined) {
      const verdict = this.options.integrity.verify(raw)
      if (verdict === 'invalid') {
        throw badArchive(integrityError(`${name} 的签名不符（文件被改过）`, '从备份恢复；或重置这个集合'))
      }
      if (verdict === 'missing' && rawEntries.length > 0) {
        throw badArchive(integrityError(`${name} 没有签名`, '从备份恢复；或重置这个集合'))
      }
    }
    const entries: CollectionIndexEntry[] = []
    const keys = new Set<string>()
    for (const item of rawEntries) {
      if (!isRecord(item)) throw badArchive(`${name} 里有损坏的条目：整份拒绝`)
      const key = item['key']
      const id = item['id']
      const at = item['at']
      const bytes = item['bytes']
      const parsed = parseScopeObject(item['scope'])
      if (typeof key !== 'string' || !/^[0-9a-f]{24}$/.test(key)) {
        throw badArchive(`${name} 里有不合法的行键：${String(key)}`)
      }
      if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
        throw badArchive(`${name} 里有不合法的行 id：${String(id)}`)
      }
      if (key !== collectionRowKey(declaration.name, id)) {
        throw badArchive(`${name} 里的行键与行 id 不符：${id}`)
      }
      if (typeof at !== 'number' || !Number.isFinite(at)) {
        throw badArchive(`${name} 里的时刻不合法：${String(at)}`)
      }
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
        throw badArchive(`${name} 里的字节数不合法：${String(bytes)}`)
      }
      if (!parsed.ok) throw badArchive(`${name} 里的作用域不合法：${parsed.reason}`)
      if (parsed.scope.pack !== this.options.packId) {
        throw badArchive(`${name} 里的作用域属于别的包：${parsed.scope.pack}`)
      }
      if (keys.has(key)) throw badArchive(`${name} 里的行键重复：${key}`)
      keys.add(key)
      entries.push({ key, id, scope: parsed.scope, at, bytes })
    }
    return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }

  private writeIndex(declaration: CollectionDeclaration, entries: readonly CollectionIndexEntry[]): void {
    const body: CollectionIndexFile = {
      version: COLLECTION_INDEX_VERSION,
      entries: [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    }
    const value = this.options.integrity === undefined ? body : this.options.integrity.sign({ ...body })
    this.options.state.write(collectionIndexName(declaration.name), value)
  }

  private dropIndexEntry(declaration: CollectionDeclaration, key: string): void {
    const entries = this.readIndex(declaration).filter((entry) => entry.key !== key)
    this.writeIndex(declaration, entries)
  }

  /* ── 行 ── */

  /**
   * 严格读一行：版本、id、作用域、字段与 HMAC 都核。
   * 文件不存在才返回 undefined；坏档抛错（不当成空行）。
   */
  private rowFileOf(
    declaration: CollectionDeclaration,
    key: string,
    expected: { readonly id?: string; readonly scope?: ScopeDescriptor },
  ): CollectionRowFile | undefined {
    const name = collectionValueName(declaration.name, key)
    const raw = this.options.state.read(name)
    if (raw === undefined) return undefined
    if (!isRecord(raw) || raw['version'] !== COLLECTION_ROW_VERSION) {
      throw badArchive(`${name} 不是行封装（版本不对或不是对象）`)
    }
    const id = raw['id']
    if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
      throw badArchive(`${name} 的行 id 不合法`)
    }
    if (expected.id !== undefined && id !== expected.id) {
      throw badArchive(`${name} 的行 id 与请求不符`)
    }
    const parsedScope = parseScopeObject(raw['scope'])
    if (!parsedScope.ok) throw badArchive(`${name} 的作用域不合法：${parsedScope.reason}`)
    if (parsedScope.scope.pack !== this.options.packId) {
      throw badArchive(`${name} 的作用域属于别的包：${parsedScope.scope.pack}`)
    }
    if (expected.scope !== undefined && !sameScope(parsedScope.scope, expected.scope)) {
      throw badArchive(`${name} 的作用域与索引不符`)
    }
    const at = raw['at']
    if (typeof at !== 'number' || !Number.isFinite(at)) throw badArchive(`${name} 的写入时刻不合法`)
    const checked = checkCollectionRow(declaration, raw['fields'])
    if (!checked.ok) {
      throw badArchive(`${name} 的字段不合法：${checked.problems.join('；')}`)
    }
    const sources = Array.isArray(raw['sources'])
      ? raw['sources'].filter((item): item is string => typeof item === 'string')
      : []
    const row: CollectionRowFile = {
      version: COLLECTION_ROW_VERSION,
      id,
      scope: parsedScope.scope,
      sources,
      at,
      fields: checked.value,
      ...(typeof raw['mac'] === 'string' ? { mac: raw['mac'] } : {}),
    }
    if (this.options.integrity !== undefined) {
      const { mac, ...body } = row
      const verdict = this.options.integrity.verify({ ...body, ...(mac === undefined ? {} : { mac }) })
      if (verdict === 'missing') {
        throw badArchive(integrityError(`${name} 没有签名`, '从备份恢复；或删掉这一行后重新添加'))
      }
      if (verdict !== 'ok') {
        throw badArchive(integrityError(`${name} 的签名不符（文件被改过）`, '从备份恢复；或删掉这一行后重新添加'))
      }
    }
    return row
  }

  private writeRowFile(
    declaration: CollectionDeclaration,
    key: string,
    row: Omit<CollectionRowFile, 'version' | 'mac'>,
  ): void {
    const body: CollectionRowFile = {
      version: COLLECTION_ROW_VERSION,
      id: row.id,
      scope: row.scope,
      sources: row.sources,
      at: row.at,
      fields: row.fields,
    }
    const value = this.options.integrity === undefined ? body : this.options.integrity.sign({ ...body })
    this.options.state.write(collectionValueName(declaration.name, key), value)
  }

  private viewOf(row: CollectionRowFile): CollectionRowView {
    return {
      id: row.id,
      fields: row.fields,
      scope: row.scope,
      scopeLabel: scopeLabel(row.scope),
      at: row.at,
    }
  }

  /* ── 增删查改 ── */

  /**
   * 增一行：字段校验 → 六项上限 → 写判定 → 写值 → 写索引。
   * 索引在值之后写：最坏留下孤儿值，不会出现指向空文件的索引。
   */
  add(name: string, rawFields: unknown): CollectionRowView {
    const declaration = this.declarationOf(name)
    this.requireOperation(declaration, 'add')
    const checked = checkCollectionRow(declaration, rawFields)
    if (!checked.ok) throw new Error(`字段不合法：${checked.problems.join('；')}`)
    const fields = checked.value
    const bytes = collectionRowBytes(fields)
    const limits = this.limitsOf(declaration)
    if (bytes > limits.maxRowBytes) {
      throw new Error(`这一行 ${bytes} 字节，超过上限 ${limits.maxRowBytes}`)
    }
    const index = this.readIndex(declaration)
    if (index.length >= limits.maxRows) {
      throw new Error(`集合 ${name} 已到 ${limits.maxRows} 行上限`)
    }
    const usage = this.options.usage()
    if (usage.rows >= limits.maxIndexEntries) {
      throw new Error(`本包索引条数已到上限 ${limits.maxIndexEntries}`)
    }
    if (usage.bytes + bytes > limits.maxTotalBytes) {
      throw new Error(`本包集合总量将超过上限 ${limits.maxTotalBytes} 字节`)
    }

    const id = this.nextId(declaration)
    const key = collectionRowKey(name, id)
    const scope = { ...this.options.request }
    const packLevel = isPackLevelScope(scope)
    const confirmed = this.packLevelBlocked(scope)
    if (confirmed !== undefined) throw new Error(`写集合被拒：${confirmed}`)
    const decision = this.decide(declaration, scope, 'write', {
      id,
      fields,
      packLevel,
      tombstone: true,
    })
    if (!decision.allowed) throw new Error(`写集合被拒：${safeReason(decision)}`)

    const at = this.options.now
    this.writeRowFile(declaration, key, {
      id,
      scope,
      sources: [...new Set(this.options.sources ?? ['declarative-collection'])].sort(),
      at,
      fields,
    })
    this.writeIndex(declaration, [...index, { key, id, scope, at, bytes }])
    return { id, fields, scope, scopeLabel: scopeLabel(scope), at }
  }

  /** 读一行：单条读只碰这一个值文件，不读整份索引。 */
  read(name: string, id: string): CollectionRowRead {
    const declaration = this.declarationOf(name)
    this.requireOperation(declaration, 'get')
    if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('id 必须是 16 位十六进制行 id')
    const key = collectionRowKey(name, id)
    const row = this.rowFileOf(declaration, key, { id })
    if (row === undefined) {
      const decision = this.decide(declaration, this.options.request, 'read', { id, tombstone: true })
      return decision.allowed ? { kind: 'missing' } : { kind: 'missing', reason: safeReason(decision) }
    }
    const packLevel = isPackLevelScope(row.scope)
    const decision = this.decide(declaration, row.scope, 'read', {
      id,
      at: row.at,
      fields: row.fields,
      packLevel,
      tombstone: true,
    })
    if (!decision.allowed) {
      return { kind: 'stored', visible: false, at: row.at, reason: safeReason(decision) }
    }
    return { kind: 'stored', visible: true, row: this.viewOf(row) }
  }

  /** 改一行：作用域不跟着改（行不会因为一次更新换范围）。 */
  update(name: string, id: string, patch: unknown): CollectionRowView {
    const declaration = this.declarationOf(name)
    this.requireOperation(declaration, 'update')
    if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('id 必须是 16 位十六进制行 id')
    if (!isRecord(patch)) throw new Error('value 必须是对象')
    const key = collectionRowKey(name, id)
    const row = this.rowFileOf(declaration, key, { id })
    if (row === undefined) throw new Error(`集合 ${name} 里没有这一行：${id}`)
    const merged: Record<string, unknown> = { ...row.fields, ...patch }
    const checked = checkCollectionRow(declaration, merged)
    if (!checked.ok) throw new Error(`字段不合法：${checked.problems.join('；')}`)
    const fields = checked.value
    const bytes = collectionRowBytes(fields)
    const limits = this.limitsOf(declaration)
    if (bytes > limits.maxRowBytes) {
      throw new Error(`这一行 ${bytes} 字节，超过上限 ${limits.maxRowBytes}`)
    }
    const oldBytes = collectionRowBytes(row.fields)
    const usage = this.options.usage()
    if (usage.bytes - oldBytes + bytes > limits.maxTotalBytes) {
      throw new Error(`本包集合总量将超过上限 ${limits.maxTotalBytes} 字节`)
    }
    const packLevel = isPackLevelScope(row.scope)
    const confirmed = this.packLevelBlocked(row.scope)
    if (confirmed !== undefined) throw new Error(`改集合被拒：${confirmed}`)
    const decision = this.decide(declaration, row.scope, 'write', {
      id,
      at: row.at,
      fields,
      packLevel,
      tombstone: true,
    })
    if (!decision.allowed) throw new Error(`改集合被拒：${safeReason(decision)}`)

    const at = this.options.now
    this.writeRowFile(declaration, key, {
      id,
      scope: row.scope,
      sources: row.sources,
      at,
      fields,
    })
    const index = this.readIndex(declaration).filter((entry) => entry.key !== key)
    index.push({ key, id, scope: row.scope, at, bytes })
    this.writeIndex(declaration, index)
    return { id, fields, scope: row.scope, scopeLabel: scopeLabel(row.scope), at }
  }

  /**
   * 删一行：先记墓碑（正文只进 HMAC），再删索引，最后删值。
   * 墓碑不可用时先不删：宁可留着可再试，也不让备份把已删内容复活。
   */
  remove(name: string, id: string): { removed: boolean; reason?: string } {
    const declaration = this.declarationOf(name)
    this.requireOperation(declaration, 'remove')
    if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('id 必须是 16 位十六进制行 id')
    const key = collectionRowKey(name, id)
    const row = this.rowFileOf(declaration, key, { id })
    if (row === undefined) {
      const index = this.readIndex(declaration)
      if (index.some((entry) => entry.key === key)) this.dropIndexEntry(declaration, key)
      return { removed: false, reason: '这一行已经不在存档里（索引已清理）' }
    }
    const packLevel = isPackLevelScope(row.scope)
    const confirmed = this.packLevelBlocked(row.scope)
    if (confirmed !== undefined) return { removed: false, reason: confirmed }
    const decision = this.decide(declaration, row.scope, 'delete', {
      id,
      at: row.at,
      fields: row.fields,
      packLevel,
    })
    if (!decision.allowed) return { removed: false, reason: safeReason(decision) }

    const gate = this.options.dataPlane?.suppression?.restoreGate()
    if (gate !== undefined && !gate.ok) {
      return { removed: false, reason: `墓碑不可用，先不删：${gate.reason}` }
    }
    const deletion = this.options.dataPlane?.deletion
    if (deletion !== undefined) {
      const report = deletion.onDelete({
        records: [
          {
            id: collectionTombstoneId(this.options.packId, this.options.moduleId, name, key),
            text: stableJson(row.fields),
            scope: row.scope,
          },
        ],
        scope: row.scope,
      })
      // 同上：墓碑没记下就不删行，留着可再试。
      if (report !== undefined && report.tombstones < 1) {
        return { removed: false, reason: `墓碑没记下，先不删：${deletionRefusals(report) ?? '未知原因'}` }
      }
    }
    // 先删索引再删值：中途失败最坏留下孤儿值（墓碑已压着它），不会留下悬空索引。
    this.dropIndexEntry(declaration, key)
    const remove = this.options.state.remove
    if (remove === undefined) throw new Error('当前集合存储不支持删除')
    remove.call(this.options.state, collectionValueName(name, key))
    return { removed: true }
  }

  /**
   * 分页列出一页：按写入时刻倒序、行键升序；每行都过读判定。
   * limit 取「请求值、声明上限、硬上限」的最小值；cursor 只推进位置，不重放已看过的页。
   */
  page(
    name: string,
    query: { readonly cursor?: string; readonly limit?: number; readonly search?: string } = {},
  ): CollectionPage {
    const declaration = this.declarationOf(name)
    this.requireOperation(declaration, 'list')
    const limits = this.limitsOf(declaration)
    const requested = query.limit ?? COLLECTION_DEFAULT_PAGE_SIZE
    if (!Number.isInteger(requested) || requested < 1) throw new Error('limit 必须是正整数')
    const limit = Math.min(requested, limits.maxPageSize)
    const cursor = query.cursor === undefined ? undefined : decodeCollectionCursor(query.cursor)
    const search = query.search?.trim().toLowerCase() ?? ''
    const entries = [...this.readIndex(declaration)].sort(
      (a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    )
    const rows: CollectionRowView[] = []
    let scanned = 0
    let hasMore = false
    let lastIncluded: CollectionIndexEntry | undefined
    for (const entry of entries) {
      if (
        cursor !== undefined &&
        !(entry.at < cursor.at || (entry.at === cursor.at && entry.key > cursor.key))
      ) {
        continue
      }
      scanned += 1
      const row = this.rowFileOf(declaration, entry.key, { id: entry.id, scope: entry.scope })
      if (row === undefined) {
        throw badArchive(`索引指向的行文件不存在：${collectionValueName(name, entry.key)}`)
      }
      const decision = this.decide(declaration, row.scope, 'read', {
        id: row.id,
        at: row.at,
        fields: row.fields,
        packLevel: isPackLevelScope(row.scope),
        tombstone: true,
      })
      if (!decision.allowed) continue
      if (search !== '') {
        const haystack = Object.values(row.fields).map((value) => String(value).toLowerCase()).join('\n')
        if (!haystack.includes(search)) continue
      }
      if (rows.length >= limit) {
        hasMore = true
        break
      }
      rows.push(this.viewOf(row))
      lastIncluded = entry
    }
    const nextCursor =
      hasMore && lastIncluded !== undefined
        ? encodeCollectionCursor({ at: lastIncluded.at, key: lastIncluded.key })
        : undefined
    return {
      rows,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      scanned,
      hasMore,
    }
  }

  /**
   * 导出一段：逐行过 export 判定，并按导出上限截断（截断如实标记，不静默丢）。
   * 清单与审计由面板做；本方法只给行与字节数。
   */
  exportAll(maxBytes: number): CollectionExportResult {
    const sections: CollectionExportSection[] = []
    let bytes = 0
    let truncated = false
    for (const declaration of this.options.declarations) {
      const rows: CollectionRowView[] = []
      for (const entry of this.readIndex(declaration)) {
        const row = this.rowFileOf(declaration, entry.key, { id: entry.id, scope: entry.scope })
        if (row === undefined) {
          throw badArchive(`索引指向的行文件不存在：${collectionValueName(declaration.name, entry.key)}`)
        }
        const decision = this.decide(declaration, row.scope, 'export', {
          id: row.id,
          at: row.at,
          fields: row.fields,
          packLevel: isPackLevelScope(row.scope),
          tombstone: true,
        })
        if (!decision.allowed) continue
        const size = collectionRowBytes(row.fields)
        if (bytes + size > maxBytes) {
          truncated = true
          break
        }
        bytes += size
        rows.push(this.viewOf(row))
      }
      if (rows.length > 0) sections.push({ module: this.options.moduleId, collection: declaration.name, rows })
      if (truncated) break
    }
    return {
      sections,
      bytes,
      truncated,
      ...(truncated
        ? { reason: `导出达到上限 ${maxBytes} 字节：缩小范围或先清理，未导出的部分不在这里` }
        : {}),
    }
  }

  /** 包级行只在调用方显式确认后才动；返回原因即拒绝。 */
  private packLevelBlocked(scope: ScopeDescriptor): string | undefined {
    return isPackLevelScope(scope) && this.options.allowPackLevel !== true
      ? '包级数据要显式确认（confirmPack）后才改'
      : undefined
  }

  /**
   * 保留期清理：只删已过期、且本次请求范围能删的行；返回删掉的条数。
   * 范围外与未确认的包级行留在索引里，不清。坏行抛出时没处理到的条目原样留着：
   * 宁可留孤儿值，也不留悬空索引（悬空索引会让整页读与导出直接抛错）。
   */
  sweep(): number {
    let removed = 0
    for (const declaration of this.options.declarations) {
      const retentionDays = this.retentionOf(declaration)
      if (retentionDays === undefined) continue
      const cutoff = this.options.now - retentionDays * DAY_MS
      const entries = this.readIndex(declaration)
      const kept: CollectionIndexEntry[] = []
      let changed = false
      let cursor = 0
      try {
        for (; cursor < entries.length; cursor += 1) {
          const entry = entries[cursor]!
          const row = this.rowFileOf(declaration, entry.key, { id: entry.id, scope: entry.scope })
          // 以行里的时刻为准：索引与值不同步时（写索引失败）不提前清掉新值。
          const at = row?.at ?? entry.at
          if (at >= cutoff) {
            kept.push(entry)
            continue
          }
          const scope = row?.scope ?? entry.scope
          if (this.packLevelBlocked(scope) !== undefined) {
            kept.push(entry)
            continue
          }
          // 清理是保留期机制本身：不传 at，免得保留期挡住自己的清理；作用域/主体仍照判。
          const decision = this.decide(declaration, scope, 'delete', {
            id: entry.id,
            ...(row === undefined ? {} : { fields: row.fields }),
            packLevel: isPackLevelScope(scope),
          })
          if (!decision.allowed) {
            kept.push(entry)
            continue
          }
          changed = true
          if (row !== undefined) {
            const remove = this.options.state.remove
            if (remove === undefined) throw new Error('当前集合存储不支持删除')
            remove.call(this.options.state, collectionValueName(declaration.name, entry.key))
            removed += 1
          }
        }
      } finally {
        for (; cursor < entries.length; cursor += 1) kept.push(entries[cursor]!)
        if (changed) this.writeIndex(declaration, kept)
      }
    }
    return removed
  }
}

/* ── 集合动作（#53 / #54） ─────────────────────────────────────── */

/** 动作执行时的上下文：工具入参与当前状态快照。 */
export interface CollectionActionContext {
  readonly args?: Readonly<Record<string, unknown>>
  readonly states: Readonly<Record<string, unknown>>
  readonly stateDeclarations: ReadonlyMap<string, StateDeclaration>
}

/** 动作执行结果：成功带一行回执文本；失败给不泄露作用域 id 的原因。 */
export type CollectionActionOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string }

/** 集合动作端口：由壳注入 #53 执行器；纯解释器只排计划。 */
export interface CollectionActionPort {
  run(action: RuleCollectionAction, context: CollectionActionContext): CollectionActionOutcome
}

/** 单行回显的字符上限：回执里不塞整行大字段。 */
export const COLLECTION_RECEIPT_ROW_MAX = 160
/** 一次 get / list 回显的最大行数。 */
export const COLLECTION_RECEIPT_ROWS_MAX = 5

const valueText = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)

function truncate(value: string, max: number): string {
  const chars = [...value]
  return chars.length <= max ? value : `${chars.slice(0, max).join('')}…（已截断）`
}

/** 解析一个值规格：字面量原样；input / state / template 从上下文取。 */
export function resolveCollectionValueSpec(
  spec: CollectionValueSpec,
  context: CollectionActionContext,
): unknown {
  if (!isRecord(spec)) return spec
  if ('input' in spec) {
    const name = spec.input
    if (context.args === undefined || !Object.hasOwn(context.args, name)) {
      throw new Error(`工具输入缺少参数：${name}`)
    }
    return context.args[name]
  }
  if ('state' in spec) {
    const name = spec.state
    const declaration = context.stateDeclarations.get(name)
    if (declaration === undefined) throw new Error(`状态未声明：${name}`)
    return resolveStateValue(declaration, context.states[name]).value
  }
  const text = spec.template
  return text.replace(COLLECTION_TEMPLATE_REF, (whole, kind: string, name: string) => {
    if (kind === 'state') {
      const declaration = context.stateDeclarations.get(name)
      if (declaration === undefined) return whole
      return valueText(resolveStateValue(declaration, context.states[name]).value)
    }
    if (context.args === undefined || !Object.hasOwn(context.args, name)) return whole
    return valueText(context.args[name])
  })
}

/** 把一次集合动作绑到存储：解析规格、校验、执行，并把结果收成有上限的回执行。 */
export function collectionActionPortOf(store: DeclarativeCollectionStore): CollectionActionPort {
  const describeRow = (row: CollectionRowView): string =>
    `${row.id}@${row.scopeLabel} ${truncate(JSON.stringify(row.fields), COLLECTION_RECEIPT_ROW_MAX)}`

  return {
    run: (action, context) => {
      try {
        const id =
          action.id === undefined
            ? undefined
            : resolveCollectionValueSpec(action.id, context)
        if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id))) {
          return { ok: false, reason: 'id 解析后不是合法的行 id' }
        }
        const rowId = id as string | undefined

        if (action.op === 'add' || action.op === 'update') {
          if (isPackLevelScope(store.request)) {
            return { ok: false, reason: '包级范围只读：自动规则与工具不写包级集合数据；需要时在面板显式确认' }
          }
          const raw: Record<string, unknown> = {}
          for (const [field, spec] of Object.entries(action.value ?? {})) {
            raw[field] = resolveCollectionValueSpec(spec, context)
          }
          if (action.op === 'add') {
            const row = store.add(action.collection, raw)
            return { ok: true, text: `集合 ${action.collection} add：${describeRow(row)}` }
          }
          if (rowId === undefined) return { ok: false, reason: 'update 需要 id' }
          const row = store.update(action.collection, rowId, raw)
          return { ok: true, text: `集合 ${action.collection} update：${describeRow(row)}` }
        }

        if (action.op === 'get') {
          if (rowId === undefined) return { ok: false, reason: 'get 需要 id' }
          const result = store.read(action.collection, rowId)
          if (result.kind === 'missing') {
            return { ok: true, text: `集合 ${action.collection} get：没有这一行${result.reason === undefined ? '' : `（${result.reason}）`}` }
          }
          if (!result.visible) {
            return { ok: true, text: `集合 ${action.collection} get：不可见（${result.reason}）` }
          }
          return { ok: true, text: `集合 ${action.collection} get：${describeRow(result.row)}` }
        }

        if (action.op === 'remove') {
          if (rowId === undefined) return { ok: false, reason: 'remove 需要 id' }
          const result = store.remove(action.collection, rowId)
          return result.removed
            ? { ok: true, text: `集合 ${action.collection} remove：已删除并记墓碑` }
            : { ok: false, reason: result.reason ?? '没有删除' }
        }

        // list
        const limit =
          action.limit === undefined ? undefined : resolveCollectionValueSpec(action.limit, context)
        if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
          return { ok: false, reason: 'limit 解析后必须是正整数' }
        }
        const cursor =
          action.cursor === undefined ? undefined : resolveCollectionValueSpec(action.cursor, context)
        if (cursor !== undefined && typeof cursor !== 'string') {
          return { ok: false, reason: 'cursor 解析后必须是字符串' }
        }
        const page = store.page(action.collection, {
          ...(cursor === undefined ? {} : { cursor }),
          ...(limit === undefined ? {} : { limit }),
        })
        const lines = page.rows.slice(0, COLLECTION_RECEIPT_ROWS_MAX).map((row) => describeRow(row))
        const more =
          page.rows.length > lines.length
            ? `；另有 ${page.rows.length - lines.length} 条未回显`
            : page.hasMore
              ? '；还有下一页'
              : ''
        return {
          ok: true,
          text: `集合 ${action.collection} list（${page.rows.length} 条${more}）：${
            lines.length === 0 ? '（空）' : lines.join('；')
          }`,
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

/* ── 面板 ───────────────────────────────────────────────────────── */

export interface CollectionsPanelEnvironment {
  readonly packId: string
  readonly bindings: readonly CollectionBinding[]
  readonly now: () => number
  /** 写权不在本世界时的原因；undefined 表示可写。 */
  readonly writeBlocked: () => string | undefined
  /** 模块被停用时的原因；undefined 表示未停用。 */
  readonly moduleBlocked: (moduleId: string) => string | undefined
  /** 本模块的集合命名空间。 */
  readonly stateFor: (moduleId: string) => ImplementationState
  /** 管理面数据面端口（范围只来自显式参数）。 */
  readonly dataPlane: (request: ScopeDescriptor) => DataPlanePort
  readonly integrity?: RecordIntegrity
  /** 包级保留期兜底。 */
  readonly retentionDays?: number
  /** 本包用量（行数上界与字节数）。 */
  readonly usage: CollectionUsageReader
}

function requireWritable(env: CollectionsPanelEnvironment, moduleId: string): void {
  const blocked = env.writeBlocked()
  if (blocked !== undefined) throw new Error(`集合操作被拒：${blocked}`)
  const disabled = env.moduleBlocked(moduleId)
  if (disabled !== undefined) {
    throw new Error(`集合操作被拒：${disabled}。停用期间只保留只读查询，重新启用后再操作。`)
  }
}

function scopeArg(raw: unknown, packId: string): ScopeDescriptor {
  if (raw === undefined) return { pack: packId }
  const parsed = parseScope(raw)
  if (!parsed.ok) throw new Error(`作用域不合法：${parsed.reason}`)
  if (parsed.scope.pack !== packId) {
    throw new Error(`作用域属于包 ${parsed.scope.pack}，当前是 ${packId}：不跨包`)
  }
  return parsed.scope
}

function objectArg(value: unknown, method: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${method} 需要一个参数对象`)
  return value
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], method: string): void {
  for (const key of Object.keys(record).sort()) {
    if (!allowed.includes(key)) throw new Error(`${method} 不认识参数：${key}`)
  }
}

function requiredText(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} 必须是非空字符串`)
  return value.trim()
}

function bindingOf(
  env: CollectionsPanelEnvironment,
  moduleId: string,
  name: string,
): CollectionBinding {
  const binding = env.bindings.find(
    (item) => item.moduleId === moduleId && item.declaration.name === name,
  )
  if (binding === undefined) throw new Error(`没有声明的集合：${moduleId}/${name}`)
  if (!binding.declaration.panel) {
    throw new Error(`集合 ${moduleId}/${name} 不在面板显示：只能由声明式工具 / 动作访问`)
  }
  return binding
}

function storeOf(
  env: CollectionsPanelEnvironment,
  binding: CollectionBinding,
  request: ScopeDescriptor,
  allowPackLevel = false,
): DeclarativeCollectionStore {
  return new DeclarativeCollectionStore({
    packId: env.packId,
    moduleId: binding.moduleId,
    declarations: [binding.declaration],
    state: env.stateFor(binding.moduleId),
    request,
    dataPlane: env.dataPlane(request),
    ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
    now: env.now(),
    ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
    usage: env.usage,
    sources: ['collections-panel'],
    allowPackLevel,
  })
}

function matchingBindings(
  env: CollectionsPanelEnvironment,
  record: Record<string, unknown>,
): CollectionBinding[] {
  const moduleFilter = record['module']
  const collectionFilter = record['collection']
  if (moduleFilter !== undefined && typeof moduleFilter !== 'string') throw new Error('module 必须是字符串')
  if (collectionFilter !== undefined && typeof collectionFilter !== 'string') {
    throw new Error('collection 必须是字符串')
  }
  return env.bindings.filter(
    (item) =>
      (moduleFilter === undefined || item.moduleId === moduleFilter) &&
      (collectionFilter === undefined || item.declaration.name === collectionFilter),
  )
}

/** 声明目录的一条：只描述声明，不含任何行数据。 */
function catalogRow(binding: CollectionBinding, env: CollectionsPanelEnvironment): unknown {
  const declaration = binding.declaration
  const store = storeOf(env, binding, { pack: env.packId })
  return {
    module: binding.moduleId,
    name: declaration.name,
    ...(declaration.label === undefined ? {} : { label: declaration.label }),
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
    fields: declaration.fields,
    operations: declaration.operations,
    panel: declaration.panel,
    ...(declaration.retentionDays === undefined ? {} : { retentionDays: declaration.retentionDays }),
    limits: store.limitsOf(declaration),
    rows: store.readIndex(declaration).length,
  }
}

/**
 * 面板 RPC。参数约定：
 * - list({ module?, collection?, scope?, cursor?, limit?, search? })
 *   不带 collection 时返回声明目录；带上时返回一页（分页参数只对这一种有效）。
 * - get({ module, collection, id, scope? })
 * - add({ module, collection, value, scope?, confirmPack? })
 * - update({ module, collection, id, value, scope?, confirmPack? })
 * - remove({ module, collection, id, scope?, confirmPack? })
 * - clear({ module?, collection?, scope?, all?, confirmPack? })
 * - export({ module?, collection?, scope?, confirmPack? })
 * - sweep({ scope?, confirmPack? })
 * 写方法先过写权与模块停用判据；包级范围默认只读，必须 confirmPack。
 */
/** 数据集合面板的八个方法。分派就在下面，名单与它一一对应。 */
export const COLLECTIONS_PANEL_METHODS = [
  'list',
  'get',
  'add',
  'update',
  'remove',
  'clear',
  'export',
  'sweep',
] as const;

export function invokeCollectionsPanel(
  env: CollectionsPanelEnvironment,
  method: string,
  args: unknown[],
): unknown {
  const arg = args[0]

  if (method === 'list') {
    const record = arg === undefined ? {} : objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'scope', 'cursor', 'limit', 'search'], method)
    const bindings = matchingBindings(env, record).filter((item) => item.declaration.panel)
    if (record['collection'] === undefined) {
      if (record['cursor'] !== undefined || record['limit'] !== undefined || record['search'] !== undefined) {
        throw new Error('分页与搜索参数只在指定 collection 时有效')
      }
      return {
        pack: env.packId,
        collections: bindings.map((binding) => catalogRow(binding, env)),
      }
    }
    if (bindings.length !== 1) {
      throw new Error(
        bindings.length === 0
          ? '没有匹配的集合（或它不在面板显示）'
          : '集合名不唯一：请同时给出 module',
      )
    }
    const binding = bindings[0]!
    const request = scopeArg(record['scope'], env.packId)
    const search = record['search']
    if (search !== undefined && typeof search !== 'string') throw new Error('search 必须是字符串')
    const limit = record['limit']
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
      throw new Error('limit 必须是正整数')
    }
    const cursor = record['cursor']
    if (cursor !== undefined && typeof cursor !== 'string') throw new Error('cursor 必须是字符串')
    const store = storeOf(env, binding, request)
    const page = store.page(binding.declaration.name, {
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
      ...(search === undefined ? {} : { search }),
    })
    return {
      pack: env.packId,
      module: binding.moduleId,
      collection: binding.declaration.name,
      scope: request,
      scopeLabel: scopeLabel(request),
      now: env.now(),
      rows: page.rows,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      hasMore: page.hasMore,
    }
  }

  if (method === 'get') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'id', 'scope'], method)
    const binding = bindingOf(env, requiredText(record, 'module'), requiredText(record, 'collection'))
    const request = scopeArg(record['scope'], env.packId)
    const store = storeOf(env, binding, request)
    return store.read(binding.declaration.name, requiredText(record, 'id'))
  }

  if (method === 'add') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'value', 'scope', 'confirmPack'], method)
    const binding = bindingOf(env, requiredText(record, 'module'), requiredText(record, 'collection'))
    requireWritable(env, binding.moduleId)
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const store = storeOf(env, binding, request, record['confirmPack'] === true)
    const row = store.add(binding.declaration.name, record['value'])
    return { ok: true, row }
  }

  if (method === 'update') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'id', 'value', 'scope', 'confirmPack'], method)
    const binding = bindingOf(env, requiredText(record, 'module'), requiredText(record, 'collection'))
    requireWritable(env, binding.moduleId)
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const store = storeOf(env, binding, request, record['confirmPack'] === true)
    const row = store.update(binding.declaration.name, requiredText(record, 'id'), record['value'])
    return { ok: true, row }
  }

  if (method === 'remove') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'id', 'scope', 'confirmPack'], method)
    const binding = bindingOf(env, requiredText(record, 'module'), requiredText(record, 'collection'))
    requireWritable(env, binding.moduleId)
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const store = storeOf(env, binding, request, record['confirmPack'] === true)
    const result = store.remove(binding.declaration.name, requiredText(record, 'id'))
    return { ok: true, ...result }
  }

  if (method === 'clear') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'scope', 'all', 'confirmPack'], method)
    const all = record['all'] === true
    if (!all && (record['module'] === undefined || record['collection'] === undefined)) {
      throw new Error('clear 需要 module + collection，或 all: true')
    }
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const exactScope = record['scope'] === undefined ? undefined : request
    const bindings = all
      ? env.bindings.filter((item) => item.declaration.panel)
      : [bindingOf(env, requiredText(record, 'module'), requiredText(record, 'collection'))]
    let deleted = 0
    const refused: string[] = []
    for (const binding of bindings) {
      requireWritable(env, binding.moduleId)
      const store = storeOf(env, binding, request, record['confirmPack'] === true)
      for (const entry of store.readIndex(binding.declaration)) {
        if (exactScope !== undefined && !sameScope(entry.scope, exactScope)) continue
        const result = store.remove(binding.declaration.name, entry.id)
        if (result.removed) deleted += 1
        else if (result.reason !== undefined) refused.push(`${binding.moduleId}/${binding.declaration.name}: ${result.reason}`)
      }
    }
    return { ok: true, deleted, refused }
  }

  if (method === 'export') {
    const record = arg === undefined ? {} : objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'collection', 'scope', 'confirmPack'], method)
    const request = scopeArg(record['scope'], env.packId)
    const confirmedPack = record['confirmPack'] === true
    if (isPackLevelScope(request) && !confirmedPack) {
      throw new Error('包级导出必须二次确认：confirmPack: true')
    }
    const bindings = matchingBindings(env, record).filter((item) => item.declaration.panel)
    const plane = env.dataPlane(request)
    const sections: { name: string; scope: ScopeDescriptor; count: number }[] = []
    const collections: unknown[] = []
    let truncated = false
    const reasons: string[] = []
    // 导出总量取本次范围内所有集合的最小上限：一个包一次导出的总量不会超过任一集合声明的上限。
    const maxBytes = Math.min(
      ...bindings.map((binding) => collectionLimitsOf(binding.declaration).maxExportBytes),
      Number.POSITIVE_INFINITY,
    )
    let remaining = maxBytes
    for (const binding of bindings) {
      if (remaining <= 0) {
        truncated = true
        reasons.push('导出总量已到上限，剩下的集合这次没导')
        break
      }
      const store = storeOf(env, binding, request, record['confirmPack'] === true)
      const result = store.exportAll(remaining)
      remaining -= result.bytes
      if (result.truncated) {
        truncated = true
        if (result.reason !== undefined) reasons.push(result.reason)
      }
      for (const section of result.sections) {
        // 分隔符用冒号：id 本身可以带点，用点会让 m1 + x.y 与 m1.x + y 撞成同一段。
        sections.push({ name: `${section.module}:${section.collection}`, scope: request, count: section.rows.length })
        collections.push({ module: section.module, collection: section.collection, rows: section.rows })
      }
    }
    const manifest = buildScopeExportManifest({
      now: env.now(),
      operator: plane.operator,
      operatorPack: env.packId,
      scope: request,
      sections,
    })
    if (!manifest.ok) throw new Error(`导出清单不合法：${manifest.reason}`)
    plane.audit?.record({ scope: request, sections, confirmedPack, operator: plane.operator })
    return {
      manifest: manifest.manifest,
      collections,
      ...(truncated ? { truncated: true, reason: reasons.join('；') } : {}),
    }
  }

  if (method === 'sweep') {
    const record = arg === undefined ? {} : objectArg(arg, method)
    rejectUnknownKeys(record, ['scope', 'confirmPack'], method)
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    let removed = 0
    // 清理不看 panel：面板隐藏的集合也有保留期，否则旧行永远占着条数与字节上限。
    for (const binding of env.bindings) {
      requireWritable(env, binding.moduleId)
      const store = storeOf(env, binding, request, record['confirmPack'] === true)
      removed += store.sweep()
    }
    return {
      ok: true,
      removed,
      note: '过期行已从存档移除；在此之前的读/导出早已按保留期隐藏它们',
    }
  }

  throw new Error(`未知的集合面板方法：${method}`)
}
