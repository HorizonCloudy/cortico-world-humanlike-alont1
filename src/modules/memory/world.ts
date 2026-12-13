/**
 * 「记忆与向量」World（可选子模块，默认关闭）。
 *
 * - 从事件库增量采集真人入站消息（含图片 blob），脱敏后嵌入并落本地向量库。
 * - 关系向量：每个人一个多面质心，人与人之间一张带权边。
 * - 检索：余弦 + 关键词 + 近因 + 重要度 + 关系相似度，MMR 去冗余后进前缀。
 * - 默认零模型调用：hash 嵌入 + 纯 TS 扁平索引；API/ONNX 只是可选升级。
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Language } from 'cortico/core/language.ts'
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts'
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import { MEMORY_DEFAULTS, type MemoryConfigSection } from './config.ts'
import {
  ApiEmbedding, EmbeddingService, HashEmbedding, OnnxEmbedding, cosine,
  type EmbeddingBackend,
} from './embedding.ts'
import { captionImage, imageFacts } from './image.ts'
import { importanceOf, parseScenes, summarizeCluster, tokenize } from './pipeline.ts'
import { clipText, isOptedOut, memoryHash, redactMemoryText } from './redact.ts'
import { RelationshipBook } from './relationship.ts'
import { evictionCandidates, renderMemoryBullets, retrieve } from './retrieve.ts'
import { MemoryStore, type VectorFilter } from './vector-store.ts'
import type {
  MemoryBlobRef, MemoryEventLike, MemoryKind, MemoryMedia, MemoryRecord, MemorySearchHit,
  MemoryStudioSnapshot, MemorySyncResult, PersonFacet, PersonSeed,
} from './types.ts'

export interface MemoryWorldOptions {
  dataDir: string
  timezone?: string
  cfg?: MemoryConfigSection
  now?: () => number
  activeChannel?: () => string
  peopleSeeds?: () => PersonSeed[]
  secret?: (name: string) => string | undefined
}

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url))

interface RuntimeState {
  version: 1
  cursor: number
  lastSyncAt: number
  nextId: number
  /** channelKey → 最近发言人，用于连边。 */
  lastSpeaker: Record<string, string>
}

interface Adapted {
  text: string
  hash: string
  at: number
  scene: string
  personId?: string
  groupId?: string
  source: string
  kind: MemoryKind
  media?: MemoryMedia
}

function freshRuntime(): RuntimeState {
  return { version: 1, cursor: 0, lastSyncAt: 0, nextId: 1, lastSpeaker: {} }
}

const POSITIVE = ['开心', '喜欢', '谢谢', '可爱', '厉害', '哈哈', '笑死', '好耶', '棒', '爱', '舒服', '顺利']
const NEGATIVE = ['难过', '烦', '讨厌', '生气', '崩溃', '哭', '累', '压力', '失望', '吵架', '滚', '气死']
const EMOJI_RE = /\p{Extended_Pictographic}/u

function sentimentOf(text: string): number {
  let score = 0
  for (const word of POSITIVE) if (text.includes(word)) score += 0.3
  for (const word of NEGATIVE) if (text.includes(word)) score -= 0.3
  return Math.max(-1, Math.min(1, score))
}

function facetOf(text: string): PersonFacet {
  if (EMOJI_RE.test(text)) return 'style'
  if (NEGATIVE.some((w) => text.includes(w)) || POSITIVE.some((w) => text.includes(w))) return 'emotion'
  if (/[yY][yY][dD][sS]|xswl|awsl|草|梗|哈哈/.test(text)) return 'humor'
  return 'topics'
}

export const MEMORY_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_memory',
  description:
    '管理本地长期记忆与向量索引。remember=记一条（可指定 about 人物）；recall=语义+关键词回捞；'
    + 'forget=按 id 删除；inspect=看某条详情；link=把两条记忆连起来；pin=固定/取消固定；stats=统计；rebuild=按当前模型重建索引。',
  tags: ['read', 'write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['remember', 'recall', 'forget', 'inspect', 'link', 'pin', 'stats', 'rebuild'], description: '操作类型。' },
      text: { type: 'string', description: '[remember] 要记的内容（会先脱敏）。' },
      about: { type: 'string', description: '[remember] 涉及的人物账号或称呼。' },
      query: { type: 'string', description: '[recall] 检索语句。' },
      id: { type: 'string', description: '[forget/inspect/link/pin] 记忆 id，如 m12。' },
      linkTo: { type: 'string', description: '[link] 另一条记忆 id。' },
      pinned: { type: 'boolean', description: '[pin] true 固定，false 取消。' },
      k: { type: 'integer', minimum: 1, maximum: 20, description: '[recall] 返回条数。' },
    },
    required: ['action'],
  },
}

