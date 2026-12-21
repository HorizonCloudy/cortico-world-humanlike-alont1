/**
 * 用框架自带的 exportDescribe 生成 describe.json。
 * 与 `pnpm describe:extension` 同源；不需要 Cortico 检出，只要安装 cortico 包。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportDescribe } from 'cortico/extensions/describe-export.ts';
import { HUMANLIKE_WORKSHOP } from '../src/index.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratchDir = mkdtempSync(join(tmpdir(), 'humanlike-workshop-describe-'));
try {
  const file = await exportDescribe('world', HUMANLIKE_WORKSHOP as never, {
    scratchDir,
    packageDir: root,
  });
  if (!file) throw new Error('HUMANLIKE_WORKSHOP 缺少 describe 声明');
  // 检出平台的行尾（core.autocrlf）会随提示词原文带进产物：归一化后再序列化，
  // 同一份源码在 LF/CRLF 检出的机器上生成同一个 describe.json。
  const json =
    JSON.stringify(
      file,
      (_key, value) => (typeof value === 'string' ? value.replace(/\r\n/g, '\n') : value),
      2,
    ) + '\n';
  writeFileSync(join(root, 'describe.json'), json, 'utf8');
  console.log(
    `describe.json: tools ${file.tools?.length ?? 0}, events ${file.events?.length ?? 0}, prompts ${file.prompts?.length ?? 0}`,
  );
} finally {
  rmSync(scratchDir, { recursive: true, force: true });
}
