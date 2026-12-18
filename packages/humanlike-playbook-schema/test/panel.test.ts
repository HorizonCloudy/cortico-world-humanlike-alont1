/** 面板默认值解析：壳判定模块开关的缺省值就靠它。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { panelDefaults } from '../src/index.ts'

const PANEL = 'panel/fields.yaml'

test('panelDefaults：读出每个字段的 default，保留原类型', () => {
  const files = new Map([
    [
      PANEL,
      [
        'real.enabled:',
        '  type: boolean',
        '  default: false',
        'voice.enabled:',
        '  type: boolean',
        '  default: true',
        'volume:',
        '  type: number',
        '  default: 3',
        'mode:',
        '  type: enum',
        '  values: [a, b]',
        '  default: a',
      ].join('\n'),
    ],
  ])
  assert.deepEqual(
    [...panelDefaults(files, PANEL)],
    [
      ['real.enabled', false],
      ['voice.enabled', true],
      ['volume', 3],
      ['mode', 'a'],
    ],
  )
})

test('panelDefaults：没有面板、没有文件、坏 YAML 或形状不对时返回空表', () => {
  assert.equal(panelDefaults(new Map(), undefined).size, 0)
  assert.equal(panelDefaults(new Map(), PANEL).size, 0, '文件不存在')
  assert.equal(panelDefaults(new Map([[PANEL, 'a: [unclosed']]), PANEL).size, 0, '坏 YAML')
  assert.equal(panelDefaults(new Map([[PANEL, '- 1\n- 2']]), PANEL).size, 0, '不是对象')
  assert.equal(panelDefaults(new Map([[PANEL, 'a.enabled: true']]), PANEL).size, 0, '字段不是对象')
})