export class MemoryWorld implements World {
  readonly id = 'memory'
  private readonly cfg: MemoryConfigSection
  private readonly dir: string
  private readonly now: () => number
  private readonly activeChannel?: () => string
  private readonly peopleSeeds?: () => PersonSeed[]
  private readonly secret?: (name: string) => string | undefined
  private readonly store: MemoryStore
  private readonly relations: RelationshipBook
  private readonly hashEmbedding: HashEmbedding
  private readonly service: EmbeddingService
  private state: RuntimeState = freshRuntime()
  private host: WorldHost | null = null
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private syncTail: Promise<MemorySyncResult> = Promise.resolve({ enabled: false, processed: 0, ingested: 0, merged: 0, cursor: 0, error: null })
  private sinceConsolidate = 0
  private lastError = ''

  constructor(opts: MemoryWorldOptions) {
    this.cfg = {
      ...MEMORY_DEFAULTS,
      ...opts.cfg,
      embedding: { ...MEMORY_DEFAULTS.embedding, ...opts.cfg?.embedding },
      image: { ...MEMORY_DEFAULTS.image, ...opts.cfg?.image },
      retrieval: { ...MEMORY_DEFAULTS.retrieval, ...opts.cfg?.retrieval },
      prompt: { ...MEMORY_DEFAULTS.prompt, ...opts.cfg?.prompt },
      privacy: { ...MEMORY_DEFAULTS.privacy, ...opts.cfg?.privacy },
    }
    this.dir = join(opts.dataDir, 'memory')
    this.now = opts.now ?? (() => Date.now())
    this.activeChannel = opts.activeChannel
    this.peopleSeeds = opts.peopleSeeds
    this.secret = opts.secret
    this.hashEmbedding = new HashEmbedding(this.cfg.embedding.dim)
    const hashInfo = this.hashEmbedding.info()
    this.service = new EmbeddingService({ primary: this.buildPrimary(), fallback: this.hashEmbedding })
    this.store = new MemoryStore(this.dir, hashInfo.id, hashInfo.dim)
    // 关系向量固定用 hash 空间：不随记忆嵌入模型换代而失效，跨重启可比。
    this.relations = new RelationshipBook(join(this.dir, 'relations.json'), hashInfo.id, hashInfo.dim)
    this.loadState()
  }

