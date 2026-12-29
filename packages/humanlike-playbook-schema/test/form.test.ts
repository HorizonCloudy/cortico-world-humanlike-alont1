/**
 * 表单模型：YAML Document 往返保真、坏输入拒绝、字段表从 schema 派生、字段校验与内容哈希。
 *
 * 断言只看外部行为：给出的文本与改动进，读回的文本与字段出。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  FORM_ERROR_CODES,
  INJECTION_CHANNELS,
  MAX_FILE_BYTES,
  MODULE_FORM_SECTION,
  PACK_META_FIELDS,
  ROOT_FORM_SECTION,
  TRIGGER_VOCABULARY,
  applyFormEdits,
  applyNodeEdits,
  applySourceEdits,
  buildFormModel,
  formFieldSpec,
  packContentHash,
  previewFormEdits,
  validateFormValue,
} from '../src/index.ts'
import type { FormFieldSpec, ImplementationInfo, PackFile } from '../src/index.ts'
import { minimalPackFiles } from '../src/samples.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const rootSpec = (key: string): FormFieldSpec => {
  const spec = formFieldSpec('playbook.yaml', key)
  assert.ok(spec, `包根字段 ${key} 应在表里`)
  return spec
}

const moduleSpec = (key: string): FormFieldSpec => {
  const spec = formFieldSpec('modules/a/module.yaml', key)
  assert.ok(spec, `模块字段 ${key} 应在表里`)
  return spec
}

const ANNOTATED_ROOT = [
  '# 顶部注释：包说明',
  'id: demo # 行内注释：id',
  "version: '0.1.0'",
  'schemaVersion: 2',
  'hostApi: 6',
  'modules: # 模块列表',
  '  - modules/a/module.yaml # 引用 a',
  'x-unknown:',
  '  keep: me',
  'author: ""',
  '# 尾部注释',
  '',
].join('\n')

const annotatedFiles = (): PackFile[] => [
  { path: 'playbook.yaml', text: ANNOTATED_ROOT },
  { path: 'modules/a/module.yaml', text: 'id: a\nwhen: [always]\ninject: [static_prefix]\nprompt: modules/a/prompt.md\ntools: []\n' },
  { path: 'modules/a/prompt.md', text: 'hi\n' },
]

const byPath = (files: readonly PackFile[], path: string): string => {
  const found = files.find((file) => file.path === path)
  assert.ok(found, `${path} 应存在`)
  return found.text
}

/* ── 往返保真 ─────────────────────────────────────────────────── */

test('往返保真：改一个字段，注释、键序、未知字段与其它值都不动', () => {
  const files = annotatedFiles()
  const applied = applyFormEdits(files, [
    { file: 'playbook.yaml', key: 'version', value: '1.2.3' },
    { file: 'playbook.yaml', key: 'author', value: ['HorizonCloudy'] },
    { file: 'playbook.yaml', key: 'modules', value: ['modules/a/module.yaml', 'modules/b/module.yaml'] },
  ])
  assert.equal(applied.ok, true, applied.ok ? '' : JSON.stringify(applied.problems))
  if (!applied.ok) return

  const text = byPath(applied.files, 'playbook.yaml')
  for (const comment of [
    '# 顶部注释：包说明',
    '# 行内注释：id',
    '# 模块列表',
    '# 引用 a',
    '# 尾部注释',
  ]) {
    assert.ok(text.includes(comment), `注释应保留：${comment}\n${text}`)
  }
  // 键序不变（新键追加在末尾）。
  const keys = [...text.matchAll(/^([A-Za-z0-9_][A-Za-z0-9_.-]*):/gm)].map((match) => match[1])
  assert.deepEqual(keys, ['id', 'version', 'schemaVersion', 'hostApi', 'modules', 'x-unknown', 'author'])

  // parse → form → serialize → parse：读回的值与预期完全一致。
  const expected = {
    ...(parseYaml(ANNOTATED_ROOT) as Record<string, unknown>),
    version: '1.2.3',
    author: 'HorizonCloudy',
    modules: ['modules/a/module.yaml', 'modules/b/module.yaml'],
  }
  assert.deepEqual(parseYaml(text), expected)

  // 未改动的文件逐字节原样。
  assert.equal(byPath(applied.files, 'modules/a/module.yaml'), byPath(files, 'modules/a/module.yaml'))
})

