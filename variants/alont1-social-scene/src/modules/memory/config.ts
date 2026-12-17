/**
 * 「记忆与向量」配置段：worlds.humanlike.memory.*
 *
 * 与 voice 一样，本包 cfg 是启动快照，除标注 x-hot 的字段外都要重启 World 生效。
 * 默认路径零依赖、零网络：hash 嵌入 + 本地扁平索引。
 */
import type { ConfigGroup } from 'cortico/core/types.ts'

export type EmbeddingBackendKind = 'auto' | 'hash' | 'api' | 'onnx'
export type ImageEmbedMode = 'off' | 'tags' | 'caption' | 'clip'

export interface MemoryEmbeddingConfig {
  /** auto = 依次探测 onnx → api → hash。 */
  backend: EmbeddingBackendKind
  /** 模型名或预设 id；hash 后端只用作标签。 */
  model: string
  /** hash 后端的特征维度；ONNX/API 以模型自身维度为准。 */
  dim: number
  /** 本地 ONNX 模型目录（含 model.onnx 与 tokenizer 文件）。 */
  onnxModelPath: string
  /** OpenAI 兼容的 embeddings 端点根地址，例如 https://api.example.com/v1。 */
  apiBaseUrl: string
  apiModel: string
  /** 存密钥的部署 secret 名，不存密钥本身。 */
  apiKeyName: string
  timeoutSec: number
  batchSize: number
}

export interface MemoryImageConfig {
  mode: ImageEmbedMode
  /** caption 模式用的视觉模型名（走 embeddings 同源的 API 或宿主能力）。 */
  captionModel: string
  /** 单张图片入库上限（KB）。 */
  maxKb: number
}

export interface MemoryRetrievalConfig {
  topK: number
  minScore: number
  halfLifeDays: number
  mmrLambda: number
}

export interface MemoryPromptConfig {
  budgetChars: number
  /** 竖线分隔的场合白名单。 */
  scenes: string
}

export interface MemoryPrivacyConfig {
  /** 关掉只存摘要与统计，不留原话。 */
  storeRawText: boolean
  /** 竖线分隔的账号/群号黑名单：完全不分析。 */
  optOutPeople: string
  redactUrls: boolean
  retentionDays: number
}

export interface MemoryConfigSection {
  embedding: MemoryEmbeddingConfig
  image: MemoryImageConfig
  maxRecords: number
  consolidateEvery: number
  /** 回合结束后的同步节流（秒）。 */
  syncGapSec: number
  retrieval: MemoryRetrievalConfig
  prompt: MemoryPromptConfig
  privacy: MemoryPrivacyConfig
}

export const MEMORY_DEFAULTS: MemoryConfigSection = {
  embedding: {
    backend: 'auto',
    model: 'hash-v1',
    dim: 384,
    onnxModelPath: '',
    apiBaseUrl: '',
    apiModel: '',
    apiKeyName: 'MEMORY_EMBED_API_KEY',
    timeoutSec: 20,
    batchSize: 16,
  },
  image: { mode: 'tags', captionModel: '', maxKb: 512 },
  maxRecords: 20_000,
  consolidateEvery: 200,
  syncGapSec: 30,
  retrieval: { topK: 8, minScore: 0.2, halfLifeDays: 30, mmrLambda: 0.7 },
  prompt: { budgetChars: 480, scenes: 'default|group' },
  privacy: { storeRawText: true, optOutPeople: '', redactUrls: true, retentionDays: 180 },
}

const REBOOT = '重启 World 生效。'

