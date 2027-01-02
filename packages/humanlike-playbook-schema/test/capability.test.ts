/**
 * 模型与联网能力声明（#124 / #75）：
 * - 模块清单 network（主机允许清单 + 每主机用途）与 model（true）字段的形状校验；
 * - 能力允许表按「包 id + 内容哈希」保存，默认阻断；
 * - 阻止名单匹配；安装预览/授权面板共用的壳固定风险警告。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CAPABILITY_LIMITS,
  MODEL_CAPABILITY_NOTICE,
  NETWORK_BLOCKLIST_BUILTIN,
  NETWORK_CAPABILITY_NOTICE,
  NETWORK_PERMISSION_NOTICE,
  PACK_CAPABILITIES,
  capabilitiesFor,
  entryReferencesTimers,
  isHostBlocked,
  mergeBlocklist,
  parseBlocklist,
  parseCapabilityBook,
  recordCapabilities,
  riskWarnings,
  validatePack,
} from '../src/index.ts'
import { BUILTIN_IMPLEMENTATIONS } from '../src/implementations.ts'
import { minimalPackFiles } from '../src/samples.ts'
import type { PackFile } from '../src/index.ts'

const registry = BUILTIN_IMPLEMENTATIONS
const run = (files: PackFile[]) => validatePack({ files }, { implementations: registry })

/** 在最小样例包上加一段模块字段，并把代码入口写进根清单。 */
function withModuleFields(extra: string, options: { code?: boolean } = {}): PackFile[] {
  const withCode = options.code !== false
  return [
    ...minimalPackFiles().map((file) => {
      if (file.path === 'playbook.yaml' && withCode) {
        return {
          ...file,
          text: file.text.replace('tests: tests/cases.yaml', 'tests: tests/cases.yaml\ncode: [modules/lookup/run.mjs]'),
        }
      }
      if (file.path === 'modules/lookup/module.yaml') {
        const codeLine = withCode ? '\ncode: modules/lookup/run.mjs' : ''
        return { ...file, text: file.text.replace('enabledBy: lookup.enabled', `enabledBy: lookup.enabled${codeLine}\n${extra}`) }
      }
      return file
    }),
    ...(withCode ? [{ path: 'modules/lookup/run.mjs', text: 'export async function run() {}\n' }] : []),
  ]
}

const networkYaml = [
  'network:',
  '  - host: api.example.com',
  '    purpose: 查询天气',
  '  - host: docs.example.org',
  '    purpose: 读取说明文档',
].join('\n')

test('能力名与提示文案：联网与模型均默认阻断，文案给出守卫边界', () => {
  assert.deepEqual([...PACK_CAPABILITIES], ['network', 'model'])
  assert.match(NETWORK_CAPABILITY_NOTICE, /默认阻断/)
  assert.match(NETWORK_CAPABILITY_NOTICE, /https/)
  assert.match(NETWORK_CAPABILITY_NOTICE, /10 秒/)
  assert.match(NETWORK_CAPABILITY_NOTICE, /64 KiB/)
  assert.match(NETWORK_CAPABILITY_NOTICE, /不重试/)
  assert.match(NETWORK_CAPABILITY_NOTICE, /私网/)
  assert.match(MODEL_CAPABILITY_NOTICE, /默认阻断/)
  assert.match(MODEL_CAPABILITY_NOTICE, /次数与字数/)
  assert.match(MODEL_CAPABILITY_NOTICE, /回执与用量/)
  assert.equal(CAPABILITY_LIMITS.modelMaxCallsPerRun > 0, true)
  assert.equal(CAPABILITY_LIMITS.modelMaxRequestCharsPerRun > 0, true)
})

test('能力允许表：默认全阻断；同哈希沿用；换哈希重新询问；坏条目丢弃', () => {
  assert.deepEqual(capabilitiesFor({}, 'pack-a', 'h1'), {
    network: false,
    model: false,
    needsPrompt: true,
    changed: false,
  })
  const book = recordCapabilities({}, 'pack-a', 'h1', { network: true })
  assert.deepEqual(capabilitiesFor(book, 'pack-a', 'h1'), {
    network: true,
    model: false,
    needsPrompt: false,
    changed: false,
  })
  // 另一个能力未允许仍是 false，不会因为保存了 network 就一起放行。
  assert.equal(capabilitiesFor(book, 'pack-a', 'h1').model, false)
  // 包内容变了：旧允许作废，重新询问。
  assert.deepEqual(capabilitiesFor(book, 'pack-a', 'h2'), {
    network: false,
    model: false,
    needsPrompt: true,
    changed: true,
  })
  // 别的包互不影响；原型键名不会查到函数。
  assert.equal(capabilitiesFor(book, 'pack-b', 'h1').network, false)
  assert.equal(capabilitiesFor(book, 'constructor', 'h1').needsPrompt, true)
  // 不改入参。
  assert.equal(Object.keys(book).length, 1)

  assert.deepEqual(parseCapabilityBook(null), {})
  assert.deepEqual(
    parseCapabilityBook({
      a: { hash: 'h', network: true, model: false },
      b: { hash: '', network: true, model: true },
      c: { hash: 'h', network: 'yes', model: true },
      d: 'nope',
      e: { hash: 'h', network: false, model: true },
    }),
    {
      a: { hash: 'h', network: true, model: false },
      e: { hash: 'h', network: false, model: true },
    },
  )
})

