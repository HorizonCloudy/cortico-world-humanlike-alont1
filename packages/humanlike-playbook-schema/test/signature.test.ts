/**
 * 作者签名与 TOFU 信任锚：真实 Ed25519（node:crypto）验签，通过注入端口。
 * 不读磁盘、不执行包内代码。
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, verify } from 'node:crypto'
import test from 'node:test'
import {
  BUNDLE_ERROR_CODES,
  buildBundle,
  bundleManifestText,
  bundleText,
  changedKeyWarning,
  minimalPackFiles,
  parseBundle,
  trustDecision,
  validatePack,
  verifyBundleSignature,
} from '../src/index.ts'
import { bundleSignedText } from '../src/signature.ts'
import type { BundleContent, BundleSignature, ImplementationInfo } from '../src/index.ts'

const registry = new Map<string, ImplementationInfo>([
  ['builtin.local_dictionary', { permissions: ['dictionary.read_current_session'] }],
])

const keys = generateKeyPairSync('ed25519')
const publicKeyPem = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString()

const signContent = (content: BundleContent): BundleSignature => ({
  algorithm: 'ed25519',
  publicKey: publicKeyPem,
  signature: sign(null, Buffer.from(bundleManifestText(content)), keys.privateKey).toString('base64'),
})

const verifier = (message: string, signature: string, publicKey: string): boolean =>
  verify(null, Buffer.from(message), publicKey, Buffer.from(signature, 'base64'))

function fixtureBundle() {
  const files = minimalPackFiles()
  const result = validatePack({ files }, { implementations: registry })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  if (!result.ok) throw new Error('夹具不合法')
  return buildBundle(files, result.playbook)
}

test('签名通过：规范化清单可复算，验签端口返回 true', () => {
  const bundle = fixtureBundle()
  const signature = signContent(bundle)
  assert.equal(verifyBundleSignature(bundle, signature, verifier), 'valid')
  assert.equal(verifyBundleSignature(bundle, undefined, verifier), 'unsigned')
})

test('签名拒绝：改内容、改签名、形状不对都是 invalid', () => {
  const bundle = fixtureBundle()
  const signature = signContent(bundle)
  const tampered = {
    ...bundle,
    files: bundle.files.map((file, index) =>
      index === 0 ? { ...file, text: `${file.text}改过` } : file,
    ),
  }
  assert.equal(verifyBundleSignature(tampered, signature, verifier), 'invalid')
  assert.equal(
    verifyBundleSignature(bundle, { ...signature, signature: 'AAAA' }, verifier),
    'invalid',
  )
  assert.equal(
    verifyBundleSignature(bundle, { ...signature, algorithm: 'rsa' } as unknown as BundleSignature, verifier),
    'invalid',
  )
  // 验签端口抛错也按无效处理（fail-closed）。
  assert.equal(
    verifyBundleSignature(bundle, signature, () => {
      throw new Error('boom')
    }),
    'invalid',
  )
})

test('bundle 清单：manifest.files 进 bundle 且被逐项核对；旧 bundle 没有它也照常', () => {
  const bundle = fixtureBundle()
  assert.ok(bundle.manifest.files !== undefined)
  const parsed = parseBundle(bundleText(bundle))
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.reason)
  if (!parsed.ok) return
  assert.deepEqual(parsed.bundle.manifest.files, bundle.manifest.files)

  const lied = {
    ...bundle,
    manifest: {
      ...bundle.manifest,
      files: bundle.manifest.files?.map((entry, index) =>
        index === 0 ? { ...entry, sha256: '0'.repeat(64) } : entry,
      ),
    },
  }
  const rejected = parseBundle(JSON.stringify(lied))
  assert.equal(rejected.ok, false)
  if (!rejected.ok) assert.equal(rejected.code, BUNDLE_ERROR_CODES.HASH)

  const legacy = { ...bundle, manifest: { algorithm: 'sha256', digest: bundle.manifest.digest } }
  assert.equal(parseBundle(JSON.stringify(legacy)).ok, true)
})

test('bundle 清单：条目类型与内容不符时以 HASH 拒绝', () => {
  const bundle = fixtureBundle()
  const entries = bundle.manifest.files
  assert.ok(entries !== undefined)
  const first = entries[0]
  assert.ok(first !== undefined)
  const wrongKind = first.kind === 'code' ? 'data' : 'code'
  const lied = {
    ...bundle,
    manifest: {
      ...bundle.manifest,
      files: [{ ...first, kind: wrongKind }, ...entries.slice(1)],
    },
  }
  const rejected = parseBundle(JSON.stringify(lied))
  assert.equal(rejected.ok, false)
  if (!rejected.ok) {
    assert.equal(rejected.code, BUNDLE_ERROR_CODES.HASH)
    assert.match(rejected.reason, /类型是/)
  }
})

test('bundle 清单：条目数与内容不符时以 HASH 拒绝', () => {
  const bundle = fixtureBundle()
  const entries = bundle.manifest.files
  assert.ok(entries !== undefined)
  assert.ok(entries.length > 1)
  const lied = {
    ...bundle,
    manifest: { ...bundle.manifest, files: entries.slice(0, -1) },
  }
  const rejected = parseBundle(JSON.stringify(lied))
  assert.equal(rejected.ok, false)
  if (!rejected.ok) {
    assert.equal(rejected.code, BUNDLE_ERROR_CODES.HASH)
    assert.match(rejected.reason, /个文件条目，内容有/)
  }
})

test('bundleSignedText：packMeta 的键序不影响签名文本（规范化 JSON）', () => {
  const content = fixtureBundle()
  const first = { author: '甲', credits: ['乙'] }
  const second = { credits: ['乙'], author: '甲' }
  assert.equal(
    bundleSignedText({ ...content, packMeta: first }, 'digest', []),
    bundleSignedText({ ...content, packMeta: second }, 'digest', []),
  )
})

test('TOFU：新键、已信任、键变了三种判定；变键文案写明新旧键', () => {
  assert.deepEqual(trustDecision({}, 'p', 'k1'), { kind: 'new' })
  assert.deepEqual(trustDecision({ p: 'k1' }, 'p', 'k1'), { kind: 'trusted' })
  assert.deepEqual(trustDecision({ p: 'k1' }, 'p', 'k2'), { kind: 'changed', previous: 'k1' })
  const text = changedKeyWarning('p', 'k1', 'k2')
  assert.match(text, /k1/)
  assert.match(text, /k2/)
  assert.match(text, /不要继续/)
})


test('信任锚不认原型链上的名字：packId 为 constructor 时仍算首次信任', () => {
  const decision = trustDecision({}, 'constructor', '-----BEGIN PUBLIC KEY-----x-----END PUBLIC KEY-----')
  assert.equal(decision.kind, 'new')
  assert.equal(trustDecision({}, 'toString', 'k').kind, 'new')
  assert.equal(trustDecision({ constructor: 'k' }, 'constructor', 'k').kind, 'trusted')
  assert.equal(trustDecision({ constructor: 'old' }, 'constructor', 'new').kind, 'changed')
})
