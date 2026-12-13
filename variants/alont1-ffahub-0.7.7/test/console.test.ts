import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

import { JSDOM } from 'jsdom'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')

test('控制台 bundle 能挂载 feeling 卡片', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = window
  globals.document = window.document
  globals.HTMLElement = window.HTMLElement
  globals.Node = window.Node
  globals.Blob = window.Blob
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.confirm = () => true

  const mk = (tag: string, cls?: string, text?: string): HTMLElement => {
    const node = window.document.createElement(tag)
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }
  const sheet = { el: mk('div'), body: mk('div'), note: mk('div'), desc: mk('div') }
  sheet.el.appendChild(sheet.body)
  const root = window.document.getElementById('root')!
  const overview = {
    preset: 'custom',
    rpBoostBuiltin: true,
    compactTools: true,
    lifeProfile: 'default',
    lifeSummary: '',
    enabledModules: [{ id: 'feeling', label: '内在情绪' }],
    affinity: {
      favoredId: null,
      people: [{
        id: '123', score: 50, tier: '熟人', msgs: 3, isFavored: false, callAs: '老哥',
        tags: ['打瓦'], avoid: '', gap: null, lastAt: '', emotions: [],
      }],
      groups: [],
    },
    pulse: {
      energy: { percent: 72, label: '精神不错', cue: '' },
      mood: { mood: '开心', level: 3, max: 5, reason: '被夸了', leftMinutes: 60 },
      notes: [{ id: 'n1', text: '晚点问', at: Date.now(), expiresAt: Date.now() + 3_600_000, remainingMs: 3_600_000 }],
      obsessions: [{ id: 'o1', text: '奶茶', at: Date.now(), expiresAt: Date.now() + 86_400_000, remainingMs: 86_400_000 }],
      milestones: [], upcoming: [], weekRhythm: '',
    },
    feeling: {
      tone: { word: '心慌', hint: '怕说错，会往回缩。' },
      axes: [
        { k: 'trust', n: '信任', v: 0.15, base: 0.15, dev: 0, word: '平常', layer: 'mood', negative: false },
        { k: 'sadness', n: '难过', v: 0.62, base: 0.05, dev: 0.57, word: '很强', layer: 'mood', negative: true },
      ],
      pad: { valence: -0.3, arousal: 0.2, dominance: -0.4 },
      mix: '',
      notes: [{ at: new Date().toISOString(), why: '被一句话戳到' }],
      rum: null,
      hist: [
        [Date.now() - 7_200_000, 0.2, 0.1],
        [Date.now() - 3_600_000, -0.1, 0.2],
        [Date.now(), -0.3, 0.2],
      ],
      links: [{ at: new Date().toISOString(), kind: 'affinity→feeling', detail: '交情 -2 → sadness +0.33' }],
      bridge: {
        promptMode: 'axes',
        tone: '心慌',
        pulseLabel: '有点焦虑',
        lifeTone: '有点焦虑',
        energyPoints: -4,
        affinityWeight: 1.08,
        rhythmFactor: 0.62,
        lowMood: true,
        rumination: false,
        enabled: {
          bridgePulse: true, affinityBridge: true, lifeBridge: true, energyBridge: true,
          affinityBias: true, personEmotionBridge: true, rhythmBridge: true,
        },
      },
    },
    custom: { rpBoostMode: 'append', customPrompt: '', modules: [] },
  }
  const ctx = {
    pageId: 'test',
    panelId: 'studio',
    language: 'zh',
    root,
    signal: new AbortController().signal,
    own: (value: unknown) => value,
    async invoke(method: string) {
      return method === 'overview' ? overview : { message: 'ok' }
    },
    ui: {
      sheet: () => sheet,
      rowbar: () => mk('div'),
      pill: (text: string) => mk('span', '', text),
      placeholder: (text: string) => mk('div', '', text),
      msgline: (text: string) => mk('div', '', text),
    },
  }

  const mod = await import(pathToFileURL(join(packageDir, 'dist/console.js')).href) as {
    default: { panels: { studio: { mount: (context: unknown) => void } } }
  }
  mod.default.panels.studio.mount(ctx)
  await new Promise((resolve) => setTimeout(resolve, 300))

  const text = root.textContent ?? ''
  assert.match(text, /内在情绪/)
  assert.match(text, /心慌/)
  assert.match(text, /难过/)
  assert.match(text, /很强/)
  assert.match(text, /被一句话戳到/)
  assert.match(text, /清除心境/)
  assert.match(text, /记下心头好/)
  assert.match(text, /记下小纸条/)
  // 深度联动：联动状态、手动拨轴、联动日志都要挂出来
  assert.match(text, /联动（提示词：只留内在情绪）/)
  assert.match(text, /→ 心境余韵/)
  assert.match(text, /有点焦虑/)
  assert.match(text, /手动拨一下/)
  assert.match(text, /联动日志（最近 1 条）/)
  assert.match(text, /affinity→feeling/)

  const buttons = () => Array.from(root.querySelectorAll('button')) as HTMLButtonElement[]
  buttons().find((button) => button.textContent?.includes('关系 / 日子'))?.click()
  const relationText = root.textContent ?? ''
  assert.match(relationText, /新增此人/)
  assert.match(relationText, /新增群氛围/)
  assert.match(relationText, /设分/)

  buttons().find((button) => button.textContent === '编辑')?.click()
  const editText = root.textContent ?? ''
  assert.match(editText, /编辑：123/)
  assert.match(editText, /保存修改/)
  assert.match(editText, /取消编辑/)
  assert.match(editText, /删除此人/)
  assert.match(editText, /记一条情绪/)
  assert.match(editText, /清空情绪/)
})
