import { el } from './ui-helpers.ts'
import {
  SCENES,
  PRESET_TITLE,
  MODULE_GUIDE,
  MODULE_NAMES,
  LEGACY,
  effects,
  selectedModules,
  minimal,
  type HumanlikeModuleName as Id,
  type HumanlikeModulesConfig as Toggles,
  type HumanlikePreset as Preset,
  type Footprint,
  type CostKey,
} from '../scenes.ts'
import { SCENE_STYLE } from './scene-style.ts'

type Values = Record<string, string | boolean>
type Selection = { preset: Preset; custom: Toggles }
type Write = (values: Values) => Promise<unknown>
export function changes(from: Selection, to: Selection): Values {
  const patch: Values = {}
  if (from.preset !== to.preset) patch['worlds.humanlike.preset'] = to.preset
  if (to.preset === 'custom')
    for (const id of MODULE_NAMES) {
      if (to.custom[id] !== from.custom[id]) patch['worlds.humanlike.modules.' + id] = to.custom[id]
    }
  return patch
}
const copy = (s: Selection): Selection => ({ preset: s.preset, custom: { ...s.custom } })
const details: Record<(typeof SCENES)[number], [string, string, string]> = {
  light_chat: [
    '随口接话，少点套话',
    '只用聊天语感、你写的规则和最近的语气提醒。没有人味工具，也不启动十个子模块。',
    'M4 8h13v5a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6z M17 9h2a3 3 0 0 1 0 6h-2 M7 3v2 M11 2v3 M15 3v2 M3 22h16',
  ],
  roleplay: [
    '照角色的脾气接戏',
    '从角色看见、听见的地方接戏。参考已收录的口风和当下的心情，旁白里的秘密留给对方。',
    'M3 4q9 3 18 0v6q0 8-9 11-9-3-9-11z M7 10q1-2 3 0 M14 10q1-2 3 0 M9 14q3 3 6 0',
  ],
  daily: [
    '记住一起过的日子',
    '记得称呼和共同经历，照顾作息、精力与情绪。有兴趣可以记下来，等下次聊天再分享。',
    'M12 21S2 15 2 8a5.4 5.4 0 0 1 10-2.6A5.4 5.4 0 0 1 22 8c0 7-10 13-10 13z M8 10h2l2 4 2-4h2',
  ],
  autonomous: [
    '有空也能主动找事做',
    '在日常陪伴的基础上加时间感和待办。闲时可继续感兴趣的事，到点可能唤醒模型。主动搭话沿用你已有的设置。',
    'M12 2a10 10 0 1 0 .01 0z M8 16l2-6 6-2-2 6z M12 2v2 M12 20v2 M2 12h2 M20 12h2',
  ],
  custom: [
    '按需要搭配模块',
    '自己选要挂载的模块。细项沿用原设置，切换到其他预设会保留这组开关。',
    'M3 6h4 M11 6h10 M3 12h10 M17 12h4 M3 18h5 M12 18h9 M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M8 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  ],
}
function icon(d: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  path.setAttribute('d', d)
  svg.append(path)
  return svg
}
function button(label: string, css: string, click: () => void) {
  const b = el('button', css, label)
  b.type = 'button'
  b.onclick = click
  return b
}
const fmt = (x: number) => x.toLocaleString('zh-CN')
const count = (m: Toggles) => MODULE_NAMES.filter((k) => m[k]).length
const list = (ids: Id[]) => ids.map((i) => MODULE_GUIDE[i].label).join('、')
const desc = (p: Preset) =>
  p in details
    ? details[p as keyof typeof details][1]
    : '沿用旧版模块和语感设置。切换新场景前可以先核对下方差异。'

export class SceneEditor {
  private base: Selection
  private saved: Selection
  private draft: Selection
  private busy = false
  private detail = false
  private message = ''
  private failed = false
  private root = el('div', 'hl-scenes')
  private expanded = false
  private legacyShown = false
  private report: Footprint
  constructor(
    report: Footprint,
    private signal: AbortSignal,
    private save?: Write,
  ) {
    this.report = report
    this.base = copy(report)
    this.saved = copy(report)
    this.draft = copy(report)
    this.legacyShown = LEGACY.some((k) => k === report.preset)
  }
  update(report: Footprint) {
    this.report = report
    const fresh = copy(report)
    if (Object.keys(changes(this.base, fresh)).length || Object.keys(changes(fresh, this.base)).length) {
      this.saved = copy(fresh)
      this.base = copy(fresh)
      this.draft = copy(fresh)
      this.message = '已读取新的运行配置。'
      this.failed = false
    }
  }
  private paint(focus?: string) {
    if (this.signal.aborted) return
    const root = this.root
    const r = this.report
    const preset = this.draft.preset
    const mods = selectedModules(preset, this.draft.custom)
    const risk = effects(preset, r.prefs, mods)
    const on = MODULE_NAMES.filter((k) => mods[k] && !r.live[k])
    const off = MODULE_NAMES.filter((k) => !mods[k] && r.live[k])
    const pending = Object.keys(changes(this.base, this.saved)).length > 0
    const edited = Object.keys(changes(this.saved, this.draft)).length > 0
    const different = !!(on.length || off.length || preset !== r.preset)
    root.replaceChildren(el('style', '', SCENE_STYLE))
    const headline = el('div', 'hls-heading')
    const name = el('div', 'hls-title')
    name.append(el('strong', '', '聊天场景'), el('span', 'hls-pill', '运行中 · ' + PRESET_TITLE[r.preset]))
    headline.append(name, el('span', 'hls-sub', '先选场景预览，再保存'))
    const choices = el('div', 'hls-choices')
    choices.setAttribute('role', 'group')
    choices.setAttribute('aria-label', '预览聊天场景')
    const select = (p: Preset) => {
      if (this.busy) return
      this.draft.preset = p
      this.message = ''
      this.failed = false
      this.expanded = p === 'custom'
      this.paint('p-' + p)
    }
    for (const p of SCENES) {
      const card = button('', 'hls-choice', () => select(p))
      card.dataset.test = 'p-' + p
      card.dataset.scene = p
      card.setAttribute('aria-pressed', String(preset === p))
      const art = el('span', 'hls-art')
      art.append(icon(details[p][2]))
      const text = el('span', 'hls-copy')
      text.append(el('b', '', PRESET_TITLE[p]), el('span', 'hls-sub', details[p][0]))
      card.append(art, text)
      choices.append(card)
    }
    const summary = el('div', 'hls-summary')
    const head = el('div', 'hls-line')
    const h = el('strong', '', '' + PRESET_TITLE[preset])
    head.append(h, el('span', 'hls-sub', count(mods) + ' 个子模块'))
    const content = el('div', 'hls-info')
    content.append(head, el('div', 'hls-desc', desc(preset)))
    const badges = el('div', 'hls-tags')
    const badge = (s: string, warn = false) => badges.append(el('span', warn ? 'hls-risk' : 'hls-ok', s))
    badge(risk.wake.length ? '可能唤醒 · ' + list(risk.wake) : '无后台唤醒', !!risk.wake.length)
    badge(risk.web ? '查词时联网' : risk.local ? '不联网查词' : '不查外网', risk.web)
    if (risk.local) badge('可读本机和配置的控制台', true)
    if (risk.collect)
      badge(
        r.prefs.buffer > 0 ? '自动学话 · 每场合至多 ' + r.prefs.buffer + ' 条原话' : '自动学话 · 只统计',
        true,
      )
    else badge('不自动学话')
    content.append(badges)
    if (risk.web)
      content.append(
        el('div', 'hls-flag', '查词工具会把查询词发到 B 站、贴吧和萌娘百科。只打开面板不会查词。'),
      )
    if (!r.builtin && r.preset === preset)
      content.append(el('div', 'hls-flag', '当前内置语感已关闭，可以在自定义提示词页查看替代规则。'))
    if (different) {
      const change = el('div', 'hls-diff')
      if (on.length) change.append(el('div', '', '开启　' + list(on)))
      if (off.length) change.append(el('div', '', '停用　' + list(off)))
      if (!on.length && !off.length)
        change.append(el('div', '', '子模块相同，场景语感或主动提醒规则可能变化。'))
      content.append(change)
    }
    if (mods.voice && r.prefs.buffer === 0)
      content.append(el('div', 'hls-flag', '候选上限为 0，挂载口风模块会清除原有待审核原话。'))
    const apply = el('div', 'hls-apply')
    const action = button(
      this.busy
        ? '正在保存…'
        : !this.save
          ? '只读预览'
          : edited
            ? '保存场景'
            : pending
              ? '已保存，待挂载'
              : '正在使用',
      'hl-btn primary hls-primary',
      () => void this.commit(),
    )
    action.disabled = !edited || this.busy || !this.save
    action.dataset.test = 'save'
    apply.append(action)
    if (edited)
      apply.append(
        button('放弃修改', 'hls-link', () => {
          this.draft = copy(this.saved)
          this.message = ''
          this.failed = false
          this.paint()
        }),
      )
    else if (pending) apply.append(button('撤销本次保存', 'hls-link', () => void this.commit(true)))
    summary.append(content, apply)
    root.append(headline, choices, summary)
    if (pending || this.message) {
      const status = el(
        'div',
        this.failed ? 'hls-flag' : 'hls-notice',
        this.message ||
          '已保存 ' +
            PRESET_TITLE[this.saved.preset] +
            '。重新挂载人味并重载前缀后生效。当前仍是' +
            PRESET_TITLE[r.preset] +
            '。',
      )
      status.setAttribute('role', this.failed ? 'alert' : 'status')
      root.append(status)
    }
    const nav = el('div', 'hls-line hls-small')
    nav.append(
      el(
        'span',
        'hls-sub',
        this.save
          ? '只保存场景和你改动的开关。重新挂载人味并重载前缀后生效。'
          : '此页面只供预览，配置可在宿主扩展设置里调整。',
      ),
    )
    const older = button(this.legacyShown ? '收起旧预设' : '旧版预设', 'hls-link', () => {
      this.legacyShown = !this.legacyShown
      this.paint('older')
    })
    older.dataset.test = 'older'
    older.setAttribute('aria-expanded', String(this.legacyShown))
    nav.append(older)
    root.append(nav)
    if (this.legacyShown) {
      const old = el('div', 'hls-line')
      for (const p of LEGACY) {
        const b = button(PRESET_TITLE[p], 'hl-btn', () => select(p))
        b.setAttribute('aria-pressed', String(p === preset))
        b.dataset.test = 'p-' + p
        old.append(b)
      }
      root.append(old)
    }
    root.append(this.costs(mods, different))
    if (this.busy)
      for (const btn of root.querySelectorAll('button,input')) (btn as HTMLButtonElement).disabled = true
    if (focus) root.querySelector<HTMLElement>('[data-test="' + focus + '"]')?.focus({ preventScroll: true })
  }
  private async commit(undo = false) {
    if (this.busy || !this.save || this.signal.aborted) return
    const next = copy(undo ? this.base : this.draft)
    // Scene-only changes must never replace the user's saved toggle set.
    if (next.preset !== 'custom' && !undo) next.custom = { ...this.saved.custom }
    const delta = changes(this.saved, next)
    if (undo)
      for (const k of MODULE_NAMES)
        if (next.custom[k] !== this.saved.custom[k]) delta['worlds.humanlike.modules.' + k] = next.custom[k]
    if (!Object.keys(delta).length) return
    this.busy = true
    this.failed = false
    this.message = ''
    this.paint()
    try {
      await this.save(delta)
      if (this.signal.aborted) return
      this.saved = copy(next)
      this.draft = copy(next)
      if (undo) this.message = '已恢复本页打开时的配置。'
    } catch {
      this.failed = true
      this.message = '保存失败，运行中的场景没有变化。修改已保留，可以重试。'
    } finally {
      this.busy = false
      this.paint()
    }
  }

  private costs(mods: Toggles, different: boolean) {
    const r = this.report
    const preset = this.draft.preset
    const custom = preset === 'custom'
    const risks = effects(preset, r.prefs, mods)
    const box = el('div', 'hls-costs')
    const title = el('div', 'hls-heading')
    title.append(
      el('strong', '', '开销明细'),
      el('span', 'hls-sub', '运行中 · ' + PRESET_TITLE[r.preset] + ' · 仅人味'),
    )
    const meters = el('div', 'hls-meters')
    const amounts = [
      ['环境前缀', r.total.prefix],
      ['工具声明 × ' + r.total.tools.count, r.total.tools],
    ] as const
    for (const [label, value] of amounts) {
      const group = el('div', 'hls-meter')
      group.append(
        el('div', 'hls-sub', label),
        el('b', '', fmt(value.bytes) + ' B'),
        el('span', 'hls-sub', '约 ' + fmt(value.approxTokens) + ' tokens'),
      )
      meters.append(group)
    }
    const wakes = effects(r.preset, r.prefs, r.live).wake
    const sleep = el('div', 'hls-meter')
    sleep.append(
      el('div', 'hls-sub', '后台唤醒'),
      el('b', '', wakes.length ? '可能触发' : '无'),
      el('span', 'hls-sub', wakes.length ? list(wakes) : '随正常对话运行'),
    )
    meters.append(sleep)
    const caption = el('div', 'hls-line hls-explain')
    const why = button(this.detail ? '收起说明' : '怎么算的？', 'hls-link', () => {
      this.detail = !this.detail
      this.paint('why')
    })
    why.dataset.test = 'why'
    why.setAttribute('aria-expanded', String(this.detail))
    caption.append(
      el(
        'span',
        'hls-sub',
        different
          ? '开关和行为按预选场景展示，数字来自当前挂载的版本。'
          : '数值取自本次预览。记忆、口风和工具配置会影响长度。',
      ),
      why,
    )
    box.append(title, meters, caption)
    if (this.detail)
      box.append(
        el(
          'div',
          'hls-note',
          'B 是 UTF-8 字节。按内置模板和工具的名称、说明、参数分别计量，再用字节数 ÷ 2.2 粗估 tokens。工具声明可能随请求发送，调用工具还可能有后续推理。后台唤醒会另起一轮。这里不含聊天历史、其他扩展、宿主封装和缓存折扣。未加载的模块不预测数字，空段表示当下没有正文。',
        ),
      )
    const rowHead = el('div', 'hls-line hls-roster')
    rowHead.append(
      el('b', '', custom ? '自定义模块' : '场景模块'),
      el('span', 'hls-sub', custom ? '点开关调整，再到上方保存' : '切到自定义可逐项调整'),
    )
    const table = el('div', 'hls-table')
    const header = el('div', 'hls-row hls-th')
    for (const s of ['模块', '当前前缀', '工具声明', '额外行为', '会留下什么'])
      header.append(el('span', '', s))
    table.append(header)
    const row = (key: CostKey) => {
      const base = key === 'base'
      const status = base || mods[key]
      const live = base || r.live[key]
      const tr = el('div', 'hls-row' + (status ? '' : ' hls-muted-row'))
      tr.dataset.module = key
      const tag = el('div', 'hls-module')
      const title = base ? '基础语感与规则' : MODULE_GUIDE[key].label
      if (custom && !base) {
        const toggle = el('button', 'hls-switch')
        toggle.type = 'button'
        toggle.dataset.test = 'toggle-' + key
        toggle.setAttribute('role', 'switch')
        toggle.setAttribute('aria-label', title)
        toggle.setAttribute('aria-checked', String(status))
        toggle.onclick = () => {
          this.draft.custom[key] = !status
          this.message = ''
          this.failed = false
          this.paint('toggle-' + key)
        }
        tag.append(toggle)
      } else tag.append(el('i', status ? 'hls-dot on' : 'hls-dot'))
      const names = el('div', 'hls-name')
      names.append(el('b', '', title))
      if (!base && status !== live) names.append(el('small', '', status ? '将开启' : '将停用'))
      else if (!base && !status) names.append(el('small', '', '未启用'))
      tag.append(names)
      tr.append(tag)
      const size = r.rows[key]
      for (const [col, label] of [
        ['prefix', '前缀'],
        ['tools', '工具'],
      ] as const) {
        const item = el('div', 'hls-value')
        item.append(el('span', 'hls-cell-label', label))
        const s = size[col]
        if (!live) item.append(el('span', 'hls-sub', '未加载'))
        else if (!s.bytes) item.append(el('span', 'hls-sub', col === 'prefix' ? '暂无正文' : '无'))
        else {
          item.append(
            el('span', 'hls-number', '约 ' + fmt(s.approxTokens)),
            el('small', '', fmt(s.bytes) + ' B' + (col === 'tools' ? ' · ' + size.tools.count + ' 项' : '')),
          )
        }
        tr.append(item)
      }
      const actions = el('div', 'hls-actions')
      const label = (s: string, alert = false) => actions.append(el('span', alert ? 'hls-flag' : '', s))
      if (!status) label('停用')
      else if (key === 'learn') label('查询时联网', true)
      else if (key === 'real') label('本机和控制台', true)
      else if (!base && risks.wake.includes(key)) label('可唤醒模型', true)
      else if (key === 'voice' && risks.collect) label('本地自动学话', true)
      else label('不另起对话')
      const stored = base
        ? minimal(preset)
          ? '手动规则存在本地，回复片段暂存内存'
          : '兴趣、节奏、互动状态与自定义规则'
        : MODULE_GUIDE[key].stored
      const extra =
        key === 'voice' && risks.collect ? (r.prefs.buffer > 0 ? '，含待审核原话' : '，仅统计新增口风') : ''
      const doc = el('details', 'hls-meaning')
      doc.append(
        el('summary', '', stored + extra),
        el(
          'div',
          'hls-sub',
          base
            ? '包括模板、语感、自定义模块和共享段。新场景可随同一会话的 QQ 来信附一条固定语感提醒，按次产生，未计入常驻前缀。'
            : MODULE_GUIDE[key].purpose,
        ),
      )
      tr.append(actions, doc)
      return tr
    }
    table.append(row('base'))
    const shown = MODULE_NAMES.filter((id) => mods[id] || r.live[id])
    const hidden = MODULE_NAMES.filter((id) => !mods[id] && !r.live[id])
    for (const id of custom ? MODULE_NAMES : shown) table.append(row(id))
    if (this.expanded && !custom) for (const id of hidden) table.append(row(id))
    box.append(rowHead, table)
    if (!custom && hidden.length) {
      const more = button(
        this.expanded ? '收起未启用模块' : '查看另外 ' + hidden.length + ' 个模块',
        'hls-link hls-more',
        () => {
          this.expanded = !this.expanded
          this.paint('more')
        },
      )
      more.dataset.test = 'more'
      more.setAttribute('aria-expanded', String(this.expanded))
      box.append(more)
    }
    box.append(
      el(
        'div',
        'hls-sub hls-footer',
        '展开留存说明可查看用途。停用会保留原档案。上述联网仅指人味主动访问的外部站点，宿主和模型仍按自己的配置工作。',
      ),
    )
    return box
  }
  render() {
    this.paint()
    return this.root
  }
}
