/**
 * 数据集合（#60）壳侧测试：
 * - 字段校验与未知字段拒绝；
 * - 分页（cursor + limit）与单条读；
 * - 六项上限（行数、行字节、包总量、索引条数、单页、导出）；
 * - 作用域隔离（跨会话 / 群 / 人）、坏档整份拒绝；
 * - 墓碑与删除后不可检索、导出范围与审计；
 * - 并发（索引后写：最坏孤儿值，不悬空索引）；
 * - 保留期只隐藏、sweep 才真删；
 * - 密钥材料不落进集合文件。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COLLECTION_HARD_LIMITS,
  decideScope,
  type CollectionDeclaration,
  type ScopeDescriptor,
} from 'humanlike-playbook-schema'
import {
  COLLECTIONS_PANEL,
  DeclarativeCollectionStore,
  collectionActionPortOf,
  collectionIndexName,
  collectionRowKey,
  collectionValueName,
  decodeCollectionCursor,
  encodeCollectionCursor,
  invokeCollectionsPanel,
  scanCollectionUsage,
  type CollectionUsage,
} from '../src/declarative-collections.ts'
import type { DataPlanePort, DeletionRequest, ExportAuditInput, ExportAuditPort } from '../src/data-plane.ts'
import { RecordIntegrity } from '../src/integrity.ts'
import type { ImplementationState } from '../src/state.ts'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PACK = 'demo-pack'
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

/** 内存里的 ImplementationState：写入时深拷贝，模拟序列化。 */
class MemoryState implements ImplementationState {
  readonly map = new Map<string, unknown>()
  failWrite: (name: string) => boolean = () => false
  failRemove: (name: string) => boolean = () => false

  read(name: string): unknown {
    const value = this.map.get(name)
    return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown)
  }

  write(name: string, value: unknown): void {
    if (this.failWrite(name)) throw new Error('模拟写盘失败')
    this.map.set(name, JSON.parse(JSON.stringify(value)) as unknown)
  }

  remove(name: string): void {
    if (this.failRemove(name)) throw new Error('模拟删除失败')
    this.map.delete(name)
  }

  raw(name: string): unknown {
    return this.map.get(name)
  }
}

const declaration = (over: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  name: 'notes',
  operations: ['add', 'get', 'update', 'remove', 'list'],
  panel: true,
  fields: [
    { name: 'title', type: 'string', required: true, maxLength: 40 },
    { name: 'score', type: 'number', required: false, min: 0, max: 10 },
    { name: 'mood', type: 'enum', required: false, values: ['calm', 'tired'] },
    { name: 'pinned', type: 'boolean', required: false },
  ],
  ...over,
})

/** 确定性 id：0000000000000001、...0002。 */
function idSequence(): () => string {
  let index = 0
  return () => {
    index += 1
    return index.toString(16).padStart(16, '0')
  }
}

interface FakePlane {
  readonly plane: DataPlanePort
  readonly suppressed: Set<string>
  readonly deletions: DeletionRequest[]
  readonly audits: ExportAuditInput[]
}

function fakePlane(now = NOW, plane: 'conversation' | 'management' = 'management'): FakePlane {
  const suppressed = new Set<string>()
  const deletions: DeletionRequest[] = []
  const audits: ExportAuditInput[] = []
  const audit: ExportAuditPort = { record: (input) => audits.push(input) }
  const port: DataPlanePort = {
    packId: PACK,
    operator: 'tester',
    decide: (request, data, action, extra) => {
      if (extra?.tombstone !== undefined && suppressed.has(extra.tombstone.id)) {
        return { allowed: false, rule: 'tombstone', reason: '这条数据已被删除' }
      }
      return decideScope(data, request, {
        action,
        now,
        plane,
        ...(extra?.dataAt === undefined ? {} : { dataAt: extra.dataAt }),
        ...(extra?.retentionDays === undefined ? {} : { retentionDays: extra.retentionDays }),
        ...(extra?.packLevel === true ? { packLevel: true } : {}),
      })
    },
    suppression: {
      isSuppressed: (target) => suppressed.has(target.id),
      restoreGate: () => ({ ok: true }),
    },
    deletion: {
      onDelete: (request) => {
        deletions.push(request)
        for (const record of request.records) suppressed.add(record.id)
      },
    },
    audit,
  }
  return { plane: port, suppressed, deletions, audits }
}