test('表单、节点和源码修改优先级都保留备注的原文字节，长编号不丢精度', () => {
  const file = 'modules/lookup/module.yaml'
  const text = [
    'priority: 10  # 生效顺序',
    'x-note: {flows: [a,b], callers: [hi]}   # 保持间距',
    'x-ref: 9007199254740993 # 外部编号',
    '',
  ].join('\r\n')
  const files = [{ path: file, text }]
  const model = buildFormModel(files)
  const ref = model.sections[0]?.uncovered.find(item => item.key === 'x-ref')
  assert.equal(ref?.valueText, '9007199254740993')
  assert.match(ref?.label ?? '', /备注/)
  const change = { file, op: 'set', path: ['priority'], value: 15 } as const
  for (const result of [
    applyFormEdits(files, [{ file, key: 'priority', value: 15 }]),
    applyNodeEdits(files, [change]),
    applySourceEdits(files, [change]),
  ]) {
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.files[0]?.text, text.replace('priority: 10', 'priority: 15'))
  }
  const changedNote = [{ path: file, text: text.replace('9007199254740993', '9007199254740992') }]
  assert.notEqual(packContentHash(files), packContentHash(changedNote))
})

test('新增字段时，末行没有换行的备注不会吞掉新增字段，未改的注释与缩进不变', () => {
  const file = 'modules/lookup/module.yaml'
  const text = '# 头注释\r\nid: lookup\r\n# 说明\r\nx-note: 9007199254740993  # 外部编号'
  const result = applyFormEdits([{ path: file, text }], [{ file, key: 'priority', value: 15 }])
  assert.ok(result.ok, JSON.stringify(result))
  assert.equal(result.files[0]?.text, text + '\r\npriority: 15')
})

test('删除没有值的未知键也保留下一条独立注释，别名失效或成环时给出错误', () => {
  const file = 'modules/lookup/module.yaml'
  const remove = (text: string) => applySourceEdits([{ path: file, text }], [{ file, op: 'remove', path: ['flowz'] }])
  const original = 'flowz: # 删除\n# 保留\nx-note: keep\n'
  const result = remove(original)
  assert.ok(result.ok)
  assert.equal(result.files[0]?.text, '# 保留\nx-note: keep\n')
  assert.equal(remove('flowz: &anchor example\nx-note: *anchor\n').ok, false)
  const text = 'priority: 10\nflowz: []\nx-note: &loop [*loop]\n'
  const files = [{ path: file, text }]
  assert.equal(remove(text).ok, false)
  assert.equal(applyFormEdits(files, [{ file, key: 'priority', value: 15 }]).ok, false)
  assert.equal(applyNodeEdits(files, [{ file, op: 'set', path: ['priority'], value: 15 }]).ok, false)
})

test('往返保真：空改动返回逐字节原文', () => {
  const files = annotatedFiles()
  const applied = applyFormEdits(files, [])
  assert.equal(applied.ok, true)
  if (!applied.ok) return
  assert.equal(byPath(applied.files, 'playbook.yaml'), ANNOTATED_ROOT)
})

