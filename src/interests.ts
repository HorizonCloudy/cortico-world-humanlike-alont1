/** 只记录模型确实提交过的发现和想法。经过一天本身不会生成进展。 */
export interface InterestStep {
  at: number
  finding: string
  reaction: string
  next?: string
  source?: string
}
export interface AgencyIdea {
  id: string
  topic: string
  why?: string
  createdAt: number
  expiresAt: number
  steps?: InterestStep[]
  pausedUntil?: number
  lastOfferedAt?: number
  keepPrivate?: boolean
}

export interface InterestCard extends AgencyIdea {
  waiting: boolean
  steps: InterestStep[]
}

export const HOUR = 3600_000
export const INTEREST_GAP = 8 * HOUR
export const MAX_STEPS = 4

export function brief(value: unknown, length: number): string {
  return typeof value === 'string' ? Array.from(value.replace(/[\s\u0000-\u001f]+/gu, ' ').trim()).slice(0, length).join('') : ''
}

/** 来源只做出处标注。插件不访问链接，也不把链接存在当成已核实。 */
function publicSource(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 500) return
  try {
    const url = new URL(value.trim())
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    for (const key of url.searchParams.keys()) {
      if (/^(?:key|api_?key|code|sid|token|secret|access_token|auth|signature|x-amz-signature)$/i.test(key)) return
    }
    url.hash = ''
    return url.href.length <= 500 ? url.href : undefined
  } catch { return }
}

export function parseStep(input: Record<string, unknown>, at: number): InterestStep {
  const finding = brief(input.content, 120)
  const reaction = brief(input.reaction, 80)
  const next = brief(input.next, 80)
  const source = publicSource(input.source)
  if (!finding || !reaction || finding === reaction) throw new Error('分别填这次想到或查到的内容 content 和你自己的感受或看法 reaction。')
  if (input.source && !source) throw new Error('source 请只填实际读过且不含登录信息的公开网页链接。')
  return { at, finding, reaction, ...(next ? { next } : {}), ...(source ? { source } : {}) }
}

export function loadIdeas(raw: unknown): AgencyIdea[] {
  if (!Array.isArray(raw)) return []
  const out: AgencyIdea[] = []
  for (const item of raw) {
    if (!item || typeof item.id !== 'string' || !/^idea_[a-z0-9_-]+$/i.test(item.id)
      || !Number.isFinite(item.createdAt) || !Number.isFinite(item.expiresAt) || !brief(item.topic, 60)) continue
    const steps: InterestStep[] = []
    if (Array.isArray(item.steps)) for (const s of item.steps.slice(-MAX_STEPS)) {
      if (!s || !Number.isFinite(s.at)) continue
      try { steps.push(parseStep({ ...s, content: s.finding }, s.at)) } catch { /* 损坏的单条进展不影响其他记录 */ }
    }
    const why = brief(item.why, 100)
    out.push({
      id: item.id, topic: brief(item.topic, 60), createdAt: item.createdAt, expiresAt: item.expiresAt,
      ...(why ? { why } : {}), ...(steps.length ? { steps } : {}),
      ...(Number.isFinite(item.pausedUntil) ? { pausedUntil: item.pausedUntil } : {}),
      ...(item.keepPrivate === true ? { keepPrivate: true } : {}),
      ...(Number.isFinite(item.lastOfferedAt) ? { lastOfferedAt: item.lastOfferedAt } : {}),
    })
  }
  return out.slice(-20)
}

export function comparable(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
}

export function chooseIdea(ideas: AgencyIdea[], now: number): AgencyIdea | undefined {
  // 新问题轮流看，已有进展但没有留下新问题的自然告一段落。
  const last = (idea: AgencyIdea) => Math.max(idea.lastOfferedAt ?? 0, idea.steps?.at(-1)?.at ?? 0)
  return ideas.filter(idea => {
    const step = idea.steps?.at(-1)
    return idea.expiresAt > now && !(idea.pausedUntil && idea.pausedUntil > now)
      && (!step || step.next) && (!last(idea) || now - last(idea) >= INTEREST_GAP)
  }).sort((a, b) => last(a) - last(b) || a.createdAt - b.createdAt)[0]
}

export function interestHint(idea: AgencyIdea): string {
  const last = idea.steps?.at(-1)
  const context = last
    ? '上回记下「' + last.finding + '」，当时觉得「' + last.reaction + '」。还在想「' + last.next + '」。'
    : idea.why ? '起因是「' + idea.why + '」。' : ''
  return [
    '又想起「' + idea.topic + '」。' + context,
    '有新想法再用 humanlike_agency(action="progress", id="' + idea.id + '") 记下 content 和 reaction。还好奇什么就填 next，读过的网页附 source。',
    idea.keepPrivate ? '这件事留给自己。' : '想留给偏爱的人聊，再加 target="favored"。',
  ].join('\n')
}
