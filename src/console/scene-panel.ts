/**
 * 通用情景面板：把 SceneSpec 渲染成「按情景分组的配置卡片 + 草稿 + 差异预览 + 应用」。
 *
 * 与 dsh-agents-editor 相同的安全节奏：
 * 面板只改草稿（scene-draft.json），点「应用到配置」才写真实配置；
 * 写前把旧值备份到 scene-backups.json，写后清草稿。
 */
import { el } from './ui-helpers.ts'
import type { SceneItem, SceneSpec } from './scene-spec.ts'

export interface ScenePanelHost {
  invoke<T = unknown>(method: string, args?: unknown[]): Promise<T>
  setConfig?: (groupId: string, values: Record<string, unknown>) => void | Promise<void>
  notify(message: string, isErr?: boolean): void
  confirm(message: string): boolean
  refresh(): Promise<void>
}

type Json = unknown

function format(value: Json): string {
  if (typeof value === 'boolean') return value ? '开' : '关'
  if (value === undefined || value === null) return '空'
  const text = typeof value === 'string' ? value : String(value)
  return text.length > 32 ? `${text.slice(0, 32)}…` : text
}

export function renderScenePanel(spec: SceneSpec, host: ScenePanelHost): HTMLElement {
  const box = el('div', 'hl-wrap')
  const head = el('div', 'hl-card')
  head.append(el('h4', '', spec.title))
  head.append(el('div', 'hl-muted', spec.intro))
  const status = el('div', 'hl-muted', '读取配置中…')
  head.append(status)
  box.append(head)

  const cardsBox = el('div', 'hl-list')
  box.append(cardsBox)

  const diffBox = el('details', 'hl-scene-diff')
  diffBox.append(el('summary', 'hl-muted', '预览差异（草稿 vs 当前配置）'))
  const diffList = el('div', 'hl-list')
  diffBox.append(diffList)
  box.append(diffBox)

  const foot = el('div', 'hl-scene-foot')
  const countLabel = el('span', 'hl-count', '')
  const saveBtn = el('button', 'hl-btn', '保存草稿')
  saveBtn.type = 'button'
  const discardBtn = el('button', 'hl-btn danger', '丢弃草稿')
  discardBtn.type = 'button'
  const applyBtn = el('button', 'hl-btn primary', '应用到配置')
  applyBtn.type = 'button'
  foot.append(countLabel, saveBtn, discardBtn, applyBtn)
  box.append(foot)

  const itemOf = new Map<string, SceneItem>()
  for (const card of spec.cards) for (const item of card.items) itemOf.set(item.key, item)

  let baseline: Record<string, Json> = {}
  let draft: Record<string, Json> = {}
  let ready = false
  let saveTimer: ReturnType<typeof setTimeout> | null = null

  const valueOf = (key: string): Json => (key in draft ? draft[key] : baseline[key])
  const changes = (): Array<[string, Json, Json]> => Object.entries(draft)
    .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline[key]))
    .map(([key, value]) => [key, baseline[key], value])

  const scheduleSave = (): void => {
    if (!ready) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void host.invoke('sceneAction', [{ action: 'saveDraft', draft }]).catch(() => undefined)
    }, 800)
  }

  const refreshFoot = (): void => {
    const list = changes()
    countLabel.textContent = list.length ? `未应用更改 ${list.length} 项` : '没有未应用的更改'
    applyBtn.disabled = !list.length
    discardBtn.disabled = !Object.keys(draft).length
    diffList.textContent = ''
    if (!list.length) {
      diffList.append(el('div', 'hl-muted', '草稿与当前配置一致。'))
      return
    }
    for (const [key, before, after] of list) {
      diffList.append(el('div', 'hl-muted', `${itemOf.get(key)?.label ?? key}：${format(before)} → ${format(after)}`))
    }
  }

  const setDraft = (key: string, value: Json): void => {
    draft[key] = value
    scheduleSave()
    refreshFoot()
  }

  const buildControl = (item: SceneItem): HTMLElement => {
    const control = item.control
    if (control.type === 'boolean') {
      const btn = el('button', 'hl-btn', '')
      btn.type = 'button'
      const sync = (): void => {
        const on = valueOf(item.key) === true
        btn.textContent = on ? '已开启' : '已关闭'
        btn.className = `hl-btn${on ? ' primary' : ''}`
        btn.setAttribute('aria-pressed', String(on))
      }
      btn.onclick = () => { setDraft(item.key, valueOf(item.key) !== true); sync() }
      sync()
      return btn
    }
    if (control.type === 'select') {
      const sel = el('select', 'hl-select')
      for (const [value, label] of control.options) {
        const opt = el('option', '', label)
        opt.value = value
        sel.append(opt)
      }
      const current = valueOf(item.key)
      sel.value = current === undefined || current === null ? '' : String(current)
      if (!sel.value) sel.selectedIndex = 0
      sel.onchange = () => setDraft(item.key, sel.value)
      return sel
    }
    if (control.type === 'number') {
      const input = el('input', 'hl-input')
      input.type = 'number'
      if (control.min !== undefined) input.min = String(control.min)
      if (control.max !== undefined) input.max = String(control.max)
      input.step = String(control.step ?? 1)
      const current = valueOf(item.key)
      input.value = current === undefined || current === null ? '' : String(current)
      input.onchange = () => {
        const n = Number(input.value)
        if (!Number.isFinite(n)) { input.value = String(valueOf(item.key) ?? ''); return }
        const clamped = Math.max(control.min ?? -Infinity, Math.min(control.max ?? Infinity, n))
        input.value = String(clamped)
        setDraft(item.key, clamped)
      }
      return input
    }
    const input = control.multiline ? el('textarea', 'hl-textarea') : el('input', 'hl-input')
    input.placeholder = control.placeholder ?? ''
    input.value = String(valueOf(item.key) ?? '')
    input.onchange = () => setDraft(item.key, input.value)
    return input
  }

  const renderCards = (): void => {
    cardsBox.textContent = ''
    for (const card of spec.cards) {
      const cardEl = el('div', 'hl-card hl-scene-card')
      const cardHead = el('div', 'hl-scene-head')
      cardHead.append(el('h4', '', `${card.emoji ?? ''} ${card.title}`.trim()))
      cardHead.append(el('span', 'hl-count', `${card.items.length} 项`))
      cardEl.append(cardHead, el('div', 'hl-muted', card.description))
      for (const item of card.items) {
        const row = el('div', 'hl-scene-item')
        const labelWrap = el('div', 'hl-scene-label')
        const labelLine = el('div', '')
        labelLine.append(el('strong', '', item.label))
        if (item.restart) labelLine.append(el('span', 'hl-tag', '需重启'))
        if (item.risk === 'high') labelLine.append(el('span', 'hl-tag', '高风险'))
        labelWrap.append(labelLine, el('div', 'hl-muted', item.help))
        row.append(labelWrap, buildControl(item))
        cardEl.append(row)
      }
      cardsBox.append(cardEl)
    }
  }

  const refreshAll = async (): Promise<void> => {
    const keys = spec.cards.flatMap((card) => card.items.map((item) => item.key))
    try {
      const [current, saved] = await Promise.all([
        host.invoke<Record<string, Json>>('sceneAction', [{ action: 'current', keys }]),
        host.invoke<Record<string, Json> | null>('sceneAction', [{ action: 'getDraft' }]),
      ])
      baseline = current && typeof current === 'object' ? current : {}
      draft = saved && typeof saved === 'object' ? saved : {}
      ready = true
      status.textContent = Object.keys(draft).length
        ? '已载入上次的草稿；只有点「应用到配置」才会写入真实配置。'
        : '草稿保存在本机；只有点「应用到配置」才写入真实配置，写前会备份旧值。'
      renderCards()
      refreshFoot()
    } catch (error) {
      status.textContent = `读取配置失败：${String(error)}`
    }
  }

  const apply = async (): Promise<void> => {
    const list = changes()
    if (!list.length) { host.notify('没有要应用的更改'); return }
    const highs = list.filter(([key]) => itemOf.get(key)?.risk === 'high')
    if (highs.length && !host.confirm(`其中 ${highs.length} 项被标为高风险（可能改变隐私或模型行为），继续？`)) return
    if (!host.confirm(`应用 ${list.length} 项配置更改？会先备份当前值。`)) return
    if (!host.setConfig) { host.notify('当前宿主版本不支持面板直接写配置，请到设置页手动修改。', true); return }
    try {
      await host.invoke('sceneAction', [{
        action: 'backup',
        reason: `情景面板应用（${spec.branch}）`,
        values: Object.fromEntries(list.map(([key, before]) => [key, before])),
      }])
      const byGroup = new Map<string, Record<string, unknown>>()
      for (const [key, , after] of list) {
        const group = itemOf.get(key)?.group
        if (!group) continue
        const target = byGroup.get(group) ?? {}
        target[key] = after
        byGroup.set(group, target)
      }
      for (const [group, values] of byGroup) await host.setConfig(group, values)
      await host.invoke('sceneAction', [{ action: 'clearDraft' }])
      draft = {}
      host.notify(`已应用 ${list.length} 项配置；标「需重启」的项要重启 World 才生效。`)
      await refreshAll()
      await host.refresh()
    } catch (error) {
      host.notify(`应用失败：${String(error)}`, true)
    }
  }

  saveBtn.onclick = () => {
    void host.invoke('sceneAction', [{ action: 'saveDraft', draft }])
      .then(() => host.notify('草稿已保存。'))
      .catch((error) => host.notify(`保存失败：${String(error)}`, true))
  }
  discardBtn.onclick = () => {
    if (!host.confirm('丢弃草稿并恢复为当前配置？')) return
    void host.invoke('sceneAction', [{ action: 'clearDraft' }])
      .then(async () => { draft = {}; await refreshAll(); host.notify('已丢弃草稿。') })
      .catch((error) => host.notify(`丢弃失败：${String(error)}`, true))
  }
  applyBtn.onclick = () => void apply()

  void refreshAll()
  return box
}
