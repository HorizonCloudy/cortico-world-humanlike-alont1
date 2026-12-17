/**
 * 「语料与提示词导入」配置段：worlds.humanlike.corpus.*
 *
 * 导入是显式动作：本地文件由控制台选择，在线导入只在用户点按并填网址时发生。
 */
import type { ConfigGroup } from 'cortico/core/types.ts'

export interface CorpusImportConfig {
  allowUrl: boolean
  urlTimeoutSec: number
  maxRedirects: number
  maxDocMb: number
  maxDocs: number
  /** 默认拒绝 localhost / 内网地址，避免被诱导去读本机服务。 */
  allowPrivateHosts: boolean
}

export interface CorpusChunkConfig { chars: number; overlap: number }
export interface CorpusRetrievalConfig { topK: number; minScore: number }
export interface CorpusStyleConfig { enabled: boolean; minSamples: number }
export interface CorpusMineConfig { minCount: number; maxEntries: number }
export interface CorpusPromptConfig { budgetChars: number; lorebookEnabled: boolean; fillVars: boolean }
export interface CorpusPrivacyConfig { retentionDays: number; optOutPeople: string }

/** FFA Hub 内容分发：凭证只从部署 secret / 环境变量读，配置里只存名字。 */
export interface CorpusFfaConfig {
  hubUrl: string
  serviceIdSecret: string
  serviceSecretSecret: string
  timeoutSec: number
}

export interface CorpusConfigSection {
  import: CorpusImportConfig
  chunk: CorpusChunkConfig
  retrieval: CorpusRetrievalConfig
  style: CorpusStyleConfig
  mine: CorpusMineConfig
  prompt: CorpusPromptConfig
  privacy: CorpusPrivacyConfig
  ffa: CorpusFfaConfig
}

export const CORPUS_DEFAULTS: CorpusConfigSection = {
  import: { allowUrl: true, urlTimeoutSec: 20, maxRedirects: 3, maxDocMb: 8, maxDocs: 500, allowPrivateHosts: false },
  chunk: { chars: 800, overlap: 120 },
  retrieval: { topK: 3, minScore: 0.05 },
  style: { enabled: true, minSamples: 20 },
  mine: { minCount: 3, maxEntries: 300 },
  prompt: { budgetChars: 600, lorebookEnabled: true, fillVars: true },
  privacy: { retentionDays: 180, optOutPeople: '' },
  ffa: { hubUrl: 'https://8.148.13.225:8443', serviceIdSecret: 'FFA_SERVICE_ID', serviceSecretSecret: 'FFA_SERVICE_SECRET', timeoutSec: 30 },
}

const REBOOT = '重启 World 生效。'

