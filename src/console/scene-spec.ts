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

const COR = 'world:humanlike.corpus'
const ROOT = 'world:humanlike'

export const SCENE_SPEC: SceneSpec = {
  branch: 'corpus',
  title: '语料与提示词 · 情景设置',
  intro: '按「导入来源 / 工坊 / 切块检索 / 注入与隐私」调整。改动先存草稿，确认后才写入真实配置（写前备份旧值）。',
  cards: [
    {
      id: 'sources',
      title: '导入来源',
      emoji: '📥',
      description: '本地文件永远可用；在线导入只在点了按钮时发生。',
      items: [
        { key: 'worlds.humanlike.modules.corpus', group: ROOT, label: '启用语料与提示词导入', help: '总开关；关闭时面板只读。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.corpus.import.allowUrl', group: COR, label: '允许在线导入', help: '关掉后只能导入本地文件或粘贴文本。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.corpus.import.allowPrivateHosts', group: COR, label: '允许内网地址', help: '默认拒绝 localhost / 10.* / 192.168.* 等，防止被诱导读本机服务。', control: { type: 'boolean' }, risk: 'high' },
        { key: 'worlds.humanlike.corpus.import.maxDocMb', group: COR, label: '单文件上限', help: '超过直接拒绝。', control: { type: 'number', min: 1, max: 64, unit: 'MB' } },
        { key: 'worlds.humanlike.corpus.import.maxDocs', group: COR, label: '语料文档上限', help: '超出按最久未用淘汰。', control: { type: 'number', min: 10, max: 5000, unit: '篇' } },
        { key: 'worlds.humanlike.corpus.import.urlTimeoutSec', group: COR, label: '在线导入超时', help: '超时即失败，不留半个文档。', control: { type: 'number', min: 3, max: 120, unit: '秒' } },
        { key: 'worlds.humanlike.corpus.import.maxRedirects', group: COR, label: '最多跳转', help: '每一跳都重新检查地址。', control: { type: 'number', min: 0, max: 10, unit: '次' } },
      ],
    },
    {
      id: 'ffa',
      title: 'FFA 工坊',
      emoji: '🏪',
      description: '内容分发接口：票据一次一用，密钥只从部署 secret 读。',
      items: [
        { key: 'worlds.humanlike.corpus.ffa.hubUrl', group: COR, label: 'FFA Hub 地址', help: '默认 https://8.148.13.225:8443。', control: { type: 'string', placeholder: 'https://8.148.13.225:8443' } },
        { key: 'worlds.humanlike.corpus.ffa.serviceIdSecret', group: COR, label: '服务 ID 的 secret 名', help: '只填名字，不填值。', control: { type: 'string' }, risk: 'medium' },
        { key: 'worlds.humanlike.corpus.ffa.serviceSecretSecret', group: COR, label: '服务密钥的 secret 名', help: '只填名字；密钥放 .env / secret。', control: { type: 'string' }, risk: 'medium' },
        { key: 'worlds.humanlike.corpus.ffa.timeoutSec', group: COR, label: 'FFA 请求超时', help: '票据与下载共用。', control: { type: 'number', min: 5, max: 120, unit: '秒' } },
      ],
    },
    {
      id: 'retrieval',
      title: '切块与检索',
      emoji: '🔎',
      description: '影响检索精度与注入量。',
      items: [
        { key: 'worlds.humanlike.corpus.chunk.chars', group: COR, label: '切块大小', help: '越小检索越细、块越多。', control: { type: 'number', min: 200, max: 4000, unit: '字' }, restart: true },
        { key: 'worlds.humanlike.corpus.chunk.overlap', group: COR, label: '切块重叠', help: '防止一句话被切在两块中间。', control: { type: 'number', min: 0, max: 1000, unit: '字' } },
        { key: 'worlds.humanlike.corpus.retrieval.topK', group: COR, label: '每次检索块数', help: '最终仍受字符预算裁剪。', control: { type: 'number', min: 1, max: 20 } },
        { key: 'worlds.humanlike.corpus.retrieval.minScore', group: COR, label: '检索最低分', help: '低于它不注入。', control: { type: 'number', min: 0, max: 1, step: 0.05 } },
        { key: 'worlds.humanlike.corpus.style.enabled', group: COR, label: '从语料学口风', help: '用 voice 的纯函数统计，一行参考。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.corpus.style.minSamples', group: COR, label: '口风最少样本', help: '不够就继续用原口风卡。', control: { type: 'number', min: 5, max: 5000, unit: '条' } },
        { key: 'worlds.humanlike.corpus.mine.minCount', group: COR, label: '梗词最低次数', help: '配合互信息与邻字熵。', control: { type: 'number', min: 2, max: 200 } },
        { key: 'worlds.humanlike.corpus.mine.maxEntries', group: COR, label: '梗词表上限', help: '超出按分数淘汰。', control: { type: 'number', min: 20, max: 2000, unit: '条' } },
      ],
    },
    {
      id: 'inject',
      title: '注入与隐私',
      emoji: '🛡️',
      description: '进多少字、世界书开不开、留多久。',
      items: [
        { key: 'worlds.humanlike.corpus.prompt.budgetChars', group: COR, label: '语料段预算', help: '检索块 + 提示词 + 世界书 + 风格行的硬上限。', control: { type: 'number', min: 100, max: 3000, unit: '字' } },
        { key: 'worlds.humanlike.corpus.prompt.lorebookEnabled', group: COR, label: '按关键词触发世界书', help: '常驻条目总是注入。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.corpus.prompt.fillVars', group: COR, label: '填充模板变量', help: '{{char}}/{{user}}/{{time}} 等；未知变量原样保留。', control: { type: 'boolean' } },
        { key: 'worlds.humanlike.corpus.privacy.retentionDays', group: COR, label: '保留天数', help: '超期文档在下次整理时删除。', control: { type: 'number', min: 7, max: 3650, unit: '天' }, restart: true },
        { key: 'worlds.humanlike.corpus.privacy.optOutPeople', group: COR, label: '不导入的人', help: '竖线分隔的账号。', control: { type: 'string', placeholder: '12345|67890' } },
      ],
    },
  ],
}
