/**
 * 养成台扩展卡片（0.9.x+）：长期兴趣偏好、12 小时跨渠道足迹、AI 腔分类复盘与群内角色关系网管理。
 */
import { el, gateTimeText } from './ui-helpers.ts'

export interface InsightsOverviewSlice {
  agency?: {
    interests?: InterestView[]
    preferences?: string[]
    footprints?: Array<{ kind: string; summary: string; at: number }>
  }
  aiClicheHits?: number
  recentClicheHits?: Array<{ at: string; kind: string; excerpt: string }>
}

export type StudioActFn = (action: string, payload: Record<string, unknown>) => Promise<void>

interface InterestView {
  id: string
  topic: string
  why?: string
  createdAt: number
  expiresAt: number
  pausedUntil?: number
  waiting: boolean
  keepPrivate?: boolean
  steps: Array<{ at: number; finding: string; reaction: string; next?: string; source?: string }>
}

type ConfirmFn = (message: string) => boolean

function renderInterests(items: InterestView[], act: StudioActFn, confirmAction: ConfirmFn): HTMLElement {
  const card = el('div', 'hl-card')
  const title = el('h4', '', '最近在琢磨什么')
  title.append(el('span', 'hl-count', `${items.length} 个话题`))
  card.append(title)
  const form = el('form', 'hl-row')
  const topic = el('input', 'hl-input')
  topic.placeholder = '想了解什么？'
  topic.required = true
  topic.maxLength = 60
  topic.pattern = '.*\\S.*'
  topic.title = '请填写一个话题'
  topic.style.flex = '1 1 160px'
  const why = el('input', 'hl-input')
  why.placeholder = '为什么好奇？（选填）'
  why.maxLength = 100
  why.style.flex = '2 1 200px'
  const add = el('button', 'hl-btn primary', '记下话题')
  add.type = 'submit'
  form.onsubmit = (e) => {
    e.preventDefault()
    if (add.disabled || !topic.value.trim()) return
    void act('addInterest', { topic: topic.value.trim(), why: why.value.trim() })
  }
  form.append(topic, why, add)
  card.append(form)
  if (!items.length) {
    card.append(el('div', 'hl-empty', '还没记下想琢磨的事。她有了新发现，会记在这里。'))
    return card
  }

  const date = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  function progress(step: InterestView['steps'][number]): HTMLElement {
    const block = el('div', 'hl-list')
    block.append(el('div', 'hl-muted', Number.isFinite(new Date(step.at).getTime()) ? date.format(step.at) : ''))
    for (const [label, text] of [['发现', step.finding], ['她的想法', step.reaction], ['还想知道', step.next]]) {
      if (!text) continue
      const line = el('div')
      line.append(el('span', 'hl-tag', label), document.createTextNode(text))
      block.append(line)
    }
    if (step.source) {
      const source = el('div', 'hl-muted', '记录的出处 · ' + step.source)
      source.style.overflowWrap = 'anywhere'
      block.append(source)
    }
    return block
  }

  const now = Date.now()
  const updated = (item: InterestView) => item.steps?.at(-1)?.at ?? item.createdAt
  const ordered = [...items].sort((a, b) => updated(b) - updated(a))
  const more = el('details', 'hl-audit')
  const older = el('div', 'hl-list')
  for (const [index, item] of ordered.entries()) {
    const row = el('div', 'hl-item')
    const body = el('div', 'hl-list')
    const heading = el('div', 'hl-row')
    heading.append(el('strong', '', item.topic))
    const paused = (item.pausedUntil ?? 0) > now
    if (paused) heading.append(el('span', 'hl-tag', '暂时搁置'))
    if (item.keepPrivate) heading.append(el('span', 'hl-tag', '只留给自己'))
    else if (item.waiting) heading.append(el('span', 'hl-tag', '待分享'))
    body.append(heading)
    if (item.why) body.append(el('div', 'hl-muted', `起因 · ${item.why}`))
    const steps = item.steps ?? []
    const latest = steps.at(-1)
    if (latest) body.append(progress(latest))
    else body.append(el('div', 'hl-muted', '还没有新发现'))
    if (steps.length > 1) {
      const history = el('details', 'hl-audit')
      history.append(el('summary', '', `之前的 ${steps.length - 1} 条进展`))
      for (const step of steps.slice(0, -1).reverse()) history.append(progress(step))
      body.append(history)
    }
    const actions = el('div', 'hl-row')
    const toggle = el('button', 'hl-btn', paused ? '恢复' : '搁置一天')
    toggle.type = 'button'
    toggle.onclick = () => { void act(paused ? 'resumeInterest' : 'pauseInterest', { id: item.id }) }
    const del = el('button', 'hl-btn danger', '删除')
    del.type = 'button'
    del.onclick = () => {
      if (confirmAction(`删除「${item.topic}」和它的进展？`)) void act('dropInterest', { id: item.id })
    }
    actions.append(toggle, del)
    row.append(body, actions)
    if (index < 3) card.append(row)
    else older.append(row)
  }
  if (older.childElementCount) {
    more.append(el('summary', '', `另有 ${older.childElementCount} 个话题`), older)
    card.append(more)
  }
  return card
}