const scope = (over: Partial<ScopeDescriptor> = {}): ScopeDescriptor => ({
  pack: PACK,
  location: { kind: 'group', id: 'g1' },
  session: 's1',
  ...over,
})

interface StoreOptions {
  readonly state?: MemoryState
  readonly declarations?: readonly CollectionDeclaration[]
  readonly request?: ScopeDescriptor
  readonly now?: number
  readonly retentionDays?: number
  readonly plane?: DataPlanePort
  readonly integrity?: RecordIntegrity
  readonly usage?: () => CollectionUsage
  readonly newId?: () => string
  readonly allowPackLevel?: boolean
}

function store(options: StoreOptions = {}): DeclarativeCollectionStore {
  return new DeclarativeCollectionStore({
    packId: PACK,
    moduleId: 'lookup',
    declarations: options.declarations ?? [declaration()],
    state: options.state ?? new MemoryState(),
    request: options.request ?? scope(),
    now: options.now ?? NOW,
    usage: options.usage ?? (() => ({ rows: 0, bytes: 0 })),
    ...(options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays }),
    ...(options.plane === undefined ? {} : { dataPlane: options.plane }),
    ...(options.integrity === undefined ? {} : { integrity: options.integrity }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    ...(options.allowPackLevel === undefined ? {} : { allowPackLevel: options.allowPackLevel }),
  })
}

test('增查改：字段校验、未知字段拒绝、单条读不碰索引', () => {
  const state = new MemoryState()
  const s = store({ state, newId: idSequence() })
  const row = s.add('notes', { title: 'hello', score: 3, mood: 'calm' })
  assert.match(row.id, /^[0-9a-f]{16}$/)
  assert.deepEqual(row.fields, { title: 'hello', score: 3, mood: 'calm' })

  // 单条读只读值文件：把索引文件弄坏也不影响 get。
  state.map.set(collectionIndexName('notes'), { version: 1, entries: 'broken' })
  const read = s.read('notes', row.id)
  assert.equal(read.kind, 'stored')
  assert.ok(read.kind === 'stored' && read.visible)
  if (read.kind === 'stored' && read.visible) assert.deepEqual(read.row.fields.title, 'hello')

  // 修好索引再改：作用域不变，字段合并。
  state.map.delete(collectionIndexName('notes'))
  const s2 = store({ state, now: NOW + 1000, newId: idSequence() })
  const updated = s2.update('notes', row.id, { score: 9 })
  assert.equal(updated.fields.score, 9)
  assert.equal(updated.fields.title, 'hello')
  assert.equal(updated.at, NOW + 1000)

  // 未知字段 / 非法值一律拒绝。
  assert.throws(() => s2.add('notes', { title: 'x', secret: 'k' }), /未知字段/)
  assert.throws(() => s2.add('notes', { title: 'x', score: 11 }), /不能大于 10/)
  assert.throws(() => s2.add('notes', { score: 1 }), /缺少必填字段/)
  assert.throws(() => s2.update('notes', row.id, { mood: 'angry' }), /必须是/)
})

test('分页：cursor + limit 不重不漏，非法游标拒绝，声明与硬上限取最小值', () => {
  const state = new MemoryState()
  const generator = idSequence()
  for (let i = 0; i < 5; i += 1) {
    store({ state, now: NOW + i, newId: generator }).add('notes', { title: `row-${i}` })
  }
  const s = store({ state })
  const first = s.page('notes', { limit: 2 })
  assert.equal(first.rows.length, 2)
  assert.equal(first.hasMore, true)
  assert.ok(first.nextCursor !== undefined)
  const second = s.page('notes', { limit: 2, cursor: first.nextCursor! })
  assert.equal(second.rows.length, 2)
  const third = s.page('notes', { limit: 2, cursor: second.nextCursor! })
  assert.equal(third.rows.length, 1)
  assert.equal(third.hasMore, false)
  assert.equal(third.nextCursor, undefined)
  const ids = [...first.rows, ...second.rows, ...third.rows].map((row) => row.id)
  assert.equal(new Set(ids).size, 5, '三页合起来不重不漏')

  // 声明的 maxPageSize 只能更低：请求 100 也按 1 取。
  const narrow = store({ state, declarations: [declaration({ limits: { maxPageSize: 1 } })] })
  assert.equal(narrow.page('notes', { limit: 100 }).rows.length, 1)

  assert.throws(() => s.page('notes', { cursor: 'not-a-cursor' }), /cursor/)
  assert.throws(() => s.page('notes', { limit: 0 }), /limit/)
  assert.deepEqual(decodeCollectionCursor(encodeCollectionCursor({ at: 5, key: 'a'.repeat(24) })), {
    v: 1,
    at: 5,
    key: 'a'.repeat(24),
  })
})

