/**
 * 情绪深化层：appraisal（归因）→ regulation（调节）→ 按人分账 → 情绪记忆。
 *
 * 设计取舍：
 * - 不替换上游八轴引擎，只在适配层增补可解释的输入/调节/检索信息。
 * - 全部启发式，默认零模型调用；任何一项都能在配置里单独关掉。
 * - 情绪属于她自己：按人分账只记「和她相处时的感受」，不复刻交情分数。
 */
import { readJsonSafe, writeJsonAtomic } from '../../store-util.ts'
import type { PadView } from './inner/world.ts'

export interface AppraisalScores {
  /** 意外程度 0~1。 */
  novelty: number
  /** 主观愉悦 -1~1。 */
  pleasantness: number
  /** 对目标的意义 -1~1。 */
  goal: number
  /** 应对潜力 0~1。 */
  coping: number
  /** 规范兼容 -1~1（别人做的事是否越界）。 */
  norm: number
}

export interface Appraisal extends AppraisalScores {
  agency: 'self' | 'other' | 'situation'
  /** OCC 风格的中文标签，如「惊喜」「恼火」「失落」。 */
  label: string
  /** 建议拨动的轴与幅度（已限幅）。 */
  axes: Record<string, number>
  confidence: number
}

const POSITIVE = [
  '开心', '高兴', '喜欢', '谢谢', '可爱', '厉害', '棒', '牛', '强', '赞', '舒服', '顺利', '成功', '夸',
  '好看', '好听', '好玩', '有趣', '温柔', '贴心', '陪', '抱', '亲', '爱', '笑', '哈哈', '好耶', '太好了',
  '没事', '放心', '搞定', '解决', '期待', '惊喜', '感动', '暖', '安心', '踏实', '值得',
]
const NEGATIVE = [
  '难过', '烦', '讨厌', '生气', '崩溃', '哭', '累', '压力', '失望', '吵架', '滚', '气死', '无语', '服了',
  '麻了', '恶心', '难受', '委屈', '害怕', '慌', '焦虑', '担心', '失眠', '生病', '疼', '痛', '失败', '错了',
  '对不起', '抱歉', '丢人', '尴尬', '孤独', '想哭', '不行了', '受不了', '完蛋', '完了', '废物', '蠢', '笨',
]
const NORM_BREACH = ['滚', '去死', '傻逼', '蠢货', '恶心', '贱', '骗子', '偷', '妈的', '操', '闭嘴', '废物']
const NOVEL = ['第一次', '居然', '竟然', '没想到', '突然', '居然还', '头一回', '从没', '咦', '诶']
const LOW_COPING = ['没办法', '不知道', '完了', '崩溃', '受不了', '救救我', '怎么办', '撑不住', '没救了']
const HIGH_COPING = ['解决', '搞定', '没事', '可以', '决定', '计划', '试试', '能行', '安排', '放心']

function hitCount(text: string, words: readonly string[]): number {
  let n = 0
  for (const word of words) if (text.includes(word)) n += 1
  return n
}