/** 老版养成台未提供 interests 时不展示尚无对应操作的卡片。 */
export function renderInsightsCards(
  data: InsightsOverviewSlice,
  act: StudioActFn,
  confirmAction: ConfirmFn = message => window.confirm(message),
): HTMLElement[] {
  const cards: HTMLElement[] = []
  if (Array.isArray(data.agency?.interests)) cards.push(renderInterests(data.agency.interests, act, confirmAction))

  // 1. 长期偏好与 12h 跨渠道足迹
  const prefCard = el('div', 'hl-card')
  const prefs = data.agency?.preferences ?? []
  const footprints = data.agency?.footprints ?? []
  prefCard.append(el('h4', '', `长期偏好与在场足迹（偏好 ${prefs.length} · 足迹 ${footprints.length}）`))

  if (prefs.length) {
    const prefRow = el('div', 'hl-row')
    for (const topic of prefs) {
      const chip = el('span', 'hl-tag', topic)
      const del = el('button', 'hl-btn danger', '×')
      del.style.padding = '1px 6px'
      del.title = `删除偏好：${topic}`
      del.onclick = () => { void act('removePreference', { topic }) }
      const wrap = el('span', 'hl-row')
      wrap.style.gap = '4px'
      wrap.append(chip, del)
      prefRow.append(wrap)
    }
    prefCard.append(prefRow)
  } else {
    prefCard.append(el('div', 'hl-muted', '暂无沉淀的长期偏好（按 7 天周期自动蒸馏，已自动过滤临时报错词）。'))
  }

  if (footprints.length) {
    const fpList = el('div', 'hl-list')
    for (const fp of footprints.slice().reverse()) {
      const row = el('div', 'hl-item')
      const ts = gateTimeText(new Date(fp.at).toISOString())
      row.append(el('div', '', `${ts} · [${fp.kind}] ${fp.summary}`))
      fpList.append(row)
    }
    const clearFp = el('button', 'hl-btn', '清空足迹')
    clearFp.onclick = () => { void act('clearFootprints', {}) }
    prefCard.append(fpList, clearFp)
  } else {
    prefCard.append(el('div', 'hl-muted', '最近 12 小时内暂无跨渠道足迹（发空间、读写文件、画图等会自动沉淀）。'))
  }
  cards.push(prefCard)

  // 2. AI 腔哨兵分类复盘
  const hitCard = el('div', 'hl-card')
  const hits = data.recentClicheHits ?? []
  const h4 = el('h4', '', `AI 腔哨兵复盘（累计 ${data.aiClicheHits ?? 0} 次）`)
  if (hits.length) {
    const clearBtn = el('button', 'hl-btn', '清空明细')
    clearBtn.onclick = () => { void act('clearRecentClicheHits', {}) }
    h4.append(clearBtn)
  }
  hitCard.append(h4)
  if (hits.length) {
    const list = el('div', 'hl-list')
    for (const h of hits.slice().reverse()) {
      const row = el('div', 'hl-item')
      const body = el('div')
      body.append(el('span', 'hl-tag', h.kind), document.createTextNode(` ${gateTimeText(h.at)} · ${h.excerpt}`))
      row.append(body)
      list.append(row)
    }
    hitCard.append(list)
  } else {
    hitCard.append(el('div', 'hl-muted', '近期未抓到明显 AI 腔或长文套路叠加，说话很自然。'))
  }
  cards.push(hitCard)

  return cards
}

/** 渲染「群内角色关系网」编辑卡（放进人际关系页）。 */
export function renderGroupRolesCard(
  groups: Array<{ groupId: string; vibe: string; roles?: Record<string, string> }>,
  act: StudioActFn,
): HTMLElement {
  const card = el('div', 'hl-card')
  card.append(el('h4', '', '群内角色关系网（每群最多 8 位，进对应群时按需注入）'))

  const form = el('div', 'hl-row')
  const gidInput = el('input', 'hl-input')
  gidInput.placeholder = '输入群号'
  gidInput.style.flex = '1 1 130px'
  const memInput = el('input', 'hl-input')
  memInput.placeholder = '成员昵称/群名片'
  memInput.style.flex = '1 1 120px'
  const labelInput = el('input', 'hl-input')
  labelInput.placeholder = '角色标签（如 毒舌策划 / 摸鱼群主）'
  labelInput.style.flex = '1 1 150px'
  const addBtn = el('button', 'hl-btn primary', '保存角色')
  addBtn.onclick = () => {
    void act('upsertGroupRole', {
      groupId: gidInput.value.trim(),
      member: memInput.value.trim(),
      label: labelInput.value.trim(),
    })
  }
  form.append(gidInput, memInput, labelInput, addBtn)
  card.append(form)

  const list = el('div', 'hl-list')
  let totalRoles = 0
  for (const g of groups) {
    const entries = Object.entries(g.roles ?? {}).filter(([k, v]) => k && v)
    if (!entries.length) continue
    totalRoles += entries.length
    for (const [member, label] of entries) {
      const row = el('div', 'hl-item')
      const left = el('div')
      left.append(el('span', 'hl-tag', `群 ${g.groupId}`), document.createTextNode(` ${member} → ${label}`))
      const del = el('button', 'hl-btn danger', '移除')
      del.onclick = () => { void act('removeGroupRole', { groupId: g.groupId, member }) }
      row.append(left, del)
      list.append(row)
    }
  }
  if (totalRoles === 0) {
    card.append(el('div', 'hl-muted', '暂无群内角色印象，可在此手动登记，或让模型在群聊中用 humanlike_group_vibe 自动记。'))
  } else {
    card.append(list)
  }
  return card
}
