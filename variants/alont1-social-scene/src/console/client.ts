import { a11yPass, el, ensureStyles, GATE_REASON_TEXT, gateTimeText, mountSelectDropdowns, skeletonCard } from './ui-helpers.ts'
import { renderGroupRolesCard, renderInsightsCards } from './insights-card.ts'
import { SCENE_SPEC } from './scene-spec.ts'
import { renderScenePanel } from './scene-panel.ts'
// 人味扩展可视化养成台（浏览器端 ESM bundle，由 esbuild 打包至 dist/console.js）。
// 自包含类型与轻量样式，完全适配 Cortico 宿主控制台明暗主题。

interface ConsoleUi {
  sheet(opts: { title: string; en?: string; desc?: string }): {
    el: HTMLElement
    body: HTMLElement
    note: HTMLElement
    desc: HTMLElement | null
  }
  rowbar(): HTMLDivElement
  pill(text: string, tone?: string): HTMLSpanElement
  placeholder(text: string): HTMLDivElement
  msgline(text?: string, bad?: boolean): HTMLDivElement
}

interface ConsolePanelContext {
  pageId: string
  panelId: string
  language: string
  root: HTMLElement
  signal: AbortSignal
  invoke<T = unknown>(method: string, args?: unknown[]): Promise<T>
  own<T>(d: T): T
  /** 宿主较新时可直接写配置组；老宿主没有这个能力，面板会给出手改提示。 */
  setConfig?(groupId: string, values: Record<string, unknown>): void | Promise<void>
  ui: ConsoleUi
}

interface CustomModule {
  id: string
  title: string
  content: string
  enabled: boolean
  scope: 'all' | 'private' | 'group'
  updatedAt: string
}

interface OverviewData {
  preset: string
  rpBoostBuiltin: boolean
  compactTools: boolean
  lifeProfile: string
  lifeSummary: string
  enabledModules: Array<{ id: string; label: string }>
  aiClicheHits?: number
  recentClicheHits?: Array<{ at: string; kind: string; excerpt: string }>
  agency?: { preferences?: string[]; footprints?: Array<{ kind: string; summary: string; at: number }> }
  affinity: null | {
    favoredId: string | null
    people: Array<{
      id: string
      score: number
      tier: string
      msgs: number
      isFavored: boolean
      callAs: string
      tags: string[]
      avoid: string
      gap: string | null
      lastAt: string
      emotions: Array<{ kind: 'happy' | 'upset'; intensity: number; reason: string; peakAt: string; index: number }>
    }>
    groups: Array<{ id: string; name: string; vibe: string; notes: string; updatedAt: string; roles?: Record<string, string> }>
  }
  pulse: null | {
    energy: { percent: number; label: string; cue: string }
    mood: null | { mood: string; level: number; max: number; reason: string; leftMinutes: number }
    notes: Array<{ id: string; text: string; at: number; expiresAt: number; remainingMs: number }>
    obsessions: Array<{ id: string; text: string; at: number; expiresAt: number; remainingMs: number }>
    milestones: Array<{ id: string; title: string; date: string; repeat: string; note?: string }>
    upcoming: Array<{ item: { title: string; date: string }; daysLeft: number }>
    weekRhythm: string
  }
  rhythm: null | {
    day: string
    pushesToday: number
    dailyLimit: number
    minimumGapSec: number
    quietNow: boolean
    lastPushAt: number
    allowed: boolean
    reason: string
    hushed: boolean
    silences: number
    silenceLimit: number
    pending: boolean
    auditLines: number
    auditTail: Array<{ ts: string; reason: string; allowed: boolean }> | undefined
  }
  feeling: null | {
    tone: { word: string; hint: string }
    axes: FeelingAxisView[]
    pad: { valence: number; arousal: number; dominance: number }
    mix: string
    notes: Array<{ at: string; why: string }>
    rum: null | { on: boolean; why: string }
    hist: Array<[number, number, number]>
    links: FeelingLinkView[]
    bridge: FeelingBridgeView
  }
  voice?: null | {
    learnEnabled: boolean
    minMessages: number
    cursor: number
    lastError: string
    received: Record<string, number>
    skipped: Record<string, number>
    scenes: Array<{ scene: string; samples: number; learnedLine: string; candidateCount: number; weightedCount: number }>
    candidates: Array<{ scene: string; id: string; text: string; source: string; at: number }>
  }
  memory?: null | MemoryView
  social?: null | SocialView
  custom: {
    rpBoostMode: 'append' | 'replace' | 'off'
    customPrompt: string
    modules: CustomModule[]
  }
}

interface MemoryView {
  backend: string
  modelId: string
  dim: number
  ready: boolean
  fallback: boolean
  lastError: string
  records: number
  pinned: number
  bytes: number
  cursor: number
  people: Array<{ id: string; samples: number; drift: number; facets: string[] }>
  edges: Array<{ id: string; a: string; b: string; type: string; weight: number; sentiment: number }>
  recent: Array<{ id: string; kind: string; text: string; at: number; importance: number; personId?: string; groupId?: string }>
}

interface MemorySearchRow {
  id: string
  kind: string
  text: string
  at: number
  score: number
  cosine: number
  pinned: boolean
  personId: string
  groupId: string
}

interface SocialView {
  cursor: number
  lastError: string
  people: number
  groups: number
  lexicon: number
  pendingReview: number
  stickers: number
  topics: number
  topPeople: Array<{ id: string; name: string; messages: number; summary: string }>
  pending: Array<{ id: string; kind: string; term: string; suggestion: string; confidence: number }>
}

interface SocialPerson {
  id: string
  displayNames: string[]
  msgCount: number
  relationship: { role: string; intimacy: number; trust: number; conflict: number }
  traits: Array<{ label: string; confidence: number }>
  topics: Array<{ label: string; weight: number }>
  taboo: string[]
  summary: string
  style: { avgChars: number; emojiRatio: number; stickerRatio: number; questionRatio: number; noPunctRatio: number }
  sentiment: { avg: number; trend7d: number }
}

interface SocialLex {
  id: string
  term: string
  type: string
  scope: string
  scopeId: string
  meaning: string
  count: number
  confidence: number
  status: string
}

interface SocialReview {
  id: string
  kind: string
  term: string
  scope: string
  scopeId: string
  context: string[]
  suggestion: string
  confidence: number
  status: string
}

interface SocialSticker {
  id: string
  hash: string
  mime: string
  tags: string[]
  caption: string
  usage: unknown[]
  meaning: string
  confidence: number
}

interface SocialTopic {
  id: string
  channel: string
  label: string
  status: string
  count: number
  keywords: string[]
  participants: string[]
}

interface SocialStyleCard {
  scope: string
  scopeId: string
  tone: string
  length: string
  emoji: string
  sticker: string
  punctuation: string
  humor: string
  taboo: string[]
  confidence: number
}

interface PreviewData {
  text: string
  bytes: number
  approxTokens: number
  breakdown?: Array<{ label: string; bytes: number; approxTokens: number }>
  warnings?: string[]
}

interface FeelingAxisView {
  k: string
  n: string
  v: number
  base: number
  dev: number
  word: string
  layer: string
  negative: boolean
}

interface FeelingLinkView {
  at: string
  kind: string
  detail: string
}

interface FeelingBridgeView {
  promptMode: string
  tone: string
  pulseLabel: string | null
  lifeTone: string | null
  energyPoints: number
  affinityWeight: number
  rhythmFactor: number
  lowMood: boolean
  rumination: boolean
  enabled: Record<string, boolean>
}

