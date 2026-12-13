/**
 * 「按模型自动优化人味」World（可选子模块，默认关闭）。
 *
 * 每轮结束后观察输出里的 AI 腔指纹（破折号、对称句、总结升华、客服腔……），
 * 按模型家族累积成一份档案；等样本够了，把最关键的几条改写成一行正向提示，
 * 交给前缀去提醒模型。全部本地统计，不调模型、不联网。
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Language } from 'cortico/core/language.ts'
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts'
import { HUMANIZER_DEFAULTS, type HumanizerConfigSection } from './config.ts'
import { ModelProfileBook, modelFamilyOf, profileSummary } from './model-profile.ts'
import { analyzeText, describeAnalysis, TELLS } from './tells.ts'

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url))

export interface HumanizerWorldOptions {
  dataDir: string
  cfg?: HumanizerConfigSection
  now?: () => number
  modelName?: () => string
  activeChannel?: () => string
}

export const HUMANIZER_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'humanlike_humanizer',
  description:
    '按模型优化人味：status=看当前模型档案；check=检查一段文字里的 AI 腔指纹；'
    + 'models=列出各模型档案；hint=当前给模型的提示；reset=重置某个模型或全部档案。',
  tags: ['read', 'write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['status', 'check', 'models', 'hint', 'reset'], description: '操作类型。' },
      text: { type: 'string', description: '[check] 要检查的文字。' },
      model: { type: 'string', description: '[reset] 模型名；留空重置全部。' },
    },
    required: ['action'],
  },
}

export class HumanizerWorld implements World {
  readonly id = 'humanizer'
  private readonly cfg: HumanizerConfigSection
  private readonly now: () => number
  private readonly modelName?: () => string
  private readonly activeChannel?: () => string
  private readonly book: ModelProfileBook
  private saves = 0

  constructor(opts: HumanizerWorldOptions) {
    this.cfg = { ...HUMANIZER_DEFAULTS, ...opts.cfg }
    this.now = opts.now ?? (() => Date.now())
    this.modelName = opts.modelName
    this.activeChannel = opts.activeChannel
    this.book = new ModelProfileBook(join(opts.dataDir, 'humanizer', 'model-profiles.json'), { now: this.now })
  }

  private model(): string {
    return this.modelName?.() ?? ''
  }

  private sceneNow(): 'group' | 'default' | 'work' {
    const channel = this.activeChannel?.() ?? ''
    if (/(?:^|[.:])(?:group|channel)[.:]/.test(channel)) return 'group'
    return 'default'
  }

  /** 每轮输出后由 OutputHygiene 回调；只做统计。 */
  observeOutput(text: string): void {
    if (!this.cfg.autoTune) return
    const analysis = analyzeText(text)
    if (analysis.chars < 2) return
    this.book.observe(this.model(), analysis, { maxTells: this.cfg.maxTells })
    this.saves += 1
    if (this.saves % 3 === 0) this.book.save()
  }

  /** 当前模型的一行提示；样本不够返回空串。 */
  activeHint(): string {
    const hint = this.book.hintFor(this.model(), this.cfg.minTurns)
    return hint.slice(0, Math.max(40, this.cfg.promptBudgetChars))
  }

  /** 检查一段文字：命中的指纹 + 人话摘要 + 改法。 */
  checkText(text: string): { summary: string; tips: string[] } {
    const analysis = analyzeText(text)
    return {
      summary: describeAnalysis(analysis),
      tips: TELLS
        .filter((tell) => analysis.tells.some((hit) => hit.key === tell.key))
        .slice(0, 4)
        .map((tell) => `${tell.label}：${tell.tip}`),
    }
  }

  modelList(): ReturnType<ModelProfileBook['list']> {
    return this.book.list()
  }

  resetProfiles(model?: string): number {
    const count = this.book.reset(model?.trim() || undefined)
    this.book.save()
    return count
  }

  flushPending(): void {
    this.book.save()
  }

  reload(): void {
    this.book.reload()
  }

  envPromptVars(): Record<string, string> {
    if (!this.cfg.scenes.split('|').map((s) => s.trim()).includes(this.sceneNow())) return {}
    const hint = this.activeHint()
    if (!hint) return {}
    return { 'humanizer.model': hint }
  }

  tools(): ToolDef[] {
    return [{
      ...HUMANIZER_TOOL_DECL,
      handler: async (args) => {
        const action = String(args.action ?? 'status')
        if (action === 'status') {
          const profile = this.book.profileFor(this.model())
          return `${this.model() || '未知模型'} → ${profile.label}\n${profileSummary(profile)}`
        }
        if (action === 'check') {
          const text = String(args.text ?? '')
          if (!text.trim()) return '请提供要检查的文字。'
          const analysis = analyzeText(text)
          const tips = TELLS
            .filter((tell) => analysis.tells.some((hit) => hit.key === tell.key))
            .slice(0, 4)
            .map((tell) => `- ${tell.label}：${tell.tip}`)
          return [describeAnalysis(analysis), ...tips].join('\n')
        }
        if (action === 'models') return this.book.list().map(profileSummary).join('\n') || '还没有任何模型样本。'
        if (action === 'hint') return this.activeHint() || '样本还不够，暂时不给提示。'
        if (action === 'reset') {
          const model = typeof args.model === 'string' ? args.model.trim() : ''
          const count = this.book.reset(model || undefined)
          this.book.save()
          return count ? `已重置 ${count} 份模型档案。` : '没有可重置的档案。'
        }
        return '未知操作。'
      },
    }]
  }

  studioSnapshot(): {
    model: string; family: string; label: string; turns: number; hint: string
    topTells: Array<{ label: string; weight: number }>
    profiles: Array<{ id: string; label: string; turns: number; hint: string }>
  } {
    const family = modelFamilyOf(this.model())
    const profile = this.book.profileFor(this.model())
    return {
      model: this.model(),
      family: family.id,
      label: family.label,
      turns: profile.turns,
      hint: this.activeHint(),
      topTells: TELLS
        .map((tell) => ({ label: tell.label, weight: profile.weights[tell.key] ?? 0 }))
        .filter((item) => item.weight >= 0.15)
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 6),
      profiles: this.book.list().slice(0, 8).map((item) => ({ id: item.id, label: item.label, turns: item.turns, hint: item.hint })),
    }
  }

  webUi(_language?: Language): WorldWebUiDecl {
    return {
      lamps: [{
        label: '人味',
        state: this.book.list().some((profile) => profile.turns > 0) ? 'online' : 'offline',
        hint: this.model() ? `当前模型：${modelFamilyOf(this.model()).label}` : '尚未识别模型',
      }],
      promptDocs: [{
        key: 'worlds.humanlike.humanizer',
        title: '人味 · 按模型优化',
        description: '根据该模型实际输出的 AI 腔指纹，生成一行正向提示；只写最关键的几条。',
        path: ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [{ name: 'humanizer.model', description: '当前模型最该注意的一行改法；样本不足时为空。' }],
      }],
    }
  }

  async start(_host: WorldHost): Promise<void> {
    // 不需要事件库：输出由 OutputHygiene 回调喂进来。
  }

  async stop(): Promise<void> {
    this.book.save()
  }
}
