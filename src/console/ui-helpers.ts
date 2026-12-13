/**
 * Studio 前端共享样式、DOM 构造器与基础格式化工具。
 */
const STYLE_ID = 'hl-studio-style'

/** 闸门原因中文文案（与 rhythm.ts 的 reason 取值集对齐；未知原样显示）。 */
export const GATE_REASON_TEXT: Record<string, string> = {
  'allowed': '放行',
  'hushed': '先别吵中',
  'resume-cooldown': '重启冷却',
  'quiet-hours': '安静时段',
  'daily-limit': '今日额度',
  'pending-response': '等你回应',
  'silence': '记了一次沉默',
  'silence-decay': '沉默停推',
  'low-energy': '精力不足',
  'minimum-gap': '间隔不够',
  'hush-on': '开启先别吵',
  'hush-off': '恢复提醒',
  'feedback-accept': '反馈：接受',
  'feedback-decline': '反馈：婉拒',
}

/** ts（ISO 串）→ 本地 HH:MM；解析失败给 --:--。 */
export function gateTimeText(ts: string): string {
  if (!ts) return '--:--'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '--:--'
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
    .hl-wrap { display: flex; flex-direction: column; gap: 12px; font-size: 13px; min-width: 0; }
    .hl-tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 1px solid var(--line, var(--border, rgba(128,128,128,.25))); padding-bottom: 8px; align-items: center; }
    .hl-tab { min-height: 32px; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--line-2, var(--border, rgba(128,128,128,.25))); background: transparent; color: inherit; cursor: pointer; font-size: 13px; }
    .hl-tab.active { background: var(--accent, #4f7cff); color: var(--on-accent, #fff); border-color: transparent; font-weight: 600; }
    .hl-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; align-items: stretch; }
    .hl-card { border: 1px solid var(--line, var(--border, rgba(128,128,128,.25))); border-radius: 10px; padding: 12px; background: var(--sheet-2, var(--panel-bg, rgba(128,128,128,.06))); display: flex; flex-direction: column; gap: 8px; min-width: 0; }
    .hl-card h4 { margin: 0; font-size: 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
    .hl-muted { color: var(--ink-soft, var(--muted-foreground, currentColor)); font-size: 12px; line-height: 1.5; }
    .hl-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }
    .hl-row > .hl-input, .hl-row > .hl-select, .hl-row > .hl-textarea { flex: 1 1 180px; width: auto; min-width: 0; }
    .hl-row > .hl-btn { flex: 0 0 auto; }
    .hl-input, .hl-select, .hl-textarea { width: 100%; box-sizing: border-box; min-height: 32px; padding: 5px 9px; border-radius: 8px; border: 1px solid var(--line-2, var(--border, rgba(128,128,128,.3))); background: var(--sheet, var(--input-bg, rgba(128,128,128,.08))); color: var(--ink, inherit); font: inherit; line-height: 1.4; }
    .hl-input::placeholder, .hl-textarea::placeholder { color: var(--ink-dim, currentColor); opacity: .8; }
    .hl-input:focus, .hl-select:focus, .hl-textarea:focus { border-color: var(--accent, #4f7cff); outline: none; }
    .hl-textarea { min-height: 96px; resize: vertical; line-height: 1.5; }
    .hl-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; box-sizing: border-box; min-height: 32px; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--line-2, var(--border, rgba(128,128,128,.3))); background: var(--sheet, var(--btn-bg, rgba(128,128,128,.12))); color: var(--ink, inherit); cursor: pointer; font-size: 12px; line-height: 1.4; white-space: nowrap; }
    .hl-btn.primary { background: var(--accent, #4f7cff); color: var(--on-accent, #fff); border-color: transparent; }
    .hl-btn.danger { color: var(--danger, #e55353); border-color: color-mix(in srgb, var(--danger, #e55353) 45%, transparent); background: transparent; }
    .hl-list { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .hl-item { border: 1px solid var(--line, var(--border, rgba(128,128,128,.2))); border-radius: 8px; padding: 8px 10px; display: flex; justify-content: space-between; align-items: center; gap: 10px; min-width: 0; }
    .hl-mood { display: grid; grid-template-columns: 48px 1fr 56px; gap: 8px; align-items: center; font-size: 12px; }
    .hl-mood-track { position: relative; height: 8px; border-radius: 999px; background: var(--panel-bg, rgba(128,128,128,.18)); overflow: hidden; }
    .hl-mood-fill { height: 100%; border-radius: 999px; background: var(--accent, #4f7cff); }
    .hl-mood-fill.neg { background: #e55353; }
    .hl-mood-base { position: absolute; top: -2px; bottom: -2px; width: 1px; background: rgba(128,128,128,.75); }
    .hl-mood-word { opacity: .72; text-align: right; }
    .hl-tag { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; background: rgba(79,124,255,.16); margin-right: 4px; }
    .hl-pre { margin: 0; padding: 10px; border-radius: 8px; background: rgba(0,0,0,.22); white-space: pre-wrap; word-break: break-word; max-height: 460px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.55; }
    /* 提示条：不透明底色 + 阴影，滚动时 sticky 悬浮也不会让下面的文字透上来。 */
    .hl-toast { position: sticky; top: 0; z-index: 20; box-sizing: border-box; display: none; gap: 8px; align-items: flex-start; padding: 8px 11px; border-radius: 8px; border: 1px solid var(--line-2, var(--border, rgba(128,128,128,.35))); background: var(--sheet, #f2f3f2); background: color-mix(in srgb, var(--accent, #4f7cff) 8%, var(--sheet, #f2f3f2)); color: var(--ink, inherit); font-size: 12.5px; line-height: 1.45; box-shadow: 0 10px 24px -16px var(--shadow-strong, rgba(0,0,0,.4)); overflow-wrap: anywhere; pointer-events: auto; }
    .hl-toast.show { display: flex; }
    .hl-toast.err { border-color: color-mix(in srgb, var(--danger, #b45950) 45%, transparent); background: var(--sheet, #f2f3f2); background: color-mix(in srgb, var(--danger, #b45950) 12%, var(--sheet, #f2f3f2)); color: var(--danger, #b45950); }
    .hl-toast .hl-x { margin-left: auto; flex: none; cursor: pointer; opacity: .75; border: 0; background: transparent; color: inherit; font-size: 12px; padding: 1px 4px; border-radius: 5px; }
    .hl-toast .hl-x:hover { opacity: 1; background: var(--sheet-2, rgba(128,128,128,.16)); }
    .hl-card > .hl-btn { align-self: flex-start; }
    .hl-btn:hover:not(:disabled) { background: var(--sheet-3, rgba(128,128,128,.2)); }
    .hl-btn:disabled { opacity: .55; cursor: progress; }
    .hl-btn.armed { background: var(--danger, #e55353); color: var(--on-accent, #fff); border-color: transparent; }
    .hl-btn.primary:hover:not(:disabled) { filter: brightness(1.08); }
    .hl-item > .hl-row { flex: 0 0 auto; justify-content: flex-end; }
    .hl-item > div:first-child { min-width: 0; flex: 1 1 220px; overflow-wrap: anywhere; }
    .hl-empty { padding: 14px 10px; text-align: center; border: 1px dashed var(--border, rgba(128,128,128,.3)); border-radius: 8px; font-size: 12px; opacity: .75; }
    .hl-count { font-size: 11px; opacity: .7; }
    .hl-trend { display: flex; flex-direction: column; gap: 2px; }
    .hl-trend svg { max-width: 100%; height: auto; color: inherit; }
    .hl-bridge { border: 1px solid var(--border, rgba(128,128,128,.2)); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 4px; }
    .hl-audit { border-top: 1px dashed var(--border, rgba(128,128,128,.25)); padding-top: 6px; }
    .hl-audit summary { cursor: pointer; font-size: 12px; }
    .hl-audit .hl-list { margin-top: 6px; font-size: 12px; }
    .hl-bridge-row { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
    .hl-bridge-name { opacity: .72; white-space: nowrap; }
    .hl-skel { height: 12px; border-radius: 6px; background: linear-gradient(90deg, rgba(128,128,128,.12), rgba(128,128,128,.26), rgba(128,128,128,.12)); background-size: 200% 100%; animation: hl-shimmer 1.2s linear infinite; }
    .hl-skel.w40 { width: 40%; } .hl-skel.w60 { width: 60%; } .hl-skel.w80 { width: 80%; }
    @keyframes hl-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
    .hl-tab:hover { background: rgba(128,128,128,.10); }
    .hl-tab:focus-visible, .hl-btn:focus-visible, .hl-input:focus-visible, .hl-select:focus-visible, .hl-textarea:focus-visible { outline: 2px solid var(--accent, #4f7cff); outline-offset: 1px; }
    /* 下拉框：外观与输入框同一套宿主令牌，弹层也跟随宿主明暗主题。 */
    .hl-select { appearance: none; padding-right: 30px; cursor: pointer; background-image: linear-gradient(45deg, transparent 50%, var(--ink-soft, currentColor) 50%), linear-gradient(135deg, var(--ink-soft, currentColor) 50%, transparent 50%); background-position: right 16px center, right 12px center; background-size: 4px 4px; background-repeat: no-repeat; }
    .hl-select:hover { border-color: var(--line-strong, var(--border, rgba(128,128,128,.5))); }
    .hl-select option { background: var(--sheet, #fff); color: var(--ink, #1b1b1f); }
    .hl-combo-list { position: fixed; z-index: 130; box-sizing: border-box; margin: 0; padding: 5px; max-width: min(480px, calc(100vw - 16px)); max-height: min(320px, 60vh); overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; background: var(--sheet, #fff); border: 1px solid var(--line, rgba(128,128,128,.3)); border-radius: 10px; box-shadow: 0 16px 40px -20px var(--shadow-strong, rgba(0,0,0,.45)); color: var(--ink, #1b1b1f); font: 13px/1.4 var(--sans, system-ui, sans-serif); }
    .hl-combo-list[hidden] { display: none; }
    .hl-combo-option { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 6px 10px; border-radius: 7px; white-space: nowrap; cursor: pointer; }
    .hl-combo-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .hl-combo-option.is-active { background: var(--sheet-2, rgba(128,128,128,.16)); }
    .hl-combo-option[aria-selected="true"] { font-weight: 600; }
    .hl-combo-option[aria-selected="true"]::after { content: ""; flex: none; width: 9px; height: 5px; margin-left: auto; border: solid var(--accent, var(--ink-dim, currentColor)); border-width: 0 0 1.5px 1.5px; transform: translateY(-2px) rotate(-45deg); }
    .hl-combo-option[aria-disabled="true"] { color: var(--ink-dim, rgba(128,128,128,.75)); cursor: default; }
    @media (prefers-color-scheme: dark) {
      .hl-select option { background: var(--sheet, #1e1e21); color: var(--ink, #eaeaec); }
    }
    @media (max-width: 720px) {
      .hl-grid { grid-template-columns: 1fr; }
      .hl-item { flex-direction: column; align-items: stretch; }
      .hl-item > .hl-row { justify-content: flex-start; }
      .hl-item > .hl-row > .hl-btn { flex: 1 1 auto; }
    }
    @media (prefers-reduced-motion: reduce) { .hl-skel { animation: none; } }
    /* 情景面板：配置项按场景分组，底部常驻应用条 */
    .hl-scene-card { gap: 10px; }
    .hl-scene-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .hl-scene-item { display: flex; gap: 10px; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; padding: 8px 0; border-top: 1px dashed var(--line, rgba(128,128,128,.2)); }
    .hl-scene-item:first-of-type { border-top: 0; }
    .hl-scene-label { flex: 1 1 240px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .hl-scene-item > .hl-input, .hl-scene-item > .hl-select, .hl-scene-item > .hl-textarea, .hl-scene-item > .hl-btn { flex: 0 1 220px; width: auto; min-width: 120px; }
    .hl-scene-foot { position: sticky; bottom: 0; z-index: 10; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--line, rgba(128,128,128,.3)); border-radius: 10px; background: var(--sheet, #fff); box-shadow: 0 -8px 24px -18px var(--shadow-strong, rgba(0,0,0,.4)); }
    .hl-scene-foot .hl-count { margin-right: auto; }
    .hl-scene-diff { border: 1px dashed var(--line, rgba(128,128,128,.3)); border-radius: 8px; padding: 8px 10px; }
    .hl-scene-diff summary { cursor: pointer; font-size: 12px; }
  `
  document.head.appendChild(style)
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

export function skeletonCard(lines = 3): HTMLDivElement {
  const card = el('div', 'hl-card')
  card.setAttribute('aria-hidden', 'true')
  card.append(el('div', 'hl-skel w40'))
  for (let i = 0; i < lines; i += 1) card.append(el('div', `hl-skel ${i % 2 === 0 ? 'w80' : 'w60'}`))
  return card
}

/** 给没有可见标签的控件补 aria-label / title（用 placeholder 或首个选项文案）。 */
export function a11yPass(root: HTMLElement): void {
  for (const node of root.querySelectorAll('input,select,textarea')) {
    const control = node as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    if (control.getAttribute('aria-label')) continue
    const textLike = control as HTMLInputElement | HTMLTextAreaElement
    const label = textLike.placeholder
      || (control.tagName === 'SELECT' ? (control as HTMLSelectElement).options[0]?.text : '')
      || ''
    if (!label) continue
    control.setAttribute('aria-label', label)
    if (!control.title) control.title = label
  }
}

let comboSeq = 0

/**
 * 把面板里的 .hl-select 换成跟随主题的自绘下拉列表：系统原生弹层改不了样式，
 * 夜间模式还会白底浅字。事件在 root 上做委托，重渲染后新出现的下拉自动生效；
 * signal 中止时清掉列表与监听。
 */
export function mountSelectDropdowns(root: HTMLElement, signal: AbortSignal): void {
  const doc = root.ownerDocument
  const win = doc.defaultView
  if (!win) return
  const box = el('div', 'hl-combo-list')
  box.id = `hl-combo-${++comboSeq}`
  box.setAttribute('role', 'listbox')
  box.hidden = true
  doc.body.appendChild(box)
  if (signal.aborted) { box.remove(); return }
  let field: HTMLSelectElement | null = null
  let rows: HTMLElement[] = []
  let active = -1

  const options = (): HTMLOptionElement[] => (field ? [...field.options] : [])
  const isPicker = (node: EventTarget | null): node is HTMLSelectElement =>
    node instanceof win.HTMLSelectElement && node.classList.contains('hl-select') && !node.disabled && !node.multiple && node.size <= 1

  const close = (): void => {
    if (field) {
      field.setAttribute('aria-expanded', 'false')
      field.removeAttribute('aria-activedescendant')
    }
    field = null
    rows = []
    active = -1
    box.hidden = true
    box.replaceChildren()
  }

  /** 贴在下拉框下面；下方放不下就翻到上面，左右夹在视口里。 */
  const place = (sel: HTMLSelectElement): void => {
    const rect = sel.getBoundingClientRect()
    box.style.minWidth = `${rect.width}px`
    box.style.left = `${Math.max(8, Math.min(rect.left, win.innerWidth - box.offsetWidth - 8))}px`
    const below = rect.bottom + 4
    const above = rect.top - 4 - box.offsetHeight
    box.style.top = `${below + box.offsetHeight > win.innerHeight - 8 && above > 8 ? above : below}px`
  }

  const mark = (index: number): void => {
    if (!rows.length) return
    active = (index + rows.length) % rows.length
    rows.forEach((row, i) => row.classList.toggle('is-active', i === active))
    const current = rows[active]
    if (current && field) {
      field.setAttribute('aria-activedescendant', current.id)
      current.scrollIntoView?.({ block: 'nearest' })
    }
  }

  /** 上下移动高亮，跳过禁用项，循环。 */
  const step = (by: number): void => {
    const list = options()
    for (let i = 1; i <= list.length; i += 1) {
      const next = ((active < 0 && by < 0 ? 0 : active) + by * i + list.length) % list.length
      if (!list[next]?.disabled) { mark(next); return }
    }
  }

  const open = (sel: HTMLSelectElement): void => {
    const list = [...sel.options]
    if (!list.length) return
    if (field && field !== sel) close()
    field = sel
    box.replaceChildren(...list.map((opt, index) => {
      const row = el('div', 'hl-combo-option')
      row.id = `${box.id}-${index}`
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(opt.selected))
      if (opt.disabled) row.setAttribute('aria-disabled', 'true')
      row.appendChild(el('span', 'hl-combo-label', opt.label || opt.text))
      return row
    }))
    rows = [...box.children] as HTMLElement[]
    box.hidden = false
    sel.setAttribute('aria-expanded', 'true')
    sel.setAttribute('aria-controls', box.id)
    place(sel)
    mark(Math.max(0, sel.selectedIndex))
  }

  const pick = (index: number): void => {
    const sel = field
    const opt = options()[index]
    if (!sel || !opt || opt.disabled) return
    close()
    if (sel.value === opt.value) return
    sel.value = opt.value
    sel.dispatchEvent(new win.Event('input', { bubbles: true }))
    sel.dispatchEvent(new win.Event('change', { bubbles: true }))
  }

  root.addEventListener('pointerdown', (event) => {
    const target = event.target
    if (!isPicker(target) || event.button !== 0) return
    event.preventDefault()
    target.focus()
    if (field === target) close()
    else open(target)
  }, { signal })

  root.addEventListener('keydown', (event) => {
    const target = event.target
    if (!isPicker(target)) return
    const opened = field === target
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      // 关着时保留原生行为：方向键直接改值；Alt+方向键才打开列表。
      if (!opened && !event.altKey) return
      event.preventDefault()
      if (opened) step(event.key === 'ArrowDown' ? 1 : -1)
      else open(target)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (opened && active >= 0) pick(active)
      else if (!opened) open(target)
    } else if (event.key === 'Escape' && opened) {
      // 只关列表，不连带关掉面板所在的窗口。
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'Tab') {
      close()
    } else if ((event.key === 'Home' || event.key === 'End') && opened) {
      event.preventDefault()
      mark(event.key === 'Home' ? 0 : rows.length - 1)
    }
  })

  box.addEventListener('pointerdown', (event) => {
    event.preventDefault()
    const row = (event.target as Element | null)?.closest<HTMLElement>('.hl-combo-option')
    if (row) pick(rows.indexOf(row))
  })

  box.addEventListener('pointermove', (event) => {
    const row = (event.target as Element | null)?.closest<HTMLElement>('.hl-combo-option')
    if (row && row.getAttribute('aria-disabled') !== 'true') mark(rows.indexOf(row))
  })

  doc.addEventListener('pointerdown', (event) => {
    if (!field || event.target === field || box.contains(event.target as Node)) return
    close()
  }, { signal, capture: true })

  doc.addEventListener('scroll', (event) => {
    if (field && !box.contains(event.target as Node)) close()
  }, { signal, capture: true, passive: true })

  win.addEventListener('resize', close, { signal })
  win.addEventListener('blur', close, { signal })

  // 面板重渲染会把下拉框换掉：原来的框不在了就收起列表。
  const observer = typeof win.MutationObserver === 'function'
    ? new win.MutationObserver(() => { if (field && !field.isConnected) close() })
    : null
  observer?.observe(root, { childList: true, subtree: true })

  signal.addEventListener('abort', () => { observer?.disconnect(); box.remove() }, { once: true })
}
