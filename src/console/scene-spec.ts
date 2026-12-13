/**
 * 情景面板的规格类型：把配置项按「使用情景」重新分组。
 *
 * 每个分支只写自己的 SCENE_SPEC；渲染器 scene-panel.ts 与后端 sceneAction 完全通用。
 * key 是宿主的完整配置路径，group 是它所属的配置组 id（应用时按组批量写入）。
 */

export type SceneControl =
  | { type: 'boolean' }
  | { type: 'select'; options: Array<[value: string, label: string]> }
  | { type: 'number'; min?: number; max?: number; step?: number; unit?: string }
  | { type: 'string'; placeholder?: string; multiline?: boolean }

export interface SceneItem {
  key: string
  group: string
  label: string
  help: string
  control: SceneControl
  /** 需要重启 World 才生效的项会显示标记。 */
  restart?: boolean
  /** high 会在应用前单独确认一次。 */
  risk?: 'low' | 'medium' | 'high'
}

export interface SceneCard {
  id: string
  title: string
  emoji?: string
  description: string
  items: SceneItem[]
}

export interface SceneSpec {
  branch: string
  title: string
  intro: string
  cards: SceneCard[]
}

const MEM = 'world:humanlike.memory'
const ROOT = 'world:humanlike'

export const SCENE_SPEC: SceneSpec = {
  branch: 'memory',
  title: '记忆与向量 · 情景设置',
  intro: '按使用情景调整，不用逐条翻配置键。改动先存草稿，确认后才写入真实配置（写前备份旧值）。',
  cards: [
    {
      id: 'start',
      title: '先跑起来',
      emoji: '🚀',
      description: '打开模块，并用零依赖的本地嵌入起步。',
      items: [
        { key: 'worlds.humanlike.modules.memory', group: ROOT, label: '启用记忆与向量', help: '总开关；关闭时面板只读。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.memory.embedding.backend', group: MEM, label: '嵌入后端', help: 'auto 会依次探测 ONNX → API → 内置哈希；不想联网就选 hash。', control: { type: 'select', options: [['auto', '自动'], ['hash', '内置哈希（零依赖）'], ['api', 'API'], ['onnx', '本地 ONNX']] }, restart: true },
        { key: 'worlds.humanlike.memory.embedding.dim', group: MEM, label: '哈希维度', help: '只对 hash 后端生效；改维度会让旧向量失效并重建。', control: { type: 'number', min: 64, max: 1536, step: 64 }, restart: true },
        { key: 'worlds.humanlike.memory.image.mode', group: MEM, label: '图片处理', help: 'tags 最轻；caption 会调视觉模型；clip 需要本地多模态模型。', control: { type: 'select', options: [['off', '不处理'], ['tags', '标签/哈希'], ['caption', '视觉描述'], ['clip', 'CLIP 像素向量']] }, restart: true },
      ],
    },
    {
      id: 'model',
      title: '模型与接口',
      emoji: '🧠',
      description: '只有选了 API / ONNX 才需要填。',
      items: [
        { key: 'worlds.humanlike.memory.embedding.apiBaseUrl', group: MEM, label: 'API 根地址', help: 'OpenAI 兼容地址，会请求 /embeddings。', control: { type: 'string', placeholder: 'https://api.example.com/v1' } },
        { key: 'worlds.humanlike.memory.embedding.apiModel', group: MEM, label: 'API 模型名', help: '例如 text-embedding-3-small、bge-m3。', control: { type: 'string' } },
        { key: 'worlds.humanlike.memory.embedding.apiKeyName', group: MEM, label: '密钥 secret 名', help: '只填名字；密钥放部署 .env / secret，不写进配置。', control: { type: 'string' }, risk: 'medium' },
        { key: 'worlds.humanlike.memory.embedding.onnxModelPath', group: MEM, label: 'ONNX 模型目录', help: '含 .onnx 与 vocab.txt；留空不启用。', control: { type: 'string' } },
        { key: 'worlds.humanlike.memory.embedding.timeoutSec', group: MEM, label: 'API 超时', help: '超时即降级，不阻塞聊天。', control: { type: 'number', min: 3, max: 120, unit: '秒' } },
        { key: 'worlds.humanlike.memory.embedding.batchSize', group: MEM, label: '每批条数', help: 'API 一次请求的条数。', control: { type: 'number', min: 1, max: 128 } },
      ],
    },
    {
      id: 'volume',
      title: '记多少、留多久',
      emoji: '📦',
      description: '控制体积、保留期与隐私。',
      items: [
        { key: 'worlds.humanlike.memory.maxRecords', group: MEM, label: '记忆上限', help: '超出按重要度与时间淘汰。', control: { type: 'number', min: 500, max: 100000, step: 500, unit: '条' } },
        { key: 'worlds.humanlike.memory.syncGapSec', group: MEM, label: '同步节流', help: '回合结束后延迟多久再读事件库。', control: { type: 'number', min: 5, max: 600, unit: '秒' } },
        { key: 'worlds.humanlike.memory.consolidateEvery', group: MEM, label: '整合间隔', help: '每多少条做一次聚类摘要。', control: { type: 'number', min: 20, max: 5000, unit: '条' } },
        { key: 'worlds.humanlike.memory.privacy.storeRawText', group: MEM, label: '保存脱敏原话', help: '关闭后只存摘要与统计，检索质量会下降。', control: { type: 'boolean' }, risk: 'medium' },
        { key: 'worlds.humanlike.memory.privacy.redactUrls', group: MEM, label: '脱敏网址', help: '只保留域名。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.memory.privacy.retentionDays', group: MEM, label: '保留天数', help: '超期记忆在下次整理时删除。', control: { type: 'number', min: 7, max: 3650, unit: '天' }, restart: true },
        { key: 'worlds.humanlike.memory.privacy.optOutPeople', group: MEM, label: '不分析的人/群', help: '竖线分隔的账号或群号。', control: { type: 'string', placeholder: '12345|67890' } },
      ],
    },
    {
      id: 'recall',
      title: '怎么回捞',
      emoji: '🔎',
      description: '影响每轮带进多少往事、多相关才带。',
      items: [
        { key: 'worlds.humanlike.memory.retrieval.topK', group: MEM, label: '每次条数', help: '候选上限，最终还受字符预算裁剪。', control: { type: 'number', min: 1, max: 30 } },
        { key: 'worlds.humanlike.memory.retrieval.minScore', group: MEM, label: '最低分', help: '低于它不注入。', control: { type: 'number', min: 0, max: 1, step: 0.05 } },
        { key: 'worlds.humanlike.memory.retrieval.halfLifeDays', group: MEM, label: '记忆半衰期', help: '越久权重越低。', control: { type: 'number', min: 1, max: 365, unit: '天' } },
        { key: 'worlds.humanlike.memory.retrieval.mmrLambda', group: MEM, label: '去冗余强度', help: '1=只看相关度；越低越强调多样性。', control: { type: 'number', min: 0, max: 1, step: 0.05 } },
        { key: 'worlds.humanlike.memory.prompt.budgetChars', group: MEM, label: '记忆段预算', help: '硬上限，超出按分数截断。', control: { type: 'number', min: 80, max: 2000, unit: '字' } },
        { key: 'worlds.humanlike.memory.prompt.scenes', group: MEM, label: '注入场合', help: '竖线分隔；工作语境不建议注入私人记忆。', control: { type: 'string', placeholder: 'default|group' } },
      ],
    },
  ],
}