test('上限：每集合行数、每行字节、每包总量、索引条数逐项拒绝', () => {
  const state = new MemoryState()
  const rowsLimited = store({
    state,
    declarations: [declaration({ limits: { maxRows: 2 } })],
    newId: idSequence(),
  })
  rowsLimited.add('notes', { title: 'a' })
  rowsLimited.add('notes', { title: 'b' })
  assert.throws(() => rowsLimited.add('notes', { title: 'c' }), /行上限/)

  const rowBytes = store({
    state: new MemoryState(),
    declarations: [declaration({ limits: { maxRowBytes: 32 } })],
    newId: idSequence(),
  })
  assert.throws(() => rowBytes.add('notes', { title: 'x'.repeat(40) }), /超过上限 32/)

  const packBytes = store({
    state: new MemoryState(),
    usage: () => ({ rows: 0, bytes: COLLECTION_HARD_LIMITS.maxTotalBytes }),
    newId: idSequence(),
  })
  assert.throws(() => packBytes.add('notes', { title: 'a' }), /总量将超过上限/)

  const indexLimit = store({
    state: new MemoryState(),
    usage: () => ({ rows: COLLECTION_HARD_LIMITS.maxIndexEntries, bytes: 0 }),
    newId: idSequence(),
  })
  assert.throws(() => indexLimit.add('notes', { title: 'a' }), /索引条数已到上限/)
})

test('作用域隔离：跨会话 / 群 / 人的行既不列出也不读出', () => {
  const state = new MemoryState()
  const fake = fakePlane()
  const mine = scope({ subject: 'u1' })
  const other = [
    scope({ session: 's2', subject: 'u1' }),
    scope({ location: { kind: 'group', id: 'g2' }, subject: 'u1' }),
    scope({ subject: 'u2' }),
    scope({ location: { kind: 'private', id: 'u9' } }),
  ]
  const ids: string[] = []
  const generator = idSequence()
  for (const request of [mine, ...other]) {
    ids.push(store({ state, request, plane: fake.plane, newId: generator }).add('notes', { title: 'x' }).id)
  }
  const s = store({ state, request: mine, plane: fake.plane })
  const page = s.page('notes', { limit: 10 })
  assert.deepEqual(page.rows.map((row) => row.id), [ids[0]])
  for (const id of ids.slice(1)) {
    const read = s.read('notes', id)
    assert.equal(read.kind, 'stored')
    assert.ok(read.kind === 'stored' && !read.visible, '别人的行读得到文件，但判定不可见')
    if (read.kind === 'stored' && !read.visible) {
      assert.equal(
        read.reason.includes('s2') || read.reason.includes('g2') || read.reason.includes('u2'),
        false,
        '原因不回显作用域 id',
      )
    }
  }
})

test('坏档整份拒绝：坏索引、坏行、坏签名都不当空', () => {
  const integrity = new RecordIntegrity({ key: Buffer.alloc(32, 7), source: 'host-secret' })
  const state = new MemoryState()
  const s = store({ state, integrity, newId: idSequence() })
  const row = s.add('notes', { title: 'hello' })

  // 索引被改：签名不符。
  const index = state.raw(collectionIndexName('notes')) as Record<string, unknown>
  state.map.set(collectionIndexName('notes'), { ...index, entries: [] })
  assert.throws(() => s.page('notes'), /完整性异常/)

  // 值被改：签名不符。
  const valueName = collectionValueName('notes', collectionRowKey('notes', row.id))
  const value = state.raw(valueName) as Record<string, unknown>
  state.map.set(valueName, { ...value, fields: { title: 'tampered' } })
  assert.throws(() => s.read('notes', row.id), /完整性异常/)
})