test('阻止名单：合并内置名单与用户追加项，按主机及子域匹配', () => {
  assert.ok(NETWORK_BLOCKLIST_BUILTIN.length > 0)
  const merged = mergeBlocklist(' Bad.Example.com, *.ads.test\nmore.example.org ')
  assert.ok(merged.includes('bad.example.com'))
  assert.ok(merged.includes('ads.test'))
  assert.ok(merged.includes('more.example.org'))
  assert.ok(merged.includes(NETWORK_BLOCKLIST_BUILTIN[0] as string))
  // 非法项丢弃，不抛错。
  assert.deepEqual(parseBlocklist('https://x.test/path, ok.test, localhost, 1.2.3.4, a b'), ['ok.test'])
  assert.equal(isHostBlocked('bad.example.com', merged), true)
  assert.equal(isHostBlocked('sub.bad.example.com', merged), true)
  assert.equal(isHostBlocked('BAD.EXAMPLE.COM', merged), true)
  assert.equal(isHostBlocked('notbad.example.com', merged), false)
  assert.equal(isHostBlocked('x.ads.test', merged), true)
  assert.equal(isHostBlocked('good.example.com', merged), false)
})

test('壳固定风险警告：按权限与声明自动列出，覆盖所有风险操作', () => {
  const warnings = riskWarnings({
    permissions: [
      'network.fetch',
      'credential.read.lookup',
      'local.file',
      'local.window',
      'local.env',
      'proactive.contact',
      'delete.record',
      'outbound.send',
    ],
    modules: [
      { id: 'lookup', network: [{ host: 'api.example.com', purpose: '查询天气' }], model: true },
    ],
    hasRunnableCode: true,
  })
  const text = warnings.map((item) => `${item.key}:${item.text}`).join('\n')
  assert.match(text, /code:/)
  assert.match(text, /credential:/)
  assert.match(text, /network:/)
  assert.match(text, /api\.example\.com/)
  assert.match(text, /查询天气/)
  assert.match(text, /model:/)
  assert.match(text, /localFile:/)
  assert.match(text, /localWindow:/)
  assert.match(text, /localEnv:/)
  assert.match(text, /proactive:/)
  assert.match(text, /delete:/)
  assert.match(text, /outbound:/)
  // 每项只出现一次。
  assert.equal(new Set(warnings.map((item) => item.key)).size, warnings.length)
  // 没有声明时不给无关警告。
  assert.deepEqual(riskWarnings({ permissions: [], modules: [], hasRunnableCode: false }), [])
})

test('壳固定风险警告：内置联网权限与声明联网能力分开说明；collection.delete 进删除警告', () => {
  // 只有内置 tools 的 network.* 权限（如 builtin.corpus_import_url）：不套用能力端口说明。
  const builtinOnly = riskWarnings({
    permissions: ['network.fetch'],
    modules: [],
    hasRunnableCode: true,
  });
  assert.deepEqual(
    builtinOnly.map((item) => item.key),
    ['code', 'network-permission'],
  );
  assert.equal(builtinOnly[1]?.text, NETWORK_PERMISSION_NOTICE);
  assert.notEqual(builtinOnly[1]?.text, NETWORK_CAPABILITY_NOTICE);

  // 只声明能力而没有 network.* 权限：给能力说明，不给内置权限说明。
  const declaredOnly = riskWarnings({
    permissions: [],
    modules: [{ id: 'lookup', network: [{ host: 'api.example.com', purpose: '查询' }] }],
    hasRunnableCode: true,
  });
  assert.deepEqual(
    declaredOnly.map((item) => item.key),
    ['code', 'network', 'network-host:lookup:api.example.com'],
  );

  // 集合删除权限（collection.delete.<module>）也触发固定删除警告。
  const collectionDelete = riskWarnings({
    permissions: ['collection.delete.lookup'],
    modules: [],
    hasRunnableCode: false,
  });
  assert.deepEqual(
    collectionDelete.map((item) => item.key),
    ['delete'],
  );
  assert.match(collectionDelete[0]?.text ?? '', /collection\.delete/);
});

