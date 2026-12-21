/**
 * 面板读取绑定：类型 / 范围 / 默认值解析，以及 {{panel.key}} 模板渲染。
 * 纯函数，不读磁盘。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  renderPanelTemplate,
  resolvePanelReads,
  resolvePanelValue,
} from '../src/index.ts'
import {
  PANEL_TEMPLATE_VALUE_MAX,
  panelTemplateKeys,
  panelValueText,
} from '../src/reads.ts'
import type { PanelSpecs } from '../src/reads.ts'

const specs: PanelSpecs = {
  'flag.on': { type: 'boolean', default: true },
  'name.text': { type: 'string', default: '默认' },
  'level.count': { type: 'number', default: 3, min: 1, max: 5 },
  'scene.mode': { type: 'enum', default: 'daily', values: ['daily', 'roleplay'] },
}

test('resolvePanelValue：存的值合法就用它，缺失/类型不对/越界都回默认值', () => {
  assert.deepEqual(resolvePanelValue('flag.on', specs['flag.on'], { 'flag.on': false }), {
    key: 'flag.on',
    value: false,
    usedDefault: false,
  })
  assert.deepEqual(resolvePanelValue('flag.on', specs['flag.on'], {}), {
    key: 'flag.on',
    value: true,
    usedDefault: true,
  })
  // 类型不对：字符串冒充布尔。
  assert.equal(resolvePanelValue('flag.on', specs['flag.on'], { 'flag.on': 'yes' }).value, true)
  assert.equal(resolvePanelValue('flag.on', specs['flag.on'], { 'flag.on': 'yes' }).usedDefault, true)
  // 数字夹到范围。
  assert.equal(resolvePanelValue('level.count', specs['level.count'], { 'level.count': 99 }).value, 5)
  assert.equal(resolvePanelValue('level.count', specs['level.count'], { 'level.count': 0 }).value, 1)
  // 枚举外的值回默认。
  assert.equal(resolvePanelValue('scene.mode', specs['scene.mode'], { 'scene.mode': 'ghost' }).value, 'daily')
  // 没有字段声明的键：原样带回。
  assert.deepEqual(resolvePanelValue('extra.key', undefined, { 'extra.key': 7 }), {
    key: 'extra.key',
    value: 7,
    usedDefault: false,
  })
})

test('resolvePanelReads：按声明顺序解析全部键', () => {
  assert.deepEqual(
    resolvePanelReads(['name.text', 'flag.on', 'missing.key'], specs, { 'flag.on': false }),
    { 'name.text': '默认', 'flag.on': false, 'missing.key': undefined },
  )
})

test('resolvePanelReads：__proto__ 键不写进结果，也不改结果对象的原型', () => {
  const stored = JSON.parse('{"__proto__": {"polluted": true}, "a.__proto__": 1, "ok": 2}') as Record<
    string,
    unknown
  >
  const out = resolvePanelReads(['__proto__', 'a.__proto__', 'ok'], {}, stored)
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined)
  assert.equal(Object.hasOwn(out, '__proto__'), false)
  assert.equal(out['ok'], 2)
})

test('renderPanelTemplate：单行化、限长、未知键原样保留', () => {
  assert.equal(
    renderPanelTemplate('场景：{{panel.scene.mode}}', { 'scene.mode': 'daily' }),
    '场景：daily',
  )
  const multiline = renderPanelTemplate('X{{panel.name.text}}Y', { 'name.text': 'a\nb\tc  d' })
  assert.equal(multiline, 'Xa b c dY')
  assert.equal(panelValueText('x'.repeat(PANEL_TEMPLATE_VALUE_MAX + 10)).length, PANEL_TEMPLATE_VALUE_MAX)
  assert.match(panelValueText('x'.repeat(PANEL_TEMPLATE_VALUE_MAX + 10)), /…$/)

  assert.equal(renderPanelTemplate('{{panel.ghost}}', {}), '{{panel.ghost}}')
  assert.deepEqual(panelTemplateKeys('{{panel.a.b}} {{panel.a.b}} {{ panel.c }}'), ['a.b', 'c'])

  // 每个替换值限长，但整段正文不截断：长正文只含一个占位符时正文原样保留。
  const long = renderPanelTemplate('{{panel.name.text}}', { 'name.text': 'y'.repeat(100) }, { valueMax: 20 })
  assert.equal(long.length, 20)
  assert.match(long, /…$/)
  const body = '正文'.repeat(3000)
  assert.equal(renderPanelTemplate(`${body}{{panel.name.text}}`, { 'name.text': 'v' }), `${body}v`)
})

test('panelValueText 按码点截断：不切出半个 emoji', () => {
  const cut = panelValueText(`${'a'.repeat(198)}😀xyz`, 200)
  assert.equal([...cut].length, 200)
  assert.equal(cut.endsWith('…'), true)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false, '不留孤立高位代理')
  const emoji = panelValueText('😀'.repeat(201), 200)
  assert.equal([...emoji].filter((ch) => ch === '😀').length, 199)
  assert.equal(panelValueText('😀'.repeat(200), 200), '😀'.repeat(200), '刚好到上限不截')
})
