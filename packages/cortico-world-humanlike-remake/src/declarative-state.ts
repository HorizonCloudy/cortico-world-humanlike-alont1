/**
 * 声明式状态的壳侧通用管理（#52）：按 #48 的五词作用域存取、导出、删除与保留期。
 *
 * 存储（只落壳自己的持久层，不碰 worlds.<id> 部署配置，也不依赖宿主 storage）：
 * - 命名空间仍是 ModuleStateStore 的 `<dataDir>/humanlike-remake/state/<包>/<模块>`；
 * - 每个声明名一份索引 `state-<name>-index`（作用域键 → 原始作用域、时刻），
 *   每个作用域一份值 `state-<name>-<key>`；
 * - 文件名只含声明名与作用域键的 sha256 前缀，**绝不直接拼作用域 id**
 *   （PACK_ID_PATTERN 收不下作用域 id 的字符集）；原始作用域只作为值里的字段保存，
 *   列表、导出与删除都先过 decideScope 再回显；
 * - 值经 ScopedState 封装（{version, scope, sources, value}），读走 ScopedState.read，
 *   写走 writeScoped，删走 remove；判定全部落在共享包 decideScope（经 DataPlanePort），
 *   本文件不另写可见性规则；
 * - 文件带 RecordIntegrity 的 HMAC（索引整份、值连作用域）：坏签名、坏形状整份拒绝，
 *   不静默当空，也不把坏封装当成合法值；
 * - 保留期在读取/导出时判定；只有 `sweep` 会真的删过期条目，过期文件不保证已从磁盘消失。
 *
 * 边界（文档同样如实写）：宿主事件库、模型上下文与已发消息不可撤回；
 * 本模块只能管壳自己写下的状态文件与墓碑。
 *
 * 并发：writeJsonFile 只保证单次写原子，读改写没有锁。面板 RPC 在同一进程里同步执行，
 * 同一状态的工具写（#53 才有）与面板写按「后写覆盖、内容相同即幂等」处理；
 * 索引在值之后写，最坏留下一条孤儿值，不会出现「索引指向不存在的值」。
 */
import { createHash } from 'node:crypto'
import {
  buildScopeExportManifest,
  coerceStateValue,
  decideScope,
  deriveStateScope,
  formatScope,
  parseScope,
  parseScopeObject,
  resolveStateValue,
  scopeLabel,
  type DerivedStateScope,
  type ScopeAction,
  type ScopeDecision,
  type ScopeDescriptor,
  type StateDeclaration,
} from 'humanlike-playbook-schema'
import { deletionRefusals, type DataPlanePort } from './data-plane.ts'
import { integrityError, type RecordIntegrity } from './integrity.ts'
import { ScopedState, SCOPED_STATE_VERSION } from './scoped-state.ts'
import type { ImplementationState } from './state.ts'
import { isRecord, stableJson } from './util.ts'

/** 面板 id；webUi 声明与 webui/client.js 共用。 */
export const STATE_PANEL = 'state'

/** 索引格式版本。 */
export const STATE_INDEX_VERSION = 1

/** 值载荷格式版本。 */
export const STATE_PAYLOAD_VERSION = 1

/** 作用域哈希的长度（十六进制字符）：文件名短，又有 96 位抗碰撞余量。 */
export const STATE_SCOPE_HASH_LENGTH = 24

const DAY_MS = 86_400_000

/** 一条声明绑定到它的模块：状态名只在模块命名空间内唯一。 */
export interface StateBinding {
  readonly moduleId: string
  readonly declaration: StateDeclaration
  /** 这条声明是状态机的当前状态时，机器归属（面板据此判只读与删除确认）。 */
  readonly machine?: MachineStateOwner
}

/** 机器状态的归属信息：面板只做判据，不做机器判定。 */
export interface MachineStateOwner {
  readonly id: string
  readonly initial: string
  readonly states: readonly string[]
}

/**
 * 严格读存档的结果：区分「从没存过」与「存过但读不出来」。
 * 机器状态用它：没存过才回到初始状态；存坏了必须拒绝，不靠默认值蒙混。
 */
export type StateArchiveRead =
  | {
      readonly kind: 'missing'
      readonly scope: ScopeDescriptor
      /** 没有值文件、但墓碑压着它：不是「从没存过」。 */
      readonly reason?: string
    }
  | {
      readonly kind: 'stored'
      readonly scope: ScopeDescriptor
      /** 存档里的原始值（未按声明解析）。 */
      readonly value: unknown
      readonly at: number
      readonly visible: boolean
      readonly reason?: string
    }

/** 索引的一条：作用域键（哈希）与它的原始作用域、写入时刻。 */
export interface StateIndexEntry {
  readonly key: string
  readonly scope: ScopeDescriptor
  readonly at: number
}

/** 面板 / 导出用的一条已存状态（值已过范围判定）。 */
export interface StateStoredEntry {
  readonly module: string
  readonly name: string
  readonly scope: ScopeDescriptor
  readonly scopeLabel: string
  readonly value: unknown
  readonly at: number
  /** 写入依据（rule:<id> / action:<type>）：导出时要说得清这条值从哪来。 */
  readonly sources?: readonly string[]
}

/** 读一条状态的结果：值、是否用默认值、是否可见与原因。 */
export interface StateReadResult {
  readonly value: unknown
  readonly usedDefault: boolean
  readonly visible: boolean
  readonly scope: ScopeDescriptor
  readonly at?: number
  readonly reason?: string
}

/**
 * 一次状态写入/删除的通知：时间规则（#59）用它维护 after-state 的 armedAt，
 * 不必每个 tick 重读全部状态。观察者不得抛错、不得改写状态。
 */