test('坏存档不静默当空：索引指向不存在的行时报错', () => {
  const state = new MemoryState()
  const s = store({ state, newId: idSequence() })
  const row = s.add('notes', { title: 'hello' })
  state.map.delete(collectionValueName('notes', collectionRowKey('notes', row.id)))
  assert.throws(() => s.page('notes'), /索引指向的行文件不存在/)
})

test('墓碑与删除：删除写墓碑，备份里的同一行再也不能被检索', () => {
  const state = new MemoryState()
  const fake = fakePlane()
  const s = store({ state, plane: fake.plane, newId: idSequence() })
  const row = s.add('notes', { title: 'secret', score: 1 })
  const valueName = collectionValueName('notes', collectionRowKey('notes', row.id))
  const backup = state.raw(valueName)

  const result = s.remove('notes', row.id)
  assert.equal(result.removed, true)
  assert.equal(fake.deletions.length, 1)
  assert.equal(fake.deletions[0]?.records[0]?.text.includes('secret'), true, '墓碑 HMAC 输入可以有正文，但落盘只有摘要')
  assert.equal(state.raw(valueName), undefined, '值已删')
  assert.deepEqual(s.readIndex(declaration()), [], '索引已删')

  // 模拟从旧备份恢复同一个文件：墓碑仍压着它。
  state.map.set(valueName, backup)
  const read = s.read('notes', row.id)
  assert.equal(read.kind, 'stored')
  assert.ok(read.kind === 'stored' && !read.visible)
})

test('删除顺序：值删不掉时最坏留下孤儿值，索引已经先删（不悬空）', () => {
  const state = new MemoryState()
  const fake = fakePlane()
  const s = store({ state, plane: fake.plane, newId: idSequence() })
  const row = s.add('notes', { title: 'x' })
  const valueName = collectionValueName('notes', collectionRowKey('notes', row.id))
  state.failRemove = (name) => name === valueName
  assert.throws(() => s.remove('notes', row.id), /模拟删除失败/)
  assert.deepEqual(s.readIndex(declaration()), [], '索引不悬空')
  assert.notEqual(state.raw(valueName), undefined, '孤儿值留下（墓碑已压着）')
})

test('并发写：索引写失败时最坏留下孤儿值，不会出现悬空索引', () => {
  const state = new MemoryState()
  const s = store({ state, newId: idSequence() })
  state.failWrite = (name) => name === collectionIndexName('notes')
  assert.throws(() => s.add('notes', { title: 'x' }), /模拟写盘失败/)
  assert.deepEqual(s.readIndex(declaration()), [])
  const orphan = [...state.map.keys()].filter((name) => name.startsWith('collection-notes-') && !name.endsWith('-index'))
  assert.equal(orphan.length, 1, '值已写、索引没写：孤儿值')
})

test('保留期：读取 / 导出时隐藏，sweep 才真的删', () => {
  const state = new MemoryState()
  const s = store({ state, retentionDays: 30, newId: idSequence() })
  const row = s.add('notes', { title: 'old' })
  const later = store({ state, retentionDays: 30, now: NOW + 31 * 86_400_000 })
  assert.equal(later.page('notes').rows.length, 0, '过期行不列出')
  const read = later.read('notes', row.id)
  assert.ok(read.kind === 'stored' && !read.visible)
  assert.equal(later.exportAll(COLLECTION_HARD_LIMITS.maxExportBytes).sections.length, 0, '过期行不导出')
  const valueName = collectionValueName('notes', collectionRowKey('notes', row.id))
  assert.notEqual(state.raw(valueName), undefined, 'sweep 之前文件还在')
  assert.equal(later.sweep(), 1)
  assert.equal(state.raw(valueName), undefined, 'sweep 之后才真删')
})

