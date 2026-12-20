/**
 * 数据集合（#60）在工坊：共享校验器给出同一份归一化声明，preview 只读声明
 * 并展示有效上限（包只能降低），不读存档、不执行任何操作。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COLLECTION_HARD_LIMITS,
  validatePack,
  type PackFile,
} from 'humanlike-playbook-schema'
import { WORKSHOP_IMPLEMENTATIONS } from '../src/implementations.ts'
import { previewPack } from '../src/preview.ts'
import { schemaText } from '../src/schema.ts'

const files = (collections: string): PackFile[] => [
  {
    path: 'playbook.yaml',
    text: [
      'id: collection-pack',
      "version: '0.1.0'",
      'schemaVersion: 1',
      'hostApi: 6',
      'modules: [modules/m1/module.yaml]',
      '',
    ].join('\n'),
  },
  {
    path: 'modules/m1/module.yaml',
    text: [
      'id: m1',
      'when: always',
      'unless: []',
      'inject: [turn_event]',
      'prompt: modules/m1/prompt.md',
      collections,
      '',
    ].join('\n'),
  },
  { path: 'modules/m1/prompt.md', text: '集合模块。\n' },
]

const good = [
  'collections:',
  '  - name: notes',
  '    label: 笔记',
  '    fields:',
  '      - {name: title, type: string, required: true, maxLength: 40}',
  '      - {name: score, type: number, min: 0, max: 10}',
  '      - {name: mood, type: enum, values: [calm, tired]}',
  '    operations: [add, list]',
  '    panel: false',
  '    retentionDays: 7',
  '    limits: {maxRows: 5, maxPageSize: 3}',
].join('\n')

test('预览：集合声明、字段、操作、面板可见性、保留期与有效上限都在', () => {
  const preview = previewPack(files(good), { triggers: new Set(['always']) })
  assert.equal(preview.ok, true, preview.ok ? '' : JSON.stringify(preview.issues))
  if (!preview.ok) return
  const collection = preview.collections[0]
  assert.ok(collection !== undefined)
  assert.equal(collection.moduleId, 'm1')
  assert.equal(collection.name, 'notes')
  assert.equal(collection.label, '笔记')
  assert.deepEqual(collection.operations, ['add', 'list'])
  assert.equal(collection.panel, false)
  assert.equal(collection.retentionDays, 7)
  assert.deepEqual(
    collection.fields.map((field) => [field.name, field.type, field.required]),
    [
      ['title', 'string', true],
      ['score', 'number', false],
      ['mood', 'enum', false],
    ],
  )
  assert.equal(collection.fields[0]?.maxLength, 40)
  assert.deepEqual(collection.fields[2]?.values, ['calm', 'tired'])
  // 包只能降低：声明两项，其余仍是硬上限。
  assert.equal(collection.limits.maxRows, 5)
  assert.equal(collection.limits.maxPageSize, 3)
  assert.equal(collection.limits.maxTotalBytes, COLLECTION_HARD_LIMITS.maxTotalBytes)
  // 目录文字也带集合摘要。
  assert.match(preview.baseline.catalog.text, /collections: notes\(3 字段/)
})

test('非法声明被共享校验器按 E_COLLECTION_* 拒绝', () => {
  const cases: Array<{ name: string; yaml: string[]; code: string }> = [
    {
      name: 'fields 为空',
      yaml: ['collections:', '  - name: notes', '    fields: []'],
      code: 'E_COLLECTION_SHAPE',
    },
    {
      name: '未知字段键',
      yaml: ['collections:', '  - name: notes', '    fields:', '      - {name: title, type: string, index: true}'],
      code: 'E_COLLECTION_FIELD',
    },
    {
      name: '未知上限键',
      yaml: ['collections:', '  - name: notes', '    fields:', '      - {name: title, type: string}', '    limits: {maxFiles: 1}'],
      code: 'E_COLLECTION_LIMIT',
    },
    {
      name: '上限高于硬上限',
      yaml: [
        'collections:',
        '  - name: notes',
        '    fields:',
        '      - {name: title, type: string}',
        `    limits: {maxRows: ${COLLECTION_HARD_LIMITS.maxRows + 1}}`,
      ],
      code: 'E_COLLECTION_LIMIT',
    },
    {
      name: '未知操作',
      yaml: ['collections:', '  - name: notes', '    fields:', '      - {name: title, type: string}', '    operations: [drop]'],
      code: 'E_COLLECTION_OP',
    },
  ]
  for (const item of cases) {
    const result = validatePack({ files: files(item.yaml.join('\n')) }, { implementations: WORKSHOP_IMPLEMENTATIONS })
    assert.equal(result.ok, false, item.name)
    if (result.ok) continue
    assert.ok(
      result.issues.some((issue) => issue.code === item.code),
      `${item.name}：期望 ${item.code}，得到 ${result.issues.map((issue) => issue.code).join(',')}`,
    )
  }
})

test('工坊 schema 文本列出集合错误码与入口说明', () => {
  const text = schemaText()
  for (const code of [
    'E_COLLECTION_SHAPE',
    'E_COLLECTION_NAME',
    'E_DUP_COLLECTION_NAME',
    'E_COLLECTION_FIELD',
    'E_COLLECTION_TYPE',
    'E_COLLECTION_OP',
    'E_COLLECTION_LIMIT',
    'E_COLLECTION_VALUE',
    'E_COLLECTION_ACTION',
  ]) {
    assert.ok(text.includes(code), code)
  }
  assert.match(text, /数据集合（collections）/)
  assert.match(text, /不开放任意文件读写、SQL/)
})
