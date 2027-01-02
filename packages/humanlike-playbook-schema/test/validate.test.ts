import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ERROR_CODES,
  SCHEMA_VERSION,
  SUPPORTED_SCHEMA_VERSIONS,
  formFieldSpec,
  minimalPackFiles,
  validatePack,
} from '../src/index.ts'
import type { ErrorCode, ImplementationInfo, PackFile, ValidationResult } from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const run = (files: PackFile[]): ValidationResult =>
  validatePack({ files }, { implementations: registry })

const base = (): PackFile[] => minimalPackFiles()

const edit = (files: PackFile[], path: string, from: string, to: string): PackFile[] =>
  files.map((file) => (file.path === path ? { ...file, text: file.text.replace(from, to) } : file))

const codes = (result: ValidationResult): string[] =>
  result.ok ? [] : result.issues.map((issue) => issue.code)

test('合法最小包通过', () => {
  const result = run(base())
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.equal(result.playbook.id, 'idiom-local')
  assert.equal(result.modules.length, 1)
  assert.deepEqual(result.modules[0]?.inject, ['turn_event'])
})

test('表驱动：每一类坏包都被拒绝', () => {
  const cases: Array<{ name: string; code: ErrorCode; mutate: (files: PackFile[]) => PackFile[] }> = [
    {
      name: '删权限字段',
      code: ERROR_CODES.PERMISSION_MISSING,
      mutate: (files) => edit(files, 'modules/lookup/module.yaml', '    permissions: [dictionary.read_current_session]\n', ''),
    },
    {
      name: '缺提示词文件',
      code: ERROR_CODES.REF_MISSING,
      mutate: (files) => files.filter((file) => file.path !== 'modules/lookup/prompt.md'),
    },
    {
      name: '未知实现',
      code: ERROR_CODES.UNKNOWN_IMPL,
      mutate: (files) => edit(files, 'modules/lookup/module.yaml', 'builtin.local_dictionary', 'builtin.ghost'),
    },
    {
      name: '清单版本不兼容',
      code: ERROR_CODES.VERSION_SCHEMA,
      mutate: (files) => edit(files, 'playbook.yaml', 'schemaVersion: 2', 'schemaVersion: 9'),
    },
    {
      name: 'World API 不兼容',
      code: ERROR_CODES.VERSION_HOST,
      mutate: (files) => edit(files, 'playbook.yaml', 'hostApi: 6', 'hostApi: 3'),
    },
    {
      name: '包外引用',
      code: ERROR_CODES.PATH_ESCAPE,
      mutate: (files) => edit(files, 'playbook.yaml', 'modules/lookup/module.yaml', '../outside.yaml'),
    },
    {
      name: '未声明的脚本文件',
      code: ERROR_CODES.CODE_DECL,
      mutate: (files) => [...files, { path: 'modules/lookup/run.sh', text: 'echo hi\n' }],
    },
    {
      name: '二进制/程序文件',
      code: ERROR_CODES.FILE_TYPE,
      mutate: (files) => [...files, { path: 'modules/lookup/run.exe', text: 'MZ\u0000\u0000' }],
    },
    {
      name: '重复模块 ID',
      code: ERROR_CODES.DUP_MODULE_ID,
      mutate: (files) => {
        const module = files.find((file) => file.path === 'modules/lookup/module.yaml')!
        return edit(
          [...files, { path: 'modules/other/module.yaml', text: module.text }],
          'playbook.yaml',
          'modules: [modules/lookup/module.yaml]',
          'modules: [modules/lookup/module.yaml, modules/other/module.yaml]',
        )
      },
    },
    {
      name: '重复工具 ID',
      code: ERROR_CODES.DUP_TOOL_ID,
      mutate: (files) => edit(
        files,
        'modules/lookup/module.yaml',
        "    output: {found: boolean, meaning: 'string|null'}",
        "    output: {found: boolean, meaning: 'string|null'}\n  - id: lookup_local\n    implementation: builtin.local_dictionary\n    permissions: [dictionary.read_current_session]",
      ),
    },
    {
      name: '重复文件路径',
      code: ERROR_CODES.DUP_FILE,
      mutate: (files) => [...files, { path: 'modules/lookup/prompt.md', text: '另一份\n' }],
    },
    {
      name: '面板键缺失',
      code: ERROR_CODES.PANEL_KEY,
      mutate: (files) => edit(files, 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.missing'),
    },
    {
      name: '重复测试 ID',
      code: ERROR_CODES.DUP_TEST_ID,
      mutate: (files) => edit(files, 'tests/cases.yaml', '- id: quote', '- id: hit'),
    },
    {
      name: 'YAML 解析失败',
      code: ERROR_CODES.YAML_PARSE,
      mutate: (files) => edit(files, 'playbook.yaml', 'id: idiom-local', 'id: [unclosed'),
    },
    {
      name: '未知触发词',
      code: ERROR_CODES.TRIGGER_UNKNOWN,
      mutate: (files) => edit(files, 'modules/lookup/module.yaml', 'when: direct_request', 'when: invented_trigger'),
    },
    {
      name: '缺注入通道',
      code: ERROR_CODES.INJECT_SHAPE,
      mutate: (files) => edit(files, 'modules/lookup/module.yaml', 'inject: [turn_event]\n', ''),
    },
    {
      name: '纯提示词模块只靠工具回执',
      code: ERROR_CODES.INJECT_SHAPE,
      mutate: (files) => files.map((file) => {
        if (file.path !== 'modules/lookup/module.yaml') return file
        const head = file.text.slice(0, file.text.indexOf('tools:'))
        return { ...file, text: head.replace('inject: [turn_event]', 'inject: [tool_receipt]') + 'tools: []\n' }
      }),
    },
    {
      name: 'enum 默认值类型不匹配',
      code: ERROR_CODES.PANEL_FIELD,
      mutate: (files) => edit(
        files,
        'panel/fields.yaml',
        '  type: boolean\n  default: true',
        "  type: enum\n  default: 1\n  values: ['1']",
      ),
    },
    {
      name: 'dependsOn 指向不存在的键',
      code: ERROR_CODES.PANEL_FIELD,
      mutate: (files) => edit(files, 'panel/fields.yaml', '  type: boolean', '  type: boolean\n  dependsOn: [missing.key]'),
    },
  ]

  for (const item of cases) {
    const result = run(item.mutate(base()))
    assert.equal(result.ok, false, `${item.name} 应该被拒绝`)
    assert.ok(
      codes(result).includes(item.code),
      `${item.name}: 期望 ${item.code}，实际 ${codes(result).join(',')}`,
    )
  }
})

test('面板键 __proto__ 被拒绝：普通对象赋值会改原型', () => {
  const poisoned = edit(
    base(),
    'panel/fields.yaml',
    'lookup.enabled:',
    '__proto__:\n  type: boolean\n  default: true\n  label: x\n  description: x\n  storage: x\n  privacy: x\n  recover: x\nlookup.enabled:',
  )
  const result = run(poisoned)
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes(ERROR_CODES.PANEL_KEY), codes(result).join(','))
})

