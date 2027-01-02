/**
 * 开发者模式（#65 / 18c）：YAML 源码、SDK、受审代码、日志、测试、签名与审核准备。
 *
 * 断言只看外部行为、磁盘上的真实文件与回执：
 * - 源码改动保留注释 / 键序 / 未知字段，非法输入带码与行号；
 * - 受审代码只分类与展示：代码文件的副作用从未发生；
 * - 日志只给 basename 与错误码，密钥值 / .env / 邮箱不出现；
 * - 签名密钥只经宿主端口读写，回执只显示公钥与指纹；
 * - 工坊不写壳的 reviewed-trust.json / isolation.json，也不自称批准。
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import {
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  WORKER_ISOLATION_NOTICE,
  bundleManifestText,
  packContentHash,
  parseBundle,
  verifyBundleSignature,
} from 'humanlike-playbook-schema'
import type { Bundle, PackFile } from 'humanlike-playbook-schema'
import { AuthorizationLedger, PackManager } from '../../cortico-world-humanlike-remake/src/index.ts'
import { reviewedContext } from '../../cortico-world-humanlike-remake/src/reviewed/entry.ts'
import { PendingStore } from '../../cortico-world-humanlike-remake/src/pending.ts'
import { TrustStore } from '../../cortico-world-humanlike-remake/src/reviewed/trust.ts'
import { DESK_PANEL_ID } from '../src/desk.ts'
import { prepareBundle } from '../src/bundle-pipeline.ts'
import { SIGNING_SECRET_NAME, templateFiles } from '../src/index.ts'
import type { DeveloperSecrets } from '../src/index.ts'
import { harness } from './helpers/harness.ts'
import type { Harness } from './helpers/harness.ts'
import { writeDraft } from './helpers/draft.ts'
import { filesIn, rootText, rpc } from './helpers/common.ts'

interface RpcFailure {
  ok: false
  code: string
  reason: string
  problems?: Array<{ code: string; reason: string; line?: number }>
}

interface FakeSecrets {
  readonly store: Map<string, string>
  readonly writes: Array<{ name: string; value: string }>
  readonly reads: Array<{ name: string }>
  readonly port: DeveloperSecrets
}

function fakeSecrets(initial: Record<string, string> = {}): FakeSecrets {
  const store = new Map(Object.entries(initial))
  const writes: Array<{ name: string; value: string }> = []
  const reads: Array<{ name: string }> = []
  return {
    store,
    writes,
    reads,
    port: {
      secret: (name) => {
        reads.push({ name })
        return store.get(name) ?? ''
      },
      storeSecret: (name, value) => {
        writes.push({ name, value })
        store.set(name, value)
      },
    },
  }
}

const { privateKey } = generateKeyPairSync('ed25519')
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

async function seeded(t: TestContext, options: Parameters<typeof harness>[1] = {}): Promise<Harness> {
  const h = await harness(t, options)
  writeDraft(h.draftsRoot, 'alpha', templateFiles('minimal'))
  return h
}

/* ── 启用边界与面板声明 ───────────────────────────────────────── */

test('工坊未启用：开发者模式的所有入口一律拒绝并提示', async (t) => {
  const h = await harness(t, { enabled: false })
  const call = rpc(h.world, 'developer')
  for (const method of ['drafts', 'sdk', 'source', 'reviewed', 'logs', 'tests', 'signing', 'review']) {
    const result = (await call(method, method === 'drafts' || method === 'sdk' || method === 'logs' || method === 'signing' ? [] : [{ name: 'x' }])) as RpcFailure
    assert.equal(result.ok, false, method)
    assert.equal(result.code, 'E_EDITOR_DISABLED', method)
  }
})

test('装订台已声明，developer 经抽屉转发，id 只用 [a-z0-9-]', async (t) => {
  const h = await harness(t)
  const decl = h.world.webUi()
  const panels = (decl.panels ?? []).map((panel) => panel.id)
  assert.deepEqual(panels, [DESK_PANEL_ID])
  assert.ok(!panels.includes('developer'), 'developer 不再对宿主声明')
  for (const id of panels) assert.match(id, /^[a-z0-9-]+$/)
  const invoke = decl.invoke
  assert.ok(invoke)
  assert.deepEqual(
    await invoke.call(decl, DESK_PANEL_ID, 'call', ['developer', 'sdk', []]),
    await rpc(h.world, 'developer')('sdk', []),
  )
})

