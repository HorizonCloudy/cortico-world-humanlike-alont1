import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { buildBundle, bundleManifestText, validatePack } from 'humanlike-playbook-schema';
import { readPackDirectory } from '../../src/loader.ts';
import { IMPLEMENTATION_INFOS } from '../../src/registry.ts';
import { defaultModule, tempDir, writePack, type ModuleFixture } from './pack.ts';

/** 合成带签名的代码包，仅在内存里生成本次测试用的密钥；moduleOverrides 可追加能力声明等模块字段。 */
export function signedCodePack(
  t: TestContext,
  id: string,
  version = '0.1.0',
  moduleOverrides: Partial<ModuleFixture> = {},
  codeText = 'export function run() { return 1 }\n',
) {
  const root = tempDir('humanlike-signed-src-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const code = 'modules/lookup/run.mjs';
  const files = readPackDirectory(writePack(root, {
    id, version, modules: [defaultModule({ code, ...moduleOverrides })],
    code: { [code]: codeText },
  }));
  const validation = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues));
  const bundle = buildBundle(files, validation.playbook);
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const signature = {
    algorithm: 'ed25519',
    publicKey,
    signature: sign(null, Buffer.from(bundleManifestText(bundle)), keys.privateKey).toString('base64'),
  };
  const text = JSON.stringify({ ...bundle, manifest: { ...bundle.manifest, signature } });
  return { files, publicKey, text, unsigned: JSON.stringify(bundle) };
}