test('往返保真：列表就地改，未改元素的注释保留', () => {
  const files = [{ path: 'playbook.yaml', text: 'modules:\n  - a.yaml # 甲\n  - b.yaml # 乙\n' }]
  const applied = applyFormEdits(files, [
    { file: 'playbook.yaml', key: 'modules', value: ['a.yaml', 'c.yaml'] },
  ])
  assert.equal(applied.ok, true, applied.ok ? '' : JSON.stringify(applied.problems))
  if (!applied.ok) return
  const text = byPath(applied.files, 'playbook.yaml')
  assert.match(text, /- a\.yaml # 甲/)
  assert.match(text, /- c\.yaml/)
})

/* ── 坏输入 ───────────────────────────────────────────────────── */

test('坏 YAML：共享校验器给出 E_FORM_YAML', () => {
  const applied = applyFormEdits([{ path: 'playbook.yaml', text: 'id: [unclosed\n' }], [
    { file: 'playbook.yaml', key: 'id', value: 'demo' },
  ])
  assert.equal(applied.ok, false)
  if (applied.ok) return
  assert.equal(applied.problems[0]?.code, FORM_ERROR_CODES.YAML)
})

test('重复键：E_FORM_DUP_KEY（嵌套也抓）', () => {
  const top = applyFormEdits([{ path: 'playbook.yaml', text: 'id: a\nid: b\n' }], [
    { file: 'playbook.yaml', key: 'version', value: '1.0.0' },
  ])
  assert.equal(top.ok, false)
  if (!top.ok) assert.equal(top.problems[0]?.code, FORM_ERROR_CODES.DUP_KEY)

  const nested = applyFormEdits(
    [{ path: 'playbook.yaml', text: 'x:\n  a: 1\n  a: 2\n' }],
    [{ file: 'playbook.yaml', key: 'version', value: '1.0.0' }],
  )
  assert.equal(nested.ok, false)
  if (!nested.ok) assert.equal(nested.problems[0]?.code, FORM_ERROR_CODES.DUP_KEY)
})

test('超上限：单个文件超过 MAX_FILE_BYTES 由 E_FORM_LIMIT 拒绝', () => {
  const huge = `id: demo\nnote: ${'a'.repeat(MAX_FILE_BYTES)}\n`
  const applied = applyFormEdits([{ path: 'playbook.yaml', text: huge }], [
    { file: 'playbook.yaml', key: 'version', value: '1.0.0' },
  ])
  assert.equal(applied.ok, false)
  if (!applied.ok) assert.equal(applied.problems[0]?.code, FORM_ERROR_CODES.LIMIT)
})

test('普通模式不支持的形状：布尔树 when 不被列表覆盖', () => {
  const files = [
    {
      path: 'modules/a/module.yaml',
      text: 'id: a\nwhen: { all: [always], none: [quoted_only] }\ninject: [turn_event]\nprompt: p.md\ntools: []\n',
    },
  ]
  const applied = applyFormEdits(files, [
    { file: 'modules/a/module.yaml', key: 'when', value: ['always'] },
  ])
  assert.equal(applied.ok, false)
  if (!applied.ok) assert.equal(applied.problems[0]?.code, FORM_ERROR_CODES.TYPE)
})

/* ── 字段表从 schema 派生 ─────────────────────────────────────── */

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/validate.ts'), 'utf8')

function functionBody(start: string, end: string): string {
  const from = source.indexOf(`function ${start}`)
  const to = source.indexOf(`function ${end}`, from + 1)
  assert.ok(from >= 0 && to > from, `找不到 ${start} … ${end}`)
  return source.slice(from, to)
}

const keysOf = (body: string, pattern: RegExp): Set<string> =>
  new Set([...body.matchAll(pattern)].map((match) => match[1] ?? '').filter((key) => key !== ''))

test('字段表从 schema 派生：validate.ts 出现的顶层键都有表项', () => {
  // RootInfo 的成员不是清单键：它们是 validateRoot 的返回值。
  const rootInfoProps = new Set(['playbook', 'modulePaths', 'panelKeys', 'codeFiles', 'scriptFiles', 'uiFiles'])
  const rootBody = functionBody('validateRoot', 'validatePack')
  const rootDerivation = functionBody('readRootDerivation', 'validateRoot')
  const rootKeys = new Set([
    ...[...keysOf(rootBody, /\broot\.([A-Za-z_][A-Za-z0-9_]*)/g)].filter((key) => !rootInfoProps.has(key)),
    ...keysOf(rootDerivation, /\broot\['([^']+)'\]/g),
  ])

  const tableKeys = new Set(ROOT_FORM_SECTION.groups.flatMap((group) => group.fields.map((item) => item.key)))
  for (const key of rootKeys) {
    assert.ok(tableKeys.has(key), `validate.ts 读了 root.${key}，表单表里却没有`)
  }
  // 反向：表里不许有 validate.ts 已经不读的陈旧项（元信息字段是动态读取，单独核）。
  const metaKeys = new Set<string>(PACK_META_FIELDS.map((meta) => meta.key))
  for (const key of tableKeys) {
    assert.ok(rootKeys.has(key) || metaKeys.has(key), `表单表里的 ${key} 在 validate.ts 里已经不存在`)
  }

  const moduleBody = functionBody('validateModules', 'validateIdList')
  const moduleKeys = keysOf(moduleBody, /\bdoc\.([A-Za-z_][A-Za-z0-9_]*)/g)
  const moduleTable = new Set(MODULE_FORM_SECTION.groups.flatMap((group) => group.fields.map((item) => item.key)))
  assert.deepEqual([...moduleKeys].sort(), [...moduleTable].sort())
})

test('字段表从 schema 派生：封闭词表跟着共享常量走', () => {
  assert.deepEqual([...(moduleSpec('when').itemEnum ?? [])], [...TRIGGER_VOCABULARY])
  assert.deepEqual([...(moduleSpec('inject').itemEnum ?? [])], [...INJECTION_CHANNELS])
  for (const meta of PACK_META_FIELDS) {
    assert.ok(formFieldSpec('playbook.yaml', meta.key), `元信息字段 ${meta.key} 应自动进表`)
  }
})

/* ── 字段校验 ─────────────────────────────────────────────────── */

test('字段校验：必填、封闭取值、正则、范围、路径与列表项数', () => {
  assert.equal(validateFormValue(moduleSpec('when'), undefined)?.code, FORM_ERROR_CODES.REQUIRED)
  assert.equal(validateFormValue(moduleSpec('when'), [])?.code, FORM_ERROR_CODES.REQUIRED)
  assert.equal(validateFormValue(moduleSpec('when'), ['bogus'])?.code, FORM_ERROR_CODES.ENUM)
  assert.equal(validateFormValue(moduleSpec('when'), ['always']), undefined)

  assert.equal(validateFormValue(rootSpec('id'), 'BAD ID')?.code, FORM_ERROR_CODES.PATTERN)
  assert.equal(validateFormValue(rootSpec('id'), 'good-id'), undefined)
  assert.equal(validateFormValue(rootSpec('schemaVersion'), 0)?.code, FORM_ERROR_CODES.RANGE)
  assert.equal(validateFormValue(rootSpec('schemaVersion'), 1)?.code, FORM_ERROR_CODES.RANGE)
  assert.equal(validateFormValue(rootSpec('schemaVersion'), 1.5)?.code, FORM_ERROR_CODES.TYPE)
  assert.equal(validateFormValue(rootSpec('modules'), [])?.code, FORM_ERROR_CODES.REQUIRED)
  assert.equal(validateFormValue(rootSpec('modules'), ['../x.yaml'])?.code, FORM_ERROR_CODES.PATH)
  assert.equal(validateFormValue(rootSpec('modules'), ['modules/x/module.yaml']), undefined)

  const author = rootSpec('author')
  assert.equal(
    validateFormValue(author, Array.from({ length: 33 }, (_, index) => `a${index}`))?.code,
    FORM_ERROR_CODES.ITEMS,
  )
  assert.equal(validateFormValue(author, ['HorizonCloudy']), undefined)
})

/* ── 模型 ─────────────────────────────────────────────────────── */

test('模型：根清单与模块分节，值、默认值与未覆盖字段都在', () => {
  const files = [
    ...minimalPackFiles(),
    { path: 'playbook.yaml', text: `${minimalPackFiles()[0]?.text ?? ''}x-note: hi\n` },
  ]
  const model = buildFormModel(files)
  assert.deepEqual(model.sections.map((section) => section.file), [
    'playbook.yaml',
    'modules/lookup/module.yaml',
  ])

  const root = model.sections[0]
  assert.ok(root)
  assert.equal(root.problem, undefined)
  const rootFields = root.groups.flatMap((group) => group.fields)
  assert.deepEqual(rootFields.find((item) => item.key === 'modules')?.value, [
    'modules/lookup/module.yaml',
  ])
  assert.equal(rootFields.find((item) => item.key === 'schemaVersion')?.default, 2)
  assert.equal(rootFields.find((item) => item.key === 'hostApi')?.value, '6')
  assert.ok(root.uncovered.some((item) => item.key === 'x-note' && item.reason === 'unknown'))

  const module = model.sections[1]
  assert.ok(module)
  const moduleFields = module.groups.flatMap((group) => group.fields)
  assert.deepEqual(moduleFields.find((item) => item.key === 'when')?.value, ['direct_request'])
  assert.ok(module.uncovered.some((item) => item.key === 'tools' && item.reason === 'advanced'))
})

test('模型：坏 YAML 的文件带 problem，不抛异常', () => {
  const model = buildFormModel([{ path: 'playbook.yaml', text: 'id: [unclosed\n' }])
  assert.equal(model.sections.length, 1)
  assert.equal(model.sections[0]?.problem?.code, FORM_ERROR_CODES.YAML)
  assert.deepEqual(model.sections[0]?.groups, [])
})

/* ── 预览与哈希 ───────────────────────────────────────────────── */

test('预览只在内存：返回改动文件与校验问题，原数组不变', () => {
  const files = minimalPackFiles()
  const snapshot = JSON.stringify(files)

  const good = previewFormEdits(files, [{ file: 'playbook.yaml', key: 'version', value: '0.2.0' }], {
    implementations: registry,
  })
  assert.equal(good.ok, true, JSON.stringify(good.issues))
  assert.equal(good.changed.length, 1)
  assert.equal((parseYaml(good.changed[0]?.text ?? '') as { version?: string }).version, '0.2.0')

  const broken = previewFormEdits(
    files,
    [{ file: 'playbook.yaml', key: 'panel', value: 'panel/missing.yaml' }],
    { implementations: registry },
  )
  assert.equal(broken.ok, false)
  assert.ok(broken.issues.some((issue) => issue.code === 'E_REF_MISSING'))

  const invalid = previewFormEdits(files, [{ file: 'playbook.yaml', key: 'id', value: 'BAD ID' }], {
    implementations: registry,
  })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.problems[0]?.code, FORM_ERROR_CODES.PATTERN)

  assert.equal(JSON.stringify(files), snapshot)
})

