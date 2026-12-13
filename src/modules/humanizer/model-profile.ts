/**
 * 按模型累积的「人味档案」。
 *
 * 每个模型家族一个档案：观察它的输出命中了哪些 AI 腔指纹，用 EMA 更新权重，
 * 再把权重最高的几条改写成一行正向提示。全部本地统计，不调模型、不联网。
 *
 * 为什么按家族而不是按完整模型名：同一家族的写法毛病高度相似，样本能共享；
 * 完整模型名放在 profile.modelNames 里做记录。
 */
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import { analyzeText, TELLS, type TextAnalysis } from './tells.ts'

export interface ModelFamily {
  id: string
  label: string
  match: RegExp
}

export const MODEL_FAMILIES: readonly ModelFamily[] = [
  { id: 'deepseek', label: 'DeepSeek', match: /deepseek/i },
  { id: 'qwen', label: 'Qwen / 通义', match: /qwen|tongyi|dashscope/i },
  { id: 'glm', label: 'GLM / 智谱', match: /glm|chatglm|zhipu/i },
  { id: 'kimi', label: 'Kimi', match: /kimi|moonshot/i },
  { id: 'gpt', label: 'GPT / OpenAI', match: /gpt|openai|\bo[134]\b/i },
  { id: 'claude', label: 'Claude', match: /claude|anthropic/i },
  { id: 'gemini', label: 'Gemini', match: /gemini|google/i },
  { id: 'llama', label: 'Llama', match: /llama|\bmeta\b/i },
  { id: 'mistral', label: 'Mistral', match: /mistral|mixtral/i },
  { id: 'hunyuan', label: '混元', match: /hunyuan/i },
  { id: 'ernie', label: '文心', match: /ernie|wenxin/i },
  { id: 'doubao', label: '豆包 / Seed', match: /doubao|\bseed\b/i },
  { id: 'minimax', label: 'MiniMax', match: /minimax|abab/i },
  { id: 'step', label: '阶跃', match: /stepfun|step-/i },
  { id: 'generic', label: '通用模型', match: /.*/ },
]

export function modelFamilyOf(model: string): ModelFamily {
  const name = String(model ?? '')
  return MODEL_FAMILIES.find((family) => family.id !== 'generic' && family.match.test(name))
    ?? MODEL_FAMILIES[MODEL_FAMILIES.length - 1]!
}

export interface ModelProfile {
  id: string
  label: string
  family: string
  /** 见过的完整模型名，最多 8 个。 */
  modelNames: string[]
  turns: number
  chars: number
  tellCounts: Record<string, number>
  /** 指纹 key → 0~1 的 EMA 权重。 */
  weights: Record<string, number>
  hint: string
  hintKey: string
  hintAt: number
  updatedAt: number
}

export interface ModelProfilesFile {
  version: 1
  profiles: Record<string, ModelProfile>
}