test('unless 允许空数组', () => {
  const result = run(edit(base(), 'modules/lookup/module.yaml', 'unless: [quoted_only]', 'unless: []'))
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
})

test('always 路径必须校验并返回归一化结果', () => {
  const withAlways = edit(
    base(),
    'playbook.yaml',
    'tests: tests/cases.yaml',
    'tests: tests/cases.yaml\nalways: prompts/always.md',
  )
  const missing = run(withAlways)
  assert.deepEqual(codes(missing), [ERROR_CODES.REF_MISSING])

  const ok = run([...withAlways, { path: 'prompts/always.md', text: '导航。\n' }])
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))
  if (ok.ok) assert.equal(ok.playbook.always, 'prompts/always.md')

  const escaped = edit(withAlways, 'playbook.yaml', 'always: prompts/always.md', 'always: ../outside.md')
  assert.ok(codes(run(escaped)).includes(ERROR_CODES.PATH_ESCAPE))
})

test('style 路径必须校验并返回归一化结果', () => {
  const withStyle = edit(
    base(),
    'playbook.yaml',
    'tests: tests/cases.yaml',
    'tests: tests/cases.yaml\nstyle: prompts/style.md',
  )
  const missing = run(withStyle)
  assert.deepEqual(codes(missing), [ERROR_CODES.REF_MISSING])

  const ok = run([...withStyle, { path: 'prompts/style.md', text: '基础语感。\n' }])
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))
  if (ok.ok) assert.equal(ok.playbook.style, 'prompts/style.md')

  const escaped = edit(withStyle, 'playbook.yaml', 'style: prompts/style.md', 'style: ../outside.md')
  assert.ok(codes(run(escaped)).includes(ERROR_CODES.PATH_ESCAPE))

  // 没有 style 的包：字段保持缺省。
  const without = run(base())
  assert.equal(without.ok, true)
  if (without.ok) assert.equal(without.playbook.style, undefined)
})

test('返回的 panel 与 tests 是归一化路径', () => {
  const result = run([
    ...edit(base(), 'playbook.yaml', 'panel: panel/fields.yaml', 'panel: ./panel/fields.yaml'),
    { path: 'panel/fields.yaml', text: base().find((file) => file.path === 'panel/fields.yaml')!.text },
  ].filter((file, index, all) => all.findIndex((item) => item.path === file.path) === index))
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (result.ok) {
    assert.equal(result.playbook.panel, 'panel/fields.yaml')
    assert.equal(result.playbook.tests, 'tests/cases.yaml')
  }
})

