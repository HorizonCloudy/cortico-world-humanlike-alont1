/**
 * 养成台扩展卡片（0.9.x+）：长期兴趣偏好、12 小时跨渠道足迹、AI 腔分类复盘与群内角色关系网管理。
 */
import { el, gateTimeText } from './ui-helpers.ts'

export interface InsightsOverviewSlice {
  agency?: {
    preferences?: string[]
    footprints?: Array<{ kind: string; summary: string; at: number }>
  }
  aiClicheHits?: number
  recentClicheHits?: Array<{ at: string; kind: string; excerpt: string }>
}

export type StudioActFn = (action: string, payload: Record<string, unknown>) => Promise<void>

/** 渲染「长期偏好 & 跨渠道足迹」和「AI 腔哨兵分类复盘」两张状态卡。 */
export function renderInsightsCards(data: InsightsOverviewSlice, act: StudioActFn): HTMLElement[] {
  const cards: HTMLElement[] = []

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
  gidInput.placeholder = '群号（如 1139198053）'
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