export interface StateWriteNotice {
  readonly moduleId: string
  readonly declaration: StateDeclaration
  /** 作用域哈希（与存档文件名同一口径）。 */
  readonly scopeKey: string
  /** 作用域文本（诊断与会话身份）。 */
  readonly scopeText: string
  readonly value: unknown
  readonly removed: boolean
}

export type StateWriteObserver = (notice: StateWriteNotice) => void

export interface DeclarativeStateOptions {
  readonly packId: string
  readonly moduleId: string
  readonly declarations: readonly StateDeclaration[]
  readonly state: ImplementationState
  readonly request: ScopeDescriptor
  readonly dataPlane?: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly now: number
  /** 包级保留期兜底（面板 fields.yaml 的 retentionDays）；声明自己的保留期优先。 */
  readonly retentionDays?: number
  /** 来源标签：写进 ScopedState 封装，导出时能说清依据。 */
  readonly sources?: readonly string[]
  /** 写入/删除后的通知（时间规则维护 after-state）；不得影响写入本身。 */
  readonly observer?: StateWriteObserver
  /** 允许动包级条目。只有面板显式 confirmPack 时才给 true。 */
  readonly allowPackLevel?: boolean
}

interface StateIndexFile {
  version: typeof STATE_INDEX_VERSION
  entries: StateIndexEntry[]
  mac?: string
}

interface StatePayload {
  version: typeof STATE_PAYLOAD_VERSION
  at: number
  value: unknown
  mac?: string
}

const badArchive = (reason: string): Error => new Error(`状态存档不可用：${reason}`)

/** 作用域 → 稳定的短键：正规格式的 sha256 前缀，不含任何作用域原文。 */
export function stateScopeKey(scope: ScopeDescriptor): string {
  return createHash('sha256').update(formatScope(scope)).digest('hex').slice(0, STATE_SCOPE_HASH_LENGTH)
}

/** 索引文件名：只含声明名。 */
export function stateIndexName(declarationName: string): string {
  return `state-${declarationName}-index`
}

/** 值文件名：声明名 + 作用域哈希（不拼作用域 id）。 */
export function stateValueName(declarationName: string, key: string): string {
  return `state-${declarationName}-${key}`
}

/** 墓碑用的稳定 id：包/模块/声明/作用域键，只进 HMAC，不落明文。 */
export function stateTombstoneId(
  packId: string,
  moduleId: string,
  declarationName: string,
  key: string,
): string {
  return `state:${packId}:${moduleId}:${declarationName}:${key}`
}

/** 一条状态值的文本表示：只用于墓碑的正文 HMAC，不落盘。 */
function payloadText(value: unknown): string {
  return stableJson(value)
}

const sameScope = (a: ScopeDescriptor, b: ScopeDescriptor): boolean => formatScope(a) === formatScope(b)

const isPackLevelScope = (scope: ScopeDescriptor): boolean =>
  scope.location === undefined && scope.session === undefined && scope.subject === undefined

export class DeclarativeStateStore {
  private readonly options: DeclarativeStateOptions

  constructor(options: DeclarativeStateOptions) {
    this.options = options
  }

  get request(): ScopeDescriptor {
    return this.options.request
  }

  declarationOf(name: string): StateDeclaration {
    const declaration = this.options.declarations.find((item) => item.name === name)
    if (declaration === undefined) {
      throw new Error(`模块 ${this.options.moduleId} 没有声明状态：${name}`)
    }
    return declaration
  }

  /** 声明在请求范围下推导的数据范围（规则只在共享包 deriveStateScope）。 */
  derive(declaration: StateDeclaration, scope?: ScopeDescriptor): DerivedStateScope {
    return deriveStateScope(declaration, scope ?? this.options.request)
  }

  private retentionOf(declaration: StateDeclaration): number | undefined {
    return declaration.retentionDays ?? this.options.retentionDays
  }

  /** 通知观察者（时间规则）：只带作用域键与文本，不带别的模块的数据。 */
  private notify(
    declaration: StateDeclaration,
    scope: ScopeDescriptor,
    value: unknown,
    removed: boolean,
  ): void {
    this.options.observer?.({
      moduleId: this.options.moduleId,
      declaration,
      scopeKey: stateScopeKey(scope),
      scopeText: formatScope(scope),
      value,
      removed,
    })
  }