test('导出范围：别的会话的行不进导出', () => {
  const state = new MemoryState()
  const generator = idSequence()
  store({ state, request: scope(), newId: generator }).add('notes', { title: 'mine' })
  store({ state, request: scope({ session: 's2' }), newId: generator }).add('notes', { title: 'other' })
  const s = store({ state, request: scope() })
  const exported = s.exportAll(COLLECTION_HARD_LIMITS.maxExportBytes)
  assert.equal(exported.sections.length, 1)
  assert.deepEqual(exported.sections[0]?.rows.map((row) => row.fields.title), ['mine'])
  assert.equal(exported.truncated, false)
})

test('导出上限：超过声明上限时截断并如实标记', () => {
  const state = new MemoryState()
  const s = store({
    state,
    declarations: [declaration({ limits: { maxExportBytes: 60 } })],
    newId: idSequence(),
  })
  s.add('notes', { title: 'a'.repeat(20) })
  s.add('notes', { title: 'b'.repeat(20) })
  const exported = s.exportAll(60)
  assert.equal(exported.truncated, true)
  assert.ok(exported.bytes <= 60)
  assert.ok(exported.reason?.includes('上限'))
})

test('操作声明是封闭的：没允许的操作全部拒绝', () => {
  const state = new MemoryState()
  const readOnly = store({
    state,
    declarations: [declaration({ operations: ['list'] })],
    newId: idSequence(),
  })
  assert.throws(() => readOnly.add('notes', { title: 'x' }), /没有允许操作 add/)
  assert.throws(() => readOnly.read('notes', '0000000000000001'), /没有允许操作 get/)
  assert.deepEqual(readOnly.page('notes', {}).rows, [])
})

test('动作端口：input / state / template 解析，list 回执有上限', () => {
  const state = new MemoryState()
  const s = store({ state, newId: idSequence() })
  const port = collectionActionPortOf(s)
  const context = {
    args: { title: 'from-input', cursor: undefined, limit: 2 },
    states: { energy: 5 },
    stateDeclarations: new Map([
      [
        'energy',
        {
          name: 'energy',
          type: 'number' as const,
          default: 0,
          scope: ['pack' as const],
          panel: true,
        },
      ],
    ]),
  }
  const added = port.run(
    {
      type: 'collection',
      collection: 'notes',
      op: 'add',
      value: {
        title: { template: 't-{{state.energy}}' },
        score: { state: 'energy' },
        mood: 'calm',
      },
    },
    context,
  )
  assert.equal(added.ok, true, added.ok ? '' : added.reason)
  const listed = port.run({ type: 'collection', collection: 'notes', op: 'list', limit: 2 }, context)
  assert.equal(listed.ok, true)
  if (listed.ok) assert.match(listed.text, /集合 notes list/)

  const badInput = port.run(
    { type: 'collection', collection: 'notes', op: 'add', value: { title: { input: 'missing' } } },
    context,
  )
  assert.equal(badInput.ok, false)
})

interface PanelOptions {
  readonly state?: MemoryState
  readonly request?: ScopeDescriptor
  readonly plane?: DataPlanePort
  readonly usage?: () => CollectionUsage
  readonly writeBlocked?: () => string | undefined
  readonly moduleBlocked?: (moduleId: string) => string | undefined
  readonly now?: () => number
  readonly retentionDays?: number
  readonly bindings?: { moduleId: string; declaration: CollectionDeclaration }[]
}

function panelEnv(options: PanelOptions = {}) {
  const state = options.state ?? new MemoryState()
  return {
    packId: PACK,
    bindings: options.bindings ?? [{ moduleId: 'lookup', declaration: declaration() }],
    now: options.now ?? (() => NOW),
    ...(options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays }),
    writeBlocked: options.writeBlocked ?? (() => undefined),
    moduleBlocked: options.moduleBlocked ?? (() => undefined),
    stateFor: () => state,
    dataPlane: (request: ScopeDescriptor) =>
      options.plane ??
      fakePlane(NOW, request.location === undefined && request.session === undefined ? 'management' : 'conversation').plane,
    usage: options.usage ?? (() => ({ rows: 0, bytes: 0 })),
  }
}

