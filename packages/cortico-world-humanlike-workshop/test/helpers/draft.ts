/** 草稿夹具：在临时目录里写出真实的包文件集合。 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PackFile } from 'humanlike-playbook-schema';

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 在 root/name 下写出 files；返回草稿目录。 */
export function writeDraft(root: string, name: string, files: readonly PackFile[]): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) {
    const full = join(dir, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.text, 'utf8');
  }
  return dir;
}