export const MEMORY_CONFIG_GROUP: ConfigGroup = {
  id: 'world:memory',
  owner: 'world:memory',
  schema: {
    type: 'object',
    title: '记忆与向量',
    description: '把聊天、时刻与人物档案嵌入成本地向量，按相关度回捞；默认零模型调用、零网络。',
    properties: {
      'worlds.memory.embedding.backend': {
        type: 'string',
        enum: ['auto', 'hash', 'api', 'onnx'],
        title: '嵌入后端',
        'x-hot': false,
        description: `auto 会依次探测 onnx → api → hash；hash 是内置零依赖方案。${REBOOT}`,
      },
      'worlds.memory.embedding.model': {
        type: 'string',
        title: '嵌入模型名 / 预设',
        'x-hot': false,
        description: `API 或 ONNX 后端使用的模型标识；hash 后端只作为显示标签。${REBOOT}`,
      },
      'worlds.memory.embedding.dim': {
        type: 'integer',
        minimum: 64,
        maximum: 1536,
        title: '哈希嵌入维度',
        'x-hot': false,
        description: `仅 hash 后端生效，默认 384；改维度会让旧向量失效并自动重建。${REBOOT}`,
      },
      'worlds.memory.embedding.onnxModelPath': {
        type: 'string',
        title: '本地 ONNX 模型目录',
        'x-hot': false,
        'x-path': { kind: 'directory', extensions: ['.onnx', '.json', '.txt'] },
        description: `放 model.onnx 与 tokenizer 文件的目录；留空则不启用 ONNX。${REBOOT}`,
      },
      'worlds.memory.embedding.apiBaseUrl': {
        type: 'string',
        title: 'Embeddings API 根地址',
        'x-hot': false,
        description: `OpenAI 兼容地址，例如 https://api.example.com/v1；会请求 /embeddings。${REBOOT}`,
      },
      'worlds.memory.embedding.apiModel': {
        type: 'string',
        title: 'Embeddings API 模型名',
        'x-hot': false,
        description: '例如 text-embedding-3-small、bge-m3。',
      },
      'worlds.memory.embedding.apiKeyName': {
        type: 'string',
        title: 'API 密钥的 secret 名',
        'x-hot': false,
        description: '只存名字：密钥放部署 .env / secret 里，不写进配置文件。',
      },
      'worlds.memory.embedding.timeoutSec': {
        type: 'integer',
        minimum: 3,
        maximum: 120,
        title: 'API 超时（秒）',
        'x-hot': false,
        description: '超时即降级到下一个后端，不阻塞聊天。',
      },
      'worlds.memory.embedding.batchSize': {
        type: 'integer',
        minimum: 1,
        maximum: 128,
        title: '每批嵌入条数',
        'x-hot': false,
        description: 'API 一次请求的条数，默认 16。',
      },
      'worlds.memory.image.mode': {
        type: 'string',
        enum: ['off', 'tags', 'caption', 'clip'],
        title: '图片嵌入方式',
        'x-hot': false,
        description: `tags=感知哈希+标签+上下文（默认，轻）；caption=视觉模型转文字；clip=本地 CLIP/SigLIP 像素向量。${REBOOT}`,
      },
      'worlds.memory.image.captionModel': {
        type: 'string',
        title: '图片描述模型名',
        'x-hot': false,
        description: 'caption 模式使用；留空则沿用 embeddings API 的配置。',
      },
      'worlds.memory.image.maxKb': {
        type: 'integer',
        minimum: 32,
        maximum: 4096,
        title: '单图大小上限（KB）',
        'x-hot': false,
        description: '超过就只记元数据，不做嵌入，避免吃满内存。',
      },
      'worlds.memory.maxRecords': {
        type: 'integer',
        minimum: 500,
        maximum: 100_000,
        title: '记忆条数上限',
        'x-hot': false,
        description: `超过后按重要度与时间衰减淘汰，默认 20000。${REBOOT}`,
      },
      'worlds.memory.consolidateEvery': {
        type: 'integer',
        minimum: 20,
        maximum: 5000,
        title: '每多少条做一次整合',
        'x-hot': false,
        description: '把相近记忆聚成摘要并更新关系质心；纯本地计算，不调模型。',
      },
      'worlds.memory.syncGapSec': {
        type: 'integer',
        minimum: 5,
        maximum: 600,
        title: '同步节流（秒）',
        'x-hot': false,
        description: '回合结束后延迟多久再读事件库，默认 30 秒；可批量摊薄嵌入开销。',
      },
      'worlds.memory.retrieval.topK': {
        type: 'integer',
        minimum: 1,
        maximum: 30,
        title: '每次回捞条数',
        'x-hot': true,
        description: '进前缀的候选上限，默认 8；最终还会被字符预算裁剪。',
      },
      'worlds.memory.retrieval.minScore': {
        type: 'number',
        minimum: 0,
        maximum: 1,
        title: '回捞最低分',
        'x-hot': true,
        description: '融合分数低于它的记忆不注入，默认 0.2。',
      },
      'worlds.memory.retrieval.halfLifeDays': {
        type: 'integer',
        minimum: 1,
        maximum: 365,
        title: '记忆半衰期（天）',
        'x-hot': false,
        description: '越久权重越低，默认 30 天。',
      },
      'worlds.memory.retrieval.mmrLambda': {
        type: 'number',
        minimum: 0,
        maximum: 1,
        title: '去冗余强度',
        'x-hot': false,
        description: '1=只看相关度，越低越强调多样性，默认 0.7。',
      },
      'worlds.memory.prompt.budgetChars': {
        type: 'integer',
        minimum: 80,
        maximum: 2000,
        title: '记忆段字符预算',
        'x-hot': true,
        description: '硬上限，默认 480 字；超出的记忆按分数截断。',
      },
      'worlds.memory.prompt.scenes': {
        type: 'string',
        title: '注入记忆的场合',
        'x-hot': false,
        description: '竖线分隔，默认 default|group；工作语境不建议注入私人记忆。',
      },
      'worlds.memory.privacy.storeRawText': {
        type: 'boolean',
        title: '保存脱敏后的原话',
        'x-hot': false,
        description: '关闭后只存摘要与统计，不留原话；检索质量会下降。',
      },
      'worlds.memory.privacy.optOutPeople': {
        type: 'string',
        title: '不分析的人 / 群（竖线分隔）',
        'x-hot': false,
        description: '账号或群号命中就完全跳过，不存任何记忆。',
      },
      'worlds.memory.privacy.redactUrls': {
        type: 'boolean',
        title: '脱敏网址',
        'x-hot': false,
        description: '默认开启：只保留域名，避免把私密链接写进记忆。',
      },
      'worlds.memory.privacy.retentionDays': {
        type: 'integer',
        minimum: 7,
        maximum: 3650,
        title: '保留天数',
        'x-hot': false,
        description: `超期记忆在下次整理时删除，默认 180 天。${REBOOT}`,
      },
    },
  },
}