/* ── 1. YAML 源码编辑器 ───────────────────────────────────────── */

test('源码读取：原文、大纲与内容哈希；问题带行号', async (t) => {
  const h = await seeded(t)
  const result = (await rpc(h.world, 'developer')('source', [{ name: 'alpha' }])) as {
    ok: true
    hash: string
    files: Array<{ file: string; text: string; outline: { nodes: unknown[]; problem?: { line?: number } } }>
  }
  assert.equal(result.ok, true)
  assert.match(result.hash, /^[0-9a-f]{64}$/)
  const root = result.files.find((file) => file.file === 'playbook.yaml')
  assert.ok(root)
  assert.match(root.text, /^id: /m)
  assert.ok(root.outline.nodes.length > 0)
  assert.equal(root.outline.problem, undefined)
})

test('原文保存：逐字保留注释与未知字段；旧哈希不覆盖；坏 YAML 带行号拒绝', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'developer')
  const read = (await call('source', [{ name: 'alpha' }])) as { hash: string }
  const before = rootText(h, 'alpha')
  const edited = `${before}\n# 开发者加的注释\nx-dev: kept\n`

  const saved = (await call('sourceReplace', [
    { name: 'alpha', file: 'playbook.yaml', text: edited, expectedHash: read.hash },
  ])) as { ok: true; hash: string }
  assert.equal(saved.ok, true)
  assert.equal(rootText(h, 'alpha'), edited)
  assert.match(rootText(h, 'alpha'), /# 开发者加的注释/)

  const stale = (await call('sourceReplace', [
    { name: 'alpha', file: 'playbook.yaml', text: before, expectedHash: read.hash },
  ])) as RpcFailure
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'E_EDITOR_CONFLICT')
  assert.equal(rootText(h, 'alpha'), edited, '旧哈希的保存不能覆盖')

  const broken = (await call('sourceReplace', [
    { name: 'alpha', file: 'playbook.yaml', text: 'a: [1', expectedHash: saved.hash },
  ])) as RpcFailure
  assert.equal(broken.ok, false)
  assert.equal(broken.code, 'E_SOURCE_YAML')
  assert.equal(typeof broken.problems?.[0]?.line, 'number')
})

test('结构化写回：Document API 只动一条路径，注释、键序与未知字段保留', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'developer')
  const read = (await call('source', [{ name: 'alpha' }])) as { hash: string }
  const before = rootText(h, 'alpha')
  const saved = (await call('sourceSave', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', path: ['id'], op: 'set', value: 'renamed-dev' }],
      expectedHash: read.hash,
    },
  ])) as { ok: true; hash: string }
  assert.equal(saved.ok, true)
  const after = rootText(h, 'alpha')
  assert.match(after, /^id: renamed-dev/m)
  assert.match(after, /# 「人味」原作者 ALonT1/, '原有注释必须保留')
  assert.ok(after.indexOf('version:') < after.indexOf('modules:'), '键序不能被重排')
  assert.notEqual(after, before)

  const emptyPath = (await call('sourceSave', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', path: [], op: 'set', value: 1 }],
      expectedHash: saved.hash,
    },
  ])) as RpcFailure
  assert.equal(emptyPath.ok, false)
  assert.equal(emptyPath.code, 'E_DEV_ARG')

  const missingPath = (await call('sourceSave', [
    {
      name: 'alpha',
      edits: [{ file: 'playbook.yaml', path: ['nope'], op: 'remove' }],
      expectedHash: saved.hash,
    },
  ])) as RpcFailure
  assert.equal(missingPath.ok, false)
  assert.equal(missingPath.code, 'E_SOURCE_PATH')
})

/* ── 2. SDK 文档与类型 ───────────────────────────────────────── */

test('SDK 上下文与壳的 reviewedContext 逐键一致：只有 panel', async (t) => {
  const h = await harness(t)
  const result = (await rpc(h.world, 'developer')('sdk')) as {
    ok: true
    contextKeys: string[]
    unavailable: string[]
    text: string
  }
  assert.equal(result.ok, true)
  assert.deepEqual(result.contextKeys, Object.keys(reviewedContext({ 'a.b': 1 })))
  assert.deepEqual(result.contextKeys, ['panel'])
  const context = reviewedContext({ 'a.b': 1 })
  assert.equal(Object.isFrozen(context), true)
  assert.equal(Object.isFrozen(context.panel), true)
  assert.equal(JSON.stringify(context), JSON.stringify({ panel: { 'a.b': 1 } }))
  assert.match(result.text, /没有的东西/)
  assert.doesNotMatch(result.text, /ctx\.secret\s*[:：]\s*可用/)
})

