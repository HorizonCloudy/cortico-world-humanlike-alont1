/**
 * 「口风参照」World（可选子模块，默认关闭）：
 * 纯本地提炼真实聊天或随笔的说话呼吸感——包括句长节奏、短句占比、标点习惯与高频口语虚词，
 * 只提供语感参照，不照抄原句；若 OutputTap 发现贴近参考原句会自动轻推改写。
 */
import { join } from 'node:path'
import type { Language } from 'cortico/core/language.ts'
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts'
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import { frequencyReport, formatFrequencyReport } from './frequency.ts'

export interface VoiceScenePack {
  scene: string
  samples: string[]
  updatedAt: number
}

interface VoiceData {
  version: 1
  scenes: Record<string, VoiceScenePack>
}

const MAX_SAMPLES_PER_SCENE = 40
const MAX_SAMPLE_LEN = 120
const MAX_SCENES = 12
const FUNCTION_WORDS = ['就', '很', '了', '还', '其实', '毕竟', '嘛', '吧', '呀', '啊', '哈', '倒是', '反正']

function freshData(): VoiceData {
  return { version: 1, scenes: {} }
}

function normalizeText(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function splitFeedLines(raw: string): string[] {
  return raw
    .split(/\r?\n+/)
    .map((line) => normalizeText(line))
    .filter((line) => line.length >= 2 && line.length <= MAX_SAMPLE_LEN)
}

export const VOICE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_voice',
  description:
    '维护「说话口风卡」（从真实聊天或随笔里提炼断句节奏、标点与口语虚词，按 scene 区分场合）。'
    + 'action="feed" 收录几句真实发言（多条用换行隔开）；'
    + 'action="pack" 查看某场合提炼出的口风卡；'
    + 'action="book" 生成本地经验稿，可用 humanlike_books 查阅或投稿送审；'
    + 'action="scenes" 列出已有场合；'
    + 'action="forget" 清除指定场合或全部口风卡。',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['feed', 'pack', 'book', 'scenes', 'forget'], description: '操作类型。' },
      scene: { type: 'string', description: '场合名（如 default、group、private，最多 20 字）。' },
      text: { type: 'string', description: '[feed] 真实发言片段（支持多行，一次可录入多条）。' },
    },
    required: ['action'],
  },
}

/** 只读频率诊断：看口风样本里有没有高频虚词垄断，不改卡、不进前缀、不影响生成。 */
export const VOICE_FREQUENCY_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_voice_frequency',
  description:
    '只读诊断口风样本里的口语虚词句频分布：列出每个词的句数与占比，并按线性映射模拟权重封顶后的效果。'
    + '用来判断有没有高频词垄断，再决定要不要做封顶。'
    + 'scene 可填场合名或 "all" 汇总；cap 为封顶值 1~5（默认 5）。不改口风卡、不进前缀、不影响生成。',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      scene: { type: 'string', description: '场合名（默认 default；填 "all" 汇总全部场合，最多 20 字）。' },
      cap: { type: 'integer', minimum: 1, maximum: 5, description: '模拟权重封顶值 1~5，默认 5；只影响展示。' },
    },
  },
}

export class VoiceWorld implements World {
  readonly id = 'voice'
  private readonly file: string
  private data: VoiceData = freshData()
  private host: WorldHost | null = null

  constructor(opts: { dataDir: string }) {
    this.file = join(opts.dataDir, 'voice.json')
    this.load()
  }