  private buildPrimary(): EmbeddingBackend[] {
    const kind = this.cfg.embedding.backend
    const onnx = (): EmbeddingBackend => new OnnxEmbedding({ modelDir: this.cfg.embedding.onnxModelPath })
    const api = (): EmbeddingBackend => new ApiEmbedding({
      baseUrl: this.cfg.embedding.apiBaseUrl,
      model: this.cfg.embedding.apiModel,
      apiKey: this.secret?.(this.cfg.embedding.apiKeyName),
      timeoutMs: this.cfg.embedding.timeoutSec * 1000,
      batchSize: this.cfg.embedding.batchSize,
    })
    if (kind === 'onnx') return [onnx()]
    if (kind === 'api') return [api()]
    if (kind === 'auto') {
      const out: EmbeddingBackend[] = []
      if (this.cfg.embedding.onnxModelPath) out.push(onnx())
      if (this.cfg.embedding.apiBaseUrl && this.cfg.embedding.apiModel) out.push(api())
      return out
    }
    return []
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  async start(host: WorldHost): Promise<void> {
    this.host = host
    this.store.load()
    this.relations.load()
    await this.service.init()
    const info = this.service.info()
    const storedModel = this.store.modelId()
    const needsRebuild = this.store.stats().records > 0 && storedModel !== info.id
    this.store.setModel(info.id, info.dim || this.store.dim())
    if (!this.state.cursor) {
      try {
        const latest = await Promise.resolve(host.store.latestCursor())
        if (Number.isSafeInteger(latest) && latest > 0) this.state.cursor = latest
      } catch { /* 事件库暂不可用时从 0 起 */ }
      this.saveState()
    }
    if (needsRebuild) void this.rebuild()
  }

  async stop(): Promise<void> {
    this.clearTimer()
    this.saveState()
    try { this.relations.save() } catch { /* 落盘失败不阻塞卸载 */ }
    await this.service.close()
    this.host = null
  }

  /** 备份恢复后即时重载（BackupContext 的 ReloadableModule 契约）。 */
  reload(): void {
    this.store.load()
    this.relations.load()
    this.loadState()
  }

  /** 备份导出前把内存状态刷到磁盘。 */
  flushPending(): void {
    this.saveState()
    try { this.relations.save() } catch { /* 忽略 */ }
  }

  onTurnEnded(): void {
    if (this.syncTimer) return
    const gapSec = Math.max(5, Math.min(600, this.cfg.syncGapSec))
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      void this.flushSync()
    }, gapSec * 1000)
    this.syncTimer.unref?.()
  }

  private clearTimer(): void {
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.syncTimer = null
  }

  /** 面板「立即同步」与定时器共用；返回可读回执。 */
  async flushSync(): Promise<MemorySyncResult> {
    this.clearTimer()
    const run = this.syncTail.then(() => this.doSync()).catch((error) => {
      this.lastError = String(error)
      const result: MemorySyncResult = { processed: 0, ingested: 0, merged: 0, cursor: this.state.cursor, error: this.lastError }
      return result
    })
    this.syncTail = run
    return run
  }

  private async doSync(): Promise<MemorySyncResult> {
    const result: MemorySyncResult = { processed: 0, ingested: 0, merged: 0, cursor: this.state.cursor, error: null }
    const host = this.host
    if (!host) return result
    this.lastError = ''
    const latest = await Promise.resolve(host.store.latestCursor())
    if (!Number.isSafeInteger(latest) || latest <= this.state.cursor) return result
    const events = await Promise.resolve(host.store.range({ fromCursor: this.state.cursor + 1, toCursor: latest }))
    const sorted = [...events].sort((a, b) => a.cursor - b.cursor).slice(0, 3000)
    const seeds = new Map((this.peopleSeeds?.() ?? []).map((seed) => [seed.id, seed]))
    const known = new Set(this.store.all().map((record) => record.hash))
    const prepared: Array<Adapted & { cursor: number }> = []
    for (const event of sorted) {
      const adapted = await this.prepareEvent(event as MemoryEventLike)
      if (!adapted) continue
      if (known.has(adapted.hash)) { result.merged += 1; continue }
      known.add(adapted.hash)
      prepared.push({ ...adapted, cursor: event.cursor })
    }
    if (prepared.length) {
      const vectors = await this.service.embedTexts(prepared.map((item) => item.text))
      const items: Array<{ record: MemoryRecord; vector: Float32Array }> = []
      const batch: Array<{ vec: Float32Array; at: number }> = []
      for (let i = 0; i < prepared.length; i += 1) {
        const item = prepared[i]!
        const vector = vectors[i]!
        const near = this.store.search(vector, 1)[0]
        const nearBatch = batch.find((entry) => entry.vec.length === vector.length && cosine(vector, entry.vec) >= 0.95 && this.now() - entry.at <= 7 * 86_400_000)
        if ((near && near.cosine >= 0.95 && this.now() - near.record.at <= 7 * 86_400_000) || nearBatch) {
          result.merged += 1
          continue
        }
        const record = this.makeRecord(item, vector, seeds, near?.cosine ?? 0)
        items.push({ record, vector })
        batch.push({ vec: vector, at: item.at })
        this.observeRelations(item, record.id)
      }
      this.store.appendMany(items)
      result.ingested = items.length
      await this.afterBatch(items.length)
    }
    if (sorted.length) this.state.cursor = sorted[sorted.length - 1]!.cursor
    this.state.lastSyncAt = this.now()
    this.saveState()
    this.relations.save()
    result.processed = Math.max(0, this.state.cursor - result.cursor)
    result.cursor = this.state.cursor
    return result
  }

  /** 事件 → 脱敏后的记忆素材；不合格返回 null。 */
  private async prepareEvent(event: MemoryEventLike): Promise<Adapted | null> {
    const type = String(event.type ?? '')
    if (type !== 'message' && !type.endsWith('.message')) return null
    if (event.origin !== 'external') return null
    if (event.contextDelivery !== undefined && event.contextDelivery !== 'deliver') return null
    if (event.ephemeral === true) return null
    const at = Date.parse(String(event.ts ?? ''))
    if (!Number.isFinite(at)) return null
    const meta = event.meta && typeof event.meta === 'object' ? event.meta as Record<string, unknown> : {}
    const sender = meta.sender && typeof meta.sender === 'object' ? meta.sender as Record<string, unknown> : {}
    const target = meta.target && typeof meta.target === 'object' ? meta.target as Record<string, unknown> : {}
    const source = String(event.source ?? '')
    const personId = String(sender.openid ?? meta.sender_id ?? meta.user_id ?? event.senderKey ?? source ?? '').slice(0, 80)
    const kindRaw = String(target.kind ?? meta.message_type ?? '').toLowerCase()
    const groupId = ['group', 'channel', '1'].includes(kindRaw)
      ? String(target.id ?? meta.group_id ?? '').slice(0, 40)
      : ''
    if (isOptedOut([personId, groupId], this.cfg.privacy.optOutPeople)) return null
    const raw = String(event.text ?? '')
    const notes: string[] = []
    let media: MemoryMedia | undefined
    const blobs = Array.isArray(event.blobs) ? event.blobs : []
    for (const blob of blobs.slice(0, 2)) {
      if (!blob || typeof blob !== 'object') continue
      const ref = blob as MemoryBlobRef
      if (typeof ref.handle !== 'string' || !/^image\//i.test(String(ref.mime ?? ''))) continue
      const data = this.host?.blob(ref.handle)
      if (!data) continue
      if (data.bytes.byteLength > this.cfg.image.maxKb * 1024) { notes.push('[图片:过大未索引]'); continue }
      const facts = await imageFacts(data.bytes, data.mime, { fallbackText: ref.fallbackText, nearbyText: raw, name: ref.name })
      let caption = ''
      if (this.cfg.image.mode === 'caption' && this.cfg.embedding.apiBaseUrl) {
        caption = await captionImage(data.bytes, data.mime, {
          baseUrl: this.cfg.embedding.apiBaseUrl,
          apiKey: this.secret?.(this.cfg.embedding.apiKeyName),
          model: this.cfg.image.captionModel || this.cfg.embedding.apiModel,
          timeoutMs: this.cfg.embedding.timeoutSec * 1000,
        })
      }
      const label = [...facts.tags, caption].filter(Boolean).join(' ')
      notes.push(`[图片 ${label || facts.contentHash.slice(0, 6)}]`)
      media = {
        blobHandle: ref.handle,
        mime: data.mime,
        contentHash: facts.contentHash,
        perceptualHash: facts.perceptualHash,
        tags: facts.tags,
        caption,
      }
    }
    const redacted = redactMemoryText([raw, ...notes].join(' ').trim(), { redactUrls: this.cfg.privacy.redactUrls })
    if (!redacted) return null
    const text = this.cfg.privacy.storeRawText
      ? redacted
      : `${tokenize(redacted).slice(0, 6).join(' ') || '无文字'}（原话未存）`
    return {
      text,
      hash: memoryHash(text),
      at,
      scene: groupId ? 'group' : 'default',
      ...(personId ? { personId } : {}),
      ...(groupId ? { groupId } : {}),
      source,
      kind: media ? 'sticker' : 'message',
      ...(media ? { media } : {}),
    }
  }

  private makeRecord(item: Adapted & { cursor: number }, vector: Float32Array, seeds: Map<string, PersonSeed>, recentSim: number): MemoryRecord {
    const id = `m${this.state.nextId}`
    this.state.nextId += 1
    const seed = item.personId ? seeds.get(item.personId) : undefined
    return {
      id,
      ns: 'memories',
      kind: item.kind,
      scene: item.scene,
      ...(item.personId ? { personId: item.personId } : {}),
      ...(item.groupId ? { groupId: item.groupId } : {}),
      at: item.at,
      cursor: item.cursor,
      source: item.source,
      text: item.text,
      importance: importanceOf({ text: item.text, kind: item.kind, personName: seed?.callAs, recentSim }),
      hash: item.hash,
      modelId: this.service.info().id,
      dim: vector.length,
      offset: 0,
      links: [],
      ...(item.media ? { media: item.media } : {}),
    }
  }

  private observeRelations(item: Adapted, recordId: string): void {
    if (!item.personId) return
    const channelKey = item.groupId ? `group:${item.groupId}` : `dm:${item.personId}`
    const prev = this.state.lastSpeaker[channelKey]
    this.state.lastSpeaker[channelKey] = item.personId
    const vector = this.hashEmbedding.embedOne(item.text)
    this.relations.observe({
      personId: item.personId,
      vector,
      facet: facetOf(item.text),
      at: item.at,
      ...(prev && prev !== item.personId ? { peerId: prev } : {}),
      sentiment: sentimentOf(item.text),
      initiated: !prev,
      evidenceId: recordId,
    })
  }

  private async afterBatch(added: number): Promise<void> {
    if (!added) return
    const over = this.store.stats().records - this.cfg.maxRecords
    if (over > 0) {
      for (const id of evictionCandidates(this.store, over, this.now(), this.cfg.retrieval.halfLifeDays)) this.store.remove(id)
    }
    const cutoff = this.now() - this.cfg.privacy.retentionDays * 86_400_000
    for (const record of this.store.all()) {
      if (!record.pinned && record.at < cutoff) this.store.remove(record.id)
    }
    this.sinceConsolidate += added
    if (this.sinceConsolidate >= Math.max(20, this.cfg.consolidateEvery)) {
      this.sinceConsolidate = 0
      await this.consolidate()
    }
  }

  /** 聚类 + 提取式摘要；只处理最近 400 条，最多生成 5 个摘要。 */
  private async consolidate(): Promise<void> {
    const recent = this.store.all()
      .filter((record) => record.kind !== 'summary')
      .sort((a, b) => b.at - a.at)
      .slice(0, 400)
    const clusters: Array<{ centroid: Float32Array; members: MemoryRecord[] }> = []
    for (const record of recent) {
      const vec = this.store.vectorOf(record.id)
      if (!vec) continue
      let best = -1
      let bestScore = 0
      for (let i = 0; i < clusters.length; i += 1) {
        const score = cosine(vec, clusters[i]!.centroid)
        if (score > bestScore) { bestScore = score; best = i }
      }
      if (best >= 0 && bestScore >= 0.82) {
        const cluster = clusters[best]!
        cluster.members.push(record)
        const n = cluster.members.length
        for (let d = 0; d < vec.length; d += 1) cluster.centroid[d] = (cluster.centroid[d]! * (n - 1) + vec[d]!) / n
      } else {
        clusters.push({ centroid: Float32Array.from(vec), members: [record] })
      }
    }
    let made = 0
    const items: Array<{ record: MemoryRecord; vector: Float32Array }> = []
    for (const cluster of clusters) {
      if (made >= 5) break
      if (cluster.members.length < 3) continue
      const linkedIds = new Set(cluster.members.flatMap((member) => member.links))
      if (cluster.members.some((member) => linkedIds.has(member.id) && this.store.get(member.id)?.kind === 'summary')) continue
      const summaryText = summarizeCluster(cluster.members, 120)
      const vector = await this.service.embedOne(summaryText)
      const id = `m${this.state.nextId}`
      this.state.nextId += 1
      items.push({
        vector,
        record: {
          id, ns: 'memories', kind: 'summary', scene: cluster.members[0]!.scene,
          ...(cluster.members[0]!.personId ? { personId: cluster.members[0]!.personId } : {}),
          ...(cluster.members[0]!.groupId ? { groupId: cluster.members[0]!.groupId } : {}),
          at: Math.max(...cluster.members.map((member) => member.at)),
          text: summaryText, importance: Math.min(1, Math.max(...cluster.members.map((member) => member.importance)) + 0.1),
          hash: memoryHash(summaryText), modelId: this.service.info().id, dim: vector.length, offset: 0,
          links: cluster.members.map((member) => member.id),
        },
      })
      for (const member of cluster.members) {
        member.links = [...new Set([...member.links, id])].slice(-20)
        this.store.update(member)
      }
      made += 1
    }
    if (items.length) this.store.appendMany(items)
  }

  // ── 状态读写 ────────────────────────────────────────────────────────────

  private statePath(): string { return join(this.dir, 'state.json') }

  private loadState(): void {
    const raw = readJsonSafe<Partial<RuntimeState>>(this.statePath(), () => ({}), 'memory/state.json')
    this.state = {
      version: 1,
      cursor: Number.isSafeInteger(raw.cursor) ? Number(raw.cursor) : 0,
      lastSyncAt: Number.isFinite(raw.lastSyncAt) ? Number(raw.lastSyncAt) : 0,
      nextId: Number.isSafeInteger(raw.nextId) && Number(raw.nextId) > 0 ? Number(raw.nextId) : 1,
      lastSpeaker: raw.lastSpeaker && typeof raw.lastSpeaker === 'object' ? Object.fromEntries(Object.entries(raw.lastSpeaker).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {},
    }
  }

  private saveState(): void {
    writeJsonAtomic(this.statePath(), this.state)
  }

  // ── 提示词 ──────────────────────────────────────────────────────────────

  private sceneNow(): 'group' | 'default' | 'work' {
    const channel = this.activeChannel?.() ?? ''
    if (/(?:^|[.:])(?:group|channel)[.:]/.test(channel)) return 'group'
    if (!channel) return 'default'
    return 'default'
  }

  private async latestInbound(): Promise<{ personId?: string; groupId?: string }> {
    const host = this.host
    if (!host) return {}
    try {
      const latest = await Promise.resolve(host.store.latestCursor())
      if (!Number.isSafeInteger(latest) || latest <= 0) return {}
      const events = await Promise.resolve(host.store.range({ fromCursor: Math.max(1, latest - 40), toCursor: latest }))
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]!
        if (event.origin !== 'external') continue
        const meta = event.meta && typeof event.meta === 'object' ? event.meta as Record<string, unknown> : {}
        const sender = meta.sender && typeof meta.sender === 'object' ? meta.sender as Record<string, unknown> : {}
        const target = meta.target && typeof meta.target === 'object' ? meta.target as Record<string, unknown> : {}
        const personId = String(sender.openid ?? meta.sender_id ?? meta.user_id ?? event.senderKey ?? '') || undefined
        const groupId = ['group', 'channel'].includes(String(target.kind ?? '').toLowerCase()) ? String(target.id ?? '') || undefined : undefined
        return { personId, groupId }
      }
    } catch { /* 事件库不可读时不注入 */ }
    return {}
  }

  async envPromptVars(): Promise<Record<string, string>> {
    const scene = this.sceneNow()
    if (!parseScenes(this.cfg.prompt.scenes).includes(scene)) return {}
    if (!this.store.stats().records || !this.host) return {}
    const { personId, groupId } = await this.latestInbound()
    const filter: VectorFilter = { ns: 'memories' }
    if (groupId) filter.groupId = groupId
    else if (personId) filter.personId = personId
    const pool = this.store.all()
      .filter((record) => record.ns === 'memories' && (!filter.personId || record.personId === filter.personId) && (!filter.groupId || record.groupId === filter.groupId))
      .sort((a, b) => b.at - a.at)
    const anchor = pool.find((record) => this.store.vectorOf(record.id))
    if (!anchor) return {}
    const queryVector = this.store.vectorOf(anchor.id)!
    const personVec = personId ? this.relations.person(personId)?.overall : undefined
    const hits = retrieve(this.store, {
      query: anchor.text,
      queryVector,
      k: this.cfg.retrieval.topK,
      minScore: this.cfg.retrieval.minScore,
      halfLifeDays: this.cfg.retrieval.halfLifeDays,
      mmrLambda: this.cfg.retrieval.mmrLambda,
      now: this.now(),
      filter,
      ...(personVec && personVec.length === queryVector.length ? { personVector: Float32Array.from(personVec) } : {}),
      relationWeight: 0.6,
    })
    const bullets = renderMemoryBullets(hits, { budgetChars: this.cfg.prompt.budgetChars, now: this.now() })
    const relation = this.renderRelationLine(personId)
    return {
      'memory.block': bullets.join('\n'),
      'memory.relation': relation,
    }
  }

  private renderRelationLine(personId?: string): string {
    if (!personId) return ''
    const seed = (this.peopleSeeds?.() ?? []).find((item) => item.id === personId)
    const person = this.relations.person(personId)
    if (!seed && !person) return ''
    const parts: string[] = []
    if (seed) {
      parts.push(`${clipText(seed.callAs || seed.id, 20)}（${seed.tier} · ${Math.round(seed.score)} 分）`)
      if (seed.tags.length) parts.push(`印象：${seed.tags.slice(0, 4).join('、')}`)
      if (seed.avoid) parts.push(`别碰：${clipText(seed.avoid, 30)}`)
    } else if (person) {
      parts.push(`记忆样本 ${person.sampleCount} 条`)
    }
    if (person && person.drift >= 0.25) parts.push('最近话题/关系变化较大')
    return parts.length ? `- ${parts.join('；')}` : ''
  }

  // ── 工具 ────────────────────────────────────────────────────────────────

  tools(): ToolDef[] {
    return [{ ...MEMORY_TOOL_DECL, handler: async (args) => this.runTool(args) }]
  }

  private async runTool(args: Record<string, unknown>): Promise<string> {
    const action = String(args.action ?? 'stats')
    if (action === 'remember') {
      const text = redactMemoryText(String(args.text ?? ''), { redactUrls: this.cfg.privacy.redactUrls })
      if (!text) return '请提供要记的内容。'
      const vector = await this.service.embedOne(text)
      const about = typeof args.about === 'string' ? args.about.trim().slice(0, 80) : ''
      const item: Adapted & { cursor: number } = {
        text, hash: memoryHash(text), at: this.now(), scene: this.sceneNow(), source: 'tool', kind: 'note', cursor: 0,
        ...(about ? { personId: about } : {}),
      }
      const record = this.makeRecord(item, vector, new Map(), 0)
      this.store.append(record, vector)
      if (about) this.observeRelations(item, record.id)
      return `已记下（${record.id}）：${clipText(text, 60)}`
    }
    if (action === 'recall') {
      const query = String(args.query ?? '').trim()
      if (!query) return '请提供检索语句。'
      const k = Number.isSafeInteger(args.k) ? Number(args.k) : this.cfg.retrieval.topK
      const hits = await this.searchMemory(query, {}, k)
      if (!hits.length) return '没有找到相关记忆。'
      return hits.map((hit, index) => `${index + 1}. [${hit.record.id}] ${clipText(hit.record.text, 70)}（${hit.score.toFixed(2)}）`).join('\n')
    }
    if (action === 'forget') {
      const id = String(args.id ?? '').trim()
      if (!id) return '请提供要忘掉的记忆 id。'
      return this.store.remove(id) ? `已忘掉 ${id}。` : `没有找到 ${id}。`
    }
    if (action === 'inspect') {
      const record = this.store.get(String(args.id ?? ''))
      if (!record) return '没有找到这条记忆。'
      return [
        `${record.id} · ${record.kind} · ${new Date(record.at).toLocaleString()}`,
        record.personId ? `人物：${record.personId}` : '', record.groupId ? `群：${record.groupId}` : '',
        `重要度：${record.importance.toFixed(2)} · 链接：${record.links.length}`,
        clipText(record.text, 200),
      ].filter(Boolean).join('\n')
    }
    if (action === 'link') {
      const id = String(args.id ?? '').trim()
      const to = String(args.linkTo ?? '').trim()
      const a = this.store.get(id)
      const b = this.store.get(to)
      if (!a || !b) return '两条记忆都要存在才能连接。'
      a.links = [...new Set([...a.links, to])].slice(-20)
      b.links = [...new Set([...b.links, id])].slice(-20)
      this.store.update(a)
      this.store.update(b)
      return `已连接 ${id} ↔ ${to}。`
    }
    if (action === 'pin') {
      const record = this.store.get(String(args.id ?? ''))
      if (!record) return '没有找到这条记忆。'
      record.pinned = args.pinned !== false
      this.store.update(record)
      return record.pinned ? `已固定 ${record.id}。` : `已取消固定 ${record.id}。`
    }
    if (action === 'rebuild') return this.rebuild()
    const stats = this.store.stats()
    return `记忆 ${stats.records} 条（固定 ${stats.pinned}）· 向量 ${(stats.bytes / 1024).toFixed(0)} KB · ${this.service.info().label} · 游标 #${this.state.cursor}`
  }

  // ── 面板/Studio 公开方法 ────────────────────────────────────────────────

  async searchMemory(query: string, filter: VectorFilter, k = 10): Promise<MemorySearchHit[]> {
    if (!query.trim() || !this.store.stats().records) return []
    const queryVector = await this.service.embedOne(query)
    return retrieve(this.store, {
      query,
      queryVector,
      k,
      minScore: 0,
      halfLifeDays: this.cfg.retrieval.halfLifeDays,
      mmrLambda: 1,
      now: this.now(),
      filter: { ...filter, ns: filter.ns ?? 'memories' },
    })
  }

  personDetail(personId: string): {
    id: string; samples: number; drift: number; facets: Record<string, number[]>
    nearest: Array<{ id: string; score: number }>
    edges: Array<{ id: string; a: string; b: string; type: string; weight: number; sentiment: number }>
    recent: Array<{ id: string; text: string; at: number }>
  } | null {
    const person = this.relations.person(personId)
    if (!person) return null
    return {
      id: personId,
      samples: person.sampleCount,
      drift: person.drift,
      facets: Object.fromEntries(Object.entries(person.facets).map(([key, vec]) => [key, (vec ?? []).slice(0, 8)])),
      nearest: this.relations.nearestPeople(personId, 3),
      edges: this.relations.edges().filter((edge) => edge.a === personId || edge.b === personId).slice(0, 20)
        .map((edge) => ({ id: edge.id, a: edge.a, b: edge.b, type: edge.type, weight: edge.weight, sentiment: edge.sentiment })),
      recent: this.store.all().filter((record) => record.personId === personId).sort((a, b) => b.at - a.at).slice(0, 10)
        .map((record) => ({ id: record.id, text: record.text, at: record.at })),
    }
  }

  deleteRecord(id: string): boolean {
    return this.store.remove(id)
  }

  pinRecord(id: string, pinned: boolean): boolean {
    const record = this.store.get(id)
    if (!record) return false
    record.pinned = pinned
    return this.store.update(record)
  }

  setEdgeType(id: string, type: string): boolean {
    const ok = this.relations.setEdgeType(id, type)
    if (ok) this.relations.save()
    return ok
  }

  removePerson(personId: string): number {
    let removed = 0
    for (const record of this.store.all()) {
      if (record.personId === personId && this.store.remove(record.id)) removed += 1
    }
    if (this.relations.removePerson(personId)) { this.relations.save(); removed += 1 }
    return removed
  }

  async rebuild(): Promise<string> {
    const records = this.store.all().filter((record) => !record.tombstone)
    if (!records.length) return '还没有可重建的记忆。'
    const vectors = await this.service.embedTexts(records.map((record) => record.text))
    this.store.replaceAll(records.map((record, index) => ({ record, vector: vectors[index]! })))
    this.store.setModel(this.service.info().id, vectors[0]?.length ?? this.store.dim())
    this.store.saveManifest()
    return `已按「${this.service.info().label}」重建 ${records.length} 条记忆向量。`
  }

  exportData(includeVectors = false): Record<string, unknown> {
    return {
      version: 1,
      exportedAt: new Date(this.now()).toISOString(),
      modelId: this.store.modelId(),
      records: this.store.all().map((record) => ({
        ...record,
        ...(includeVectors && this.store.vectorOf(record.id)
          ? { vector: [...this.store.vectorOf(record.id)!] }
          : {}),
      })),
      people: this.relations.people(),
      edges: this.relations.edges(),
    }
  }

  studioSnapshot(): MemoryStudioSnapshot {
    const stats = this.store.stats()
    const status = this.service.status()
    return {
      backend: status.info.backend,
      modelId: status.info.id,
      dim: status.info.dim || stats.dim,
      ready: !status.fallback,
      fallback: status.fallback,
      lastError: status.lastError || this.lastError,
      records: stats.records,
      pinned: stats.pinned,
      bytes: stats.bytes,
      cursor: this.state.cursor,
      people: this.relations.people().slice(0, 30).map((person) => ({
        id: person.personId,
        samples: person.sampleCount,
        drift: Math.round(person.drift * 100) / 100,
        facets: Object.keys(person.facets),
      })),
      edges: this.relations.edges().slice(0, 20).map((edge) => ({
        id: edge.id, a: edge.a, b: edge.b, type: edge.type,
        weight: Math.round(edge.weight * 100) / 100,
        sentiment: Math.round(edge.sentiment * 100) / 100,
      })),
      recent: this.store.recent(12).map((record) => ({
        id: record.id, kind: record.kind, text: clipText(record.text, 80), at: record.at,
        importance: record.importance,
        ...(record.personId ? { personId: record.personId } : {}),
        ...(record.groupId ? { groupId: record.groupId } : {}),
      })),
    }
  }

  webUi(_language?: Language): WorldWebUiDecl {
    const online = Boolean(this.host)
    return {
      lamps: [{ label: '记忆', state: online ? 'online' : 'offline', hint: '本地记忆与向量索引' }],
      promptDocs: [{
        key: 'worlds.humanlike.memory',
        title: '人味 · 记忆与向量',
        description: '从本地事件库回捞与当前对象/群相关的往事和关系温度；只注入摘要，不注入向量。',
        path: ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [
          { name: 'memory.block', description: '与当前语境最相关的记忆摘要（已脱敏、受字符预算限制）。', multiline: true },
          { name: 'memory.relation', description: '当前对象的关系温度与雷点提醒；没有对象时为空。' },
        ],
      }],
    }
  }
}