test('面板：增改查删分页都可用，写操作过写权与停用判据', () => {
  const env = panelEnv()
  const added = invokeCollectionsPanel(env, 'add', [{ module: 'lookup', collection: 'notes', value: { title: 'a' }, confirmPack: true }]) as {
    row: { id: string }
  }
  assert.match(added.row.id, /^[0-9a-f]{16}$/)
  const listed = invokeCollectionsPanel(env, 'list', [
    { module: 'lookup', collection: 'notes', limit: 1 },
  ]) as { rows: unknown[]; hasMore: boolean }
  assert.equal(listed.rows.length, 1)
  assert.equal(listed.hasMore, false)
  const got = invokeCollectionsPanel(env, 'get', [
    { module: 'lookup', collection: 'notes', id: added.row.id },
  ]) as { kind: string }
  assert.equal(got.kind, 'stored')
  invokeCollectionsPanel(env, 'update', [
    { module: 'lookup', collection: 'notes', id: added.row.id, value: { score: 4 }, confirmPack: true },
  ])
  const removed = invokeCollectionsPanel(env, 'remove', [
    { module: 'lookup', collection: 'notes', id: added.row.id, confirmPack: true },
  ]) as { removed: boolean }
  assert.equal(removed.removed, true)

  const blocked = panelEnv({ writeBlocked: () => '写权不在本世界' })
  assert.throws(
    () => invokeCollectionsPanel(blocked, 'add', [{ module: 'lookup', collection: 'notes', value: { title: 'a' }, confirmPack: true }]),
    /写权不在本世界/,
  )
  const disabled = panelEnv({ moduleBlocked: () => '模块已停用' })
  assert.throws(
    () => invokeCollectionsPanel(disabled, 'add', [{ module: 'lookup', collection: 'notes', value: { title: 'a' }, confirmPack: true }]),
    /模块已停用/,
  )
  // 包级范围默认只读：不带 confirmPack 拒绝写。
  assert.throws(
    () => invokeCollectionsPanel(env, 'add', [{ module: 'lookup', collection: 'notes', value: { title: 'a' } }]),
    /包级范围只读/,
  )
})

test('面板导出：包级必须二次确认，清单段计数与审计元数据一致', () => {
  const fake = fakePlane()
  const env = panelEnv({ plane: fake.plane })
  invokeCollectionsPanel(env, 'add', [
    { module: 'lookup', collection: 'notes', value: { title: 'a' }, confirmPack: true },
  ])
  assert.throws(
    () => invokeCollectionsPanel(env, 'export', [{}]),
    /包级导出必须二次确认/,
  )
  const exported = invokeCollectionsPanel(env, 'export', [{ confirmPack: true }]) as {
    manifest: { sections: { name: string; count: number }[] }
  }
  assert.equal(exported.manifest.sections.length, 1)
  assert.equal(exported.manifest.sections[0]?.count, 1)
  assert.equal(fake.audits.length, 1)
  assert.equal(fake.audits[0]?.confirmedPack, true)
  assert.equal(fake.audits[0]?.sections[0]?.count, 1)
  // 审计只有元数据，没有正文。
  assert.equal(JSON.stringify(fake.audits[0]).includes('"a"'), false)
})

test('面板清除与清理：清除写墓碑并级联，sweep 只动过期行', () => {
  const fake = fakePlane()
  const env = panelEnv({ plane: fake.plane })
  for (const title of ['a', 'b']) {
    invokeCollectionsPanel(env, 'add', [
      { module: 'lookup', collection: 'notes', value: { title }, confirmPack: true },
    ])
  }
  const cleared = invokeCollectionsPanel(env, 'clear', [{ all: true, confirmPack: true }]) as {
    deleted: number
    refused: string[]
  }
  assert.equal(cleared.deleted, 2)
  assert.deepEqual(cleared.refused, [])
  assert.equal(fake.deletions.length, 2)

  const state = new MemoryState()
  const old = store({ state, retentionDays: 30, newId: idSequence() })
  old.add('notes', { title: 'old' })
  const laterPanel = panelEnv({ state, now: () => NOW + 31 * 86_400_000, retentionDays: 30 })
  const swept = invokeCollectionsPanel(laterPanel, 'sweep', [{ confirmPack: true }]) as { removed: number }
  assert.equal(swept.removed, 1, '过期行在显式 sweep 时才删')
})