test('版本拒绝文案同时写清包版本与两个契约版本', () => {
  const result = run(edit(base(), 'playbook.yaml', 'schemaVersion: 2', 'schemaVersion: 9'))
  assert.equal(result.ok, false)
  if (result.ok) return
  const message = result.issues.find((issue) => issue.code === ERROR_CODES.VERSION_SCHEMA)?.message ?? ''
  assert.match(message, /0\.1\.0/)
  assert.match(message, /清单格式 9/)
  assert.match(message, /World API 6/)
})

test('文件大小与文件数上限', () => {
  const big = run([...base(), { path: 'big.md', text: 'a'.repeat(512 * 1024 + 1) }])
  assert.ok(codes(big).includes(ERROR_CODES.FILE_SIZE))

  const many = run([
    ...base(),
    ...Array.from({ length: 260 }, (_, index) => ({ path: `bulk/${index}.md`, text: 'x\n' })),
  ])
  assert.ok(codes(many).includes(ERROR_CODES.FILE_COUNT))
})

test('src 不 import 任何 node: 内建（浏览器安全）', () => {
  const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
  const pattern = /(?:from\s*|import\s*\(\s*|import\s*|require\s*\(\s*)['"]node:/
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
      } else if (full.endsWith('.ts') && pattern.test(readFileSync(full, 'utf8'))) {
        offenders.push(full)
      }
    }
  }
  walk(srcDir)
  assert.deepEqual(offenders, [])
})

test('包只暴露一个公共入口', () => {
  const packageDir = fileURLToPath(new URL('..', import.meta.url))
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, string>
  }
  assert.deepEqual(Object.keys(manifest.exports ?? {}), ['.'])
  assert.equal(manifest.exports?.['.'], './src/index.ts')
})

/* ── 包根元信息（#29） ─────────────────────────────────────────── */

test('包根元信息：author / credits 字符串或数组，license / homepage 字符串，原样带回', () => {
  const files = edit(
    base(),
    'playbook.yaml',
    'tests: tests/cases.yaml',
    [
      'tests: tests/cases.yaml',
      'author: 制作者',
      'credits: [A, B, A]',
      'license: MIT',
      'homepage: https://example.com/pack',
    ].join('\n'),
  )
  const result = run(files)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.equal(result.playbook.author, '制作者')
  assert.deepEqual(result.playbook.credits, ['A', 'B'])
  assert.equal(result.playbook.license, 'MIT')
  assert.equal(result.playbook.homepage, 'https://example.com/pack')
})

test('包根元信息：错误类型、空项与超长都报 E_ROOT_FIELD', () => {
  for (const line of [
    'author: {name: X}',
    'credits: [A, 1]',
    'license: [MIT]',
    `author: ${'a'.repeat(501)}`,
    `credits: [${Array.from({ length: 33 }, (_, index) => `n${index}`).join(', ')}]`,
  ]) {
    const result = run(
      edit(base(), 'playbook.yaml', 'tests: tests/cases.yaml', `tests: tests/cases.yaml\n${line}`),
    )
    assert.equal(result.ok, false, line)
    if (result.ok) continue
    assert.ok(
      result.issues.some((issue) => issue.code === ERROR_CODES.ROOT_FIELD),
      `${line}: ${JSON.stringify(result.issues)}`,
    )
  }
})

test('包根元信息：空值与空数组当作未声明，不报错', () => {
  const files = edit(
    base(),
    'playbook.yaml',
    'tests: tests/cases.yaml',
    'tests: tests/cases.yaml\nauthor: ""\ncredits: []\nlicense:',
  )
  const result = run(files)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.equal(result.playbook.author, undefined)
  assert.equal(result.playbook.credits, undefined)
  assert.equal(result.playbook.license, undefined)
})

/* ── when 布尔树 ────────────────────────────────────────────────── */

test('when 接受 {all, any, none} 布尔树并原样带回', () => {
  const tree = '{all: [direct_request], any: [scene_group, scene_private], none: [quoted_only]}'
  const result = run(edit(base(), 'modules/lookup/module.yaml', 'when: direct_request', `when: ${tree}`))
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.deepEqual(result.modules[0]?.when, {
    all: ['direct_request'],
    any: ['scene_group', 'scene_private'],
    none: ['quoted_only'],
  })
})

