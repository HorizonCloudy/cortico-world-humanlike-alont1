/** 面板 RPC、草稿文件与模块校验辅助：多份测试共用，不各写一份。 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModuleManifest, PackFile } from 'humanlike-playbook-schema';
import { validatePack } from 'humanlike-playbook-schema';
import { WORKSHOP_IMPLEMENTATIONS } from '../../src/implementations.ts';
import type { HumanlikeWorkshopWorld } from '../../src/index.ts';
import type { Harness } from './harness.ts';

type Rpc = (method: string, args?: unknown[]) => Promise<unknown>;

export const rpc = (world: HumanlikeWorkshopWorld, panel: string): Rpc => {
  const decl = world.webUi();
  const invoke = decl.invoke;
  assert.ok(invoke, 'webUi 必须声明 invoke');
  return (method, args = []) => invoke.call(decl, panel, method, args);
};

/** 递归读目录里的全部文件，路径用 / 分隔。 */
export function filesIn(dir: string, prefix = ''): PackFile[] {
  const out: PackFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesIn(full, rel));
    else out.push({ path: rel, text: readFileSync(full, 'utf8') });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 草稿根清单的正文。 */
export const rootText = (h: Harness, name: string): string =>
  readFileSync(join(h.draftsRoot, name, 'playbook.yaml'), 'utf8');

/** 校验包文件并取出模块清单：多份测试共用同一口径。 */
export function modulesOf(files: readonly PackFile[]): ModuleManifest[] {
  const result = validatePack({ files }, { implementations: WORKSHOP_IMPLEMENTATIONS });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
  return result.ok ? [...result.modules] : [];
}