test('面板目录：只列 panel: true 的声明，不含行数据', () => {
  const env = panelEnv()
  const catalog = invokeCollectionsPanel(env, 'list', [{}]) as {
    collections: { name: string; rows: number; fields: unknown[] }[]
  }
  assert.equal(catalog.collections.length, 1)
  assert.equal(catalog.collections[0]?.name, 'notes')
  assert.equal(catalog.collections[0]?.rows, 0)
  assert.equal(JSON.stringify(catalog).includes('"title":"'), false)
})

test('密钥材料不落进集合文件：完整性签名键与未知字段都不进存档', () => {
  const key = Buffer.alloc(32, 0xab)
  const integrity = new RecordIntegrity({ key, source: 'host-secret' })
  const state = new MemoryState()
  const s = store({ state, integrity, newId: idSequence() })
  s.add('notes', { title: 'hello' })
  const dump = JSON.stringify([...state.map.entries()])
  assert.equal(dump.includes(key.toString('hex')), false, '签名键本身不落盘')
  assert.throws(() => s.add('notes', { title: 'x', apiKey: 'sk-123' }), /未知字段/)
})

test('用量扫描：只数本包目录，行文件与字节都可核对', () => {
  const root = mkdtempSync(join(tmpdir(), 'humanlike-collections-'))
  try {
    const moduleDir = join(root, PACK, 'lookup')
    mkdirSync(moduleDir, { recursive: true })
    const key = 'a'.repeat(24)
    const rowText = '{"version":1}'
    const indexText = '{"version":1,"entries":[]}'
    const otherText = 'xxxx'
    writeFileSync(join(moduleDir, `collection-notes-${key}.json`), rowText)
    writeFileSync(join(moduleDir, collectionIndexName('notes')) + '.json', indexText)
    writeFileSync(join(root, PACK, 'other-world-file.json'), otherText)
    const usage = scanCollectionUsage(root, PACK)
    assert.equal(usage.rows, 1)
    assert.equal(
      usage.bytes,
      Buffer.byteLength(rowText) + Buffer.byteLength(indexText) + Buffer.byteLength(otherText),
    )
    assert.deepEqual(scanCollectionUsage(join(root, 'missing'), PACK), { rows: 0, bytes: 0 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('面板 id 是稳定的契约串', () => {
  assert.equal(COLLECTIONS_PANEL, 'collections')
})

test('包级行：窄请求不能改也不能删，显式确认后才动', () => {
  const state = new MemoryState()
  const packScope: ScopeDescriptor = { pack: PACK }
  const wide = store({ state, request: packScope, allowPackLevel: true, newId: idSequence() })
  const row = wide.add('notes', { title: '包级' })
  const narrow = store({ state, request: scope(), newId: idSequence() })
  assert.throws(() => narrow.update('notes', row.id, { title: '改' }), /包级数据要显式确认/)
  assert.deepEqual(narrow.remove('notes', row.id), {
    removed: false,
    reason: '包级数据要显式确认（confirmPack）后才改',
  })
  // 未确认的包级请求自己也写不了。
  const unconfirmed = store({ state, request: packScope, newId: idSequence() })
  assert.throws(() => unconfirmed.add('notes', { title: 'x' }), /包级数据要显式确认/)
  assert.equal(wide.update('notes', row.id, { title: '改了' }).fields.title, '改了')
})

test('sweep 按作用域：别的会话与未确认的包级行不清，索引不悬空', () => {
  const state = new MemoryState()
  const generator = idSequence()
  const mine = store({ state, request: scope(), retentionDays: 30, newId: generator })
  const mineRow = mine.add('notes', { title: 'mine' })
  const other = store({ state, request: scope({ session: 's2' }), retentionDays: 30, newId: generator })
  const otherRow = other.add('notes', { title: 'other' })
  const wide = store({ state, request: { pack: PACK }, retentionDays: 30, allowPackLevel: true, newId: generator })
  const packRow = wide.add('notes', { title: 'pack' })

  const later = store({ state, request: scope(), retentionDays: 30, now: NOW + 31 * 86_400_000 })
  assert.equal(later.sweep(), 1, '只清本会话那一行')
  const valueOf = (id: string) => collectionValueName('notes', collectionRowKey('notes', id))
  assert.equal(state.raw(valueOf(mineRow.id)), undefined)
  assert.notEqual(state.raw(valueOf(otherRow.id)), undefined, '别的会话的行留着')
  assert.notEqual(state.raw(valueOf(packRow.id)), undefined, '未确认的包级行留着')
  // 索引仍指向存在的值：整页读不抛错（过期行按保留期隐藏，但索引没被清掉）。
  const after = store({ state, request: scope({ session: 's2' }), retentionDays: 30, now: NOW + 31 * 86_400_000 })
  assert.equal(after.page('notes').rows.length, 0)
  const confirmed = store({
    state,
    request: { pack: PACK },
    retentionDays: 30,
    allowPackLevel: true,
    now: NOW + 31 * 86_400_000,
  })
  assert.equal(confirmed.sweep(), 1, '显式确认后才清包级行')
  assert.equal(state.raw(valueOf(packRow.id)), undefined)
})


test('隐藏集合也按保留期清理：panel:false 的旧行不再永远占位（审查 M34）', () => {
  const state = new MemoryState()
  const hidden = declaration({ name: 'hidden', panel: false })
  const old = store({ state, declarations: [hidden], retentionDays: 30, newId: idSequence() })
  old.add('hidden', { title: 'old' })
  const env = panelEnv({
    state,
    now: () => NOW + 31 * 86_400_000,
    retentionDays: 30,
    bindings: [{ moduleId: 'lookup', declaration: hidden }],
  })
  const swept = invokeCollectionsPanel(env, 'sweep', [{ confirmPack: true }]) as { removed: number }
  assert.equal(swept.removed, 1, '面板隐藏不等于不清理')
})

test('面板导出总量是整份的预算：两个集合加起来不超过最小上限（审查 M35）', () => {
  const state = new MemoryState()
  const first = declaration({ name: 'first', limits: { maxExportBytes: 80 } })
  const second = declaration({ name: 'second', limits: { maxExportBytes: 80 } })
  const seeded = store({ state, declarations: [first, second], newId: idSequence() })
  // 每个集合各一行：单独导得下，两个加起来超预算。
  seeded.add('first', { title: 'a'.repeat(40) })
  seeded.add('second', { title: 'b'.repeat(40) })
  const env = panelEnv({
    state,
    bindings: [
      { moduleId: 'lookup', declaration: first },
      { moduleId: 'lookup', declaration: second },
    ],
  })
  const exported = invokeCollectionsPanel(env, 'export', [{ confirmPack: true }]) as {
    collections: { collection: string; rows: unknown[] }[]
    truncated?: boolean
  }
  assert.equal(exported.truncated, true, '预算用完要如实说截断')
  const rows = exported.collections.reduce((sum, item) => sum + item.rows.length, 0)
  assert.equal(rows, 1, `预算只够一行，第二个集合这次不该导：${rows}`)
})

test('带点的 id 不撞段名：m1 + x.y 与 m1.x + y 是两段（审查 L19）', () => {
  const fake = fakePlane()
  const env = panelEnv({
    plane: fake.plane,
    bindings: [
      { moduleId: 'm1', declaration: declaration({ name: 'x.y' }) },
      { moduleId: 'm1.x', declaration: declaration({ name: 'y' }) },
    ],
  })
  invokeCollectionsPanel(env, 'add', [
    { module: 'm1', collection: 'x.y', value: { title: 'a' }, confirmPack: true },
  ])
  invokeCollectionsPanel(env, 'add', [
    { module: 'm1.x', collection: 'y', value: { title: 'b' }, confirmPack: true },
  ])
  const exported = invokeCollectionsPanel(env, 'export', [{ confirmPack: true }]) as {
    manifest: { sections: { name: string; count: number }[] }
  }
  assert.deepEqual(exported.manifest.sections.map((item) => item.name).sort(), ['m1.x:y', 'm1:x.y'])
  assert.deepEqual(exported.manifest.sections.map((item) => item.count).sort(), [1, 1])
})
