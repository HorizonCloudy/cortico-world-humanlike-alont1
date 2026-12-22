/**
 * 模板版柜的共享口径：版号形态、指纹与包根 templates 声明的静态闸。
 *
 * 断言只看外部行为：给出的文件集合进，读回的声明与问题出。不读盘、不执行包内内容。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUILTIN_TEMPLATE_KINDS,
  MAX_TEMPLATES,
  ROOT_FORM_SECTION,
  isBuiltinTemplateName,
  isTemplateRef,
  parseTemplateRef,
  templateFingerprint,
  templateRefText,
  validatePack,
} from '../src/index.ts'
import type { ImplementationInfo, PackFile } from '../src/index.ts'
import { minimalPackFiles } from '../src/samples.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

/* ── 版号形态 ─────────────────────────────────────────────────── */

test('模板引用：内置写裸名，自定义写 <包 id>:<模板名>', () => {
  assert.deepEqual(parseTemplateRef('minimal'), { packId: null, name: 'minimal' })
  assert.deepEqual(parseTemplateRef('family'), { packId: null, name: 'family' })
  assert.deepEqual(parseTemplateRef('my-pack:extra'), { packId: 'my-pack', name: 'extra' })
  assert.equal(templateRefText(null, 'minimal'), 'minimal')
  assert.equal(templateRefText('my-pack', 'extra'), 'my-pack:extra')
  assert.equal(isTemplateRef('my-pack:extra'), true)
})

test('模板引用：斜杠、@、多分隔符、坏名字、内置名带前缀都拒', () => {
  for (const bad of [
    '',
    'my-pack/extra',
    'my-pack\\extra',
    'my-pack@extra',
    'my-pack:extra:more',
    ':extra',
    'my-pack:',
    'My-Pack:extra',
    'my-pack:Extra',
    'my-pack:minimal',
    'my-pack:family',
    '-lead:extra',
    'my pack:extra',
    42,
    null,
    undefined,
    {},
  ]) {
    assert.equal(parseTemplateRef(bad), undefined, `应拒绝：${String(bad)}`)
  }
})

test('内置版名单只有两个，判定不认别的写法', () => {
  assert.deepEqual([...BUILTIN_TEMPLATE_KINDS], ['minimal', 'family'])
  assert.equal(isBuiltinTemplateName('minimal'), true)
  assert.equal(isBuiltinTemplateName('Minimal'), false)
  assert.equal(isBuiltinTemplateName('extra'), false)
})

/* ── 指纹 ─────────────────────────────────────────────────────── */

test('指纹算整份文件集合：路径与正文都进哈希，顺序不影响结果', () => {
  const a = [
    { path: 'templates/x/playbook.yaml', text: 'id: x\n' },
    { path: 'templates/x/notes.md', text: '记一句。\n' },
  ]
  const same = templateFingerprint(a)
  assert.match(same, /^[0-9a-f]{64}$/)
  assert.equal(templateFingerprint([...a].reverse()), same, '顺序不影响指纹')
  assert.notEqual(templateFingerprint(a.map((f) => ({ ...f, text: `${f.text}改` }))), same, '正文变了指纹就变')
  assert.notEqual(
    templateFingerprint(a.map((f) => ({ ...f, path: f.path.replace('/x/', '/y/') }))),
    same,
    '路径变了指纹就变',
  )
  assert.notEqual(templateFingerprint(a.slice(0, 1)), same, '少一份文件指纹就变')
})

/* ── 包根声明 ─────────────────────────────────────────────────── */

const TEMPLATE_FILES: PackFile[] = [
  { path: 'templates/extra/playbook.yaml', text: 'id: extra\n' },
  { path: 'templates/extra/notes.md', text: '这块版的说明。\n' },
]

/** 在最小包上挂一段 templates 声明；extra 是要追加的根清单文本。 */
function packWith(rootBlock: string, files: readonly PackFile[] = TEMPLATE_FILES): PackFile[] {
  return [
    ...minimalPackFiles().map((file) =>
      file.path === 'playbook.yaml' ? { path: file.path, text: `${file.text}${rootBlock}` } : file,
    ),
    ...files,
  ]
}

const DECL = [
  'templates:',
  '  - name: extra',
  "    version: '0.1.0'",
  '    files: [templates/extra/playbook.yaml, templates/extra/notes.md]',
  '',
].join('\n')

const issuesOf = (files: readonly PackFile[]) => {
  const result = validatePack({ files }, { implementations: registry })
  return result.ok ? [] : result.issues
}

test('声明合法：读回名字、版本、去重排序的路径与指纹', () => {
  const result = validatePack({ files: packWith(DECL) }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  const templates = result.playbook.templates ?? []
  assert.equal(templates.length, 1)
  assert.equal(templates[0]?.name, 'extra')
  assert.equal(templates[0]?.version, '0.1.0')
  assert.deepEqual(templates[0]?.files, [
    'templates/extra/notes.md',
    'templates/extra/playbook.yaml',
  ])
  assert.equal(templates[0]?.fingerprint, templateFingerprint(TEMPLATE_FILES))
})

test('没有声明就当没有：playbook 不带 templates 字段', () => {
  const result = validatePack({ files: minimalPackFiles() }, { implementations: registry })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.playbook.templates, undefined)
})