  private load(): void {
    const raw = readJsonSafe<Partial<VoiceData>>(this.file, () => ({}), 'voice.json')
    const scenes: Record<string, VoiceScenePack> = {}
    if (raw.scenes && typeof raw.scenes === 'object' && !Array.isArray(raw.scenes)) {
      for (const [k, v] of Object.entries(raw.scenes).slice(0, MAX_SCENES)) {
        if (!v || typeof v !== 'object' || !Array.isArray(v.samples)) continue
        const cleanScene = k.trim().slice(0, 20) || 'default'
        scenes[cleanScene] = {
          scene: cleanScene,
          samples: v.samples.filter((s): s is string => typeof s === 'string' && s.trim().length >= 2).slice(-MAX_SAMPLES_PER_SCENE),
          updatedAt: Number.isFinite(v.updatedAt) ? Number(v.updatedAt) : Date.now(),
        }
      }
    }
    this.data = { version: 1, scenes }
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data)
  }

  reload(): void {
    this.load()
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host
    this.load()
  }

  async stop(): Promise<void> {
    this.host = null
  }

  private distillPack(pack: VoiceScenePack): {
    count: number
    avgLen: number
    shortPct: number
    noPeriodPct: number
    topWords: string[]
    examples: string[]
  } {
    const samples = pack.samples
    if (!samples.length) return { count: 0, avgLen: 0, shortPct: 0, noPeriodPct: 0, topWords: [], examples: [] }
    const totalLen = samples.reduce((acc, s) => acc + s.length, 0)
    const shortCount = samples.filter((s) => s.length <= 12).length
    const noPeriod = samples.filter((s) => !/[。]$/.test(s)).length
    const wordCounts = FUNCTION_WORDS
      .map((w) => ({ w, n: samples.reduce((acc, s) => acc + (s.includes(w) ? 1 : 0), 0) }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, 4)
      .map((x) => x.w)

    const sorted = [...samples].sort((a, b) => a.length - b.length)
    const examples = sorted.length <= 3
      ? sorted
      : [sorted[0]!, sorted[Math.floor(sorted.length / 2)]!, sorted[sorted.length - 1]!]

    return {
      count: samples.length,
      avgLen: Math.round(totalLen / samples.length),
      shortPct: Math.round((shortCount / samples.length) * 100),
      noPeriodPct: Math.round((noPeriod / samples.length) * 100),
      topWords: wordCounts,
      examples,
    }
  }

  /** Only project numeric observations. Never serialize the scene, samples or examples. */
  private bookDraft(scene: string): string {
    const pack = Object.hasOwn(this.data.scenes, scene) ? this.data.scenes[scene] : undefined
    const search = { action: 'search', q: '口风' }
    if (!pack?.samples.length) {
      return JSON.stringify({ search, note: '此场合暂无样本。若有 humanlike_books，可独立查书。' })
    }
    const { count, avgLen, shortPct, noPeriodPct } = this.distillPack(pack)
    return JSON.stringify({
      search,
      draft: {
        cover: `口风｜用句长和句尾标点练停顿，短句约占 ${shortPct}%`,
        body: `观察 ${count} 条样本，平均长度 ${avgLen}，${shortPct}% 的长度不超过 12（按 UTF-16 计），${noPeriodPct}% 未以「。」收尾。试用自己的话表达同一意思，对照停顿是否自然。比例只描述样本，使用效果待验证。`,
      },
      note: '仅本地草稿。若有 humanlike_books，可 search 后按 id 选读。愿意投稿时补上实际做法与效果，去除私密信息再 publish 送审。人工审核员可见全文，管理员批准后才对其他获授权的 bot 公开。改编填 parent 原书号，封皮写清改动。',
    })
  }

  formatPack(scene = 'default'): string {
    const key = scene.trim().slice(0, 20) || 'default'
    const pack = this.data.scenes[key]
    if (!pack || !pack.samples.length) return `场合「${key}」还没有口风参照，可用 humanlike_voice action="feed" 录入几句真实说话。`
    const d = this.distillPack(pack)
    const lines = [
      `[${key} 口风卡 · ${d.count} 句参考] 均长约 ${d.avgLen} 字（短句占 ${d.shortPct}%），${d.noPeriodPct}% 不敲句号${d.topWords.length ? `，常带「${d.topWords.join(' / ')}」` : ''}。`,
      '贴近这种停顿和用词习惯，按这个节奏用自己的话现说，别照搬任何一句。',
    ]
    if (d.count >= 6) {
      const freq = frequencyReport(pack.samples)
      const topItem = freq.items[0]
      if (topItem && topItem.pct >= 75) {
        lines.push(`提示：样本里「${topItem.word}」占比偏高（${topItem.pct}%），说话时不用每句都带。`)
      }
    }
    return lines.join('\n')
  }

  /** 检查输出是否过于贴近已录入的参考原句，用于 OutputTap 轻推改写。 */
  hasCopiedSample(reply: string): boolean {
    const clean = normalizeText(reply)
    if (clean.length < 8) return false
    for (const pack of Object.values(this.data.scenes)) {
      for (const sample of pack.samples) {
        if (sample.length < 8) continue
        if (clean === sample || (clean.length <= sample.length + 4 && sample.includes(clean)) || clean.includes(sample)) {
          return true
        }
      }
    }
    return false
  }

  envPromptVars(): Record<string, string> {
    const scenes = Object.values(this.data.scenes).filter((s) => s.samples.length > 0)
    if (!scenes.length) {
      return { 'voice.summary': '暂未录入口风参照；如果手头有真实的聊天记录或喜欢的说话片段，可调 humanlike_voice(action="feed") 建一张口风卡。' }
    }
    const primary = this.data.scenes.default?.samples.length ? this.data.scenes.default : scenes[0]!
    return { 'voice.summary': this.formatPack(primary.scene) }
  }

  tools(): ToolDef[] {
    const frequencyTool: ToolDef = {
      ...VOICE_FREQUENCY_TOOL_DECL,
      handler: async (args) => {
        const rawScene = typeof args.scene === 'string' && args.scene.trim() ? args.scene.trim().slice(0, 20) : 'default'
        const samples = rawScene === 'all'
          ? Object.values(this.data.scenes).flatMap((pack) => pack.samples)
          : (this.data.scenes[rawScene]?.samples ?? [])
        return formatFrequencyReport(frequencyReport(samples, args.cap))
      },
    }
    // 顺序保持既有契约：humanlike_voice 仍是 [0]，新工具追加在末尾，避免依赖索引的调用方漂移。
    return [{
      ...VOICE_TOOL_DECL,
      handler: async (args) => {
        const action = String(args.action ?? 'pack')
        const scene = typeof args.scene === 'string' && args.scene.trim() ? args.scene.trim().slice(0, 20) : 'default'
        if (action === 'scenes') {
          const list = Object.values(this.data.scenes)
          if (!list.length) return '目前还没有任何口风卡，可用 action="feed" 录入真实说话片段。'
          return list.map((s) => `- ${s.scene}：${s.samples.length} 句`).join('\n')
        }
        if (action === 'book') return this.bookDraft(scene)
        if (action === 'pack') {
          return this.formatPack(scene)
        }
        if (action === 'forget') {
          if (typeof args.scene === 'string' && args.scene.trim()) {
            if (!this.data.scenes[scene]) return `没有找到场合「${scene}」。`
            delete this.data.scenes[scene]
            this.save()
            return `已清掉场合「${scene}」的口风卡。`
          }
          this.data.scenes = {}
          this.save()
          return '已清掉全部口风卡。'
        }
        if (action === 'feed') {
          const lines = splitFeedLines(String(args.text ?? ''))
          if (!lines.length) return '请提供至少一句 2~120 字的真实发言片段。'
          if (!this.data.scenes[scene] && Object.keys(this.data.scenes).length >= MAX_SCENES) {
            return `最多保留 ${MAX_SCENES} 个口风场合，可先 forget 掉不用的场合。`
          }
          const cur = this.data.scenes[scene] ?? { scene, samples: [], updatedAt: Date.now() }
          const existing = new Set(cur.samples)
          let added = 0
          for (const line of lines) {
            if (existing.has(line)) continue
            existing.add(line)
            cur.samples.push(line)
            added += 1
          }
          cur.samples = cur.samples.slice(-MAX_SAMPLES_PER_SCENE)
          cur.updatedAt = Date.now()
          this.data.scenes[scene] = cur
          this.save()
          return `已收录 ${added} 句到「${scene}」口风卡。\n${this.formatPack(scene)}`
        }
        return `未知 action: ${action}`
      },
    }, frequencyTool]
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    const scenes = Object.values(this.data.scenes)
    const total = scenes.reduce((acc, s) => acc + s.samples.length, 0)
    return {
      lamps: [{
        label: '口风',
        state: this.host ? 'online' : 'offline',
        hint: scenes.length ? `${scenes.length} 个场合 · ${total} 句参考` : '暂未录入参考',
      }],
    }
  }
}
