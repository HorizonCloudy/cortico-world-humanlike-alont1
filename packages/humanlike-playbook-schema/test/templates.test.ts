import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUILTIN_IMPLEMENTATIONS, BUILTIN_TEMPLATE_KINDS, parseTemplateRef, templateFingerprint, templateRefText,
  isTemplateRef, minimalPackFiles, validatePack,
} from '../src/index.ts'

test('内置模板名保留，包内模板按包和名称区分', () => {
  for (const name of BUILTIN_TEMPLATE_KINDS) {
    assert.deepEqual(parseTemplateRef(name), { packId: null, name })
    assert.equal(isTemplateRef('demo:' + name), false)
  }
  for (const invalid of [null, {}, 'bad/name', 'x::a', 'a/../b:foo', 'a:../b', 'foo:bar ', 'A:b']) {
    assert.equal(parseTemplateRef(invalid), undefined)
  }
  const ref = parseTemplateRef('demo:casual')
  assert.ok(ref)
  assert.equal(templateRefText(ref), 'demo:casual')
})

test('模板指纹按文件排序计算，同版本改正文或路径都能发现', () => {
  const files = [{ path: '甲.md', text: '你早。' }, { path: 'beta.md', text: '早安\n' }]
  const a = templateFingerprint(files)
  assert.match(a, /^[a-f0-9]{64}$/)
  assert.equal(templateFingerprint([...files].reverse()), a)
  assert.notEqual(templateFingerprint(files.map((f) => ({ ...f, text: f.text + '!' }))), a)
  assert.notEqual(templateFingerprint(files.map((f) => ({ ...f, path: 'new/' + f.path }))), a)
})

test('清单解析只接受存在的数据文件，不接受保留名、重复路径和越界路径', () => {
  const files = minimalPackFiles()
  const validate = (name: string, paths: string[]) => validatePack({ files: files.map((f) =>
    f.path === 'playbook.yaml' ? { ...f, text: f.text + '\ntemplates: ' + JSON.stringify([
      { name, version: '1.0.0', files: paths },
    ]) + '\n' } : f) }, { implementations: BUILTIN_IMPLEMENTATIONS })
  const first = validate('sample', ['playbook.yaml'])
  assert.ok(first.ok, JSON.stringify(first))
  assert.equal(first.playbook.templates?.[0]?.name, 'sample')
  for (const paths of [[], ['missing.md'], ['../test.md'], ['playbook.yaml', 'playbook.yaml']]) {
    assert.equal(validate('sample', paths).ok, false)
  }
  assert.equal(validate('family', ['playbook.yaml']).ok, false)
})