test('内容哈希：与文件顺序无关，对任何字节变化敏感', () => {
  const files = minimalPackFiles()
  assert.equal(packContentHash(files), packContentHash([...files].reverse()))
  const changed = files.map((file) =>
    file.path === 'playbook.yaml' ? { ...file, text: `${file.text}# x\n` } : file,
  )
  assert.notEqual(packContentHash(files), packContentHash(changed))
  assert.match(packContentHash(files), /^[0-9a-f]{64}$/)
})

test('根清单声明的模块清单不叫 module.yaml：表单说能改，写回也认', () => {
  const files = minimalPackFiles().map((file) => {
    if (file.path === 'playbook.yaml') {
      return { ...file, text: file.text.replace('modules/lookup/module.yaml', './modules/lookup/config.yaml') }
    }
    if (file.path === 'modules/lookup/module.yaml') return { ...file, path: 'modules/lookup/config.yaml' }
    return file
  })
  const model = buildFormModel(files)
  assert.ok(model.sections.some((section) => section.file === 'modules/lookup/config.yaml'))
  const applied = applyFormEdits(files, [
    { file: 'modules/lookup/config.yaml', key: 'id', value: 'lookup2' },
  ])
  assert.equal(applied.ok, true, JSON.stringify(applied))
})

test('表单只改一个字段：未编辑字段不经过 JS 数字转换，也不重排版', () => {
  const file = 'modules/lookup/module.yaml'
  const text = [
    'id: lookup',
    'when: direct_request',
    'inject: [turn_event]',
    'prompt: modules/lookup/prompt.md',
    'tools:',
    '  - id: lookup_local',
    '    implementation: builtin.local_dictionary',
    '    permissions: [dictionary.read_current_session]',
    '    input: {term: string, example: 9007199254740993} # 原样',
    '',
  ].join('\n')
  const applied = applyFormEdits([{ path: file, text }], [{ file, key: 'priority', value: 11 }])
  assert.equal(applied.ok, true, JSON.stringify(applied))
  if (!applied.ok) return
  const after = applied.files.find((item) => item.path === file)?.text ?? ''
  assert.match(after, /priority: 11/)
  assert.ok(after.includes('    input: {term: string, example: 9007199254740993} # 原样'), after)
  assert.ok(!after.includes('9007199254740992'), '大整数不能被写回改成双精度值')
  assert.ok(after.includes('permissions: [dictionary.read_current_session]'), after)
})