test('壳固定风险警告：常驻模块给后台运行与内存共享两条说明（#159 P1-3）', () => {
  const warnings = riskWarnings({
    permissions: [],
    modules: [{ id: 'agent', resident: true }, { id: 'plain' }],
    hasRunnableCode: true,
  });
  const keys = warnings.map((item) => item.key);
  assert.ok(keys.includes('resident'), String(keys));
  assert.ok(keys.includes('resident-memory'), String(keys));
  assert.ok(keys.includes('resident-module:agent'), String(keys));
  assert.ok(!keys.includes('resident-module:plain'), String(keys));
  assert.match(warnings.find((item) => item.key === 'resident')?.text ?? '', /后台/);
  assert.match(warnings.find((item) => item.key === 'resident-memory')?.text ?? '', /跨所有会话与人物共享/);

  // 没有常驻模块时不给常驻警告。
  const none = riskWarnings({ permissions: [], modules: [{ id: 'plain' }], hasRunnableCode: true });
  assert.deepEqual(none.map((item) => item.key), ['code']);
});

test('entryReferencesTimers：入口源码判定的单一来源（#159 P2/P1-3）', () => {
  assert.equal(entryReferencesTimers('const t = context.timers; await t.set("x", 1000);'), true);
  assert.equal(entryReferencesTimers('// timers 是常驻端口'), true, '注释里的字样也按常驻处理（按源码文本判定）');
  assert.equal(entryReferencesTimers('export async function run(context) { return "ok"; }'), false);
});

test('清单校验：合法的 network 与 model 写入模块', () => {  const result = run(withModuleFields(`${networkYaml}\nmodel: true`))
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (result.ok) {
    assert.deepEqual(result.modules[0]?.network, [
      { host: 'api.example.com', purpose: '查询天气' },
      { host: 'docs.example.org', purpose: '读取说明文档' },
    ])
    assert.equal(result.modules[0]?.model, true)
  }
  // 未声明时字段缺席。
  const plain = run(minimalPackFiles())
  assert.equal(plain.ok, true)
  if (plain.ok) {
    assert.equal(plain.modules[0]?.network, undefined)
    assert.equal(plain.modules[0]?.model, undefined)
  }
})

test('清单校验：network 主机与用途的非法形状被拒', () => {
  const cases: Array<[string, string]> = [
    ['network: api.example.com', 'network'],
    ['network: []', 'network'],
    ['network:\n  - host: api.example.com', 'network'],
    ['network:\n  - purpose: 没主机', 'network'],
    ['network:\n  - host: https://api.example.com\n    purpose: 看文档', 'network'],
    ['network:\n  - host: api.example.com/path\n    purpose: 看文档', 'network'],
    ['network:\n  - host: "*.example.com"\n    purpose: 看文档', 'network'],
    ['network:\n  - host: localhost\n    purpose: 看文档', 'network'],
    ['network:\n  - host: 10.0.0.1\n    purpose: 看文档', 'network'],
    ['network:\n  - host: api.example.com\n    purpose: "   "', 'network'],
    // YAML 对象主机：不得在诊断格式化时抛错，要返回结构化问题。
    ['network:\n  - host:\n      a: 1\n    purpose: 看文档', 'network'],
    ['network:\n  - host: api.example.com\n    purpose: x\n    extra: 1', 'network'],
    ['network:\n  - host: api.example.com\n    purpose: a\n  - host: API.example.com\n    purpose: b', 'network'],
    ['model: false', 'model'],
    ['model: "true"', 'model'],
    ['model: yes', 'model'],
  ]
  for (const [fields, field] of cases) {
    const result = run(withModuleFields(fields))
    assert.equal(result.ok, false, `${fields} 应被拒绝`)
    if (!result.ok) {
      assert.ok(
        result.issues.some((issue) => issue.code === 'E_MODULE_FIELD' && issue.field === field),
        `${fields}: ${JSON.stringify(result.issues)}`,
      )
    }
  }
  // 主机数超过上限。
  const many = ['network:', ...Array.from({ length: CAPABILITY_LIMITS.maxHostsPerModule + 1 }, (_, i) => `  - host: h${i}.example.com\n    purpose: 用途`),].join('\n')
  const tooMany = run(withModuleFields(many))
  assert.equal(tooMany.ok, false)
  if (!tooMany.ok) {
    assert.ok(tooMany.issues.some((issue) => issue.code === 'E_MODULE_FIELD' && issue.field === 'network'))
  }
  // 用途超长。
  const longPurpose = run(withModuleFields(`network:\n  - host: api.example.com\n    purpose: ${'长'.repeat(CAPABILITY_LIMITS.maxPurposeChars + 1)}`))
  assert.equal(longPurpose.ok, false)
})

test('清单校验：没有 code 的模块不能声明联网或模型', () => {
  for (const fields of [networkYaml, 'model: true']) {
    const result = run(withModuleFields(fields, { code: false }))
    assert.equal(result.ok, false, `${fields} 无 code 应被拒`)
    if (!result.ok) {
      assert.ok(
        result.issues.some((issue) => issue.field === (fields.startsWith('network') ? 'network' : 'model')),
        JSON.stringify(result.issues),
      )
    }
  }
})