function freshProfile(family: ModelFamily, at: number): ModelProfile {
  return {
    id: family.id,
    label: family.label,
    family: family.id,
    modelNames: [],
    turns: 0,
    chars: 0,
    tellCounts: {},
    weights: {},
    hint: '',
    hintKey: '',
    hintAt: 0,
    updatedAt: at,
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** 由权重生成一行正向提示；没有明显毛病时返回空串。 */
export function buildHint(profile: ModelProfile, maxTells: number): string {
  const picked = TELLS
    .map((tell) => ({ tell, weight: profile.weights[tell.key] ?? 0 }))
    .filter((item) => item.weight >= 0.25)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, Math.max(1, Math.min(6, maxTells)))
  if (!picked.length) return ''
  const labels = picked.map((item) => item.tell.label).join('、')
  const tips = picked.map((item) => item.tell.tip).join('；')
  return `最近这个模型的常见毛病：${labels}。${tips}。`.slice(0, 160)
}

export class ModelProfileBook {
  private readonly file: string
  private readonly now: () => number
  private data: ModelProfilesFile = { version: 1, profiles: {} }

  constructor(file: string, opts: { now?: () => number } = {}) {
    this.file = file
    this.now = opts.now ?? (() => Date.now())
    this.load()
  }

  private load(): void {
    const raw = readJsonSafe<Partial<ModelProfilesFile>>(this.file, () => ({}), 'humanizer/model-profiles.json')
    const profiles: Record<string, ModelProfile> = {}
    if (raw.profiles && typeof raw.profiles === 'object') {
      for (const [id, value] of Object.entries(raw.profiles)) {
        if (!value || typeof value !== 'object') continue
        const profile = value as ModelProfile
        profiles[id] = {
          id,
          label: typeof profile.label === 'string' ? profile.label : id,
          family: typeof profile.family === 'string' ? profile.family : id,
          modelNames: Array.isArray(profile.modelNames) ? profile.modelNames.filter((x): x is string => typeof x === 'string').slice(0, 8) : [],
          turns: Number.isFinite(profile.turns) ? Number(profile.turns) : 0,
          chars: Number.isFinite(profile.chars) ? Number(profile.chars) : 0,
          tellCounts: profile.tellCounts && typeof profile.tellCounts === 'object' ? profile.tellCounts : {},
          weights: profile.weights && typeof profile.weights === 'object' ? profile.weights : {},
          hint: typeof profile.hint === 'string' ? profile.hint : '',
          hintKey: typeof profile.hintKey === 'string' ? profile.hintKey : '',
          hintAt: Number.isFinite(profile.hintAt) ? Number(profile.hintAt) : 0,
          updatedAt: Number.isFinite(profile.updatedAt) ? Number(profile.updatedAt) : 0,
        }
      }
    }
    this.data = { version: 1, profiles }
  }

  save(): void {
    writeJsonAtomic(this.file, this.data)
  }

  /** 备份恢复后重读磁盘。 */
  reload(): void {
    this.load()
  }

  profileFor(model: string): ModelProfile {
    const family = modelFamilyOf(model)
    const existing = this.data.profiles[family.id]
    if (existing) {
      if (model && !existing.modelNames.includes(model)) {
        existing.modelNames = [model, ...existing.modelNames].slice(0, 8)
      }
      return existing
    }
    const profile = freshProfile(family, this.now())
    if (model) profile.modelNames = [model]
    this.data.profiles[family.id] = profile
    return profile
  }

  /** 把一轮输出折进档案；返回更新后的档案。 */
  observe(model: string, analysis: TextAnalysis, opts: { maxTells: number }): ModelProfile {
    const profile = this.profileFor(model)
    profile.turns += 1
    profile.chars += analysis.chars
    for (const hit of analysis.tells) {
      profile.tellCounts[hit.key] = (profile.tellCounts[hit.key] ?? 0) + hit.count
    }
    const alpha = 0.15
    for (const tell of TELLS) {
      const seen = analysis.tells.find((hit) => hit.key === tell.key)
      const observed = seen ? Math.min(1, seen.count / 2) : 0
      profile.weights[tell.key] = round2((profile.weights[tell.key] ?? 0.15) * (1 - alpha) + observed * alpha)
    }
    profile.updatedAt = this.now()
    const topKey = TELLS
      .map((tell) => ({ key: tell.key, weight: profile.weights[tell.key] ?? 0 }))
      .filter((item) => item.weight >= 0.25)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, opts.maxTells)
      .map((item) => item.key)
      .join('|')
    // 只在样本够或头几名变化时重写提示，避免每轮都抖。
    if (profile.turns % 5 === 0 || profile.hint === '' || profile.hintKey !== topKey) {
      profile.hint = buildHint(profile, opts.maxTells)
      profile.hintKey = topKey
      profile.hintAt = this.now()
    }
    return profile
  }

  hintFor(model: string, minTurns: number): string {
    const profile = this.data.profiles[modelFamilyOf(model).id]
    if (!profile || profile.turns < Math.max(1, minTurns)) return ''
    return profile.hint
  }

  list(): ModelProfile[] {
    return Object.values(this.data.profiles).sort((a, b) => b.turns - a.turns)
  }

  reset(model?: string): number {
    if (!model) {
      const count = Object.keys(this.data.profiles).length
      this.data = { version: 1, profiles: {} }
      return count
    }
    const id = modelFamilyOf(model).id
    if (!this.data.profiles[id]) return 0
    delete this.data.profiles[id]
    return 1
  }
}

/** 面板/工具用的一份可读摘要。 */
export function profileSummary(profile: ModelProfile): string {
  const top = TELLS
    .map((tell) => ({ label: tell.label, weight: profile.weights[tell.key] ?? 0 }))
    .filter((item) => item.weight >= 0.2)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 5)
    .map((item) => `${item.label}(${item.weight})`)
  return `${profile.label}：${profile.turns} 轮 / ${profile.chars} 字${top.length ? `；高频：${top.join('、')}` : ''}${profile.hint ? `；提示：${profile.hint}` : ''}`
}

export { analyzeText }