test('SDK 的工具调用上下文与壳逐键一致：panel 加 tool 与 args', async (t) => {
  const h = await harness(t)
  const result = (await rpc(h.world, 'developer')('sdk')) as { ok: true; toolContextKeys: string[]; text: string }
  const call = reviewedContext({ 'a.b': 1 }, { tool: 'double', args: { amount: 7 } })
  assert.deepEqual(result.toolContextKeys, Object.keys(call))
  assert.deepEqual(result.toolContextKeys, ['panel', 'tool', 'args'])
  assert.equal(Object.isFrozen(call), true)
  assert.equal(
    JSON.stringify(call),
    JSON.stringify({ panel: { 'a.b': 1 }, tool: 'double', args: { amount: 7 } }),
  )
  assert.match(result.text, /implementation: pack\.run/)
})

/* ── 3. 受审代码入口：只分类、列清单、展示 ───────────────────── */

function codeDraftFiles(marker: string): PackFile[] {
  return [
    ...templateFiles('minimal').map((file) =>
      file.path === 'playbook.yaml'
        ? { path: file.path, text: `${file.text.trimEnd()}\ncode: [evil.mjs]\n` }
        : file,
    ),
    {
      path: 'evil.mjs',
      text: [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, 'ran');`,
        'export const run = () => 1;',
        '',
      ].join('\n'),
    },
  ]
}

test('受审代码清单：分类、sha256、大小与声明核对', async (t) => {
  const h = await harness(t)
  const marker = join(h.dataDir, 'executed.marker')
  writeDraft(h.draftsRoot, 'code', codeDraftFiles(marker))
  const result = (await rpc(h.world, 'developer')('reviewed', [{ name: 'code' }])) as {
    ok: true
    files: Array<{ path: string; kind: string; sha256: string; size: number; declaredAs: string[] }>
    counts: Record<string, number>
    runnable: number
    text: string
  }
  assert.equal(result.ok, true)
  const evil = result.files.find((file) => file.path === 'evil.mjs')
  assert.ok(evil)
  assert.equal(evil.kind, 'code')
  assert.match(evil.sha256, /^[0-9a-f]{64}$/)
  assert.ok(evil.size > 0)
  assert.deepEqual(evil.declaredAs, ['code'])
  assert.equal(result.counts['code'], 1)
  assert.equal(result.runnable, 1)
  assert.match(result.text, /不执行/)
  // 分类与清单不需要运行代码：副作用从未发生。
  assert.equal(existsSync(marker), false)
})

test('受审代码入口不执行包内代码：清单、测试、审核准备、签名都不触发副作用', async (t) => {
  const secrets = fakeSecrets()
  const h = await harness(t, { secrets: secrets.port })
  const marker = join(h.dataDir, 'executed.marker')
  writeDraft(h.draftsRoot, 'code', codeDraftFiles(marker))
  const call = rpc(h.world, 'developer')
  await call('reviewed', [{ name: 'code' }])
  await call('tests', [{ name: 'code' }])
  await call('review', [{ name: 'code' }])
  await call('sign', [{ name: 'code' }])
  assert.equal(existsSync(marker), false, '代码文件的顶层副作用绝不能发生')
})

test('源码级无执行断言：开发者模块与浏览器产物没有 import/eval/vm/worker/子进程', async () => {
  const dir = join(import.meta.dirname, '..')
  const server = readFileSync(join(dir, 'src', 'developer.ts'), 'utf8')
  for (const pattern of [
    /child_process/,
    /worker_threads/,
    /from 'node:vm'/,
    /\bnew Function\b/,
    /\beval\s*\(/,
    /\bimport\s*\(/,
  ]) {
    assert.doesNotMatch(server, pattern)
  }
  const browser = readFileSync(join(dir, 'webui', 'client.js'), 'utf8')
  for (const pattern of [/from 'yaml'/, /require\(['"]yaml['"]\)/, /parseDocument/, /YAML\.parse/]) {
    assert.doesNotMatch(browser, pattern)
  }
})

/* ── 4. 日志入口 ───────────────────────────────────────────────── */

test('日志：默认只有工坊自己的记录；外部日志要显式 allowedRoots，只回 basename 与错误码', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'developer')
  await call('sdk')
  await call('reviewed', [{ name: 'alpha' }])

  const inside = (await call('logs')) as {
    ok: true
    workshop: Array<{ op: string; ok: boolean }>
    external: unknown[]
    note: string
  }
  assert.equal(inside.ok, true)
  assert.deepEqual(inside.workshop.map((entry) => entry.op), ['sdk', 'reviewed'])
  assert.deepEqual(inside.external, [])
  assert.match(inside.note, /basename/)

  const logPath = join(h.dataDir, 'run.log')
  writeFileSync(
    logPath,
    [
      'info start',
      'Authorization: Bearer super-secret-token',
      'TOKEN=abc123',
      'failed with E_WORKSHOP_TEST at step 2',
      'contact me@example.com',
      '',
    ].join('\n'),
    'utf8',
  )

  const external = (await call('logs', [
    { external: [{ path: logPath, allowedRoots: [h.dataDir] }] },
  ])) as {
    ok: true
    external: Array<{ ok: true; basename: string; codes: string[]; sensitiveLines: number }>
  }
  assert.equal(external.ok, true)
  const entry = external.external[0]
  assert.ok(entry && entry.ok)
  assert.equal(entry.basename, 'run.log')
  assert.deepEqual(entry.codes, ['E_WORKSHOP_TEST'])
  assert.ok(entry.sensitiveLines >= 3)
  const serialized = JSON.stringify(external)
  for (const secret of ['super-secret-token', 'abc123', 'me@example.com']) {
    assert.equal(serialized.includes(secret), false, `日志回执不能含 ${secret}`)
  }
  assert.equal(serialized.includes(h.dataDir), false, '不回传目录路径')
})

test('日志：.env 永不当普通文件读；显式 root 之外拒绝', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'developer')
  const envPath = join(h.dataDir, '.env')
  writeFileSync(envPath, 'HUMANLIKE_SECRET=top-secret-value\n', 'utf8')

  const env = (await call('logs', [
    { external: [{ path: envPath, allowedRoots: [h.dataDir] }] },
  ])) as { ok: true; external: Array<{ ok: false; code: string }> }
  assert.equal(env.external[0]?.ok, false)
  assert.equal(env.external[0]?.code, 'E_DEV_LOG_FILE')
  assert.equal(JSON.stringify(env).includes('top-secret-value'), false)

  const logPath = join(h.dataDir, 'run.log')
  writeFileSync(logPath, 'nothing secret\n', 'utf8')
  const outside = (await call('logs', [
    { external: [{ path: logPath, allowedRoots: [join(h.dataDir, 'humanlike-workshop')] }] },
  ])) as { ok: true; external: Array<{ ok: false; code: string }> }
  assert.equal(outside.external[0]?.ok, false)
  assert.equal(outside.external[0]?.code, 'E_DEV_LOG_ROOT')
})

/* ── 5. 测试入口 ───────────────────────────────────────────────── */

test('测试入口复用静态子集解释器：运行时键继续跳过，不假装跑过', async (t) => {
  const h = await harness(t)
  const files = [
    ...templateFiles('minimal'),
    {
      path: 'tests/cases.yaml',
      text: [
        '- id: static-ok',
        '  expect:',
        '    validationCodes: []',
        '- id: runtime-skip',
        '  input:',
        '    text: 你好',
        '  expect:',
        '    mounted: []',
        '',
      ].join('\n'),
    },
  ]
  writeDraft(h.draftsRoot, 'cases', files)
  const result = (await rpc(h.world, 'developer')('tests', [{ name: 'cases' }])) as {
    ok: true
    passed: boolean
    summary: { total: number; passed: number; skipped: number }
    skippedForRuntime: number
    text: string
  }
  assert.equal(result.ok, true)
  assert.equal(result.summary.total, 2)
  assert.equal(result.summary.passed, 1)
  assert.equal(result.summary.skipped, 1)
  assert.equal(result.skippedForRuntime, 1)
  assert.match(result.text, /需要壳运行时/)
})

/* ── 6. 签名入口 ───────────────────────────────────────────────── */

test('没有密钥：明确拒绝并给配置办法，不生成默认密钥', async (t) => {
  const h = await seeded(t)
  const result = (await rpc(h.world, 'developer')('signing')) as RpcFailure
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_DEV_KEY_MISSING')
  assert.match(result.reason, new RegExp(SIGNING_SECRET_NAME))
  assert.match(result.reason, /配置办法/)
  const signResult = (await rpc(h.world, 'developer')('sign', [{ name: 'alpha' }])) as RpcFailure
  assert.equal(signResult.code, 'E_DEV_KEY_MISSING')
})

test('保存密钥只经宿主 storeSecret：回执只有公钥与指纹，私钥不回传', async (t) => {
  const secrets = fakeSecrets()
  const h = await seeded(t, { secrets: secrets.port })
  const saved = (await rpc(h.world, 'developer')('key', [{ value: PRIVATE_PEM }])) as {
    ok: true
    publicKey: string
    fingerprint: string
    text: string
  }
  assert.equal(saved.ok, true)
  assert.match(saved.publicKey, /BEGIN PUBLIC KEY/)
  assert.match(saved.fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(secrets.writes.length, 1)
  assert.equal(secrets.writes[0]?.name, SIGNING_SECRET_NAME)
  const stored = secrets.writes[0]?.value ?? ''
  assert.doesNotMatch(stored, /\s/, '密钥必须是单行编码')
  assert.doesNotMatch(stored, /PRIVATE KEY/, '存的是编码，不是明文 PEM')
  for (const result of [saved, await rpc(h.world, 'developer')('signing'), await rpc(h.world, 'developer')('logs')]) {
    const text = JSON.stringify(result)
    assert.equal(text.includes('PRIVATE KEY'), false)
    assert.equal(text.includes(stored), false)
  }
  const status = (await rpc(h.world, 'developer')('signing')) as { ok: true; fingerprint: string }
  assert.equal(status.fingerprint, saved.fingerprint)
})

test('签名：与普通模式同一份 bundle 格式，签名可验；篡改后审核入口报 invalid', async (t) => {
  const secrets = fakeSecrets({ [SIGNING_SECRET_NAME]: PRIVATE_PEM })
  const h = await seeded(t, { secrets: secrets.port })
  const call = rpc(h.world, 'developer')
  const signed = (await call('sign', [{ name: 'alpha' }])) as {
    ok: true
    id: string
    digest: string
    formatVersion: number
    signature: string
    publicKey: string
    fingerprint: string
    text: string
    out?: string
  }
  assert.equal(signed.ok, true)
  assert.equal(signed.formatVersion, BUNDLE_FORMAT_VERSION)
  assert.equal(signed.out, undefined)

  const parsed = parseBundle(signed.text)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.bundle.format, BUNDLE_FORMAT)
  assert.equal(parsed.bundle.formatVersion, BUNDLE_FORMAT_VERSION)
  assert.equal(parsed.bundle.manifest.digest, signed.digest)
  const signature = parsed.bundle.manifest.signature
  assert.ok(signature)
  assert.equal(signature.publicKey, signed.publicKey)

  const verifier = (message: string, sig: string, key: string): boolean => {
    try {
      return verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(sig, 'base64'))
    } catch {
      return false
    }
  }
  assert.equal(verifyBundleSignature(parsed.bundle, signature, verifier), 'valid')

  // 与普通导出同一份内容与摘要：签名不进摘要。
  const normal = prepareBundle({ files: templateFiles('minimal'), author: 'workshop-tester', action: '导出' })
  assert.equal(normal.ok, true)
  if (normal.ok) {
    assert.equal(normal.prepared.bundle.manifest.digest, signed.digest)
    assert.equal(bundleManifestText(normal.prepared.bundle), bundleManifestText(parsed.bundle))
  }

  // 同一个公钥在签名入口与审核入口显示同一个指纹。
  const validReview = (await call('review', [{ name: 'alpha', bundle: signed.text }])) as {
    ok: true
    signature: { status: string; fingerprint: string }
  }
  assert.equal(validReview.signature.status, 'valid')
  assert.equal(validReview.signature.fingerprint, signed.fingerprint)

  // 篡改签名（base64 仍合法）：摘要不变，但验签失败。
  const tampered = JSON.parse(signed.text) as Bundle
  const original = tampered.manifest.signature?.signature ?? ''
  const flipped = `${original[0] === 'A' ? 'B' : 'A'}${original.slice(1)}`
  const tamperedText = JSON.stringify({
    ...tampered,
    manifest: {
      ...tampered.manifest,
      signature: { ...tampered.manifest.signature, signature: flipped },
    },
  })
  const review = (await call('review', [{ name: 'alpha', bundle: tamperedText }])) as {
    ok: true
    signature: { status: string; trust: string }
    text: string
  }
  assert.equal(review.ok, true)
  assert.equal(review.signature.status, 'invalid')
  assert.equal(review.signature.trust, 'not_judged')
})

test('签名导出：写到工坊导出目录，文件可再解析且签名有效', async (t) => {
  const secrets = fakeSecrets({ [SIGNING_SECRET_NAME]: PRIVATE_PEM })
  const h = await seeded(t, { secrets: secrets.port })
  const result = (await rpc(h.world, 'developer')('sign', [{ name: 'alpha', out: 'alpha-signed.json' }])) as {
    ok: true
    out: string
    text?: string
  }
  assert.equal(result.ok, true)
  assert.equal(result.text, undefined, '写盘后只给摘要')
  const expected = join(h.dataDir, 'humanlike-workshop', 'exports', 'alpha-signed.json')
  assert.equal(result.out, expected)
  const text = readFileSync(expected, 'utf8')
  const parsed = parseBundle(text)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.bundle.manifest.signature?.algorithm, 'ed25519')
})

/* ── 7. 审核入口：只做准备与展示 ───────────────────────────────── */

test('审核准备：隔离文案取共享原文，明确不批准，不写信任锚或隔离选择', async (t) => {
  const h = await seeded(t)
  const result = (await rpc(h.world, 'developer')('review', [{ name: 'alpha' }])) as {
    ok: true
    can: string[]
    cannot: string[]
    isolation: Array<{ level: string; notice: string }>
    text: string
  }
  assert.equal(result.ok, true)
  assert.ok(result.isolation.some((item) => item.notice === WORKER_ISOLATION_NOTICE))
  assert.ok(result.cannot.some((item) => item.includes('批准')))
  assert.match(result.text, /不是审核结论/)
  assert.match(result.text, /reviewed-trust\.json/)
  assert.match(result.text, /不是安装批准/)

  assert.equal(existsSync(join(h.dataDir, 'humanlike-remake', 'reviewed-trust.json')), false)
  assert.equal(existsSync(join(h.dataDir, 'humanlike-remake', 'isolation.json')), false)
})

test('日志：allowedRoot 内指向 .env 的符号链接也拒绝', async (t) => {
  const h = await seeded(t)
  const call = rpc(h.world, 'developer')
  writeFileSync(join(h.dataDir, '.env'), 'HUMANLIKE_SECRET=top-secret-value\n', 'utf8')
  const link = join(h.dataDir, 'audit.log')
  const { symlinkSync } = await import('node:fs')
  try {
    symlinkSync(join(h.dataDir, '.env'), link)
  } catch {
    t.skip('本机不允许创建符号链接')
    return
  }
  const result = (await call('logs', [
    { external: [{ path: link, allowedRoots: [h.dataDir] }] },
  ])) as { ok: true; external: Array<{ ok: boolean; code?: string }> }
  assert.equal(result.external[0]?.ok, false)
  assert.equal(result.external[0]?.code, 'E_DEV_LOG_FILE')
  assert.equal(JSON.stringify(result).includes('top-secret-value'), false)
})

/* ── 8. #126 端到端：混搭带代码的草稿只能经签名出口安装 ───────── */

/** 混搭来源：单模块 grow 声明 code 与 pack.run 工具，能过正式校验。 */
function mixCodeSource(): PackFile[] {
  return [
    {
      path: 'playbook.yaml',
      text: "id: code-src\nversion: '0.1.0'\nschemaVersion: 2\nhostApi: 6\nmodules: [modules/grow/module.yaml]\ncode: [grow.mjs]\n",
    },
    {
      path: 'modules/grow/module.yaml',
      text: 'id: grow\nwhen: [always]\nunless: []\ninject: [static_prefix]\nprompt: modules/grow/prompt.md\ncode: grow.mjs\ntools:\n  - id: grow_run\n    implementation: pack.run\n    permissions: []\n',
    },
    { path: 'modules/grow/prompt.md', text: '原文。\n' },
    { path: 'grow.mjs', text: "import { randomBytes } from 'node:crypto'\nexport const run = () => randomBytes(4)\n" },
  ]
}

/** 壳侧 PackManager：与 remake 的导入测试同一套搭法；省略 clock，用真实时钟。 */
function shellManager(dataDir: string): PackManager {
  const root = join(dataDir, 'humanlike-remake')
  return new PackManager({
    packageDir: join(root, 'package'),
    dataDir,
    ledger: new AuthorizationLedger(join(root, 'settings.json'), () => undefined, { enablementId: () => 'enablement-1' }),
    pending: new PendingStore(join(root, 'pending.json'), () => undefined, { enablementId: () => 'enablement-1' }),
    assertWritable: () => undefined,
  })
}

test('混搭出带代码的草稿：混搭全程不碰密钥，无签名出口拒绝；签名后壳确认新公钥才安装', async (t) => {
  const secrets = fakeSecrets({ [SIGNING_SECRET_NAME]: PRIVATE_PEM })
  const h = await harness(t, { secrets: secrets.port })
  writeDraft(h.draftsRoot, 'code-src', mixCodeSource())
  const dir = writeDraft(h.draftsRoot, 'desk', templateFiles('family'))
  const mix = (method: string, payload: object) => rpc(h.world, 'editor')(method, [payload]) as Promise<Record<string, any>>

  // 混搭预览、确认与被拒的无签名导出都不读、不写宿主密钥柜。
  const source = await mix('mixSource', { name: 'code-src' })
  assert.equal(source.ok, true, source.reason)
  const request = {
    name: 'desk', expectedHash: packContentHash(filesIn(dir)),
    sources: [{ name: 'code-src', hash: source.hash, kind: 'module', selections: [{ from: 'grow', to: 'bloom' }] }],
  }
  const preview = await mix('mixPreview', request)
  assert.equal(preview.ok, true, preview.reason)
  assert.deepEqual(preview.blockers, [])
  const applied = await mix('mixApply', { ...request, previewId: preview.previewId, reviewed: true })
  assert.equal(applied.ok, true, applied.reason)
  const refused = await mix('mixExport', { name: 'desk', expectedHash: applied.digest })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /签名并打包/)
  assert.deepEqual(secrets.reads, [], '混搭期间不读密钥')
  assert.deepEqual(secrets.writes, [], '混搭期间不写密钥')

  // 签名（不带 out）：密钥只经宿主密钥柜；产物 bundle 的签名公钥就是工坊密钥的公钥。
  const signed = (await rpc(h.world, 'developer')('sign', [{ name: 'desk' }])) as Record<string, any>
  assert.equal(signed.ok, true, signed.reason)
  assert.ok(secrets.reads.length > 0, '签名经宿主密钥柜读密钥')
  const parsed = parseBundle(signed.text)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason)
  if (!parsed.ok) return
  assert.equal(parsed.bundle.manifest.signature?.publicKey, signed.publicKey)

  // 壳侧同一份文本：无签名版本按 unsigned-code 拒；签名版本新公钥先拒、确认后可安装并固定信任。
  const manager = shellManager(h.dataDir)
  const unsigned = prepareBundle({ files: filesIn(dir), author: 'workshop-tester', action: '导出' })
  assert.equal(unsigned.ok, true, unsigned.ok ? '' : JSON.stringify(unsigned))
  if (unsigned.ok) {
    const noSignature = await manager.planImport({ kind: 'paste', text: unsigned.prepared.text })
    assert.equal(noSignature.ok, false)
    if (!noSignature.ok) assert.equal(noSignature.code, 'unsigned-code')
  }
  const newKey = await manager.planImport({ kind: 'paste', text: signed.text })
  assert.equal(newKey.ok, false)
  if (!newKey.ok) assert.equal(newKey.code, 'untrusted-key')
  const confirmed = await manager.planImport({ kind: 'paste', text: signed.text }, { acceptNewKey: true })
  assert.equal(confirmed.ok, true, confirmed.ok ? '' : confirmed.reason)
  if (!confirmed.ok) return
  const review = confirmed.proposal.review
  assert.equal(review?.signature, 'valid')
  assert.equal(review?.trust, 'new')
  assert.equal(review?.publicKey, signed.publicKey, '两边都是 SPKI PEM；指纹口径不同，不比')
  const install = manager.apply(confirmed.proposal, confirmed.proposal.confirmToken)
  assert.equal(install.ok, true, install.ok ? '' : install.reason)
  assert.deepEqual(new TrustStore(h.dataDir).anchors(), { [signed.id]: signed.publicKey })
})