export const CORPUS_CONFIG_GROUP: ConfigGroup = {
  id: 'world:corpus',
  owner: 'world:corpus',
  schema: {
    type: 'object',
    title: '语料与提示词导入',
    description: '导入聊天记录、文档、角色卡、世界书与提示词；本地切块与关键词检索，按需注入前缀。',
    properties: {
      'worlds.corpus.import.allowUrl': {
        type: 'boolean', title: '允许在线导入', 'x-hot': false,
        description: '默认允许，但只在你在面板里填了网址并点导入时才联网。关掉后只能导入本地文件或粘贴文本。',
      },
      'worlds.corpus.import.urlTimeoutSec': {
        type: 'integer', minimum: 3, maximum: 120, title: '在线导入超时（秒）', 'x-hot': false,
        description: '默认 20 秒；超时即失败，不会留下半个文档。',
      },
      'worlds.corpus.import.maxRedirects': {
        type: 'integer', minimum: 0, maximum: 10, title: '最多跟随几次跳转', 'x-hot': false,
        description: '默认 3 次；每一步都会重新检查目标地址。',
      },
      'worlds.corpus.import.maxDocMb': {
        type: 'integer', minimum: 1, maximum: 64, title: '单个文件上限（MB）', 'x-hot': false,
        description: '默认 8 MB；超过直接拒绝，避免把内存吃满。',
      },
      'worlds.corpus.import.maxDocs': {
        type: 'integer', minimum: 10, maximum: 5000, title: '语料文档上限', 'x-hot': false,
        description: '默认 500 篇；超出按最久未用淘汰。',
      },
      'worlds.corpus.import.allowPrivateHosts': {
        type: 'boolean', title: '允许导入内网地址', 'x-hot': false,
        description: '默认关闭：localhost、127.*、10.*、192.168.*、172.16~31.*、169.254.* 等一律拒绝。确实要读本机服务再打开。',
      },
      'worlds.corpus.chunk.chars': {
        type: 'integer', minimum: 200, maximum: 4000, title: '切块大小（字符）', 'x-hot': false,
        description: `默认 800；越小检索越细、块越多。${REBOOT}`,
      },
      'worlds.corpus.chunk.overlap': {
        type: 'integer', minimum: 0, maximum: 1000, title: '切块重叠（字符）', 'x-hot': false,
        description: '默认 120；防止一句话被切在两块中间。',
      },
      'worlds.corpus.retrieval.topK': {
        type: 'integer', minimum: 1, maximum: 20, title: '每次检索块数', 'x-hot': true,
        description: '默认 3；最终仍受字符预算裁剪。',
      },
      'worlds.corpus.retrieval.minScore': {
        type: 'number', minimum: 0, maximum: 1, title: '检索最低分', 'x-hot': true,
        description: '默认 0.05；低于它的块不注入。',
      },
      'worlds.corpus.style.enabled': {
        type: 'boolean', title: '从语料学口风', 'x-hot': false,
        description: '默认开启：用与 voice 相同的纯函数统计句长、短句、标点与口语词，输出一行风格参考。',
      },
      'worlds.corpus.style.minSamples': {
        type: 'integer', minimum: 5, maximum: 5000, title: '口风最少样本数', 'x-hot': false,
        description: '默认 20 条；不够就继续用原来的口风卡。',
      },
      'worlds.corpus.mine.minCount': {
        type: 'integer', minimum: 2, maximum: 200, title: '梗词候选最低次数', 'x-hot': false,
        description: '默认 3；配合互信息与邻字熵过滤随机组合。',
      },
      'worlds.corpus.mine.maxEntries': {
        type: 'integer', minimum: 20, maximum: 2000, title: '梗词表上限', 'x-hot': false,
        description: '默认 300 条。',
      },
      'worlds.corpus.prompt.budgetChars': {
        type: 'integer', minimum: 100, maximum: 3000, title: '语料段字符预算', 'x-hot': true,
        description: '检索块 + 提示词 + 世界书 + 风格行的硬上限，默认 600 字。',
      },
      'worlds.corpus.prompt.lorebookEnabled': {
        type: 'boolean', title: '按关键词触发世界书', 'x-hot': true,
        description: '默认开启：最近消息命中条目关键词时注入该条；常驻条目总是注入。',
      },
      'worlds.corpus.prompt.fillVars': {
        type: 'boolean', title: '填充模板变量', 'x-hot': true,
        description: '默认开启：{{char}}=你的名字、{{user}}=当前对象、{{time}}/{{date}}=现在。没填的变量原样保留。',
      },
      'worlds.corpus.privacy.retentionDays': {
        type: 'integer', minimum: 7, maximum: 3650, title: '语料保留天数', 'x-hot': false,
        description: `默认 180 天；超期文档在下次整理时删除。${REBOOT}`,
      },
      'worlds.corpus.privacy.optOutPeople': {
        type: 'string', title: '不导入的人（竖线分隔）',
        'x-hot': false,
        description: '聊天记录里出现的账号命中就跳过该行；文档无法逐行判断，需自行删除。',
      },
      'worlds.corpus.ffa.hubUrl': {
        type: 'string', title: 'FFA Hub 地址', 'x-hot': false,
        description: '默认 https://8.148.13.225:8443；内容分发票据从这里签发。',
      },
      'worlds.corpus.ffa.serviceIdSecret': {
        type: 'string', title: 'FFA 服务 ID 的 secret 名', 'x-hot': false,
        description: '只存名字：服务 ID 放部署 secret / 环境变量里（默认 FFA_SERVICE_ID）。',
      },
      'worlds.corpus.ffa.serviceSecretSecret': {
        type: 'string', title: 'FFA 服务密钥的 secret 名', 'x-hot': false,
        description: '只存名字（默认 FFA_SERVICE_SECRET）；密钥只交给 Hub，不写进配置或日志。',
      },
      'worlds.corpus.ffa.timeoutSec': {
        type: 'integer', minimum: 5, maximum: 120, title: 'FFA 请求超时（秒）', 'x-hot': false,
        description: '默认 30 秒。',
      },
    },
  },
}