  private decide(
    declaration: StateDeclaration,
    dataScope: ScopeDescriptor,
    action: ScopeAction,
    extra: {
      readonly at?: number
      readonly value?: unknown
      readonly packLevel?: boolean
      readonly tombstone?: boolean
    } = {},
  ): ScopeDecision {
    const retentionDays = this.retentionOf(declaration)
    const key = stateScopeKey(dataScope)
    const tombstone =
      extra.tombstone === true
        ? {
            id: stateTombstoneId(this.options.packId, this.options.moduleId, declaration.name, key),
            text: payloadText(extra.value),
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
    // 没有数据面端口（直接单测实现）：仍走共享 decideScope，事实取最小。
    return decideScope(dataScope, this.options.request, {
      action,
      now: this.options.now,
      ...(extra.at === undefined ? {} : { dataAt: extra.at }),
      ...(retentionDays === undefined ? {} : { retentionDays }),
      ...(extra.packLevel === true ? { packLevel: true } : {}),
    })
  }

  /**
   * 严格解析一条封装：版本、作用域、载荷形状与 HMAC 都核。
   * 坏封装抛错（不当成空值）；文件不存在才返回 undefined。
   */
  private envelopeOf(
    declaration: StateDeclaration,
    key: string,
    expected: ScopeDescriptor,
  ):
    | {
        readonly scope: ScopeDescriptor
        readonly sources: readonly string[]
        readonly payload: StatePayload
      }
    | undefined {
    const name = stateValueName(declaration.name, key)
    const raw = this.options.state.read(name)
    if (raw === undefined) return undefined
    if (!isRecord(raw) || raw['version'] !== SCOPED_STATE_VERSION) {
      throw badArchive(`${name} 不是 ScopedState 封装（版本不对或不是对象）`)
    }
    const parsedScope = parseScopeObject(raw['scope'])
    if (!parsedScope.ok) throw badArchive(`${name} 的作用域不合法：${parsedScope.reason}`)
    if (!sameScope(parsedScope.scope, expected)) {
      throw badArchive(
        `${name} 的作用域与文件名不符：文件是 ${formatScope(expected)}，值是 ${formatScope(parsedScope.scope)}`,
      )
    }
    const sources = Array.isArray(raw['sources'])
      ? raw['sources'].filter((item): item is string => typeof item === 'string')
      : []
    const value = raw['value']
    if (!isRecord(value) || value['version'] !== STATE_PAYLOAD_VERSION) {
      throw badArchive(`${name} 的值不是合法载荷（版本不对或不是对象）`)
    }
    const at = value['at']
    if (typeof at !== 'number' || !Number.isFinite(at)) {
      throw badArchive(`${name} 的写入时刻不合法`)
    }
    if (!Object.hasOwn(value, 'value')) throw badArchive(`${name} 缺 value`)
    const payload: StatePayload = {
      version: STATE_PAYLOAD_VERSION,
      at,
      value: value['value'],
      ...(typeof value['mac'] === 'string' ? { mac: value['mac'] } : {}),
    }
    if (this.options.integrity !== undefined) {
      const verdict = this.options.integrity.verify({
        scope: parsedScope.scope,
        version: payload.version,
        at: payload.at,
        value: payload.value,
        ...(payload.mac === undefined ? {} : { mac: payload.mac }),
      })
      if (verdict === 'missing') {
        throw badArchive(integrityError(`${name} 没有签名`, '从备份恢复；或删掉这条状态后重新设置'))
      }
      if (verdict !== 'ok') {
        throw badArchive(
          integrityError(`${name} 的签名不符（文件被改过）`, '从备份恢复；或删掉这条状态后重新设置'),
        )
      }
    }
    return { scope: parsedScope.scope, sources, payload }
  }

  /** 读一条状态：当前范围可见才返回值；不可见返回默认值并说明，不泄露已存值。 */
  read(declaration: StateDeclaration, scope?: ScopeDescriptor): StateReadResult {
    const derived = this.derive(declaration, scope)
    const key = stateScopeKey(derived.scope)
    const envelope = this.envelopeOf(declaration, key, derived.scope)
    if (envelope === undefined) {
      return { value: declaration.default, usedDefault: true, visible: true, scope: derived.scope }
    }
    const name = stateValueName(declaration.name, key)
    // 读经 ScopedState.read：判定闭包带这条数据的时刻、保留期与墓碑。
    const payload = this.scopedFor(
      declaration,
      derived.scope,
      derived.packLevel,
      envelope.payload.at,
      envelope.payload.value,
      true,
    ).read(name)
    if (payload === undefined) {
      const decision = this.decide(declaration, derived.scope, 'read', {
        at: envelope.payload.at,
        value: envelope.payload.value,
        packLevel: derived.packLevel,
        tombstone: true,
      })
      return {
        value: declaration.default,
        usedDefault: true,
        visible: false,
        scope: derived.scope,
        at: envelope.payload.at,
        reason: decision.allowed ? '这条状态按作用域不可见' : decision.reason,
      }
    }
    const stored = isRecord(payload) ? payload : undefined
    const resolved = resolveStateValue(declaration, stored?.['value'])
    return {
      value: resolved.value,
      usedDefault: resolved.usedDefault,
      visible: true,
      scope: derived.scope,
      at: envelope.payload.at,
    }
  }

  /**
   * 严格读一条存档：区分「从没存过」与「存过但不可用」。
   * - 文件不存在：missing（调用方可以按声明的默认值开始）；
   * - 文件存在但封装/签名/作用域坏了：抛错（不静默当空）；
   * - 文件存在但按范围/墓碑/保留期不可见：stored + visible:false + 原因。
   * 返回的是原始值，不按声明解析：机器要自己判断它是不是合法状态。
   */
  readArchive(declaration: StateDeclaration, scope?: ScopeDescriptor): StateArchiveRead {
    const derived = this.derive(declaration, scope)
    const key = stateScopeKey(derived.scope)
    const envelope = this.envelopeOf(declaration, key, derived.scope)
    if (envelope === undefined) {
      // 值文件不在了，但墓碑可能还在：删除过的数据不能被当成「从没存过」而重新开始。
      const decision = this.decide(declaration, derived.scope, 'read', {
        tombstone: true,
        packLevel: derived.packLevel,
      })
      return decision.allowed
        ? { kind: 'missing', scope: derived.scope }
        : { kind: 'missing', scope: derived.scope, reason: decision.reason }
    }
    const name = stateValueName(declaration.name, key)
    const payload = this.scopedFor(
      declaration,
      derived.scope,
      derived.packLevel,
      envelope.payload.at,
      envelope.payload.value,
      true,
    ).read(name)
    if (payload === undefined) {
      const decision = this.decide(declaration, derived.scope, 'read', {
        at: envelope.payload.at,
        value: envelope.payload.value,
        packLevel: derived.packLevel,
        tombstone: true,
      })
      return {
        kind: 'stored',
        scope: derived.scope,
        value: envelope.payload.value,
        at: envelope.payload.at,
        visible: false,
        reason: decision.allowed ? '这条状态按作用域不可见' : decision.reason,
      }
    }
    return {
      kind: 'stored',
      scope: derived.scope,
      value: envelope.payload.value,
      at: envelope.payload.at,
      visible: true,
    }
  }

  /** 索引：缺失是空表；坏档整份拒绝。 */
  readIndex(declaration: StateDeclaration): StateIndexEntry[] {
    const name = stateIndexName(declaration.name)
    const raw = this.options.state.read(name)
    if (raw === undefined) return []
    if (!isRecord(raw)) throw badArchive(`${name} 顶层必须是对象`)
    if (raw['version'] !== STATE_INDEX_VERSION) {
      throw badArchive(`${name} 的版本不受支持：${String(raw['version'])}`)
    }
    const rawEntries = raw['entries']
    if (!Array.isArray(rawEntries)) throw badArchive(`${name} 的 entries 必须是数组`)
    if (this.options.integrity !== undefined) {
      const verdict = this.options.integrity.verify(raw)
      if (verdict === 'invalid') {
        throw badArchive(
          integrityError(`${name} 的签名不符（文件被改过）`, '从备份恢复；或重置这一项状态'),
        )
      }
      if (verdict === 'missing' && rawEntries.length > 0) {
        throw badArchive(integrityError(`${name} 没有签名`, '从备份恢复；或重置这一项状态'))
      }
    }
    const entries: StateIndexEntry[] = []
    const keys = new Set<string>()
    for (const item of rawEntries) {
      if (!isRecord(item)) throw badArchive(`${name} 里有损坏的条目：整份拒绝`)
      const key = item['key']
      const at = item['at']
      const parsed = parseScopeObject(item['scope'])
      if (typeof key !== 'string' || !/^[0-9a-f]{24}$/.test(key)) {
        throw badArchive(`${name} 里有不合法的键：${String(key)}`)
      }
      if (typeof at !== 'number' || !Number.isFinite(at)) {
        throw badArchive(`${name} 里的时刻不合法：${String(at)}`)
      }
      if (!parsed.ok) throw badArchive(`${name} 里的作用域不合法：${parsed.reason}`)
      if (parsed.scope.pack !== this.options.packId) {
        throw badArchive(`${name} 里的作用域属于别的包：${parsed.scope.pack}`)
      }
      if (keys.has(key)) throw badArchive(`${name} 里的键重复：${key}`)
      keys.add(key)
      entries.push({ key, scope: parsed.scope, at })
    }
    return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }

  private writeIndex(declaration: StateDeclaration, entries: readonly StateIndexEntry[]): void {
    const body: StateIndexFile = {
      version: STATE_INDEX_VERSION,
      entries: [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    }
    const value =
      this.options.integrity === undefined ? body : this.options.integrity.sign({ ...body })
    this.options.state.write(stateIndexName(declaration.name), value)
  }

  /**
   * 写一条状态：先判定（写不受保留期限制，但墓碑仍然压制），再落值与索引。
   * 索引在值之后写：最坏留下孤儿值，不会留下指向空文件的索引。
   * sources 缺省沿用构造时的来源；#53 的规则写按动作带来源。
   */
  write(
    declaration: StateDeclaration,
    value: boolean | string | number,
    scope?: ScopeDescriptor,
    sources?: readonly string[],
  ): StateIndexEntry {
    const derived = this.derive(declaration, scope)
    if (derived.missing.length > 0) {
      throw new Error(
        `作用域缺少声明的轴（${derived.missing.join('、')}）：先给出更完整的谈话范围再写状态`,
      )
    }
    const decision = this.decide(declaration, derived.scope, 'write', {
      value,
      packLevel: derived.packLevel,
      tombstone: true,
    })
    if (!decision.allowed) throw new Error(`写状态被拒：${decision.reason}`)

    const at = this.options.now
    const payload: StatePayload = { version: STATE_PAYLOAD_VERSION, at, value }
    const signed: StatePayload =
      this.options.integrity === undefined
        ? payload
        : {
            ...payload,
            mac: this.options.integrity.mac({
              scope: derived.scope,
              version: payload.version,
              at: payload.at,
              value: payload.value,
            }),
          }
    const key = stateScopeKey(derived.scope)
    const name = stateValueName(declaration.name, key)
    // 先读索引：坏索引在任何写入之前就失败，不留下写了一半的新值。
    const entries = this.readIndex(declaration).filter((entry) => entry.key !== key)
    entries.push({ key, scope: derived.scope, at })
    this.scopedFor(declaration, derived.scope, derived.packLevel, at, value, true).writeScoped(
      name,
      derived.scope,
      signed,
      sources ?? this.options.sources ?? [],
    )
    this.writeIndex(declaration, entries)
    this.notify(declaration, derived.scope, value, false)
    return { key, scope: derived.scope, at }
  }

  /**
   * 删一条：先记墓碑（正文只进 HMAC），再删值，最后改索引。
   * 墓碑记不下时不删值：宁可留着可再试，也不让备份把已删内容复活。
   */
  remove(
    declaration: StateDeclaration,
    entry: StateIndexEntry,
  ): { removed: boolean; reason?: string } {
    const envelope = this.envelopeOf(declaration, entry.key, entry.scope)
    if (envelope === undefined) {
      this.dropIndexEntry(declaration, entry.key)
      return { removed: false, reason: '这条状态已经不在存档里（索引已清理）' }
    }
    const decision = this.decide(declaration, entry.scope, 'delete', {
      at: envelope.payload.at,
      value: envelope.payload.value,
      packLevel: isPackLevelScope(entry.scope),
    })
    if (!decision.allowed) return { removed: false, reason: decision.reason }

    // 墓碑记不下时宁可不删：抑制表不可用（没密钥/被改/截断）就先停在可再试的状态。
    const gate = this.options.dataPlane?.suppression?.restoreGate()
    if (gate !== undefined && !gate.ok) {
      return { removed: false, reason: `墓碑不可用，先不删：${gate.reason}` }
    }
    const deletion = this.options.dataPlane?.deletion
    if (deletion !== undefined) {
      const report = deletion.onDelete({
        records: [
          {
            id: stateTombstoneId(
              this.options.packId,
              this.options.moduleId,
              declaration.name,
              entry.key,
            ),
            text: payloadText(envelope.payload.value),
            scope: entry.scope,
          },
        ],
        scope: entry.scope,
      })
      // commit 把写失败折进 refusals 而不抛：墓碑没记下就停手，别把值删了却压不住它。
      if (report !== undefined && report.tombstones < 1) {
        return { removed: false, reason: `墓碑没记下，先不删：${deletionRefusals(report) ?? '未知原因'}` }
      }
    }
    const name = stateValueName(declaration.name, entry.key)
    // 先摘索引再删值：反过来时索引写失败就留下指向不存在文件的条目，读与导出全抛。
    this.dropIndexEntry(declaration, entry.key)
    this.scopedFor(
      declaration,
      entry.scope,
      isPackLevelScope(entry.scope),
      envelope.payload.at,
      envelope.payload.value,
      false,
    ).remove(name)
    this.notify(declaration, entry.scope, envelope.payload.value, true)
    return { removed: true }
  }

  private dropIndexEntry(declaration: StateDeclaration, key: string): void {
    const entries = this.readIndex(declaration).filter((entry) => entry.key !== key)
    this.writeIndex(declaration, entries)
  }

  /** 当前请求可见的全部条目：索引指向的每条值都必须存在且可读，否则是存档不完整。 */
  entries(declaration: StateDeclaration): StateStoredEntry[] {
    const out: StateStoredEntry[] = []
    for (const entry of this.readIndex(declaration)) {
      const envelope = this.envelopeOf(declaration, entry.key, entry.scope)
      if (envelope === undefined) {
        throw badArchive(
          `索引指向的状态文件不存在：${stateValueName(declaration.name, entry.key)}`,
        )
      }
      const packLevel = isPackLevelScope(entry.scope)
      const visible = this.scopedFor(
        declaration,
        entry.scope,
        packLevel,
        envelope.payload.at,
        envelope.payload.value,
        true,
      ).read(stateValueName(declaration.name, entry.key))
      if (visible === undefined) continue
      const resolved = resolveStateValue(declaration, envelope.payload.value)
      out.push({
        module: this.options.moduleId,
        name: declaration.name,
        scope: entry.scope,
        scopeLabel: scopeLabel(entry.scope),
        value: resolved.value,
        at: envelope.payload.at,
        sources: [...envelope.sources],
      })
    }
    return out.sort((a, b) => b.at - a.at || a.scopeLabel.localeCompare(b.scopeLabel))
  }

  /** 导出：逐条过 export 判定，返回可见条目（审计与包级确认由面板做）。 */
  exportAll(): StateStoredEntry[] {
    const out: StateStoredEntry[] = []
    for (const declaration of this.options.declarations) {
      for (const entry of this.readIndex(declaration)) {
        const envelope = this.envelopeOf(declaration, entry.key, entry.scope)
        if (envelope === undefined) {
          throw badArchive(
            `索引指向的状态文件不存在：${stateValueName(declaration.name, entry.key)}`,
          )
        }
        const decision = this.decide(declaration, entry.scope, 'export', {
          at: envelope.payload.at,
          value: envelope.payload.value,
          packLevel: isPackLevelScope(entry.scope),
          tombstone: true,
        })
        if (!decision.allowed) continue
        const resolved = resolveStateValue(declaration, envelope.payload.value)
        out.push({
          module: this.options.moduleId,
          name: declaration.name,
          scope: entry.scope,
          scopeLabel: scopeLabel(entry.scope),
          value: resolved.value,
          at: envelope.payload.at,
          sources: [...envelope.sources],
        })
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || b.at - a.at)
  }

  /**
   * 保留期清理：只删已过期、且本次请求范围能删的条目；返回删掉的条数。
   * 范围外与未确认的包级条目留在索引里，不清（早先直接调 remove 会抛错，
   * 半途而废还让前面的删除留下悬空索引）。坏条目抛出时没处理到的原样留着。
   */
  sweep(): number {
    let removed = 0
    for (const declaration of this.options.declarations) {
      const retentionDays = this.retentionOf(declaration)
      if (retentionDays === undefined) continue
      const cutoff = this.options.now - retentionDays * DAY_MS
      const entries = this.readIndex(declaration)
      const kept: StateIndexEntry[] = []
      const doomed: {
        entry: StateIndexEntry
        envelope: { readonly payload: StatePayload }
        packLevel: boolean
      }[] = []
      let changed = false
      // 先分类、再写索引、最后删值：任何一步抛错都不留指向不存在文件的索引条目。
      for (const entry of entries) {
        const envelope = this.envelopeOf(declaration, entry.key, entry.scope)
        // 以值里的时刻为准：索引与值不同步时（写索引失败）不提前清掉新值。
        const at = envelope?.payload.at ?? entry.at
        if (at >= cutoff) {
          kept.push(entry)
          continue
        }
        const packLevel = isPackLevelScope(entry.scope)
        if (packLevel && this.options.allowPackLevel !== true) {
          kept.push(entry)
          continue
        }
        // 清理是保留期机制本身：不再让保留期挡住自己的清理，但作用域/主体仍照判。
        const decision = this.decide(declaration, entry.scope, 'delete', {
          ...(envelope === undefined ? {} : { value: envelope.payload.value }),
          packLevel,
          tombstone: false,
        })
        if (!decision.allowed) {
          kept.push(entry)
          continue
        }
        changed = true
        if (envelope !== undefined) doomed.push({ entry, envelope, packLevel })
      }
      if (changed) this.writeIndex(declaration, kept)
      for (const item of doomed) {
        this.scopedFor(
          declaration,
          item.entry.scope,
          item.packLevel,
          item.envelope.payload.at,
          item.envelope.payload.value,
          false,
          false,
        ).remove(stateValueName(declaration.name, item.entry.key))
        this.notify(declaration, item.entry.scope, item.envelope.payload.value, true)
        removed += 1
      }
    }
    return removed
  }

  /** 按条目实例化 ScopedState：判定闭包带上这条数据的时刻、保留期与墓碑。 */
  private scopedFor(
    declaration: StateDeclaration,
    dataScope: ScopeDescriptor,
    packLevel: boolean,
    at: number,
    value: unknown,
    tombstone: boolean,
    enforceRetention = true,
  ): ScopedState {
    return new ScopedState({
      state: this.options.state,
      request: this.options.request,
      decide: (scope, action) =>
        this.decide(declaration, scope, action, {
          ...(enforceRetention ? { at } : {}),
          value,
          packLevel,
          tombstone,
        }),
      declared: new Set([stateValueName(declaration.name, stateScopeKey(dataScope))]),
    })
  }
}

/* ── 面板 ───────────────────────────────────────────────────────── */

export interface StatePanelEnvironment {
  readonly packId: string
  readonly bindings: readonly StateBinding[]
  readonly now: () => number
  /** 写权不在本世界时的原因；undefined 表示可写。 */
  readonly writeBlocked: () => string | undefined
  /** 模块被停用时的原因；undefined 表示未停用。 */
  readonly moduleBlocked: (moduleId: string) => string | undefined
  /** 本模块的状态命名空间。 */
  readonly stateFor: (moduleId: string) => ImplementationState
  /** 管理面数据面端口（范围只来自显式参数）。 */
  readonly dataPlane: (request: ScopeDescriptor) => DataPlanePort
  readonly integrity?: RecordIntegrity
  /** 包级保留期兜底。 */
  readonly retentionDays?: number
  /** 状态写入/删除后的通知（时间规则的 after-state 起算用）。 */
  readonly observer?: StateWriteObserver
}

function requireWritable(env: StatePanelEnvironment, moduleId: string): void {
  const blocked = env.writeBlocked()
  if (blocked !== undefined) throw new Error(`状态操作被拒：${blocked}`)
  const disabled = env.moduleBlocked(moduleId)
  if (disabled !== undefined) {
    throw new Error(`状态操作被拒：${disabled}。停用期间只保留只读查询，重新启用后再操作。`)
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

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  method: string,
): void {
  for (const key of Object.keys(record).sort()) {
    if (!allowed.includes(key)) throw new Error(`${method} 不认识参数：${key}`)
  }
}

function requiredText(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} 必须是非空字符串`)
  return value.trim()
}

function bindingOf(env: StatePanelEnvironment, moduleId: string, name: string): StateBinding {
  const binding = env.bindings.find(
    (item) => item.moduleId === moduleId && item.declaration.name === name,
  )
  if (binding === undefined) throw new Error(`没有声明的状态：${moduleId}/${name}`)
  return binding
}

function storeOf(
  env: StatePanelEnvironment,
  moduleId: string,
  request: ScopeDescriptor,
  allowPackLevel = false,
): DeclarativeStateStore {
  return new DeclarativeStateStore({
    packId: env.packId,
    moduleId,
    declarations: env.bindings
      .filter((item) => item.moduleId === moduleId)
      .map((item) => item.declaration),
    state: env.stateFor(moduleId),
    request,
    dataPlane: env.dataPlane(request),
    ...(env.integrity === undefined ? {} : { integrity: env.integrity }),
    now: env.now(),
    ...(env.retentionDays === undefined ? {} : { retentionDays: env.retentionDays }),
    ...(env.observer === undefined ? {} : { observer: env.observer }),
    sources: ['declarative-state'],
    allowPackLevel,
  })
}

/**
 * 面板里机器状态的读法：比通用 read 多区分「没存过 / 删除过 / 坏档」。
 * 删除后值文件不在了，通用 read 会把它当默认值显示；这里如实标不可见与原因。
 */
function machineRowRead(
  store: DeclarativeStateStore,
  declaration: StateDeclaration,
): StateReadResult {
  const archive = store.readArchive(declaration)
  if (archive.kind === 'missing') {
    return archive.reason === undefined
      ? { value: declaration.default, usedDefault: true, visible: true, scope: archive.scope }
      : {
          value: declaration.default,
          usedDefault: true,
          visible: false,
          scope: archive.scope,
          reason: archive.reason,
        }
  }
  if (!archive.visible) {
    return {
      value: declaration.default,
      usedDefault: true,
      visible: false,
      scope: archive.scope,
      at: archive.at,
      reason: archive.reason ?? '按作用域不可见',
    }
  }
  const resolved = resolveStateValue(declaration, archive.value)
  return {
    value: resolved.value,
    usedDefault: resolved.usedDefault,
    visible: true,
    scope: archive.scope,
    at: archive.at,
  }
}

function groupByModule(bindings: readonly StateBinding[]): Map<string, StateBinding[]> {
  const out = new Map<string, StateBinding[]>()
  for (const binding of bindings) {
    const list = out.get(binding.moduleId) ?? []
    list.push(binding)
    out.set(binding.moduleId, list)
  }
  return out
}

/**
 * 面板 RPC。参数约定：
 * - list({ scope?, module? })
 * - set({ module, name, value, scope?, confirmPack? })
 * - reset({ module, name, scope?, confirmPack? })
 * - delete({ module?, name?, scope?, all?, confirmPack? })
 * - export({ scope?, confirmPack? })
 * - sweep({ scope?, confirmPack? })
 * 写方法先过写权与模块停用判据；包级范围默认只读，必须 confirmPack。
 */
/** 状态变量面板的六个方法。分派就在下面，名单与它一一对应。 */
export const STATE_PANEL_METHODS = ['list', 'set', 'reset', 'delete', 'export', 'sweep'] as const;

export function invokeStatePanel(
  env: StatePanelEnvironment,
  method: string,
  args: unknown[],
): unknown {
  const arg = args[0]

  if (method === 'list') {
    const record = arg === undefined ? {} : objectArg(arg, method)
    rejectUnknownKeys(record, ['scope', 'module'], method)
    const request = scopeArg(record['scope'], env.packId)
    const moduleFilter = record['module']
    if (moduleFilter !== undefined && typeof moduleFilter !== 'string') {
      throw new Error('module 必须是字符串')
    }
    const rows: unknown[] = []
    // 写权与模块停用判据在一次 RPC 里只读一次：每条状态用同一份结论。
    const writeBlocked = env.writeBlocked()
    for (const [moduleId, moduleBindings] of groupByModule(env.bindings)) {
      if (moduleFilter !== undefined && moduleId !== moduleFilter) continue
      const store = storeOf(env, moduleId, request)
      const blocked = env.moduleBlocked(moduleId)
      for (const binding of moduleBindings) {
        const declaration = binding.declaration
        const machine = binding.machine
        const current = machine === undefined ? store.read(declaration) : machineRowRead(store, declaration)
        // 面板可写 = 声明允许显示 + 不是机器状态 + 写权与模块都放行。
        const writable =
          declaration.panel && machine === undefined && writeBlocked === undefined && blocked === undefined
        rows.push({
          module: moduleId,
          name: declaration.name,
          type: declaration.type,
          default: declaration.default,
          ...(declaration.min === undefined ? {} : { min: declaration.min }),
          ...(declaration.max === undefined ? {} : { max: declaration.max }),
          ...(declaration.values === undefined ? {} : { values: declaration.values }),
          scope: declaration.scope,
          ...(declaration.label === undefined ? {} : { label: declaration.label }),
          ...(declaration.description === undefined ? {} : { description: declaration.description }),
          panel: declaration.panel,
          ...(declaration.retentionDays === undefined
            ? {}
            : { retentionDays: declaration.retentionDays }),
          value: current.value,
          usedDefault: current.usedDefault,
          visible: current.visible,
          ...(current.reason === undefined ? {} : { reason: current.reason }),
          ...(current.at === undefined ? {} : { at: current.at }),
          currentScope: current.scope,
          entries: store.entries(declaration),
          writable,
          ...(machine === undefined
            ? {}
            : {
                machine: {
                  id: machine.id,
                  initial: machine.initial,
                  states: machine.states,
                  stateName: declaration.name,
                  writeHint: '机器状态由机器解释器维护：面板只读，不能设置或重置。',
                  deleteHint:
                    '删除会写墓碑，机器之后停在初始状态只读；删除需要 confirmMachine: true。',
                },
              }),
          ...(writable
            ? {}
            : {
                writableReason:
                  machine !== undefined
                    ? '机器状态由机器解释器维护，面板只读'
                    : !declaration.panel
                      ? '面板不显示这条状态，不能从面板调整'
                      : '写权或模块启用状态不允许写',
              }),
          ...(writeBlocked === undefined ? {} : { blocked: blocked ?? writeBlocked }),
          ...(blocked === undefined ? {} : { moduleBlocked: blocked }),
        })
      }
    }
    return {
      pack: env.packId,
      scope: request,
      scopeLabel: scopeLabel(request),
      now: env.now(),
      retentionDays: env.retentionDays ?? null,
      states: rows,
    }
  }

  if (method === 'set') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'name', 'value', 'scope', 'confirmPack'], method)
    const moduleId = requiredText(record, 'module')
    const name = requiredText(record, 'name')
    const binding = bindingOf(env, moduleId, name)
    // 机器状态只由机器解释器写：面板设置入口先于其它判据拒绝。
    if (binding.machine !== undefined) {
      throw new Error(`机器状态 ${moduleId}/${name} 只由机器解释器写：面板不能设置`)
    }
    requireWritable(env, moduleId)
    if (!binding.declaration.panel) {
      throw new Error(`状态 ${moduleId}/${name} 不在面板显示，不能从面板调整`)
    }
    const request = scopeArg(record['scope'], env.packId)
    const store = storeOf(env, moduleId, request)
    const derived = store.derive(binding.declaration)
    if (isPackLevelScope(derived.scope) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const coerced = coerceStateValue(binding.declaration, record['value'])
    if (!coerced.ok) throw new Error(`值不合法：${coerced.reason}`)
    const entry = store.write(binding.declaration, coerced.value)
    return {
      ok: true,
      module: moduleId,
      name,
      value: coerced.value,
      ...(coerced.note === undefined ? {} : { note: coerced.note }),
      scope: entry.scope,
      scopeLabel: scopeLabel(entry.scope),
      at: entry.at,
    }
  }

  if (method === 'reset') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'name', 'scope', 'confirmPack'], method)
    const moduleId = requiredText(record, 'module')
    const name = requiredText(record, 'name')
    const binding = bindingOf(env, moduleId, name)
    // 重置会绕过墓碑把机器倒回旧状态：机器状态只能经 delete（写墓碑）永久删除。
    if (binding.machine !== undefined) {
      throw new Error(
        `机器状态 ${moduleId}/${name} 不能从面板重置：要永久删除请用 delete（会写墓碑，机器之后停在初始状态只读）`,
      )
    }
    requireWritable(env, moduleId)
    const request = scopeArg(record['scope'], env.packId)
    const store = storeOf(env, moduleId, request)
    const derived = store.derive(binding.declaration)
    if (isPackLevelScope(derived.scope) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const key = stateScopeKey(derived.scope)
    const entry = store.readIndex(binding.declaration).find((item) => item.key === key)
    if (entry === undefined) return { ok: true, removed: false, reason: '当前范围没有已存值' }
    const result = store.remove(binding.declaration, entry)
    return {
      ok: true,
      removed: result.removed,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    }
  }

  if (method === 'delete') {
    const record = objectArg(arg, method)
    rejectUnknownKeys(record, ['module', 'name', 'scope', 'all', 'confirmPack', 'confirmMachine'], method)
    const all = record['all'] === true
    const moduleId = record['module']
    const name = record['name']
    if (!all && (typeof moduleId !== 'string' || typeof name !== 'string')) {
      throw new Error('delete 需要 module + name，或 all: true')
    }
    const bindings = all ? env.bindings : [bindingOf(env, moduleId as string, name as string)]
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    const exactScope = record['scope'] === undefined ? undefined : request
    // 机器状态删除是永久的（墓碑）：没有明确确认就不删，先把后果说清楚。
    const confirmMachine = record['confirmMachine'] === true
    let deleted = 0
    const refused: string[] = []
    const machineWarnings: string[] = []
    for (const binding of bindings) {
      if (binding.machine !== undefined && !confirmMachine) {
        refused.push(
          `${binding.moduleId}/${binding.declaration.name}: 机器状态删除会写墓碑并让机器停在初始状态；确认请传 confirmMachine: true`,
        )
        continue
      }
      requireWritable(env, binding.moduleId)
      const store = storeOf(env, binding.moduleId, request)
      for (const entry of store.readIndex(binding.declaration)) {
        if (exactScope !== undefined && !sameScope(entry.scope, exactScope)) continue
        const result = store.remove(binding.declaration, entry)
        if (result.removed) {
          deleted += 1
          if (binding.machine !== undefined) {
            machineWarnings.push(
              `${binding.moduleId}/${binding.declaration.name}（${entry.key}）：已写墓碑，机器之后停在初始状态只读`,
            )
          }
        } else if (result.reason !== undefined) {
          refused.push(`${binding.moduleId}/${binding.declaration.name}: ${result.reason}`)
        }
      }
    }
    return {
      ok: true,
      deleted,
      refused,
      ...(machineWarnings.length === 0 ? {} : { machineWarnings }),
    }
  }

  if (method === 'export') {
    const record = arg === undefined ? {} : objectArg(arg, method)
    rejectUnknownKeys(record, ['scope', 'confirmPack'], method)
    const request = scopeArg(record['scope'], env.packId)
    const confirmedPack = record['confirmPack'] === true
    if (isPackLevelScope(request) && !confirmedPack) {
      throw new Error('包级导出必须二次确认：confirmPack: true')
    }
    const plane = env.dataPlane(request)
    const states: StateStoredEntry[] = []
    for (const moduleId of groupByModule(env.bindings).keys()) {
      states.push(...storeOf(env, moduleId, request).exportAll())
    }
    // 段的 range 用本次请求上限：每条数据都已单独过 export 判定，段不会比它更宽。
    // 分隔符用冒号：id 本身可以带点，用点会把两个不同的段合成一个。
    const sections = [...new Set(states.map((item) => `${item.module}:${item.name}`))].map(
      (name) => ({
        name,
        scope: request,
        count: states.filter((item) => `${item.module}:${item.name}` === name).length,
      }),
    )
    const manifest = buildScopeExportManifest({
      now: env.now(),
      operator: plane.operator,
      operatorPack: env.packId,
      scope: request,
      sections,
    })
    if (!manifest.ok) throw new Error(`导出清单不合法：${manifest.reason}`)
    plane.audit?.record({ scope: request, sections, confirmedPack, operator: plane.operator })
    return { manifest: manifest.manifest, states }
  }

  if (method === 'sweep') {
    const record = arg === undefined ? {} : objectArg(arg, method)
    rejectUnknownKeys(record, ['scope', 'confirmPack'], method)
    const request = scopeArg(record['scope'], env.packId)
    if (isPackLevelScope(request) && record['confirmPack'] !== true) {
      throw new Error('包级范围只读：请给出更窄的 scope（位置/会话/主体），或显式 confirmPack')
    }
    let removed = 0
    let machineRemoved = 0
    for (const [moduleId, moduleBindings] of groupByModule(env.bindings)) {
      requireWritable(env, moduleId)
      const store = storeOf(env, moduleId, request, record['confirmPack'] === true)
      // 机器状态也受保留期约束：记下清理前的条数，回执里如实分开报。
      const machineBefore = moduleBindings
        .filter((binding) => binding.machine !== undefined)
        .map((binding) => [binding.declaration, store.readIndex(binding.declaration).length] as const)
      removed += store.sweep()
      for (const [declaration, before] of machineBefore) {
        machineRemoved += Math.max(0, before - store.readIndex(declaration).length)
      }
    }
    return {
      ok: true,
      removed,
      machineRemoved,
      note: '过期条目已从存档移除；在此之前的读/导出早已按保留期隐藏它们',
    }
  }

  throw new Error(`未知的状态面板方法：${method}`)
}
