/**
 * 采用云朵老师 humanizer 的指数移动平均思路。只处理已分类的固定提示，
 * 不存原文、不改前缀，也不把多个未知模型归入同一份统计。
 */
const MAX_CHATS = 48
const MAX_GAP = 30 * 60_000
const ALPHA = 0.15

type Signal = { weight: number; hits: number; misses: number }
type Profile = { last: number; signals: Map<string, Signal> }
export interface StyleSample {
  chat: string
  at: number
  /** 必须是由内置分类器产生的固定提醒，正常回复为 null。 */
  tip: string | null
}

export class RepeatStyle {
  private readonly profiles = new Map<string, Profile>()
  private previous?: string

  /** 先有一轮明确的来信，才可以把下次看到的回执归给这次选择的模型。 */
  observe(model: string, chat: string, sample: StyleSample | null): string | null {
    const previous = this.previous
    const key = model && chat ? JSON.stringify([model, chat]) : undefined
    this.previous = key
    if (!key || previous !== key || !sample || sample.chat !== chat || !Number.isFinite(sample.at))
      return null
    const { at, tip } = sample
    const earlier = this.profiles.get(key)
    const signals =
      earlier && at >= earlier.last && at - earlier.last <= MAX_GAP
        ? earlier.signals
        : new Map<string, Signal>()
    this.profiles.delete(key)
    this.profiles.set(key, { last: at, signals })
    if (this.profiles.size > MAX_CHATS) this.profiles.delete(this.profiles.keys().next().value!)

    if (tip && !signals.has(tip)) signals.set(tip, { weight: 0, hits: 0, misses: 0 })
    let hint: string | null = null
    for (const [kind, signal] of signals) {
      const match = kind === tip
      signal.weight = signal.weight * (1 - ALPHA) + (match ? ALPHA : 0)
      if (match) signal.hits++
      signal.misses = match ? 0 : signal.misses + 1
      // 至少三次同类命中，提示后重新积累。连续五轮未再出现就丢弃这个倾向。
      if (match && signal.hits >= 3 && signal.weight >= 0.35) {
        hint = kind
        signals.delete(kind)
      } else if (signal.misses >= 5) signals.delete(kind)
    }
    return hint
  }

  /** 切模型、跨会话或跳过工作轮时切断上一轮的归属。 */
  disconnect() {
    this.previous = undefined
  }

  clear() {
    this.disconnect()
    this.profiles.clear()
  }
}