test('when 布尔树：未知原子、空节点与未知键都拒绝', () => {
  const cases: Array<[string, string]> = [
    ['{any: [invented_trigger]}', ERROR_CODES.TRIGGER_UNKNOWN],
    ['{}', ERROR_CODES.TRIGGER_SHAPE],
    ['{all: [direct_request], xor: [quoted_only]}', ERROR_CODES.TRIGGER_SHAPE],
    ['[{any: [direct_request]}]', ERROR_CODES.TRIGGER_SHAPE],
    ['[]', ERROR_CODES.TRIGGER_SHAPE],
  ]
  for (const [tree, code] of cases) {
    const result = run(edit(base(), 'modules/lookup/module.yaml', 'when: direct_request', `when: ${tree}`))
    assert.equal(result.ok, false, tree)
    assert.ok(codes(result).includes(code), `${tree}: 期望 ${code}，实际 ${codes(result).join(',')}`)
  }
})

/* ── reads ─────────────────────────────────────────────────────── */

test('reads：声明的键必须存在；提示词占位符必须在 reads 里声明', () => {
  const ok = run(edit(base(), 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nreads: [lookup.enabled]'))
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))

  const missing = run(edit(base(), 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nreads: [lookup.ghost]'))
  assert.ok(codes(missing).includes(ERROR_CODES.READS_KEY))

  const placeholder = edit(base(), 'modules/lookup/prompt.md', '只查当前会话的本地词典。', '{{panel.lookup.enabled}} 只查当前会话的本地词典。')
  assert.ok(codes(run(placeholder)).includes(ERROR_CODES.READS_KEY))

  const declared = edit(placeholder, 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nreads: [lookup.enabled]')
  assert.equal(run(declared).ok, true)
})

/* ── requires ──────────────────────────────────────────────────── */

test('requires：缺失与成环都拒绝，合法依赖通过', () => {
  const missing = run(edit(base(), 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nrequires: [ghost]'))
  assert.ok(codes(missing).includes(ERROR_CODES.REQUIRES_MISSING))

  const cycle = run(edit(base(), 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nrequires: [lookup]'))
  assert.ok(codes(cycle).includes(ERROR_CODES.REQUIRES_CYCLE))

  const other = {
    path: 'modules/other/module.yaml',
    text: 'id: other\nwhen: always\nunless: []\ninject: [turn_event]\nprompt: modules/other/prompt.md\ntools: []\n',
  }
  const twoModules = edit(
    [...base(), other, { path: 'modules/other/prompt.md', text: '另一个模块。\n' }],
    'playbook.yaml',
    'modules: [modules/lookup/module.yaml]',
    'modules: [modules/lookup/module.yaml, modules/other/module.yaml]',
  )
  const ok = run(edit(twoModules, 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nrequires: [other]'))
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))

  const mutual = run(
    edit(
      edit(twoModules, 'modules/lookup/module.yaml', 'enabledBy: lookup.enabled', 'enabledBy: lookup.enabled\nrequires: [other]'),
      'modules/other/module.yaml',
      'tools: []',
      'requires: [lookup]\ntools: []',
    ),
  )
  assert.ok(codes(mutual).includes(ERROR_CODES.REQUIRES_CYCLE))
})

/* ── 受审代码 / 脚本 / UI 文件 ─────────────────────────────────── */

test('代码与 UI 文件必须由根清单显式声明，二进制一律拒绝', () => {
  const code = { path: 'modules/lookup/run.mjs', text: 'export const run = () => 1\n' }
  const ui = { path: 'modules/lookup/view.html', text: '<p>hi</p>\n' }

  assert.ok(codes(run([...base(), code])).includes(ERROR_CODES.CODE_DECL))
  assert.ok(codes(run([...base(), ui])).includes(ERROR_CODES.UI_DECL))
  assert.ok(codes(run([...base(), { path: 'modules/lookup/app.exe', text: 'MZ\u0000' }])).includes(ERROR_CODES.FILE_TYPE))

  const declared = edit(
    edit(base(), 'playbook.yaml', 'tests: tests/cases.yaml', 'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs]\nui: [modules/lookup/view.html]'),
    'modules/lookup/module.yaml',
    'enabledBy: lookup.enabled',
    'enabledBy: lookup.enabled\ncode: modules/lookup/run.mjs',
  )
  const result = run([...declared, code, ui])
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.deepEqual(result.playbook.code, ['modules/lookup/run.mjs'])
  assert.deepEqual(result.playbook.ui, ['modules/lookup/view.html'])
  assert.equal(result.modules[0]?.code, 'modules/lookup/run.mjs')
})

test('模块 UI 与 UI 脚本：必须引用根清单声明过的对应类别，且脚本不能同时是模块 code', () => {
  const ui = { path: 'modules/lookup/view.html', text: '<p>hi</p>\n' }
  const script = { path: 'modules/lookup/view.js', text: 'window.humanlike.action("module.info")\n' }
  const code = { path: 'modules/lookup/run.mjs', text: 'export const run = () => 1\n' }

  // 根清单没声明：UI 报 UI_DECL，脚本报 CODE_DECL。
  const undeclared = codes(run([...base(), ui, script]))
  assert.ok(undeclared.includes(ERROR_CODES.UI_DECL), JSON.stringify(undeclared))
  assert.ok(undeclared.includes(ERROR_CODES.CODE_DECL), JSON.stringify(undeclared))

  const withRoots = edit(
    edit(
      base(),
      'playbook.yaml',
      'tests: tests/cases.yaml',
      'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs, modules/lookup/view.js]\nui: [modules/lookup/view.html]',
    ),
    'modules/lookup/module.yaml',
    'enabledBy: lookup.enabled',
    'enabledBy: lookup.enabled\nui: modules/lookup/view.html\nuiScript: modules/lookup/view.js',
  )
  const ok = run([...withRoots, ui, script, code])
  assert.equal(ok.ok, true, ok.ok ? '' : JSON.stringify(ok.issues))
  if (!ok.ok) return
  assert.equal(ok.modules[0]?.ui, 'modules/lookup/view.html')
  assert.equal(ok.modules[0]?.uiScript, 'modules/lookup/view.js')
  // .js 仍是 code 类：分类表不改，UI 脚本只是「不 import 进世界进程」的声明。
  assert.deepEqual(ok.playbook.code, ['modules/lookup/run.mjs', 'modules/lookup/view.js'])

  // 同一个 .js 既当模块 code 又当 UI 脚本：拒绝（不能既进世界进程又进沙箱）。
  const overlap = edit(
    edit(
      withRoots,
      'modules/lookup/module.yaml',
      'enabledBy: lookup.enabled\nui:',
      'enabledBy: lookup.enabled\ncode: modules/lookup/run.mjs\nui:',
    ),
    'modules/lookup/module.yaml',
    'uiScript: modules/lookup/view.js',
    'uiScript: modules/lookup/run.mjs',
  )
  const overlapCodes = codes(run([...overlap, ui, script, code]))
  assert.ok(overlapCodes.includes(ERROR_CODES.CODE_DECL), JSON.stringify(overlapCodes))

  // 模块 UI 指向 code 类文件：不是根 ui 声明的 UI，拒绝。
  const wrongKind = edit(
    withRoots,
    'modules/lookup/module.yaml',
    'ui: modules/lookup/view.html',
    'ui: modules/lookup/view.js',
  )
  const wrongCodes = codes(run([...wrongKind, ui, script, code]))
  assert.ok(wrongCodes.includes(ERROR_CODES.UI_DECL), JSON.stringify(wrongCodes))
})


/* ── 绑定工具 id 与 number 面板值（审查 M85 / M86） ───────────── */

test('绑定工具 id 与声明式工具同一套规则：保留名与带空格的 id 都被拒', () => {
  for (const id of ['humanlike_exec', 'has space']) {
    const files = edit(base(), 'modules/lookup/module.yaml', 'id: lookup_local', `id: ${id}`)
    const result = run(files)
    assert.equal(result.ok, false, `绑定 id ${id} 应被拒`)
    assert.ok(codes(result).includes(ERROR_CODES.TOOL_SHAPE), JSON.stringify(codes(result)))
  }
})

test('number 面板字段拒绝 .nan / .inf：夹取不会把合法存量算成 NaN', () => {
  const numberField = (extra: string[]) => [
    'lookup.budget:',
    '  type: number',
    '  default: 400',
    ...extra,
    '  label: 预算',
    '  description: 附注预算',
    '  storage: 壳的设置命名空间',
    '  privacy: 不读取聊天以外的数据',
    '  recover: 面板里改回来',
    '',
  ].join('\n')
  for (const extra of [[], ['  min: .nan'], ['  max: .inf'], ['  min: .inf', '  max: .nan']]) {
    const files = base().map((file) =>
      file.path === 'panel/fields.yaml' ? { ...file, text: file.text + numberField(extra) } : file,
    )
    const withDefault = extra.length === 0
      ? files.map((file) =>
          file.path === 'panel/fields.yaml'
            ? { ...file, text: file.text.replace('  default: 400', '  default: .nan') }
            : file,
        )
      : files
    const result = run(withDefault)
    assert.equal(result.ok, false, `非有限数字应被拒：${extra.join(' ')}`)
    assert.ok(codes(result).includes(ERROR_CODES.PANEL_FIELD), JSON.stringify(codes(result)))
  }
  // 有限数字仍然通过。
  const ok = base().map((file) =>
    file.path === 'panel/fields.yaml'
      ? { ...file, text: file.text + numberField(['  min: 80', '  max: 1200']) }
      : file,
  )
  const result = run(ok)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
})

test('第 2 版只按当前字段表准入，拼错的顶层键指出文件、字段与修复办法', () => {
  const root = edit(base(), 'playbook.yaml', 'id:', 'flowz: []\nid:')
  const result = run(edit(root, 'modules/lookup/module.yaml', 'id:', 'prioritY: 2\nid:'))
  assert.ok(!result.ok)
  assert.deepEqual(result.issues.map(({ file, field }) => [file, field]), [
    ['playbook.yaml', 'flowz'],
    ['modules/lookup/module.yaml', 'prioritY'],
  ])
  for (const issue of result.issues) {
    assert.equal(issue.severity ?? 'error', 'error')
    assert.match(issue.remedy ?? '', /删除.*x-/)
  }
})

test('工具绑定和面板字段只认声明键，x- 也不能嵌套。输入输出里的自定义名字照常用', () => {
  const file = 'modules/lookup/module.yaml'
  const panel = 'panel/fields.yaml'
  const binding = edit(base(), file, '    input:', '    permisions: []\n    x-note: demo\n    input:')
  const result = run(edit(binding, panel, '  label:', '  defaut: off\n  x-note: demo\n  label:'))
  assert.ok(!result.ok)
  assert.deepEqual(result.issues.map(i => [i.file, i.field]), [
    [panel, 'lookup.enabled.defaut'], [panel, 'lookup.enabled.x-note'],
    [file, 'tools[0].permisions'], [file, 'tools[0].x-note'],
  ])
  for (const issue of result.issues) assert.match(issue.remedy ?? '', /删除/)
  assert.ok(run(edit(base(), file, 'term: string', 'x-note: string, callers: string')).ok)
})

test('备注前缀不放宽状态声明的字段表', () => {
  const files = edit(base(), 'modules/lookup/module.yaml', 'id: lookup',
    'id: lookup\nstate: [{name: energy, type: number, default: 50, x-note: 1}]')
  assert.deepEqual(codes(run(files)), [ERROR_CODES.STATE_SHAPE])
})

test('拼错 implementation 时即使走到声明式工具分支，也给出具体位置与建议', () => {
  const file = 'modules/lookup/module.yaml'
  const result = run(edit(base(), file, 'implementation:', 'implementaton:'))
  assert.ok(!result.ok)
  const typo = result.issues.find(issue => issue.field === 'tools[0].implementaton')
  assert.equal(typo?.file, file)
  assert.match(typo?.remedy ?? '', /拼写/)
})

test('未开放的流程声明仍按当前字段表报错；工具的 callers 已开放，不再报未知字段', () => {
  for (const value of ['[]', 'null', '[{id: nightly}]']) {
    const root = edit(base(), 'playbook.yaml', 'id:', 'flows: ' + value + '\nid:')
    const module = edit(root, 'modules/lookup/module.yaml', 'id:', 'flows: ' + value + '\nid:')
    const files = edit(module, 'modules/lookup/module.yaml', '    implementation:', '    callers: [model, flow]\n    implementation:')
    const rootText = files.find((file) => file.path === 'playbook.yaml')?.text ?? ''
    const moduleText = files.find((file) => file.path === 'modules/lookup/module.yaml')?.text ?? ''
    assert.ok(rootText.includes(`flows: ${value}\n`), `根清单应插进 flows：${value}`)
    assert.ok(moduleText.includes(`flows: ${value}\n`), `模块清单应插进 flows：${value}`)
    assert.ok(moduleText.includes('    callers: [model, flow]\n    implementation:'), `工具条目应插进 callers：${value}`)
    const result = run(files)
    assert.ok(!result.ok)
    assert.deepEqual(result.issues.map((issue) => issue.field), ['flows', 'flows'])
    for (const issue of result.issues) assert.doesNotMatch(issue.message, /第 1 版/)
  }
})

test('更高版本沿用版本错误，不把流程或调用方当作第 1 版声明', () => {
  const root = edit(base(), 'playbook.yaml', 'schemaVersion: 2', 'schemaVersion: 9\nflows: []')
  const module = edit(root, 'modules/lookup/module.yaml', 'id:', 'flows: []\nid:')
  const result = run(edit(module, 'modules/lookup/module.yaml', '    implementation:', '    callers: [flow]\n    implementation:'))
  assert.deepEqual(codes(result), [ERROR_CODES.VERSION_SCHEMA])
})

test('当前版本是第 2 版：新清单与表单默认值都写 2', () => {
  assert.equal(SCHEMA_VERSION, 2)
  assert.deepEqual([...SUPPORTED_SCHEMA_VERSIONS], [2])
  const files = minimalPackFiles()
  assert.match(files.find((file) => file.path === 'playbook.yaml')?.text ?? '', /^schemaVersion: 2$/m)
  assert.equal(formFieldSpec('playbook.yaml', 'schemaVersion')?.default, 2)
  const result = run(files)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (result.ok) assert.equal(result.playbook.schemaVersion, 2)
})

test('第 1 版已退役：只报一条版本错误，且版本先于形状', () => {
  const v1 = edit(base(), 'playbook.yaml', 'schemaVersion: 2', 'schemaVersion: 1')
  const result = run(v1)
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.issues.length, 1)
  const issue = result.issues[0]!
  assert.equal(issue.code, ERROR_CODES.VERSION_SCHEMA)
  assert.equal(issue.file, 'playbook.yaml')
  assert.equal(issue.field, 'schemaVersion')
  assert.match(issue.message, /第 1 版已退役/)
  assert.match(issue.message, /只支持清单格式第 2 版/)
  assert.match(issue.message, /请升级到第 2 版/)
  assert.match(issue.message, /0\.1\.0/)

  // 同包故意带形状错误（缺 modules、hostApi 不支持），仍只报版本错误。
  const broken = v1.map((file) =>
    file.path === 'playbook.yaml'
      ? {
          ...file,
          text: file.text
            .replace('modules: [modules/lookup/module.yaml]\n', '')
            .replace('hostApi: 6', 'hostApi: 99'),
        }
      : file,
  )
  const brokenResult = run(broken)
  assert.equal(brokenResult.ok, false)
  if (brokenResult.ok) return
  assert.deepEqual(brokenResult.issues.map((item) => item.code), [ERROR_CODES.VERSION_SCHEMA])
  assert.equal(brokenResult.issues[0]?.field, 'schemaVersion')
})

test('更高或未知版本：只报一条版本错误，不含形状错误也不建议降级', () => {
  for (const version of [3, 99]) {
    const files = edit(base(), 'playbook.yaml', 'schemaVersion: 2', `schemaVersion: ${version}`)
    const broken = files.map((file) =>
      file.path === 'playbook.yaml'
        ? { ...file, text: file.text.replace('modules: [modules/lookup/module.yaml]\n', '') }
        : file,
    )
    const result = run(broken)
    assert.equal(result.ok, false, String(version))
    if (result.ok) continue
    assert.equal(result.issues.length, 1, String(version))
    const issue = result.issues[0]!
    assert.equal(issue.code, ERROR_CODES.VERSION_SCHEMA)
    assert.equal(issue.file, 'playbook.yaml')
    assert.equal(issue.field, 'schemaVersion')
    assert.match(issue.message, /支持/)
    assert.match(issue.message, /2/)
    assert.match(issue.message, /升级人味/)
    assert.doesNotMatch(issue.message, /降到/)
  }
})

test('schemaVersion 非法：只报一条 E_ROOT_FIELD，不继续校验形状', () => {
  const cases: Array<[string, string]> = [
    ['缺失', ''],
    ['零', 'schemaVersion: 0'],
    ['负数', 'schemaVersion: -1'],
    ['小数', 'schemaVersion: 2.5'],
    ['非数字', "schemaVersion: '2'"],
  ]
  for (const [name, line] of cases) {
    const files = base().map((file) =>
      file.path === 'playbook.yaml'
        ? {
            ...file,
            text: file.text.replace('schemaVersion: 2\n', line === '' ? '' : `${line}\n`),
          }
        : file,
    )
    const result = run(files)
    assert.equal(result.ok, false, name)
    if (result.ok) continue
    assert.equal(result.issues.length, 1, name)
    const issue = result.issues[0]!
    assert.equal(issue.code, ERROR_CODES.ROOT_FIELD, name)
    assert.equal(issue.field, 'schemaVersion', name)
    assert.match(issue.message, /正整数/, name)
  }
})

test('备注只容纳有界的纯数据，不能通过 YAML 别名决定模块何时挂载', () => {
  const file = 'modules/lookup/module.yaml'
  const replace = (line: string) => run(edit(base(), file, 'when: direct_request', line))
  const ordinary = run(base())
  const inert = replace([
    'x-note: [&a {flows: [], callers: null, implementation: pack.run}, *a]',
    'when: direct_request',
  ].join('\n'))
  assert.deepEqual(inert, ordinary)
  for (const note of [
    '.inf', '{score: .nan}', '!!timestamp 2026-08-02', '!!set {a: null}', '{1: a, "1": b}',
    '&loop [*loop]', '['.repeat(18) + '0' + ']'.repeat(18),
    JSON.stringify(Array(501).fill(1)), '字'.repeat(22000),
  ]) {
    const result = replace(`x-note: ${note}\nwhen: direct_request`)
    assert.ok(!result.ok, note.slice(0, 30))
    assert.equal(result.issues[0]?.field, 'x-note')
    assert.ok(result.issues[0]?.remedy)
  }
  const linked = replace('x-note: &sample direct_request\nwhen: *sample')
  assert.ok(!linked.ok)
  assert.equal(linked.issues[0]?.field, 'x-note')
  assert.match(linked.issues[0]!.message, /别名/)
})

test('用别名当顶层键写的备注也算备注：声明不能借别名引用它的值', () => {
  const file = 'modules/lookup/module.yaml'
  const withModule = (text: string) =>
    run(base().map((item) => (item.path === file ? { ...item, text } : item)))
  const tail = 'inject: [turn_event]\nprompt: modules/lookup/prompt.md\n'
  const direct = withModule(`id: lookup\nx-mode: &value always\nwhen: [*value]\n${tail}`)
  const aliasKey = withModule(`id: &field x-mode\n? *field\n: &value always\nwhen: [*value]\n${tail}`)
  for (const [name, result] of [['直接写键名', direct], ['别名作键名', aliasKey]] as const) {
    assert.ok(!result.ok, name)
    if (result.ok) continue
    const note = result.issues.find((issue) => issue.code === ERROR_CODES.NOTE_DATA)
    assert.ok(note, `${name}: ${JSON.stringify(result.issues)}`)
    assert.equal(note?.field, 'x-mode', name)
    assert.match(note?.message ?? '', /别名/, name)
  }
  // 备注里只是叫 flows / callers 的数据仍然只是数据。
  const inert = withModule(`id: &field x-mode\n? *field\n: {flows: [1], callers: []}\nwhen: direct_request\n${tail}`)
  assert.equal(inert.ok, true, inert.ok ? '' : JSON.stringify(inert.issues))
})

test('备注的 64 KiB 按标量原文计：长数字字面量与长文本一样被拦', () => {
  const file = 'modules/lookup/module.yaml'
  const replace = (note: string) =>
    run(base().map((item) => (item.path === file
      ? { ...item, text: item.text.replace('when: direct_request', `x-note: ${note}\nwhen: direct_request`) }
      : item)))
  const budget = 64 * 1024 - 'x-note'.length
  assert.equal(replace('x'.repeat(budget)).ok, true, '刚好占满额度应通过')
  assert.ok(!replace('x'.repeat(budget + 1)).ok, '超一字节应拒绝')
  assert.ok(!replace(`1.${'0'.repeat(budget - 1)}`).ok, '解析后只是一个数字不等于原文没超限')
  assert.ok(!replace('字'.repeat(22000)).ok)
  assert.equal(replace('1.5').ok, true)
  assert.equal(replace('{a: 1, b: [2, 3]}').ok, true)
})

test('宿主接口不受支持时先报升级，再谈未知字段', () => {
  const withRoot = (text: string) =>
    run(base().map((item) => (item.path === 'playbook.yaml' ? { ...item, text } : item)))
  const future = withRoot('id: idiom-local\nversion: 0.1.0\nschemaVersion: 2\nhostApi: 7\nflowz: []\nmodules: [modules/lookup/module.yaml]\npanel: panel/fields.yaml\ntests: tests/cases.yaml\n')
  assert.ok(!future.ok)
  assert.equal(future.ok ? '' : future.issues[0]?.code, ERROR_CODES.VERSION_HOST, '第一项必须是升级提示')
  assert.ok(!future.ok && future.issues.some((issue) => issue.code === ERROR_CODES.UNKNOWN_FIELD))
  const current = withRoot('id: idiom-local\nversion: 0.1.0\nschemaVersion: 2\nhostApi: 6\nflowz: []\nmodules: [modules/lookup/module.yaml]\npanel: panel/fields.yaml\ntests: tests/cases.yaml\n')
  assert.ok(!current.ok)
  assert.equal(current.ok ? '' : current.issues[0]?.code, ERROR_CODES.UNKNOWN_FIELD)
  for (const version of [1, 3]) {
    const files = base().map((item) => (item.path === 'playbook.yaml'
      ? { ...item, text: item.text.replace('schemaVersion: 2', `schemaVersion: ${version}`).replace('hostApi: 6', 'hostApi: 7') }
      : item))
    const result = run(files)
    assert.ok(!result.ok, String(version))
    assert.deepEqual(result.ok ? [] : result.issues.map((issue) => issue.code), [ERROR_CODES.VERSION_SCHEMA], String(version))
  }
})

test('顶层扩展与工具输入的同名数据仍可用', () => {
  const root = edit(base(), 'playbook.yaml', 'id:', 'x-note: {flows: []}\nid:')
  const module = edit(root, 'modules/lookup/module.yaml', 'id:', 'x-note: {callers: []}\nid:')
  const result = run(edit(module, 'modules/lookup/module.yaml', 'input: {term: string}',
    'input: {term: string, callers: string}'))
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
})