function clamp(value: number, lo: number, hi: number): number {
  return Number.isFinite(value) ? Math.max(lo, Math.min(hi, value)) : 0
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * 五项评价检查（Scherer CPM 的简化版），再映射到八轴。
 * `expected`/`control`/`goal` 可显式传入；不传就按文本线索估。
 */
export function appraise(input: {
  text: string
  about?: string
  personName?: string
  expected?: number
  control?: number
  goal?: number
  sensitivity?: number
}): Appraisal {
  const text = String(input.text ?? '').trim()
  const pos = hitCount(text, POSITIVE)
  const neg = hitCount(text, NEGATIVE)
  const breach = hitCount(text, NORM_BREACH)
  const pleasantness = clamp((pos - neg * 1.1) / Math.max(2, pos + neg + 1), -1, 1)
  const novelty = clamp(
    (input.expected !== undefined ? 1 - clamp(input.expected, 0, 1) : 0.35)
    + (hitCount(text, NOVEL) ? 0.25 : 0)
    + (/[?？!！]/.test(text) ? 0.05 : 0),
    0, 1,
  )
  const coping = clamp(
    input.control !== undefined
      ? input.control
      : 0.5 + (hitCount(text, HIGH_COPING) ? 0.2 : 0) - (hitCount(text, LOW_COPING) ? 0.25 : 0),
    0, 1,
  )
  const goal = clamp(
    input.goal !== undefined
      ? input.goal
      : pleasantness * (input.about ? 1.15 : 0.85) + (neg ? -0.1 : 0),
    -1, 1,
  )
  const norm = clamp(breach ? -0.8 : pos && !neg ? 0.35 : 0, -1, 1)
  const agency: Appraisal['agency'] = /我|自己/.test(text) && !input.about
    ? 'self'
    : (input.about || /你|他|她|群友/.test(text)) ? 'other' : 'situation'

  const scale = clamp(input.sensitivity ?? 1, 0.3, 2) * 0.6

  const axes: Record<string, number> = {
    joy: Math.max(0, pleasantness) * 0.55,
    trust: Math.max(0, pleasantness) * (agency === 'other' ? 0.25 : 0.12),
    anticipation: Math.max(0, pleasantness) * 0.2 + novelty * 0.1,
    surprise: novelty * 0.35,
    sadness: Math.max(0, -pleasantness) * (1 - coping) * 0.55,
    fear: Math.max(0, -pleasantness) * (1 - coping) * 0.45 + (breach ? 0.05 : 0),
    anger: Math.max(0, -pleasantness) * coping * (agency === 'other' ? 0.55 : 0.25) + Math.max(0, -norm) * 0.15,
    disgust: Math.max(0, -norm) * 0.45,
  }
  for (const [key, value] of Object.entries(axes)) {
    axes[key] = round2(clamp(value * scale, -0.6, 0.6))
    if (!axes[key]) delete axes[key]
  }

  const label = pleasantness > 0.15
    ? (novelty > 0.55 ? '惊喜' : agency === 'other' ? '受用' : '满意')
    : pleasantness < -0.15
      ? (agency === 'other'
        ? (coping > 0.5 ? '恼火' : '受伤')
        : (coping > 0.5 ? '懊恼' : '失落'))
      : norm < -0.4 ? '反感' : novelty > 0.6 ? '意外' : '平常'

  const confidence = round2(clamp(0.25 + Math.min(0.5, (pos + neg) * 0.12) + (text.length >= 8 ? 0.15 : 0), 0.2, 0.9))
  return {
    novelty: round2(novelty), pleasantness: round2(pleasantness), goal: round2(goal),
    coping: round2(coping), norm: round2(norm), agency, label, axes, confidence,
  }
}

export type RegulationStrategy = 'none' | 'reappraisal' | 'suppression' | 'attention' | 'expression'

export interface Regulation {
  strategy: RegulationStrategy
  label: string
  intensity: number
  /** 进提示词的一句状态描述，不是表演指令。 */
  promptLine: string
}

/**
 * Gross 过程模型的极简选择器：只决定「此刻更接近哪种调节」，并如实记录强度。
 * 不假装调节一定成功，也不改情绪数值本身。
 */
export function regulate(input: { pad: PadView; rumination: boolean; top?: { key: string; label: string; dev: number } | null }): Regulation {
  const { valence, arousal, dominance } = input.pad
  const top = input.top
  const dev = top?.dev ?? 0
  if (input.rumination && valence <= 0) {
    const intensity = round2(clamp(0.4 + dev, 0.4, 0.9))
    return { strategy: 'reappraisal', label: '换个角度', intensity, promptLine: '在试着换个角度想这件事，不急着下结论。' }
  }
  if (top && ['anger', 'disgust'].includes(top.key) && dev >= 0.3 && dominance >= 0) {
    const intensity = round2(clamp(0.4 + dev, 0.4, 0.9))
    return { strategy: 'suppression', label: '先压一下', intensity, promptLine: '有股火，但先压着，没把刺话放出来。' }
  }
  if (top && ['sadness', 'fear'].includes(top.key) && dev >= 0.3 && arousal < 0.2) {
    const intensity = round2(clamp(0.35 + dev, 0.35, 0.8))
    return { strategy: 'attention', label: '先缓一缓', intensity, promptLine: '先没盯着那件事，缓一缓再说。' }
  }
  if (valence >= 0.3 && arousal >= 0.15) {
    const intensity = round2(clamp(0.3 + valence * 0.5, 0.3, 0.85))
    return { strategy: 'expression', label: '自然露出来', intensity, promptLine: '心情是亮的，可以自然露出来一点。' }
  }
  return { strategy: 'none', label: '不调节', intensity: 0, promptLine: '' }
}

// ---------------------------------------------------------------------------
// 按人分账 + 情绪记忆
// ---------------------------------------------------------------------------

export interface PersonAffect {
  id: string
  /** -1 凉 ~ 1 暖。 */
  valence: number
  trust: number
  irritation: number
  comfort: number
  samples: number
  at: number
  lastWhy: string
}

export interface AffectMemoryNote {
  id: string
  at: number
  text: string
  personId?: string
  label: string
  valence: number
  arousal: number
  axes: Record<string, number>
  salience: number
}

interface AffectFile {
  version: 1
  cursor: number
  lastPersonId: string
  people: Record<string, PersonAffect>
  memories: AffectMemoryNote[]
  regulation: Array<{ at: number; strategy: string; intensity: number }>
  nextId: number
}

const MAX_MEMORIES = 500
const MAX_PEOPLE = 200

function freshAffectFile(): AffectFile {
  return { version: 1, cursor: 0, lastPersonId: '', people: {}, memories: [], regulation: [], nextId: 1 }
}

export class AffectBook {
  private readonly file: string
  private readonly now: () => number
  private readonly halfLifeDays: number
  private data: AffectFile = freshAffectFile()

  constructor(file: string, opts: { now?: () => number; halfLifeDays?: number } = {}) {
    this.file = file
    this.now = opts.now ?? (() => Date.now())
    this.halfLifeDays = Math.max(0.5, Math.min(30, opts.halfLifeDays ?? 3))
    this.load()
  }

  private load(): void {
    const raw = readJsonSafe<Partial<AffectFile>>(this.file, () => ({}), 'feeling-affect.json')
    const data = freshAffectFile()
    data.cursor = Number.isSafeInteger(raw.cursor) ? Number(raw.cursor) : 0
    data.lastPersonId = typeof raw.lastPersonId === 'string' ? raw.lastPersonId : ''
    data.nextId = Number.isSafeInteger(raw.nextId) && Number(raw.nextId) > 0 ? Number(raw.nextId) : 1
    if (raw.people && typeof raw.people === 'object') {
      for (const [id, value] of Object.entries(raw.people)) {
        if (!value || typeof value !== 'object') continue
        const person = value as PersonAffect
        data.people[id] = {
          id,
          valence: clamp(Number(person.valence), -1, 1),
          trust: clamp(Number(person.trust), 0, 1),
          irritation: clamp(Number(person.irritation), 0, 1),
          comfort: clamp(Number(person.comfort), 0, 1),
          samples: Number.isFinite(person.samples) ? Number(person.samples) : 0,
          at: Number.isFinite(person.at) ? Number(person.at) : 0,
          lastWhy: typeof person.lastWhy === 'string' ? person.lastWhy.slice(0, 80) : '',
        }
      }
    }
    if (Array.isArray(raw.memories)) {
      data.memories = raw.memories.filter((note): note is AffectMemoryNote =>
        Boolean(note && typeof note === 'object' && typeof (note as AffectMemoryNote).text === 'string'),
      ).slice(-MAX_MEMORIES)
    }
    if (Array.isArray(raw.regulation)) data.regulation = raw.regulation.filter((x) => x && typeof x === 'object').slice(-100)
    this.data = data
  }

  save(): void {
    writeJsonAtomic(this.file, this.data)
  }

  /** 备份恢复后重读磁盘。 */
  reload(): void {
    this.load()
  }

  cursor(): number { return this.data.cursor }
  setCursor(cursor: number): void { this.data.cursor = Math.max(0, Math.round(cursor)) }
  lastPersonId(): string { return this.data.lastPersonId }
  setLastPerson(personId: string): void { this.data.lastPersonId = personId.slice(0, 80) }

  person(id: string): PersonAffect | undefined {
    return this.data.people[id]
  }

  people(): PersonAffect[] {
    return Object.values(this.data.people).sort((a, b) => b.samples - a.samples).slice(0, 40)
  }

  memories(): AffectMemoryNote[] {
    return this.data.memories.slice(-20)
  }

  regulationLog(): Array<{ at: number; strategy: string; intensity: number }> {
    return this.data.regulation.slice(-20)
  }

  /** 一条消息或一次感受对「对某人的感觉」的 EMA。 */
  observe(input: { personId: string; sentiment: number; intensity?: number; why?: string }): PersonAffect {
    const id = input.personId.slice(0, 80)
    const at = this.now()
    const existing = this.data.people[id]
    const sentiment = clamp(input.sentiment, -1, 1)
    const intensity = clamp(input.intensity ?? Math.abs(sentiment), 0, 1)
    const person: PersonAffect = existing ?? {
      id, valence: 0, trust: 0.5, irritation: 0, comfort: 0, samples: 0, at, lastWhy: '',
    }
    const elapsedDays = Math.max(0, at - person.at) / 86_400_000
    const decay = Math.pow(0.5, elapsedDays / this.halfLifeDays)
    person.valence *= decay
    person.trust = 0.5 + (person.trust - 0.5) * decay
    person.irritation *= decay
    person.comfort *= decay
    const alpha = clamp(1 - decay, 0.08, 0.5)
    person.valence = clamp(person.valence + (sentiment - person.valence) * alpha * (0.5 + intensity * 0.5), -1, 1)
    person.trust = clamp(person.trust + (sentiment > 0 ? 0.02 : sentiment < 0 ? -0.03 : 0) * intensity, 0, 1)
    person.irritation = clamp(person.irritation + Math.max(0, -sentiment) * 0.08 * intensity, 0, 1)
    person.comfort = clamp(person.comfort + Math.max(0, sentiment) * 0.05 * intensity, 0, 1)
    person.samples += 1
    person.at = at
    if (input.why) person.lastWhy = input.why.slice(0, 80)
    this.data.people[id] = person
    this.data.lastPersonId = id
    if (Object.keys(this.data.people).length > MAX_PEOPLE) {
      const keep = new Set(this.people().slice(0, MAX_PEOPLE).map((p) => p.id))
      for (const key of Object.keys(this.data.people)) if (!keep.has(key)) delete this.data.people[key]
    }
    return person
  }

  /** 把一次 appraisal 记成可检索的情绪记忆。 */
  addMemory(input: { text: string; appraisal: Appraisal; personId?: string; axes?: Record<string, number> }): AffectMemoryNote {
    const padValence = clamp(input.appraisal.pleasantness, -1, 1)
    const padArousal = clamp(input.appraisal.novelty * 0.5 + Math.abs(input.appraisal.pleasantness) * 0.4, 0, 1)
    const note: AffectMemoryNote = {
      id: `a${this.data.nextId++}`,
      at: this.now(),
      text: input.text.slice(0, 160),
      ...(input.personId ? { personId: input.personId.slice(0, 80) } : {}),
      label: input.appraisal.label,
      valence: padValence,
      arousal: padArousal,
      axes: input.axes ?? input.appraisal.axes,
      salience: round2(clamp(Object.values(input.axes ?? input.appraisal.axes).reduce((sum, v) => sum + Math.abs(v), 0), 0, 1)),
    }
    this.data.memories.push(note)
    this.data.memories = this.data.memories.slice(-MAX_MEMORIES)
    return note
  }

  logRegulation(regulation: Regulation): void {
    if (regulation.strategy === 'none') return
    this.data.regulation.push({ at: this.now(), strategy: regulation.strategy, intensity: regulation.intensity })
    this.data.regulation = this.data.regulation.slice(-100)
  }

  /**
   * 心情一致性检索：此刻的情绪越接近哪条旧记忆，越容易想起来。
   * 外加一点关键词与近因，避免只想起同一种情绪。
   */
  recall(input: { valence: number; arousal: number; personId?: string; query?: string; k?: number }): AffectMemoryNote[] {
    const queryTokens = new Set((input.query ?? '').toLowerCase().match(/[\u3400-\u9fff]{2,}|[a-z]{2,}/g) ?? [])
    const scored = this.data.memories.map((note) => {
      const mood = 1 - Math.abs(note.valence - input.valence) / 2
      const energy = 1 - Math.abs(note.arousal - input.arousal)
      const person = input.personId && note.personId === input.personId ? 1 : 0
      const noteTokens = (note.text.toLowerCase().match(/[\u3400-\u9fff]{2,}|[a-z]{2,}/g) ?? [])
      const overlap = noteTokens.filter((t) => queryTokens.has(t)).length / Math.max(1, queryTokens.size)
      const ageDays = Math.max(0, this.now() - note.at) / 86_400_000
      const recency = Math.pow(0.5, ageDays / 30)
      return { note, score: 0.35 * mood + 0.15 * energy + 0.2 * person + 0.15 * overlap + 0.1 * recency + 0.05 * note.salience }
    })
    return scored
      .filter((item) => item.score > 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(10, input.k ?? 3)))
      .map((item) => item.note)
  }

  /** 给提示词的一句话：对某人的感觉。 */
  renderPerson(id: string, name?: string): string {
    const person = this.data.people[id]
    if (!person || person.samples < 2) return ''
    const who = name || id
    const bits: string[] = []
    bits.push(person.valence > 0.2 ? '此刻偏暖' : person.valence < -0.2 ? '此刻有点凉' : '此刻平静')
    if (person.irritation > 0.4) bits.push('有点烦')
    if (person.trust > 0.6) bits.push('信任在')
    if (person.comfort > 0.5) bits.push('跟对方相处放松')
    return `${who}：${bits.join('，')}。`
  }

  /** 给提示词的一句话：心情一致的旧记忆。 */
  renderRecall(notes: readonly AffectMemoryNote[]): string {
    return notes.map((note) => {
      const date = new Date(note.at)
      const stamp = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      return `- ${stamp} ${note.label}：${note.text.slice(0, 40)}`
    }).join('\n')
  }

  removePerson(id: string): boolean {
    if (!this.data.people[id]) return false
    delete this.data.people[id]
    this.data.memories = this.data.memories.filter((note) => note.personId !== id)
    return true
  }
}