test('声明里路径的书写顺序不影响指纹；重复路径直接拒', () => {
  const block = [
    'templates:',
    '  - name: extra',
    "    version: '0.1.0'",
    '    files: [templates/extra/notes.md, templates/extra/playbook.yaml]',
    '',
  ].join('\n')
  const result = validatePack({ files: packWith(block) }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) return
  assert.equal(result.playbook.templates?.[0]?.fingerprint, templateFingerprint(TEMPLATE_FILES))
  const duplicated = [
    'templates:',
    '  - name: extra',
    "    version: '0.1.0'",
    '    files: [templates/extra/notes.md, templates/extra/notes.md]',
    '',
  ].join('\n')
  assert.ok(
    issuesOf(packWith(duplicated)).some((issue) => issue.message.includes('重复路径')),
    '同一路径写两次应当被拒',
  )
})

test('静态闸：形状不对、名字不合法、占内置名、重名、版本不是 semver 都拒', () => {
  const bad: Array<[string, string]> = [
    ['templates: 3\n', '必须是声明数组'],
    ['templates:\n  - 3\n', '必须是对象'],
    ['templates:\n  - name: extra\n    version: \'0.1.0\'\n    files: [templates/extra/notes.md]\n    extra: 1\n', '不接受字段'],
    ['templates:\n  - name: Extra\n    version: \'0.1.0\'\n    files: [templates/extra/notes.md]\n', 'name'],
    ['templates:\n  - name: minimal\n    version: \'0.1.0\'\n    files: [templates/extra/notes.md]\n', '内置版名'],
    ['templates:\n  - name: family\n    version: \'0.1.0\'\n    files: [templates/extra/notes.md]\n', '内置版名'],
    ['templates:\n  - name: extra\n    version: 1\n    files: [templates/extra/notes.md]\n', 'semver'],
    ['templates:\n  - name: extra\n    version: \'0.1.0\'\n    files: []\n', '非空的路径数组'],
    ['templates:\n  - name: extra\n    version: \'0.1.0\'\n', '非空的路径数组'],
  ]
  for (const [block, reason] of bad) {
    const issues = issuesOf(packWith(block))
    assert.ok(issues.length > 0, `应拒绝：${block}`)
    assert.ok(
      issues.some((issue) => issue.message.includes(reason)),
      `理由应提到「${reason}」，实得：${issues.map((issue) => issue.message).join('；')}`,
    )
  }
})

test('静态闸：同名两块版拒第二块', () => {
  const block = [
    'templates:',
    '  - name: extra',
    "    version: '0.1.0'",
    '    files: [templates/extra/notes.md]',
    '  - name: extra',
    "    version: '0.2.0'",
    '    files: [templates/extra/playbook.yaml]',
    '',
  ].join('\n')
  const issues = issuesOf(packWith(block))
  assert.ok(issues.some((issue) => issue.message.includes('重复')))
})

test('静态闸：文件不存在、跳出包根、绝对路径都拒', () => {
  for (const ref of ['templates/extra/missing.md', '../outside.md', '/etc/passwd']) {
    const block = `templates:\n  - name: extra\n    version: '0.1.0'\n    files: [${JSON.stringify(ref)}]\n`
    assert.ok(issuesOf(packWith(block)).length > 0, `应拒绝：${ref}`)
  }
})

test('静态闸：模板只能带 data 文件——代码、脚本、界面、未知扩展名一律拒', () => {
  const cases: Array<[string, string, string]> = [
    ['templates/extra/run.js', 'export const x = 1\n', 'code'],
    ['templates/extra/run.sh', 'echo hi\n', 'script'],
    ['templates/extra/view.html', '<p>hi</p>\n', 'ui'],
    ['templates/extra/blob.bin', 'x\n', 'unknown'],
  ]
  for (const [path, text, kind] of cases) {
    const block = `templates:\n  - name: extra\n    version: '0.1.0'\n    files: [${JSON.stringify(path)}]\n`
    const files = packWith(block, [{ path, text }])
    const issues = issuesOf(files)
    assert.ok(
      issues.some((issue) => issue.message.includes('模板只能带 data 文件')),
      `${path} 应按 ${kind} 拒绝，实得：${issues.map((issue) => issue.message).join('；')}`,
    )
  }
})

test('静态闸：含 NUL 的哪怕扩展名是 .md 也按二进制拒', () => {
  const block = 'templates:\n  - name: extra\n    version: \'0.1.0\'\n    files: [templates/extra/notes.md]\n'
  const files = packWith(block, [{ path: 'templates/extra/notes.md', text: 'a\u0000b\n' }])
  assert.ok(issuesOf(files).length > 0)
})

test('静态闸：块数超过上限就拒，不静默截断', () => {
  const lines = ['templates:']
  for (let index = 0; index <= MAX_TEMPLATES; index += 1) {
    lines.push(`  - name: extra${index}`, "    version: '0.1.0'", '    files: [templates/extra/notes.md]')
  }
  const issues = issuesOf(packWith(`${lines.join('\n')}\n`))
  assert.ok(issues.some((issue) => issue.message.includes(`最多 ${MAX_TEMPLATES} 块版`)))
})

test('表单表里有 templates 项：进阶模式能编辑，不当作已覆盖字段', () => {
  const fields = ROOT_FORM_SECTION.groups.flatMap((group) => group.fields)
  const spec = fields.find((item) => item.key === 'templates')
  assert.ok(spec, '包根表单必须有 templates 项')
  assert.equal(spec?.covered, false)
})