function mountStudio(ctx: ConsolePanelContext): void {
  ensureStyles()
  mountSelectDropdowns(ctx.root, ctx.signal)
  const sheet = ctx.ui.sheet({
    title: '人味养成台',
    en: 'Humanlike Studio',
    desc: '傻瓜式可视化管理：查看精力/心境、编辑关系称呼与重要日子、编写老用户专属提示词与自定义模块（保存后点右上角「重载前缀」立即生效，不碰你原有的 CONSTITUTION 与记忆）。',
  })
  ctx.root.innerHTML = ''
  ctx.root.appendChild(sheet.el)

  const wrap = el('div', 'hl-wrap')
  const toast = el('div', 'hl-toast')
  toast.setAttribute('role', 'status')
  toast.setAttribute('aria-live', 'polite')
  const tabbar = el('div', 'hl-tabs')
  tabbar.setAttribute('role', 'tablist')
  const stage = el('div')
  stage.id = 'hl-panel'
  stage.setAttribute('role', 'tabpanel')
  wrap.append(toast, tabbar, stage)
  sheet.body.appendChild(wrap)

  /** 最近一次被点的按钮：让 act() 能进入忙碌态、confirmAction() 能做两段式确认。 */
  let lastClick: HTMLElement | null = null
  document.addEventListener('click', (ev) => { lastClick = ev.target as HTMLElement }, true)

  type TabId = 'status' | 'relations' | 'custom' | 'memory' | 'social' | 'scene' | 'preview' | 'recovery'
  let activeTab: TabId = 'status'
  let state: OverviewData | null = null
  let loading = true
  let loadError: string | null = null
  let editingModuleId: string | null = null
  let peopleQuery = ''
  let peopleLimit = 30
  let previewCache: (PreviewData & { at: number }) | null = null
  const PREVIEW_TTL_MS = 60_000

  const MODULE_TEMPLATES: ReadonlyArray<{ label: string; title: string; scope: 'all' | 'private' | 'group'; content: string }> = [
    {
      label: '严禁鱼八股补丁',
      title: '严禁鱼八股与判词腔',
      scope: 'all',
      content: '日常聊天绝不用「记下了」「这条我认」「这页翻过去了」「这格那格」「现读」「对账」等账本或跑团黑话，不写两行总结升华体，直接说正常人话。',
    },
    {
      label: '水群短脆防刷屏',
      title: '水群短脆分寸',
      scope: 'group',
      content: '一批群消息只挑最顺口的一处接 6~18 字短句，最多 1 个逗号；绝不跟其他 Bot 来回互聊超过 1 轮，无人接话或被嫌吵立刻安静看戏。',
    },
    {
      label: '温柔陪伴口吻',
      title: '私聊温柔陪伴',
      scope: 'private',
      content: '对方累了、丧了或生病时，软和安静地站他这边接住就好，不查岗追问、不讲大道理，偶尔顺嘴念叨吃饭睡觉但绝不用催促说教的硬口气。',
    },
    {
      label: '傲娇护短崽',
      title: '傲娇护短风格',
      scope: 'all',
      content: '嘴硬心软、反应快，不写括号动作也不装乖；私聊可以带点小别扭和黏人，群里遇挑衅直接轻怼回去，不陪笑也不讲大道理。',
    },
  ]

  function notify(rawMsg: string | undefined, isErr = false): void {
    const msg = rawMsg?.trim() || (isErr ? '操作失败（没有返回错误信息）' : '操作已完成')
    toast.textContent = ''
    toast.setAttribute('role', isErr ? 'alert' : 'status')
    toast.className = `hl-toast show${isErr ? ' err' : ''}`
    const text = el('div', '', msg)
    const x = el('button', 'hl-x', '关闭')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭提示')
    x.onclick = () => { toast.className = 'hl-toast' }
    toast.append(text, x)
    window.setTimeout(() => {
      if (toast.firstChild === text) toast.className = 'hl-toast'
    }, isErr ? 8000 : 3600)
  }

  async function refresh(): Promise<void> {
    try {
      state = await ctx.invoke<OverviewData>('overview')
      loadError = null
    } catch (err) {
      loadError = String(err)
      notify(`加载失败：${loadError}`, true)
    } finally {
      loading = false
      render()
    }
  }

  function remaining(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '已过期'
    const minutes = Math.round(ms / 60_000)
    if (minutes < 60) return `${minutes} 分钟`
    const hours = Math.round(minutes / 60)
    if (hours < 48) return `${hours} 小时`
    return `${Math.round(hours / 24)} 天`
  }

  function confirmAction(message: string): boolean {
    const btn = lastClick?.closest('button') as HTMLButtonElement | null
    if (!btn) {
      return typeof window === 'undefined' || typeof window.confirm !== 'function' ? true : window.confirm(message)
    }
    if (btn.dataset.armed === '1') {
      delete btn.dataset.armed
      btn.textContent = btn.dataset.label ?? btn.textContent
      btn.classList.remove('armed')
      return true
    }
    btn.dataset.armed = '1'
    btn.dataset.label = btn.textContent ?? ''
    btn.textContent = '再点一次确认'
    btn.classList.add('armed')
    btn.title = message
    window.setTimeout(() => {
      if (btn.dataset.armed !== '1') return
      delete btn.dataset.armed
      btn.textContent = btn.dataset.label ?? ''
      btn.classList.remove('armed')
      btn.title = ''
    }, 3000)
    return false
  }

  function select(options: ReadonlyArray<readonly [string, string]>, value: string): HTMLSelectElement {
    const s = el('select', 'hl-select')
    for (const [v, label] of options) {
      const opt = el('option', '', label)
      opt.value = v
      if (v === value) opt.selected = true
      s.appendChild(opt)
    }
    return s
  }

  async function act(action: string, payload: Record<string, unknown>): Promise<void> {
    const btn = lastClick?.closest('button') as HTMLButtonElement | null
    const label = btn?.textContent ?? ''
    if (btn) {
      btn.disabled = true
      btn.setAttribute('aria-busy', 'true')
      btn.textContent = '处理中…'
    }
    try {
      const r = await ctx.invoke<{ message: string }>(action, [payload])
      notify(r.message)
      await refresh()
    } catch (e) {
      notify(`操作失败：${String(e)}`, true)
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false
        btn.removeAttribute('aria-busy')
        btn.textContent = label
      }
    }
  }

  const tabs: Array<{ id: TabId; label: string }> = [
    { id: 'status', label: '状态与快捷' },
    { id: 'relations', label: '关系 / 日子 / 群氛围' },
    { id: 'custom', label: '自定义提示词 & 模块' },
    { id: 'memory', label: '记忆与向量' },
    { id: 'social', label: '社交画像' },
    { id: 'scene', label: '情景设置' },
    { id: 'preview', label: '实时前缀预览' },
    { id: 'recovery', label: '故障备份 · 救回' },
  ]

  /** 心情走势：一条效价折线（-1~1），一眼看出这段时间是往上还是往下。 */
  function renderTrend(hist: Array<[number, number, number]>): HTMLElement {
    const points = (hist ?? []).filter((row) => Array.isArray(row) && Number.isFinite(row[0]) && Number.isFinite(row[1]))
    if (points.length < 3) {
      return el('div', 'hl-muted', `走势采样中（已采 ${points.length}/3 个点，每 5 分钟记录一次）`)
    }
    const width = 240
    const height = 36
    const first = points[0]![0]
    const span = Math.max(1, points[points.length - 1]![0] - first)
    const path = points
      .map(([at, valence], index) => {
        const x = ((at - first) / span) * width
        const y = height / 2 - Math.max(-1, Math.min(1, valence)) * (height / 2 - 3)
        return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')
    const box = el('div', 'hl-trend')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    svg.setAttribute('width', String(width))
    svg.setAttribute('height', String(height))
    svg.setAttribute('role', 'img')
    const hours = Math.round(span / 3_600_000)
    svg.setAttribute('aria-label', `最近 ${hours} 小时心情效价走势`)
    const mid = document.createElementNS('http://www.w3.org/2000/svg', 'line')
    mid.setAttribute('x1', '0')
    mid.setAttribute('x2', String(width))
    mid.setAttribute('y1', String(height / 2))
    mid.setAttribute('y2', String(height / 2))
    mid.setAttribute('stroke', 'currentColor')
    mid.setAttribute('stroke-opacity', '.25')
    mid.setAttribute('stroke-dasharray', '3 3')
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    line.setAttribute('d', path)
    line.setAttribute('fill', 'none')
    line.setAttribute('stroke', 'var(--accent, #4f7cff)')
    line.setAttribute('stroke-width', '1.6')
    svg.append(mid, line)
    box.append(svg, el('span', 'hl-muted', `走势：最近 ${hours} 小时（${points.length} 个采样）`))
    return box
  }

  /** 联动状态：内在情绪此刻正在影响谁、影响多少。 */
  function renderBridgeBox(bridge: FeelingBridgeView | undefined): HTMLElement {
    const box = el('div', 'hl-bridge')
    if (!bridge) {
      box.append(el('div', 'hl-muted', '联动状态暂不可用（数据来自旧版本或模块刚启动）'))
      return box
    }
    box.append(el('div', 'hl-muted', `联动（提示词：${bridge.promptMode === 'coexist' ? '三套并存' : '只留内在情绪'}）`))
    const rows: Array<[string, string]> = [
      ['→ 心境余韵', bridge.pulseLabel ? `写「${bridge.pulseLabel}」` : '此刻不写'],
      ['→ 作息语气', bridge.lifeTone ? `改用「${bridge.lifeTone}」` : '交回 pulse / 模拟心情'],
      ['→ 精力条', bridge.energyPoints === 0 ? '不修正' : `${bridge.energyPoints > 0 ? '+' : ''}${bridge.energyPoints} 点`],
      ['→ 交情加减分', `×${bridge.affinityWeight}`],
      ['→ 主动推送', bridge.rhythmFactor >= 1 ? '正常' : `间隔 ×${Math.round((1 / bridge.rhythmFactor) * 100) / 100}`],
    ]
    for (const [name, value] of rows) {
      const row = el('div', 'hl-bridge-row')
      row.append(el('span', 'hl-bridge-name', name), el('span', '', value))
      box.appendChild(row)
    }
    const off = Object.entries(bridge.enabled).filter(([, on]) => !on).map(([key]) => key)
    if (off.length) box.append(el('div', 'hl-muted', `已关：${off.join('、')}`))
    return box
  }

  /** 手动拨一下：选一条轴、选幅度、写一句为什么。 */
  function renderFeelForm(axes: FeelingAxisView[]): HTMLElement {
    const box = el('div', 'hl-list')
    if (!axes.length) return box
    box.append(el('div', 'hl-muted', '手动拨一下（会记进她的情绪账本，也会写联动日志）'))
    const axisSel = select(axes.map((axis) => [axis.k, `${axis.n}（现在 ${Math.round(axis.v * 100)}%）`] as const), axes[0]?.k ?? 'joy')
    axisSel.setAttribute('aria-label', '要拨的情绪轴')
    const deltaSel = select([
      ['0.1', '+0.1（一点点）'],
      ['0.2', '+0.2（明显）'],
      ['0.4', '+0.4（很强）'],
      ['-0.1', '-0.1（降一点）'],
      ['-0.2', '-0.2（明显降）'],
      ['-0.4', '-0.4（降很多）'],
    ], '0.2')
    deltaSel.setAttribute('aria-label', '拨动幅度')
    const whyIn = el('input', 'hl-input')
    whyIn.placeholder = '为什么（可留空）'
    const row = el('div', 'hl-row')
    const feelBtn = el('button', 'hl-btn primary', '拨一下')
    feelBtn.type = 'button'
    feelBtn.onclick = () => {
      void act('feelingAction', {
        action: 'feel',
        changes: { [axisSel.value]: Number(deltaSel.value) },
        why: whyIn.value.trim(),
      })
    }
    const nowBtn = el('button', 'hl-btn', '读一次')
    nowBtn.type = 'button'
    nowBtn.onclick = () => { void act('feelingAction', { action: 'now' }) }
    row.append(feelBtn, nowBtn)
    box.append(axisSel, deltaSel, whyIn, row)
    return box
  }

  /** 联动日志：谁在什么时候因为什么影响了谁。 */
  function renderLinkLog(links: FeelingLinkView[] | undefined): HTMLElement {
    const list = links ?? []
    const box = el('div', 'hl-list')
    const head = el('div', 'hl-row')
    head.append(el('span', 'hl-muted', `联动日志（最近 ${list.length} 条）`))
    if (list.length) {
      const clear = el('button', 'hl-btn danger', '清空')
      clear.type = 'button'
      clear.onclick = () => {
        if (!confirmAction('清空联动日志？')) return
        void act('feelingAction', { action: 'clearLinks' })
      }
      head.appendChild(clear)
    }
    box.appendChild(head)
    if (!list.length) {
      box.append(el('div', 'hl-empty', '还没有联动记录。等她真动了情绪、交情有涨跌或你手动拨轴时，这里会记一行。'))
      return box
    }
    for (const entry of [...list].reverse().slice(0, 12)) {
      const row = el('div', 'hl-item')
      const left = el('div')
      const time = Number.isFinite(Date.parse(entry.at)) ? new Date(entry.at).toLocaleTimeString() : entry.at
      left.append(el('div', '', `${entry.kind} · ${entry.detail}`))
      left.append(el('div', 'hl-muted', time))
      row.appendChild(left)
      box.appendChild(row)
    }
    return box
  }

  function renderTabs(): void {
    tabbar.textContent = ''
    tabs.forEach((t, index) => {
      const b = el('button', `hl-tab${activeTab === t.id ? ' active' : ''}`, t.label)
      b.type = 'button'
      b.id = `hl-tab-${t.id}`
      b.setAttribute('role', 'tab')
      b.setAttribute('aria-selected', activeTab === t.id ? 'true' : 'false')
      b.setAttribute('aria-controls', 'hl-panel')
      b.tabIndex = activeTab === t.id ? 0 : -1
      b.onclick = () => {
        activeTab = t.id
        render()
      }
      b.onkeydown = (ev) => {
        const map: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 }
        let next = -1
        if (ev.key in map) next = (index + map[ev.key] + tabs.length) % tabs.length
        else if (ev.key === 'Home') next = 0
        else if (ev.key === 'End') next = tabs.length - 1
        if (next < 0) return
        ev.preventDefault()
        activeTab = tabs[next].id
        render()
        tabbar.querySelector<HTMLButtonElement>(`#hl-tab-${activeTab}`)?.focus()
      }
      tabbar.appendChild(b)
    })
    const refBtn = el('button', 'hl-btn', '刷新')
    refBtn.type = 'button'
    refBtn.style.marginLeft = 'auto'
    refBtn.onclick = () => {
      refBtn.disabled = true
      refBtn.textContent = '刷新中…'
      void refresh().finally(() => {
        refBtn.disabled = false
        refBtn.textContent = '刷新'
      })
    }
    tabbar.appendChild(refBtn)
  }

  function renderStatusTab(): HTMLElement {
    const box = el('div', 'hl-wrap')
    if (!state) return el('div', 'hl-muted', '加载中…')
    const top = el('div', 'hl-grid')

    const c1 = el('div', 'hl-card')
    c1.append(el('h4', '', '当前运行配置'))
    c1.append(el('div', '', `场景预设：${state.preset} · 作息包：${state.lifeProfile}`))
    c1.append(el('div', 'hl-muted', `内置 rpBoost：${state.rpBoostBuiltin ? '开启' : '关闭'} · 兼容模式：${state.custom.rpBoostMode}`))
    c1.append(el('div', 'hl-muted', `工具面：${state.compactTools ? '紧凑合并（省 token）' : '独立展开'}`))
    if (state.lifeSummary) {
      const life = el('div', 'hl-muted')
      life.style.whiteSpace = 'pre-line'
      life.textContent = `此刻状态：\n${state.lifeSummary}`
      c1.append(life)
    }
    const modRow = el('div', 'hl-row')
    for (const m of state.enabledModules) modRow.appendChild(el('span', 'hl-tag', m.label))
    c1.append(modRow)
    top.appendChild(c1)

    const c2 = el('div', 'hl-card')
    c2.append(el('h4', '', '生物钟精力与心境'))
    if (state.pulse) {
      c2.append(el('div', '', `精力 ${state.pulse.energy.percent}%（${state.pulse.energy.label}）`))
      if (state.pulse.energy.cue) c2.append(el('div', 'hl-muted', `状态参考：${state.pulse.energy.cue}`))
      c2.append(el('div', 'hl-muted', state.pulse.mood
        ? `余韵：${state.pulse.mood.mood}（${state.pulse.mood.level}/${state.pulse.mood.max}，${state.pulse.mood.reason}）`
        : '当前心境平稳'))
      if (state.pulse.weekRhythm) c2.append(el('div', 'hl-muted', `节律：${state.pulse.weekRhythm}`))
      c2.append(el('div', 'hl-muted', `心里挂着 ${state.pulse.notes.length} 条碎碎念 · 惦记 ${state.pulse.obsessions.length} 件心头好`))
      if (state.pulse.upcoming.length) {
        c2.append(el('div', '', `临近日子：${state.pulse.upcoming.map((u) => `${u.item.title}(${u.daysLeft === 0 ? '今天' : `${u.daysLeft}天后`})`).join('、')}`))
      }
    } else {
      c2.append(el('div', 'hl-muted', 'pulse 模块未启用'))
    }
    top.appendChild(c2)

    const c4 = el('div', 'hl-card')
    c4.append(el('h4', '', '主动推送'))
    const rhythm = state.rhythm
    if (rhythm) {
      c4.append(el('div', '', rhythm.hushed ? '先别吵：所有主动推送已暂停' : '主动提醒：开'))
      c4.append(el('div', 'hl-muted', `今日 ${rhythm.pushesToday}/${rhythm.dailyLimit} · 沉默 ${rhythm.silences}/${rhythm.silenceLimit}${rhythm.pending ? ' · 等你回应' : ''}`))
      c4.append(el('div', 'hl-muted', `最近闸门：${rhythm.reason}`))
      const toggle = el('button', `hl-btn ${rhythm.hushed ? 'primary' : 'danger'}`, rhythm.hushed ? '恢复提醒' : '先别吵')
      toggle.type = 'button'
      toggle.onclick = () => { void act('setHushed', { hushed: !rhythm.hushed }) }
      c4.append(toggle)

      const tail = rhythm.auditTail ?? []
      const logs = el('details', 'hl-audit')
      const summary = el('summary', 'hl-muted', tail.length ? `闸门日志（最近 ${tail.length} 条）` : '闸门日志（暂无记录）')
      logs.appendChild(summary)
      if (tail.length) {
        const list = el('div', 'hl-list')
        for (const row of tail) {
          const reason = row.reason ? (GATE_REASON_TEXT[row.reason] ?? row.reason) : '未知'
          list.append(el('div', 'hl-muted', `${gateTimeText(row.ts)} · ${reason} · ${row.allowed ? '✓' : '✗'}`))
        }
        logs.appendChild(list)
      } else {
        logs.appendChild(el('div', 'hl-muted', '还没有闸门决策记录：她每次决定推不推、为什么拦，都会写在这里。'))
      }
      c4.append(logs)

      const clearAudit = el('button', 'hl-btn danger', '清空日志')
      clearAudit.type = 'button'
      clearAudit.onclick = () => {
        if (confirmAction('清空闸门日志？历史决策记录将不可恢复。')) void act('clearRhythmAudit', {})
      }
      c4.append(clearAudit)
    } else {
      c4.append(el('div', 'hl-muted', '节律状态不可用'))
    }
    top.appendChild(c4)
    box.appendChild(top)

    const c3 = el('div', 'hl-card')
    c3.append(el('h4', '', '内在情绪'))
    if (state.feeling) {
      c3.append(el('div', '', `此刻：${state.feeling.tone.word}。${state.feeling.tone.hint}`))
      const bars = el('div', 'hl-list')
      for (const axis of state.feeling.axes) {
        const row = el('div', 'hl-mood')
        row.append(el('span', 'hl-mood-name', axis.n))
        const track = el('div', 'hl-mood-track')
        const fill = el('div', `hl-mood-fill${axis.negative ? ' neg' : ''}`)
        fill.style.width = `${Math.max(0, Math.min(100, Math.round(axis.v * 100)))}%`
        track.appendChild(fill)
        const base = el('i', 'hl-mood-base')
        base.style.left = `${Math.max(0, Math.min(100, Math.round(axis.base * 100)))}%`
        track.appendChild(base)
        row.append(track, el('span', 'hl-mood-word', axis.word))
        bars.appendChild(row)
      }
      c3.append(bars)
      if (state.feeling.mix) c3.append(el('div', 'hl-muted', state.feeling.mix))
      const lastNote = state.feeling.notes[state.feeling.notes.length - 1]
      if (lastNote) c3.append(el('div', 'hl-muted', `最近一次：${lastNote.why}`))
      if (state.feeling.rum?.on) c3.append(el('div', 'hl-muted', `还在想：${state.feeling.rum.why}`))
      const trend = renderTrend(state.feeling.hist ?? [])
      if (trend) c3.append(trend)
      c3.append(renderBridgeBox(state.feeling.bridge))
      c3.append(renderFeelForm(state.feeling.axes ?? []))
      c3.append(renderLinkLog(state.feeling.links))
    } else {
      c3.append(el('div', 'hl-muted', 'feeling 模块未启用'))
    }
    box.appendChild(c3)

    if (state.pulse) {
      const quick = el('div', 'hl-grid')

      const moodCard = el('div', 'hl-card')
      moodCard.append(el('h4', '', '此刻心境'))
      const m = state.pulse.mood
      if (m) {
        moodCard.append(el('div', '', `当前：${m.mood}（${m.level}/5，约剩 ${remaining(m.leftMinutes * 60_000)}）`))
        moodCard.append(el('div', 'hl-muted', `原因：${m.reason}`))
      } else {
        moodCard.append(el('div', 'hl-muted', '当前心境平稳'))
      }
      const moodIn = el('input', 'hl-input')
      moodIn.placeholder = '情绪词（如：开心、小委屈、犯困）'
      const moodLevel = select([
        ['1', '强度 1（轻微）'],
        ['2', '强度 2'],
        ['3', '强度 3（默认）'],
        ['4', '强度 4'],
        ['5', '强度 5（很强烈）'],
      ], '3')
      const reasonIn = el('input', 'hl-input')
      reasonIn.placeholder = '原因（一句话）'
      const moodDecay = select([
        ['30', '散 30 分钟（一阵风）'],
        ['60', '散 1 小时'],
        ['90', '散 90 分钟（默认）'],
        ['180', '散 3 小时（惦记半天）'],
        ['360', '散 6 小时（一整天低气压）'],
        ['720', '散 12 小时（久久不散）'],
      ], '90')
      moodDecay.setAttribute('aria-label', '心境散去时长')
      const moodBtn = el('button', 'hl-btn primary', '写入 / 覆盖心境')
      moodBtn.type = 'button'
      moodBtn.onclick = () => {
        void act('pulseAction', { action: 'mood', mood: moodIn.value, intensity: Number(moodLevel.value), reason: reasonIn.value, decayMinutes: Number(moodDecay.value) })
      }
      const moodRow = el('div', 'hl-row')
      moodRow.append(moodBtn)
      if (m) {
        const clearBtn = el('button', 'hl-btn danger', '清除心境')
        clearBtn.type = 'button'
        clearBtn.onclick = () => {
          if (confirmAction('清除当前心境余韵？')) void act('clearMood', {})
        }
        moodRow.append(clearBtn)
      }
      moodCard.append(moodIn, moodLevel, reasonIn, moodDecay, moodRow)

      const obsCard = el('div', 'hl-card')
      obsCard.append(el('h4', '', '这阵子的心头好（会淡）'))
      const obsIn = el('input', 'hl-input')
      obsIn.placeholder = '例如：这周很想喝热芋泥奶茶'
      const obsDays = select([
        ['1', '留 1 天'],
        ['3', '留 3 天'],
        ['5', '留 5 天（默认）'],
        ['7', '留 7 天'],
        ['14', '留 14 天'],
      ], '5')
      const obsBtn = el('button', 'hl-btn primary', '记下心头好')
      obsBtn.type = 'button'
      obsBtn.onclick = () => { void act('pulseAction', { action: 'obsession', text: obsIn.value, days: Number(obsDays.value) }) }
      obsCard.append(obsIn, obsDays, obsBtn)
      const obsList = el('div', 'hl-list')
      for (const o of state.pulse.obsessions) {
        const row = el('div', 'hl-item')
        const text = el('div', '', `${o.text} · 还剩 ${remaining(o.remainingMs)}`)
        const acts = el('div', 'hl-row')
        const edit = el('button', 'hl-btn', '编辑')
        edit.type = 'button'
        edit.onclick = () => {
          const editor = el('div', 'hl-row')
          const input = el('input', 'hl-input')
          input.value = o.text
          const save = el('button', 'hl-btn primary', '保存')
          save.type = 'button'
          save.onclick = () => { void act('editObsession', { id: o.id, text: input.value }) }
          const cancel = el('button', 'hl-btn', '取消')
          cancel.type = 'button'
          cancel.onclick = () => { void refresh() }
          editor.append(input, save, cancel)
          row.replaceChildren(editor)
        }
        const del = el('button', 'hl-btn danger', '删除')
        del.type = 'button'
        del.onclick = () => {
          if (confirmAction(`删除心头好「${o.text}」？`)) void act('deleteObsession', { id: o.id })
        }
        acts.append(edit, del)
        row.append(text, acts)
        obsList.appendChild(row)
      }
      if (!obsList.children.length) obsList.append(el('div', 'hl-muted', '这阵子还没什么特别惦记的。'))
      obsCard.append(obsList, el('div', 'hl-count', `同时最多惦记 2 件，新的会顶掉最旧的；编辑时不改天数就保留原过期时间。`))

      const noteCard = el('div', 'hl-card')
      noteCard.append(el('h4', '', '内心碎碎念（别人看不到）'))
      const noteIn = el('input', 'hl-input')
      noteIn.placeholder = '例如：他刚刚好像挺累的，晚点别吵他'
      const noteTtl = select([
        ['6', '留 6 小时'],
        ['12', '留 12 小时'],
        ['24', '留 24 小时（默认）'],
        ['48', '留 48 小时'],
        ['72', '留 72 小时'],
      ], '24')
      const noteBtn = el('button', 'hl-btn primary', '记下小纸条')
      noteBtn.type = 'button'
      noteBtn.onclick = () => { void act('pulseAction', { action: 'note', text: noteIn.value, ttlHours: Number(noteTtl.value) }) }
      noteCard.append(noteIn, noteTtl, noteBtn)
      const noteList = el('div', 'hl-list')
      for (const n of state.pulse.notes) {
        const row = el('div', 'hl-item')
        const text = el('div', '', `${n.text} · 还剩 ${remaining(n.remainingMs)}`)
        const acts = el('div', 'hl-row')
        const edit = el('button', 'hl-btn', '编辑')
        edit.type = 'button'
        edit.onclick = () => {
          const editor = el('div', 'hl-row')
          const input = el('input', 'hl-input')
          input.value = n.text
          const save = el('button', 'hl-btn primary', '保存')
          save.type = 'button'
          save.onclick = () => { void act('editNote', { id: n.id, text: input.value }) }
          const cancel = el('button', 'hl-btn', '取消')
          cancel.type = 'button'
          cancel.onclick = () => { void refresh() }
          editor.append(input, save, cancel)
          row.replaceChildren(editor)
        }
        const del = el('button', 'hl-btn danger', '删除')
        del.type = 'button'
        del.onclick = () => {
          if (confirmAction(`划掉纸条「${n.text}」？`)) void act('deleteNote', { id: n.id })
        }
        acts.append(edit, del)
        row.append(text, acts)
        noteList.appendChild(row)
      }
      if (!noteList.children.length) noteList.append(el('div', 'hl-muted', '心里暂时没挂什么小念头。'))
      noteCard.append(noteList, el('div', 'hl-count', '同时最多挂 5 条，新的会顶掉最旧的；编辑时不改时长就保留原过期时间。'))

      quick.append(moodCard, obsCard, noteCard)
      box.appendChild(quick)
    }

    if (state.voice) {
      const v = state.voice
      const vCard = el('div', 'hl-card')
      const vHead = el('div', 'hl-row')
      vHead.style.justifyContent = 'space-between'
      vHead.append(el('h4', '', `口风与自动学话（${v.learnEnabled ? '已开启' : '未开启'}）`))
      const vBtns = el('div', 'hl-row')
      const toggleBtn = el('button', 'hl-btn', v.learnEnabled ? '关闭自动学话' : '开启自动学话')
      toggleBtn.type = 'button'
      toggleBtn.onclick = () => { void act('voiceAction', { action: 'toggleLearn', enabled: !v.learnEnabled }) }
      const syncBtn = el('button', 'hl-btn primary', '立即同步')
      syncBtn.type = 'button'
      syncBtn.onclick = () => { void act('voiceAction', { action: 'syncNow' }) }
      vBtns.append(toggleBtn, syncBtn)
      vHead.appendChild(vBtns)
      vCard.appendChild(vHead)

      const sources = [...new Set([...Object.keys(v.received), ...Object.keys(v.skipped)])]
      const srcLine = sources.length
        ? sources.map((s) => `${s}：收到 ${v.received[s] ?? 0} / 跳过 ${v.skipped[s] ?? 0}`).join('；')
        : '暂无来源统计'
      const syncMeta = v.cursor > 0 ? `已追至事件游标 #${v.cursor}` : '尚未同步事件'
      vCard.appendChild(el('div', 'hl-muted', `${srcLine} · ${syncMeta}${v.lastError ? ` · 异常：${v.lastError}` : ''}`))
      vCard.appendChild(el('div', 'hl-muted', `自动归纳门槛：${v.minMessages} 条加权真人消息（在 World 设置 →「口风参照 · 自动学话」→「学话卡起步门槛」调整，重启 World 生效）`))

      if (v.scenes.length) {
        const sList = el('div', 'hl-list')
        for (const s of v.scenes) {
          const row = el('div', 'hl-item')
          const title = el('strong', '', `${s.scene}（${s.samples} 句示例 / ${s.candidateCount} 条待审）`)
          const desc = el('div', 'hl-muted', s.learnedLine
            || `尚未攒够自动归纳门槛：已攒 ${s.weightedCount} / ${v.minMessages} 条（加权）`)
          row.append(title, desc)
          sList.appendChild(row)
        }
        vCard.appendChild(sList)
      } else {
        vCard.appendChild(el('div', 'hl-muted', '暂无口风场合记录。'))
      }

      vCard.appendChild(el('div', 'hl-count', `待审核学话候选（${v.candidates.length} 条）`))
      if (v.candidates.length) {
        const cList = el('div', 'hl-list')
        for (const c of v.candidates) {
          const row = el('div', 'hl-item')
          const text = el('div', '', `[${c.scene}/${c.source}] ${c.text}`)
          const acts = el('div', 'hl-row')
          const okBtn = el('button', 'hl-btn primary', '收进口风卡')
          okBtn.type = 'button'
          okBtn.onclick = () => { void act('voiceAction', { action: 'acceptCandidate', id: c.id, scene: c.scene }) }
          const dropBtn = el('button', 'hl-btn danger', '丢弃')
          dropBtn.type = 'button'
          dropBtn.onclick = () => { void act('voiceAction', { action: 'dropCandidate', id: c.id }) }
          acts.append(okBtn, dropBtn)
          row.append(text, acts)
          cList.appendChild(row)
        }
        vCard.appendChild(cList)
      } else {
        vCard.appendChild(el('div', 'hl-muted', '暂无待审核学话候选。'))
      }
      box.appendChild(vCard)
    }

    // 数据一键导出 / 导入备份卡片
    const bkCard = el('div', 'hl-card')
    bkCard.append(el('h4', '', '人味记忆一键备份 / 恢复'))
    bkCard.append(el('div', 'hl-muted', '打包导出或恢复 affinity（好感/称呼/群氛围）、pulse（心境/日子）与 custom（自定义提示词与模块），换机或重装不丢记忆。'))
    const bkRow = el('div', 'hl-row')
    const expBtn = el('button', 'hl-btn primary', '导出备份 JSON')
    expBtn.type = 'button'
    expBtn.onclick = async () => {
      try {
        const data = await ctx.invoke<Record<string, unknown>>('exportBackup')
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `humanlike-backup-${new Date().toISOString().slice(0, 10)}.json`
        a.click()
        URL.revokeObjectURL(url)
        notify('已导出人味记忆备份文件')
      } catch (e) { notify(`导出失败：${String(e)}`, true) }
    }
    const impInput = document.createElement('input')
    impInput.type = 'file'
    impInput.accept = '.json,application/json'
    impInput.style.display = 'none'
    impInput.tabIndex = -1
    impInput.setAttribute('aria-hidden', 'true')
    impInput.setAttribute('aria-label', '选择备份 JSON 文件')
    impInput.onchange = async () => {
      const f = impInput.files?.[0]
      if (!f) return
      try {
        const parsed = JSON.parse(await f.text())
        const r = await ctx.invoke<{ message: string }>('importBackup', [{ backup: parsed }])
        notify(r.message)
        await refresh()
      } catch (e) { notify(`恢复失败：${String(e)}`, true) }
      impInput.value = ''
    }
    const impBtn = el('button', 'hl-btn', '从 JSON 恢复备份')
    impBtn.type = 'button'
    impBtn.onclick = () => {
      if (!confirmAction('恢复备份会用文件内容覆盖当前人味记忆，确定继续选择文件？')) return
      impInput.click()
    }
    bkRow.append(expBtn, impBtn, impInput)
    bkCard.append(bkRow)
    box.appendChild(bkCard)

    for (const c of renderInsightsCards(state, act)) box.append(c)
    return box
  }

  function renderRelationsTab(): HTMLElement {
    const box = el('div', 'hl-wrap')
    if (!state) return el('div', 'hl-muted', '加载中…')

    // 1. 人物关系档案编辑
    const pCard = el('div', 'hl-card')
    const personTitle = el('h4', '', '新增人物')
    pCard.append(personTitle)
    let personMode: 'add' | 'edit' = 'add'
    let editPersonId = ''
    const accIn = el('input', 'hl-input')
    accIn.placeholder = '账号标识（QQ号 / Discord ID / @telegram / wxid_ / console）'
    const callIn = el('input', 'hl-input')
    callIn.placeholder = '平时怎么称呼他（如：老哥、宝宝；留空清除）'
    const tagsIn = el('input', 'hl-input')
    tagsIn.placeholder = '印象标签，逗号分隔（如：熬夜写代码, 打瓦搭子）'
    const avoidIn = el('input', 'hl-input')
    avoidIn.placeholder = '雷点/别提的事（如：讨厌香菜；留空清除）'
    const saveP = el('button', 'hl-btn primary', '新增此人')
    saveP.type = 'button'
    const cancelP = el('button', 'hl-btn', '取消编辑')
    cancelP.type = 'button'
    cancelP.style.display = 'none'
    const deleteP = el('button', 'hl-btn danger', '删除此人')
    deleteP.type = 'button'
    deleteP.style.display = 'none'
    const emotionsBox = el('div', 'hl-list')

    const syncPersonForm = (): void => {
      const editing = personMode === 'edit'
      personTitle.textContent = editing ? `编辑：${editPersonId}` : '新增人物'
      accIn.readOnly = editing
      saveP.textContent = editing ? '保存修改' : '新增此人'
      cancelP.style.display = editing ? '' : 'none'
      deleteP.style.display = editing ? '' : 'none'
      emotionsBox.innerHTML = ''
      if (!editing) return
      const p = state?.affinity?.people.find((x) => x.id === editPersonId)
      if (!p) return
      const emotions = p.emotions ?? []
      for (const emo of emotions) {
        const row = el('div', 'hl-item')
        row.append(el('div', 'hl-muted', `${emo.kind === 'happy' ? '开心' : '不快'} ${Math.round(emo.intensity * 100)}% · ${emo.reason} · ${new Date(emo.peakAt).toLocaleString()}`))
        const del = el('button', 'hl-btn danger', '删除')
        del.type = 'button'
        del.onclick = () => { void act('removePersonEmotion', { account: editPersonId, index: emo.index }) }
        row.append(del)
        emotionsBox.appendChild(row)
      }
      const addRow = el('div', 'hl-row')
      const kindSel = select([['happy', '开心'], ['upset', '不快']], 'happy')
      kindSel.setAttribute('aria-label', '情绪类型')
      const levelSel = select([['1', '1（轻）'], ['2', '2'], ['3', '3（默认）'], ['4', '4'], ['5', '5（强）']], '3')
      levelSel.setAttribute('aria-label', '情绪强度')
      const emoReason = el('input', 'hl-input')
      emoReason.placeholder = '情绪原因（可空）'
      const addEmo = el('button', 'hl-btn', '记一条情绪')
      addEmo.type = 'button'
      addEmo.onclick = () => { void act('addPersonEmotion', { account: editPersonId, kind: kindSel.value, intensity: Number(levelSel.value), reason: emoReason.value }) }
      const clearEmo = el('button', 'hl-btn danger', '清空情绪')
      clearEmo.type = 'button'
      clearEmo.onclick = () => {
        if (confirmAction('清空这个人的情绪余波？')) void act('clearPersonEmotions', { account: editPersonId })
      }
      addRow.append(kindSel, levelSel, emoReason, addEmo, clearEmo)
      emotionsBox.append(el('div', 'hl-muted', '情绪余波（会随时间衰减，可手动增删）：'), addRow)
    }

    const resetPersonForm = (): void => {
      personMode = 'add'
      editPersonId = ''
      accIn.value = ''
      callIn.value = ''
      tagsIn.value = ''
      avoidIn.value = ''
      syncPersonForm()
    }

    saveP.onclick = async () => {
      const account = personMode === 'edit' ? editPersonId : accIn.value
      if (!account) { notify('请先填账号', true); return }
      await act('updatePersonProfile', { account, callAs: callIn.value, tagsText: tagsIn.value, avoid: avoidIn.value })
      resetPersonForm()
    }
    cancelP.onclick = resetPersonForm
    deleteP.onclick = () => {
      if (!confirmAction(`删除「${editPersonId}」的档案？`)) return
      void act('removePerson', { account: editPersonId })
    }

    const pForm = el('div', 'hl-grid')
    pForm.append(accIn, callIn, tagsIn, avoidIn)
    const pActions = el('div', 'hl-row')
    pActions.append(saveP, cancelP, deleteP)
    pCard.append(pForm, pActions, emotionsBox)

    const searchIn = el('input', 'hl-input')
    searchIn.placeholder = `搜索人物（按账号 / 称呼 / 标签 / 雷点过滤，当前共 ${(state.affinity?.people ?? []).length} 人）…`
    searchIn.value = peopleQuery
    const pList = el('div', 'hl-list')
    const pCount = el('div', 'hl-count')
    const pMore = el('div', 'hl-row')
    const renderPeopleList = () => {
      pList.textContent = ''
      pMore.textContent = ''
      const q = peopleQuery.trim().toLowerCase()
      const filtered = (state?.affinity?.people ?? []).filter((p) => {
        if (!q) return true
        return `${p.id} ${p.callAs} ${p.tags.join(' ')} ${p.avoid} ${p.tier}`.toLowerCase().includes(q)
      })
      const shown = filtered.slice(0, peopleLimit)
      for (const p of shown) {
        const item = el('div', 'hl-item')
        const left = el('div')
        left.append(el('div', '', `${p.isFavored ? '★ ' : ''}${p.id} · ${p.score}分（${p.tier}）${p.callAs ? ` · 称呼「${p.callAs}」` : ''}${p.gap ? ` · ${p.gap}` : ''}`))
        const meta = [p.tags.length ? `标签：${p.tags.join('、')}` : '', p.avoid ? `雷点：${p.avoid}` : ''].filter(Boolean).join(' ｜ ')
        if (meta) left.append(el('div', 'hl-muted', meta))
        const emotions = p.emotions ?? []
        left.append(el('div', 'hl-muted', emotions.length
          ? `情绪：${emotions.map((emo) => `${emo.kind === 'happy' ? '开心' : '不快'} ${Math.round(emo.intensity * 100)}%`).join('、')}`
          : '情绪：平稳'))
        const acts = el('div', 'hl-row')
        if (!p.isFavored) {
          const plus = el('button', 'hl-btn', '+1')
          plus.type = 'button'
          plus.setAttribute('aria-label', `给 ${p.id} 加 1 分`)
          plus.onclick = () => { void act('quickAdjustScore', { account: p.id, delta: 1 }) }
          const minus = el('button', 'hl-btn', '-1')
          minus.type = 'button'
          minus.setAttribute('aria-label', `给 ${p.id} 减 1 分`)
          minus.onclick = () => { void act('quickAdjustScore', { account: p.id, delta: -1 }) }
          const scoreIn = el('input', 'hl-input')
          scoreIn.type = 'number'
          scoreIn.value = String(p.score)
          scoreIn.setAttribute('aria-label', `${p.id} 的分数`)
          scoreIn.style.width = '64px'
          scoreIn.style.flex = '0 0 64px'
          const setBtn = el('button', 'hl-btn', '设分')
          setBtn.type = 'button'
          setBtn.onclick = () => { void act('setPersonScore', { account: p.id, score: Number(scoreIn.value) }) }
          acts.append(plus, minus, scoreIn, setBtn)
        }
        const editBtn = el('button', 'hl-btn', '编辑')
        editBtn.type = 'button'
        editBtn.onclick = () => {
          personMode = 'edit'
          editPersonId = p.id
          accIn.value = p.id
          callIn.value = p.callAs
          tagsIn.value = p.tags.join(', ')
          avoidIn.value = p.avoid
          syncPersonForm()
          accIn.scrollIntoView({ behavior: 'smooth', block: 'center' })
          callIn.focus()
        }
        acts.append(editBtn)
        item.append(left, acts)
        pList.appendChild(item)
      }
      if (!pList.children.length) pList.append(el('div', 'hl-empty', q ? '没有匹配的人物，换个关键词试试。' : '暂无已记录人物，可在上方直接输入账号预建档案。'))
      const total = (state?.affinity?.people ?? []).length
      pCount.textContent = q
        ? `匹配 ${filtered.length} 人 / 共 ${total} 人，显示前 ${shown.length} 条`
        : `共 ${total} 人，显示前 ${shown.length} 条`
      if (filtered.length > shown.length) {
        const more = el('button', 'hl-btn', `再显示 ${Math.min(30, filtered.length - shown.length)} 条`)
        more.type = 'button'
        more.onclick = () => { peopleLimit += 30; renderPeopleList() }
        const all = el('button', 'hl-btn', `全部展开（${filtered.length}）`)
        all.type = 'button'
        all.onclick = () => { peopleLimit = filtered.length; renderPeopleList() }
        pMore.append(more, all)
      } else if (peopleLimit > 30) {
        const less = el('button', 'hl-btn', '收起到 30 条')
        less.type = 'button'
        less.onclick = () => { peopleLimit = 30; renderPeopleList() }
        pMore.append(less)
      }
    }
    searchIn.oninput = () => { peopleQuery = searchIn.value; peopleLimit = 30; renderPeopleList() }
    renderPeopleList()
    pCard.append(searchIn, pCount, pList, pMore)
    box.appendChild(pCard)

    // 2. 重要日子本
    const mCard = el('div', 'hl-card')
    mCard.append(el('h4', '', '重要日子本（平时 0 token，临近 3 天自动浮现）'))
    const mTitle = el('input', 'hl-input')
    mTitle.placeholder = '日子名（如：主人生日、高数考试）'
    const mDate = el('input', 'hl-input')
    mDate.placeholder = '日期：MM-DD（每年循环）或 YYYY-MM-DD（一次性）'
    const mNote = el('input', 'hl-input')
    mNote.placeholder = '可选备注（如：想吃烧烤）'
    const mAdd = el('button', 'hl-btn primary', '添加重要日子')
    mAdd.type = 'button'
    mAdd.onclick = async () => {
      try {
        const r = await ctx.invoke<{ message: string }>('pulseAction', [{ action: 'milestone', title: mTitle.value, date: mDate.value, note: mNote.value }])
        notify(r.message)
        mTitle.value = ''; mDate.value = ''; mNote.value = ''
        await refresh()
      } catch (e) { notify(String(e), true) }
    }
    const mForm = el('div', 'hl-grid')
    mForm.append(mTitle, mDate, mNote)
    mCard.append(mForm, mAdd)
    const mList = el('div', 'hl-list')
    for (const ms of state.pulse?.milestones ?? []) {
      const row = el('div', 'hl-item')
      row.append(el('div', '', `${ms.date}${ms.repeat === 'yearly' ? '（每年）' : ''} · ${ms.title}${ms.note ? ` — ${ms.note}` : ''}`))
      const del = el('button', 'hl-btn danger', '删除')
      del.type = 'button'
      del.onclick = async () => {
        try {
          const r = await ctx.invoke<{ message: string }>('pulseAction', [{ action: 'del_milestone', id: ms.id }])
          notify(r.message)
          await refresh()
        } catch (e) { notify(String(e), true) }
      }
      row.append(del)
      mList.appendChild(row)
    }
    if (!mList.children.length) mList.append(el('div', 'hl-muted', '还没有记下重要日子。'))
    mCard.append(mList)
    box.appendChild(mCard)

    // 3. 群聊氛围卡
    const gCard = el('div', 'hl-card')
    const groupTitle = el('h4', '', '新增群氛围')
    gCard.append(groupTitle)
    let groupMode: 'add' | 'edit' = 'add'
    let editGroupId = ''
    const gId = el('input', 'hl-input')
    gId.placeholder = '群号 / 频道 ID'
    const gName = el('input', 'hl-input')
    gName.placeholder = '群备注名（可选）'
    const gVibe = el('input', 'hl-input')
    gVibe.placeholder = '群画风（如：摸鱼游戏群、爱反串）'
    const gNotes = el('input', 'hl-input')
    gNotes.placeholder = '常玩梗或雷区（如：每晚十点开黑）'
    const gSave = el('button', 'hl-btn primary', '新增群氛围')
    gSave.type = 'button'
    const gCancel = el('button', 'hl-btn', '取消编辑')
    gCancel.type = 'button'
    gCancel.style.display = 'none'
    const gDelete = el('button', 'hl-btn danger', '删除群氛围')
    gDelete.type = 'button'
    gDelete.style.display = 'none'

    const syncGroupForm = (): void => {
      const editing = groupMode === 'edit'
      groupTitle.textContent = editing ? `编辑群：${editGroupId}` : '新增群氛围'
      gId.readOnly = editing
      gSave.textContent = editing ? '保存修改' : '新增群氛围'
      gCancel.style.display = editing ? '' : 'none'
      gDelete.style.display = editing ? '' : 'none'
    }
    const resetGroupForm = (): void => {
      groupMode = 'add'
      editGroupId = ''
      gId.value = ''
      gName.value = ''
      gVibe.value = ''
      gNotes.value = ''
      syncGroupForm()
    }
    gSave.onclick = async () => {
      const groupId = groupMode === 'edit' ? editGroupId : gId.value
      if (!groupId) { notify('请先填群号', true); return }
      await act('upsertGroupVibe', { groupId, name: gName.value, vibe: gVibe.value, notes: gNotes.value })
      resetGroupForm()
    }
    gCancel.onclick = resetGroupForm
    gDelete.onclick = () => {
      if (!confirmAction(`删除群「${editGroupId}」的氛围卡？`)) return
      void act('removeGroupVibe', { groupId: editGroupId })
    }
    const gForm = el('div', 'hl-grid')
    gForm.append(gId, gName, gVibe, gNotes)
    const gActions = el('div', 'hl-row')
    gActions.append(gSave, gCancel, gDelete)
    gCard.append(gForm, gActions)
    for (const g of state.affinity?.groups ?? []) {
      const row = el('div', 'hl-item')
      row.append(el('div', '', `${g.name ? `${g.name}(${g.id})` : g.id} — ${g.vibe || '未写画风'}${g.notes ? ` · ${g.notes}` : ''}`))
      const rowActs = el('div', 'hl-row')
      const gEdit = el('button', 'hl-btn', '编辑')
      gEdit.type = 'button'
      gEdit.onclick = () => {
        groupMode = 'edit'
        editGroupId = g.id
        gId.value = g.id
        gName.value = g.name
        gVibe.value = g.vibe
        gNotes.value = g.notes
        syncGroupForm()
        gVibe.scrollIntoView({ behavior: 'smooth', block: 'center' })
        gVibe.focus()
      }
      const gDel = el('button', 'hl-btn danger', '删除')
      gDel.type = 'button'
      gDel.onclick = () => {
        if (confirmAction(`删除群「${g.id}」的氛围卡？`)) void act('removeGroupVibe', { groupId: g.id })
      }
      rowActs.append(gEdit, gDel)
      row.append(rowActs)
      gCard.appendChild(row)
    }
    box.appendChild(gCard)

    if (state.affinity) {
      const roleGroups = state.affinity.groups.map((g) => ({ groupId: g.id, vibe: g.vibe, roles: g.roles }))
      box.append(renderGroupRolesCard(roleGroups, act))
    }
    return box
  }

  function renderCustomTab(): HTMLElement {
    const box = el('div', 'hl-wrap')
    if (!state) return el('div', 'hl-muted', '加载中…')

    // 老用户自定义提示词卡片
    const pCard = el('div', 'hl-card')
    pCard.append(el('h4', '', '老用户自定义提示词（不改写原有 CONSTITUTION / 记忆）'))
    pCard.append(el('div', 'hl-muted', '适合已经养了一段时间、有自己聊天规则的用户：可选择保留内置 rpBoost 并追加，或完全用你的自定义提示词替代。'))
    const modeSel = el('select', 'hl-select')
    for (const [val, txt] of [
      ['append', '追加模式：保留内置 rpBoost，并在下方追加我的自定义提示词'],
      ['replace', '替代模式：完全用我的自定义提示词替代内置 rpBoost'],
      ['off', '纯净模式：关闭内置 rpBoost，仅注入我的自定义提示词与自定义模块'],
    ] as const) {
      const opt = el('option', '', txt)
      opt.value = val
      if (state.custom.rpBoostMode === val) opt.selected = true
      modeSel.appendChild(opt)
    }
    const promptTa = el('textarea', 'hl-textarea')
    promptTa.placeholder = '在这里写你自己的补充规则、口吻要求或兼容说明（最多 3000 字）…'
    promptTa.value = state.custom.customPrompt
    const saveRow = el('div', 'hl-row')
    const savePromptBtn = el('button', 'hl-btn primary', '保存提示词设置')
    savePromptBtn.type = 'button'
    savePromptBtn.onclick = async () => {
      try {
        await ctx.invoke('saveCustomPrompt', [{ rpBoostMode: modeSel.value, customPrompt: promptTa.value }])
        notify('已保存自定义提示词（点控制台「重载前缀」即可生效）')
        await refresh()
      } catch (e) { notify(String(e), true) }
    }
    const countLabel = el('span', 'hl-muted', `${promptTa.value.length} / 3000 字`)
    promptTa.oninput = () => { countLabel.textContent = `${promptTa.value.length} / 3000 字` }
    saveRow.append(savePromptBtn, countLabel)
    pCard.append(modeSel, promptTa, saveRow)
    box.appendChild(pCard)

    // 自定义模块管理
    const mCard = el('div', 'hl-card')
    mCard.append(el('h4', '', `自定义模块（${state.custom.modules.length} / 12，停用后 0 token 占用）`))
    const titleIn = el('input', 'hl-input')
    titleIn.placeholder = '模块标题（如：家规与底线、专属暗语、群聊规则）'
    const scopeSel = el('select', 'hl-select')
    for (const [val, txt] of [['all', '全部场景'], ['private', '仅私聊提醒'], ['group', '仅群聊提醒']] as const) {
      const opt = el('option', '', txt)
      opt.value = val
      scopeSel.appendChild(opt)
    }
    const contentTa = el('textarea', 'hl-textarea')
    contentTa.placeholder = '写这个模块的具体规则或背景内容（最多 1500 字）…'
    const editingMod = editingModuleId ? state.custom.modules.find((m) => m.id === editingModuleId) : undefined
    if (editingMod) {
      titleIn.value = editingMod.title
      scopeSel.value = editingMod.scope
      contentTa.value = editingMod.content
    }
    const modBtnRow = el('div', 'hl-row')
    const saveModBtn = el('button', 'hl-btn primary', editingMod ? '保存修改' : '+ 新增自定义模块')
    saveModBtn.type = 'button'
    saveModBtn.onclick = async () => {
      try {
        await ctx.invoke('upsertCustomModule', [{
          id: editingModuleId ?? undefined,
          title: titleIn.value,
          scope: scopeSel.value,
          content: contentTa.value,
        }])
        editingModuleId = null
        notify('自定义模块已保存（重载前缀后生效）')
        await refresh()
      } catch (e) { notify(String(e), true) }
    }
    modBtnRow.appendChild(saveModBtn)
    if (editingMod) {
      const cancelBtn = el('button', 'hl-btn', '取消编辑')
      cancelBtn.type = 'button'
      cancelBtn.onclick = () => { editingModuleId = null; render() }
      modBtnRow.appendChild(cancelBtn)
    }
    const topForm = el('div', 'hl-grid')
    topForm.append(titleIn, scopeSel)
    const tplRow = el('div', 'hl-row')
    tplRow.append(el('span', 'hl-muted', '一键填入模板：'))
    for (const tpl of MODULE_TEMPLATES) {
      const tb = el('button', 'hl-btn', tpl.label)
      tb.type = 'button'
      tb.onclick = () => {
        editingModuleId = null
        titleIn.value = tpl.title
        scopeSel.value = tpl.scope
        contentTa.value = tpl.content
        notify(`已填入「${tpl.label}」模板，可按需微调后点击保存`)
      }
      tplRow.appendChild(tb)
    }
    mCard.append(tplRow, topForm, contentTa, modBtnRow)

    const list = el('div', 'hl-list')
    for (const mod of state.custom.modules) {
      const row = el('div', 'hl-item')
      const left = el('div')
      const scopeName = mod.scope === 'private' ? '仅私聊' : mod.scope === 'group' ? '仅群聊' : '全场景'
      left.append(el('div', '', `${mod.enabled ? '● ' : '○ '}${mod.title}（${scopeName}）`))
      left.append(el('div', 'hl-muted', mod.content.slice(0, 80) + (mod.content.length > 80 ? '…' : '')))
      const acts = el('div', 'hl-row')
      const tog = el('button', 'hl-btn', mod.enabled ? '停用' : '启用')
      tog.type = 'button'
      tog.onclick = async () => {
        try {
          await ctx.invoke('toggleCustomModule', [{ id: mod.id, enabled: !mod.enabled }])
          await refresh()
        } catch (e) { notify(String(e), true) }
      }
      const ed = el('button', 'hl-btn', '编辑')
      ed.type = 'button'
      ed.onclick = () => { editingModuleId = mod.id; render() }
      const del = el('button', 'hl-btn danger', '删除')
      del.type = 'button'
      del.onclick = async () => {
        try {
          await ctx.invoke('deleteCustomModule', [{ id: mod.id }])
          if (editingModuleId === mod.id) editingModuleId = null
          await refresh()
        } catch (e) { notify(String(e), true) }
      }
      acts.append(tog, ed, del)
      row.append(left, acts)
      list.appendChild(row)
    }
    if (!list.children.length) list.append(el('div', 'hl-muted', '暂无自定义模块，可在上方随时添加。'))
    mCard.append(list)
    box.appendChild(mCard)
    return box
  }

  function renderSocialTab(): HTMLElement {
    const box = el('div', 'hl-wrap')
    if (!state) return el('div', 'hl-muted', '加载中…')
    const social = state.social
    if (!social) {
      box.append(el('div', 'hl-empty', '社交画像模块未启用：在 World 配置里打开「启用：社交画像（social）」后重启。'))
      return box
    }
    const call = <T,>(payload: Record<string, unknown>): Promise<T> => ctx.invoke<T>('socialAction', [payload])
    const mutate = async (payload: Record<string, unknown>): Promise<void> => {
      try {
        const r = await call<{ message: string }>(payload)
        notify(r.message)
        await refresh()
      } catch (e) { notify(String(e), true) }
    }

    const sCard = el('div', 'hl-card')
    const sHead = el('div', 'hl-row')
    sHead.style.justifyContent = 'space-between'
    sHead.append(el('h4', '', '社交画像与语言资产'))
    const sBtns = el('div', 'hl-row')
    const syncBtn = el('button', 'hl-btn primary', '立即分析')
    syncBtn.type = 'button'
    syncBtn.onclick = async () => {
      syncBtn.disabled = true
      syncBtn.textContent = '分析中…'
      try {
        const r = await call<{ message: string }>({ action: 'syncNow' })
        notify(r.message)
        await refresh()
      } catch (e) { notify(String(e), true) } finally {
        syncBtn.disabled = false
        syncBtn.textContent = '立即分析'
      }
    }
    const exportBtn = el('button', 'hl-btn', '导出 JSON')
    exportBtn.type = 'button'
    exportBtn.onclick = async () => {
      try {
        const data = await call<Record<string, unknown>>({ action: 'export' })
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `humanlike-social-${new Date().toISOString().slice(0, 10)}.json`
        a.click()
        URL.revokeObjectURL(url)
        notify('已导出社交画像 JSON')
      } catch (e) { notify(`导出失败：${String(e)}`, true) }
    }
    sBtns.append(syncBtn, exportBtn)
    sHead.append(sBtns)
    sCard.append(sHead)
    sCard.append(el('div', '', `画像 ${social.people} 人 · 群 ${social.groups} 个 · 词典 ${social.lexicon} 条 · 待审 ${social.pendingReview} · 表情包 ${social.stickers} · 话题 ${social.topics}`))
    if (social.lastError) sCard.append(el('div', 'hl-muted', `最近异常：${social.lastError}`))
    box.append(sCard)

    // 人物画像
    const pCard = el('div', 'hl-card')
    pCard.append(el('h4', '', '人物画像'))
    const pSearch = el('input', 'hl-input')
    pSearch.placeholder = '搜账号 / 称呼 / 角色 / 话题…'
    const pList = el('div', 'hl-list')
    const pDetail = el('div', 'hl-list')
    const showPerson = async (id: string): Promise<void> => {
      pDetail.textContent = ''
      try {
        const person = await call<SocialPerson | null>({ action: 'person', personId: id })
        if (!person) { pDetail.append(el('div', 'hl-muted', '没有这个人的画像。')); return }
        pDetail.append(el('div', '', person.summary || '样本还少，暂无摘要。'))
        pDetail.append(el('div', 'hl-muted', `关系：${person.relationship.role} · 熟络 ${Math.round(person.relationship.intimacy * 100)}% · 信任 ${Math.round(person.relationship.trust * 100)}% · 冲突 ${Math.round(person.relationship.conflict * 100)}%`))
        if (person.traits.length) pDetail.append(el('div', 'hl-muted', `特质：${person.traits.map((t) => `${t.label}(${t.confidence})`).join('、')}`))
        if (person.topics.length) pDetail.append(el('div', 'hl-muted', `常聊：${person.topics.slice(0, 6).map((t) => t.label).join('、')}`))
        pDetail.append(el('div', 'hl-muted', `风格：均长 ${Math.round(person.style.avgChars)} 字 · 问句 ${Math.round(person.style.questionRatio * 100)}% · 表情 ${Math.round(person.style.emojiRatio * 100)}% · 表情包 ${Math.round(person.style.stickerRatio * 100)}%`))
        if (person.taboo.length) pDetail.append(el('div', 'hl-muted', `雷点：${person.taboo.join('、')}`))
        const roleRow = el('div', 'hl-row')
        const roleIn = el('input', 'hl-input')
        roleIn.value = person.relationship.role
        const roleSave = el('button', 'hl-btn', '保存关系')
        roleSave.type = 'button'
        roleSave.onclick = () => void mutate({ action: 'setRole', personId: id, role: roleIn.value })
        roleRow.append(roleIn, roleSave)
        pDetail.append(roleRow)
        const tabooRow = el('div', 'hl-row')
        const tabooIn = el('input', 'hl-input')
        tabooIn.value = person.taboo.join('、')
        tabooIn.placeholder = '雷点，用、分隔'
        const tabooSave = el('button', 'hl-btn', '保存雷点')
        tabooSave.type = 'button'
        tabooSave.onclick = () => void mutate({ action: 'setTaboo', personId: id, taboo: tabooIn.value })
        tabooRow.append(tabooIn, tabooSave)
        pDetail.append(tabooRow)
        const card = await call<SocialStyleCard | null>({ action: 'style', personId: id })
        if (card) pDetail.append(el('div', 'hl-muted', `表达卡：${[card.tone, card.length, card.emoji, card.sticker, card.punctuation, card.humor].filter(Boolean).join('；')}`))
        const del = el('button', 'hl-btn danger', '删除此人画像')
        del.type = 'button'
        del.onclick = () => {
          if (confirmAction(`删除 ${id} 的全部社交画像？不可恢复。`)) void mutate({ action: 'deletePerson', personId: id })
        }
        pDetail.append(del)
      } catch (e) { pDetail.textContent = `读取失败：${String(e)}` }
    }
    const renderPeople = async (): Promise<void> => {
      pList.textContent = ''
      try {
        const rows = await call<SocialPerson[]>({ action: 'people', query: pSearch.value })
        if (!rows.length) { pList.append(el('div', 'hl-muted', '还没有人物画像。')); return }
        for (const person of rows) {
          const item = el('div', 'hl-item')
          const left = el('div')
          left.append(el('div', '', `${person.displayNames[0] || person.id} · ${person.msgCount} 句 · ${person.relationship.role}`))
          left.append(el('div', 'hl-muted', person.traits.slice(0, 4).map((t) => t.label).join('、') || '样本还少'))
          const view = el('button', 'hl-btn', '查看')
          view.type = 'button'
          view.onclick = () => void showPerson(person.id)
          item.append(left, view)
          pList.append(item)
        }
      } catch (e) { pList.append(el('div', 'hl-muted', `读取失败：${String(e)}`)) }
    }
    pSearch.oninput = () => void renderPeople()
    pCard.append(pSearch, pList, pDetail)
    void renderPeople()
    box.append(pCard)

    // 审核队列
    const rCard = el('div', 'hl-card')
    rCard.append(el('h4', '', `待审候选（${social.pendingReview}）`))
    const rList = el('div', 'hl-list')
    const renderReview = async (): Promise<void> => {
      rList.textContent = ''
      try {
        const rows = await call<SocialReview[]>({ action: 'review', status: 'pending' })
        if (!rows.length) { rList.append(el('div', 'hl-muted', '审核队列是空的。')); return }
        for (const item of rows) {
          const row = el('div', 'hl-item')
          const left = el('div')
          left.append(el('div', '', `「${item.term}」 · ${item.kind} · 置信 ${item.confidence}`))
          if (item.context.length) left.append(el('div', 'hl-muted', item.context.join(' / ')))
          const acts = el('div', 'hl-row')
          const meaningIn = el('input', 'hl-input')
          meaningIn.placeholder = item.suggestion
          meaningIn.style.flex = '1 1 160px'
          const ok = el('button', 'hl-btn primary', '收录')
          ok.type = 'button'
          ok.onclick = () => void mutate({ action: 'approve', id: item.id, meaning: meaningIn.value })
          const no = el('button', 'hl-btn danger', '拒绝')
          no.type = 'button'
          no.onclick = () => void mutate({ action: 'reject', id: item.id })
          acts.append(meaningIn, ok, no)
          row.append(left, acts)
          rList.append(row)
        }
      } catch (e) { rList.append(el('div', 'hl-muted', `读取失败：${String(e)}`)) }
    }
    rCard.append(rList)
    void renderReview()
    box.append(rCard)

    // 已确认词典
    const lCard = el('div', 'hl-card')
    lCard.append(el('h4', '', `已确认的梗 / 黑话（${social.lexicon}）`))
    const lList = el('div', 'hl-list')
    const renderLexicon = async (): Promise<void> => {
      lList.textContent = ''
      try {
        const rows = await call<SocialLex[]>({ action: 'lexicon', status: 'approved' })
        if (!rows.length) { lList.append(el('div', 'hl-muted', '还没有确认过的条目。')); return }
        for (const entry of rows.slice(0, 30)) {
          const row = el('div', 'hl-item')
          const left = el('div')
          left.append(el('div', '', `「${entry.term}」 · ${entry.type} · ${entry.scopeId || entry.scope} · ${entry.count} 次`))
          const acts = el('div', 'hl-row')
          const meaningIn = el('input', 'hl-input')
          meaningIn.value = entry.meaning
          meaningIn.style.flex = '1 1 160px'
          const save = el('button', 'hl-btn', '保存释义')
          save.type = 'button'
          save.onclick = () => void mutate({ action: 'setMeaning', id: entry.id, meaning: meaningIn.value })
          const del = el('button', 'hl-btn danger', '删除')
          del.type = 'button'
          del.onclick = () => void mutate({ action: 'removeLexicon', id: entry.id })
          acts.append(meaningIn, save, del)
          row.append(left, acts)
          lList.append(row)
        }
      } catch (e) { lList.append(el('div', 'hl-muted', `读取失败：${String(e)}`)) }
    }
    lCard.append(lList)
    void renderLexicon()
    box.append(lCard)

    // 表情包 + 话题
    const extra = el('div', 'hl-grid')
    const stCard = el('div', 'hl-card')
    stCard.append(el('h4', '', `表情包（${social.stickers}）`))
    const stList = el('div', 'hl-list')
    void call<SocialSticker[]>({ action: 'stickers' }).then((rows) => {
      if (!rows.length) { stList.append(el('div', 'hl-muted', '还没有表情包记录。')); return }
      for (const asset of rows.slice(0, 12)) stList.append(el('div', 'hl-muted', `${asset.tags.join(' ') || asset.mime} · 用过 ${asset.usage.length} 次`))
    }).catch(() => stList.append(el('div', 'hl-muted', '读取失败。')))
    stCard.append(stList)
    extra.append(stCard)
    const tCard = el('div', 'hl-card')
    tCard.append(el('h4', '', `话题 / 岔题（${social.topics}）`))
    const tList = el('div', 'hl-list')
    void call<SocialTopic[]>({ action: 'topics' }).then((rows) => {
      if (!rows.length) { tList.append(el('div', 'hl-muted', '还没有话题记录。')); return }
      for (const thread of rows.slice(-12)) tList.append(el('div', 'hl-muted', `[${thread.status}] ${thread.channel} · ${thread.label}（${thread.count} 条）`))
    }).catch(() => tList.append(el('div', 'hl-muted', '读取失败。')))
    tCard.append(tList)
    extra.append(tCard)
    box.append(extra)
    return box
  }

  /** 情景面板：通用渲染器 + 本分支的 SCENE_SPEC。 */
  function renderSceneTab(): HTMLElement {
    return renderScenePanel(SCENE_SPEC, {
      invoke: (method, args) => ctx.invoke(method, args),
      ...(ctx.setConfig ? { setConfig: (group, values) => ctx.setConfig!(group, values) } : {}),
      notify,
      confirm: confirmAction,
      refresh,
    })
  }

  function renderMemoryTab(): HTMLElement {
    const box = el('div', 'hl-wrap')
    if (!state) return el('div', 'hl-muted', '加载中…')
    const mem = state.memory
    if (!mem) {
      box.append(el('div', 'hl-empty', '记忆与向量模块未启用：在 World 配置里打开「启用：记忆与向量（memory）」后重启。'))
      return box
    }

    const mutate = async (payload: Record<string, unknown>): Promise<void> => {
      try {
        const r = await ctx.invoke<{ message: string }>('memoryAction', [payload])
        notify(r.message)
        await refresh()
      } catch (e) { notify(String(e), true) }
    }

    // 1. 状态与维护
    const sCard = el('div', 'hl-card')
    const sHead = el('div', 'hl-row')
    sHead.style.justifyContent = 'space-between'
    sHead.append(el('h4', '', '记忆与向量'))
    const sBtns = el('div', 'hl-row')
    const syncBtn = el('button', 'hl-btn primary', '立即同步')
    syncBtn.type = 'button'
    syncBtn.onclick = async () => {
      syncBtn.disabled = true
      syncBtn.textContent = '同步中…'
      try {
        const r = await ctx.invoke<{ message: string }>('memoryAction', [{ action: 'syncNow' }])
        notify(r.message)
        await refresh()
      } catch (e) { notify(String(e), true) } finally {
        syncBtn.disabled = false
        syncBtn.textContent = '立即同步'
      }
    }
    const rebuildBtn = el('button', 'hl-btn', '重建索引')
    rebuildBtn.type = 'button'
    rebuildBtn.onclick = () => {
      if (confirmAction('按当前嵌入模型重建全部记忆向量？旧向量会被覆盖。')) void mutate({ action: 'rebuild' })
    }
    const exportBtn = el('button', 'hl-btn', '导出 JSON')
    exportBtn.type = 'button'
    exportBtn.onclick = async () => {
      try {
        const data = await ctx.invoke<Record<string, unknown>>('memoryAction', [{ action: 'export', includeVectors: false }])
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `humanlike-memory-${new Date().toISOString().slice(0, 10)}.json`
        a.click()
        URL.revokeObjectURL(url)
        notify('已导出记忆索引 JSON（不含向量本体）')
      } catch (e) { notify(`导出失败：${String(e)}`, true) }
    }
    sBtns.append(syncBtn, rebuildBtn, exportBtn)
    sHead.append(sBtns)
    sCard.append(sHead)
    sCard.append(el('div', 'hl-muted', `嵌入后端：${mem.backend} · ${mem.modelId || '未命名'} · ${mem.dim} 维${mem.fallback ? '（降级到 hash）' : ''}`))
    sCard.append(el('div', '', `记忆 ${mem.records} 条（固定 ${mem.pinned}）· 索引 ${(mem.bytes / 1024).toFixed(0)} KB · 事件游标 #${mem.cursor}`))
    if (mem.lastError) sCard.append(el('div', 'hl-muted', `最近异常：${mem.lastError}`))
    box.append(sCard)

    // 2. 语义搜索
    const qCard = el('div', 'hl-card')
    qCard.append(el('h4', '', '语义搜索'))
    const qRow = el('div', 'hl-row')
    const qIn = el('input', 'hl-input')
    qIn.placeholder = '搜一段话，找最相关的记忆…'
    const kSel = select([['5', '5 条'], ['10', '10 条'], ['20', '20 条']], '10')
    kSel.setAttribute('aria-label', '返回条数')
    const qBtn = el('button', 'hl-btn primary', '搜索')
    qBtn.type = 'button'
    const results = el('div', 'hl-list')
    const runSearch = async (): Promise<void> => {
      if (!qIn.value.trim()) { notify('先输入要搜的内容', true); return }
      results.textContent = ''
      results.append(el('div', 'hl-muted', '搜索中…'))
      try {
        const rows = await ctx.invoke<MemorySearchRow[]>('memoryAction', [{ action: 'search', query: qIn.value, k: Number(kSel.value) }])
        results.textContent = ''
        if (!rows.length) { results.append(el('div', 'hl-empty', '没有找到相关记忆。')); return }
        for (const row of rows) {
          const item = el('div', 'hl-item')
          const left = el('div')
          left.append(el('div', '', row.text))
          left.append(el('div', 'hl-muted', `${new Date(row.at).toLocaleString()} · ${row.kind}${row.personId ? ` · ${row.personId}` : ''}${row.groupId ? ` · 群 ${row.groupId}` : ''}`))
          const acts = el('div', 'hl-row')
          acts.append(el('span', 'hl-tag', row.score.toFixed(2)))
          const pin = el('button', 'hl-btn', row.pinned ? '取消固定' : '固定')
          pin.type = 'button'
          pin.onclick = () => void mutate({ action: 'pin', id: row.id, pinned: !row.pinned })
          const del = el('button', 'hl-btn danger', '删除')
          del.type = 'button'
          del.onclick = () => { if (confirmAction(`删除记忆「${row.text.slice(0, 30)}」？`)) void mutate({ action: 'delete', id: row.id }) }
          acts.append(pin, del)
          item.append(left, acts)
          results.append(item)
        }
      } catch (e) {
        results.textContent = ''
        results.append(el('div', 'hl-empty', `搜索失败：${String(e)}`))
      }
    }
    qBtn.onclick = () => void runSearch()
    qIn.onkeydown = (ev) => { if (ev.key === 'Enter') void runSearch() }
    qRow.append(qIn, kSel, qBtn)
    qCard.append(qRow, results)
    box.append(qCard)

    // 3. 最近记忆
    const rCard = el('div', 'hl-card')
    rCard.append(el('h4', '', `最近记忆（${mem.recent.length}）`))
    const rList = el('div', 'hl-list')
    for (const row of mem.recent) {
      const item = el('div', 'hl-item')
      const left = el('div')
      left.append(el('div', '', row.text))
      left.append(el('div', 'hl-muted', `${new Date(row.at).toLocaleString()} · ${row.kind} · 重要度 ${row.importance.toFixed(2)}${row.personId ? ` · ${row.personId}` : ''}`))
      const acts = el('div', 'hl-row')
      const pin = el('button', 'hl-btn', '固定')
      pin.type = 'button'
      pin.onclick = () => void mutate({ action: 'pin', id: row.id, pinned: true })
      const del = el('button', 'hl-btn danger', '删除')
      del.type = 'button'
      del.onclick = () => { if (confirmAction(`删除这条记忆？`)) void mutate({ action: 'delete', id: row.id }) }
      acts.append(pin, del)
      item.append(left, acts)
      rList.append(item)
    }
    if (!mem.recent.length) rList.append(el('div', 'hl-muted', '还没有记忆：先点「立即同步」从事件库采集。'))
    rCard.append(rList)
    box.append(rCard)

    // 4. 关系向量
    const pCard = el('div', 'hl-card')
    pCard.append(el('h4', '', `关系向量（${mem.people.length} 人）`))
    const detail = el('div', 'hl-list')
    const showPerson = async (id: string): Promise<void> => {
      detail.textContent = ''
      detail.append(el('div', 'hl-muted', `读取 ${id} …`))
      try {
        const data = await ctx.invoke<{
          id: string; samples: number; drift: number; facets: Record<string, number[]>
          nearest: Array<{ id: string; score: number }>
          edges: Array<{ id: string; a: string; b: string; type: string; weight: number; sentiment: number }>
          recent: Array<{ id: string; text: string; at: number }>
        } | null>('memoryAction', [{ action: 'person', personId: id }])
        detail.textContent = ''
        if (!data) { detail.append(el('div', 'hl-muted', '没有这个人的向量记录。')); return }
        detail.append(el('div', '', `${data.id} · 样本 ${data.samples} 条 · 漂移 ${data.drift.toFixed(2)}`))
        detail.append(el('div', 'hl-muted', `面向量：${Object.keys(data.facets).join('、') || '暂无'}`))
        if (data.nearest.length) detail.append(el('div', 'hl-muted', `最像的人：${data.nearest.map((n) => `${n.id}(${n.score.toFixed(2)})`).join('、')}`))
        for (const edge of data.edges) detail.append(el('div', 'hl-muted', `↔ ${edge.a === id ? edge.b : edge.a}：${edge.type} · 权重 ${edge.weight} · 情绪 ${edge.sentiment}`))
        for (const row of data.recent) detail.append(el('div', 'hl-muted', `· ${row.text}`))
        const remove = el('button', 'hl-btn danger', '清除这个人的全部记忆')
        remove.type = 'button'
        remove.onclick = () => {
          if (confirmAction(`清除 ${id} 的全部记忆与关系向量？不可恢复。`)) void mutate({ action: 'removePerson', personId: id })
        }
        detail.append(remove)
      } catch (e) {
        detail.textContent = `读取失败：${String(e)}`
      }
    }
    const pList = el('div', 'hl-list')
    for (const person of mem.people) {
      const item = el('div', 'hl-item')
      const left = el('div')
      left.append(el('div', '', person.id))
      left.append(el('div', 'hl-muted', `样本 ${person.samples} 条 · 漂移 ${person.drift} · ${person.facets.join('、') || '暂无面向量'}`))
      const view = el('button', 'hl-btn', '查看')
      view.type = 'button'
      view.onclick = () => void showPerson(person.id)
      item.append(left, view)
      pList.append(item)
    }
    if (!mem.people.length) pList.append(el('div', 'hl-muted', '还没有关系向量。'))
    pCard.append(pList, detail)
    box.append(pCard)

    // 5. 关系边
    const eCard = el('div', 'hl-card')
    eCard.append(el('h4', '', `关系边（${mem.edges.length}）`))
    const eList = el('div', 'hl-list')
    for (const edge of mem.edges) {
      const item = el('div', 'hl-item')
      const left = el('div')
      left.append(el('div', '', `${edge.a} ↔ ${edge.b}`))
      left.append(el('div', 'hl-muted', `权重 ${edge.weight} · 情绪 ${edge.sentiment}`))
      const typeSel = select([
        ['群友', '群友'], ['朋友', '朋友'], ['同事', '同事'], ['家人', '家人'],
        ['恋人', '恋人'], ['对头', '对头'], ['师生', '师生'], ['主人', '主人'],
      ], edge.type)
      typeSel.setAttribute('aria-label', `关系类型 ${edge.a} 与 ${edge.b}`)
      typeSel.onchange = () => void mutate({ action: 'edgeType', id: edge.id, type: typeSel.value })
      item.append(left, typeSel)
      eList.append(item)
    }
    if (!mem.edges.length) eList.append(el('div', 'hl-muted', '还没有关系边：多人连续对话后会自动记。'))
    eCard.append(eList)
    box.append(eCard)
    return box
  }

  function renderPreviewTab(): HTMLElement {
    const box = el('div', 'hl-card')
    const head = el('h4', '', '实时系统前缀预览（所见即所得）')
    const stats = el('span', 'hl-muted', '读取中…')
    const bdRow = el('div', 'hl-row')
    const warnBox = el('div', 'hl-list')
    const pre = el('pre', 'hl-pre', '加载中…')
    const renderWarnings = (list?: string[]): void => {
      warnBox.textContent = ''
      for (const w of list ?? []) warnBox.appendChild(el('div', 'hl-item', `⚠️ ${w}`))
    }
    const btn = el('button', 'hl-btn primary', '刷新前缀预览')
    btn.type = 'button'
    const copyBtn = el('button', 'hl-btn', '复制全文')
    copyBtn.type = 'button'
    copyBtn.onclick = () => {
      const text = previewCache?.text ?? ''
      if (!text) { notify('还没有预览内容可复制', true); return }
      void navigator.clipboard?.writeText(text).then(
        () => notify('已复制前缀全文到剪贴板'),
        () => notify('复制失败：浏览器不允许写剪贴板', true),
      )
    }
    const loadPreview = async (): Promise<void> => {
      try {
        const r = await ctx.invoke<PreviewData>('previewPrompt')
        previewCache = { ...r, at: Date.now() }
        stats.textContent = `总体积：${r.bytes} 字节（约 ${r.approxTokens} tokens）`
        bdRow.textContent = ''
        for (const item of r.breakdown ?? []) {
          bdRow.appendChild(el('span', 'hl-tag', `${item.label}: ~${item.approxTokens}t`))
        }
        renderWarnings(r.warnings)
        pre.textContent = r.text
      } catch (e) {
        notify(`预览失败：${String(e)}`, true)
      }
    }
    btn.onclick = () => {
      btn.disabled = true
      btn.textContent = '读取中…'
      void loadPreview().finally(() => { btn.disabled = false; btn.textContent = '刷新前缀预览' })
    }
    box.append(head, stats, bdRow, warnBox, btn, copyBtn, pre)
    if (previewCache && Date.now() - previewCache.at < PREVIEW_TTL_MS) {
      stats.textContent = `总体积：${previewCache.bytes} 字节（约 ${previewCache.approxTokens} tokens）`
      for (const item of previewCache.breakdown ?? []) bdRow.appendChild(el('span', 'hl-tag', `${item.label}: ~${item.approxTokens}t`))
      renderWarnings(previewCache.warnings)
      pre.textContent = previewCache.text
    } else {
      void loadPreview()
    }
    return box
  }

  /** 故障备份救回：列出被隔离的 .corrupt- 备份，人工确认后才可救回，绝不自动重放。 */
  function renderRecoveryTab(): HTMLElement {
    const box = el('div', 'hl-card')
    box.append(el('h4', '', '故障备份 · 救回'))
    box.append(el('div', 'hl-muted', '这里只列出解析失败被隔离的备份。救回前会先另存恢复前的快照，内容仅供人工核对，系统不会自动重放任何失败调用。'))
    const list = el('div', 'hl-list')
    const refreshBtn = el('button', 'hl-btn', '刷新损坏备份列表')
    refreshBtn.type = 'button'
    const load = async (): Promise<void> => {
      list.textContent = ''
      try {
        const items = await ctx.invoke<Array<{ name: string }>>('listCorrupt')
        if (!items.length) { list.append(el('div', 'hl-empty', '没有发现损坏备份。')); return }
        for (const item of items) {
          const row = el('div', 'hl-row')
          row.append(el('span', 'hl-count', item.name))
          const btn = el('button', 'hl-btn primary', '救回此备份')
          btn.type = 'button'
          btn.onclick = () => {
            if (!confirmAction(`确认救回 ${item.name}？将先留存恢复前快照。`)) return
            void act('recoverCorrupt', { name: item.name }).then(() => { void load() })
          }
          row.append(btn)
          list.append(row)
        }
      } catch (e) {
        list.append(el('div', 'hl-empty', `读取损坏备份失败：${String(e)}`))
      }
    }
    refreshBtn.onclick = () => { void load() }
    box.append(refreshBtn, list)
    void load()
    return box
  }

  function rememberFocus(): { id: string; start: number | null; end: number | null } | null {
    const a = document.activeElement as HTMLElement | null
    if (!a || !stage.contains(a) || !a.id) return null
    const input = a as HTMLInputElement | HTMLTextAreaElement
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : null
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : null
    return { id: a.id, start, end }
  }

  function restoreFocus(saved: { id: string; start: number | null; end: number | null } | null): void {
    if (!saved) return
    const node = stage.querySelector<HTMLElement>(`[id="${saved.id}"]`)
    if (!node) return
    node.focus()
    const input = node as HTMLInputElement | HTMLTextAreaElement
    if (saved.start !== null && typeof input.setSelectionRange === 'function') {
      try { input.setSelectionRange(saved.start, saved.end ?? saved.start) } catch { /* select 不支持选区 */ }
    }
  }

  function render(): void {
    const saved = rememberFocus()
    const scrollY = window.scrollY
    renderTabs()
    stage.textContent = ''
    stage.setAttribute('aria-labelledby', `hl-tab-${activeTab}`)
    if (loadError && !state) {
      const box = el('div', 'hl-wrap')
      box.append(el('div', 'hl-empty', `加载失败：${loadError}`))
      const retry = el('button', 'hl-btn primary', '重试')
      retry.type = 'button'
      retry.onclick = () => { void refresh() }
      box.append(retry)
      stage.append(box)
    } else if (loading && !state) {
      stage.append(skeletonCard(3), skeletonCard(3))
    } else if (activeTab === 'status') stage.appendChild(renderStatusTab())
    else if (activeTab === 'relations') stage.appendChild(renderRelationsTab())
    else if (activeTab === 'custom') stage.appendChild(renderCustomTab())
    else if (activeTab === 'memory') stage.appendChild(renderMemoryTab())
    else if (activeTab === 'social') stage.appendChild(renderSocialTab())
    else if (activeTab === 'scene') stage.appendChild(renderSceneTab())
    else if (activeTab === 'recovery') stage.appendChild(renderRecoveryTab())
    else stage.appendChild(renderPreviewTab())
    a11yPass(stage)
    restoreFocus(saved)
    window.scrollTo({ top: scrollY })
  }

  void refresh()
}

export default {
  panels: {
    studio: { mount: mountStudio },
  },
}
