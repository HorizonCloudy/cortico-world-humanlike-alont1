/**
 * 包加载：只读数据目录里的 Playbook 包，绝不出网、绝不执行包内代码。
 * 路径安全用 realpath 前缀守卫：包目录必须落在包根内，包内每个条目（含符号链接、
 * junction 解析后的真实路径）必须落在「包目录自身」的真实路径之内。
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';
import { validatePack } from 'humanlike-playbook-schema';
import type { ModuleManifest, PackFile, Playbook, ValidationIssue } from 'humanlike-playbook-schema';
import { DATA_NAMESPACE, toolIdProblem } from './identity.ts';
import { IMPLEMENTATION_INFOS } from './registry.ts';

/** 包 id 与共享校验器的 PACK_ID_PATTERN 同形（共享包未导出该常量，这里只为提前给出人话原因）。 */
const ACTIVE_PACK_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 包内允许读成文本的扩展名；其余文件交给校验器报 E_FILE_TYPE。 */
const DATA_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.yaml', '.yml', '.json']);

/** 读取上限，防止恶意/损坏的包把进程拖垮；与共享校验器的文件上限同量级。 */
const MAX_READ_BYTES = 512 * 1024;
const MAX_WALK_ENTRIES = 1000;

export interface LoadedPack {
  readonly dir: string;
  readonly playbook: Playbook;
  readonly modules: readonly ModuleManifest[];
  /** 包内相对路径 → 原文；只含读进来的数据文件。 */
  readonly files: ReadonlyMap<string, string>;
}

export type PackLoadResult =
  | { readonly ok: true; readonly pack: LoadedPack }
  | { readonly ok: false; readonly reason: string; readonly issues: readonly ValidationIssue[] };

export interface LoadPackOptions {
  readonly dataDir: string;
  /** 配置里的包根；空 = 数据目录下的 humanlike-remake/packs。 */
  readonly packsRoot: string;
  readonly activePack: string;
}

/** 包根：留空用默认位置；相对路径按数据目录解析（不是部署目录，保证落在数据目录内）。 */
export function resolvePacksRoot(dataDir: string, packsRoot: string): string {
  const trimmed = packsRoot.trim();
  if (trimmed === '') return join(dataDir, DATA_NAMESPACE, 'packs');
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(dataDir, trimmed);
}

export function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** target 的真实路径是否在 root 的真实路径之下（含相等）。Windows 上按不区分大小写比较。 */
export function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const fold = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  const root = fold(resolve(rootReal));
  const target = fold(resolve(targetReal));
  if (root === target) return true;
  return target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * 递归读包目录。目录项按名字排序，保证同一份包每次得到同一顺序。
 * 非数据类文件以空文本入列，让校验器按扩展名报错，而不是在这里悄悄跳过。
 *
 * 守卫根是包目录自身的真实路径，不是包根：pack-a 里指向 pack-b 的 junction
 * 虽然仍在包根内，也必须拒绝。
 */
function readPackFiles(packDirReal: string): PackFile[] {
  const files: PackFile[] = [];
  let visited = 0;

  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++visited > MAX_WALK_ENTRIES) {
        throw new Error(`包内条目超过读取上限 ${MAX_WALK_ENTRIES}，拒绝继续读取`);
      }
      const full = join(dir, entry.name);
      const real = realpathSync(full);
      if (!isInsideRoot(packDirReal, real)) {
        throw new Error(`包内路径指向包外，拒绝读取：${full}`);
      }
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const stats = statSync(real);
      if (stats.isDirectory()) {
        walk(real, rel);
        continue;
      }
      if (!stats.isFile()) {
        throw new Error(`包内只允许普通文件：${rel}`);
      }
      if (!DATA_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        files.push({ path: rel, text: '' });
        continue;
      }
      if (stats.size > MAX_READ_BYTES) {
        throw new Error(`文件超过 ${MAX_READ_BYTES} 字节读取上限：${rel}`);
      }
      files.push({ path: rel, text: readFileSync(real, 'utf8') });
    }
  };

  walk(packDirReal, '');
  return files;
}

/**
 * 加载并静态校验当前包。任何一步失败都返回 ok:false：
 * 不挂载、不注入、exec 不返回数据；原因留给面板显示。
 */
export function loadPack(opts: LoadPackOptions): PackLoadResult {
  const fail = (reason: string, issues: readonly ValidationIssue[] = []): PackLoadResult =>
    ({ ok: false, reason, issues });

  const activePack = opts.activePack.trim();
  if (activePack === '') return fail('没有启用任何包（activePack 为空）');
  if (!ACTIVE_PACK_PATTERN.test(activePack)) return fail(`包 id 不合法：${activePack}`);

  const dataDirReal = realOrUndefined(opts.dataDir);
  if (dataDirReal === undefined) return fail(`数据目录不可读：${opts.dataDir}`);

  const packsRoot = resolvePacksRoot(opts.dataDir, opts.packsRoot);
  const packsRootReal = realOrUndefined(packsRoot);
  if (packsRootReal === undefined) return fail(`包目录不存在或不可读：${packsRoot}`);
  if (!isInsideRoot(dataDirReal, packsRootReal)) {
    return fail(`包目录不在数据目录内，拒绝读取：${packsRoot}`);
  }

  const packDir = join(packsRoot, activePack);
  const packDirReal = realOrUndefined(packDir);
  if (packDirReal === undefined) return fail(`包不存在：${activePack}`);
  if (!isInsideRoot(packsRootReal, packDirReal)) {
    return fail(`包目录越出包根，拒绝读取：${packDir}`);
  }

  let files: PackFile[];
  try {
    files = readPackFiles(packDirReal);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const result = validatePack({ files }, { implementations: IMPLEMENTATION_INFOS });
  if (!result.ok) {
    return fail(`包 ${activePack} 校验失败（${result.issues.length} 处）`, result.issues);
  }
  if (result.playbook.id !== activePack) {
    return fail(
      `包目录 ${activePack} 里的清单 id 是 ${result.playbook.id}，与启用的包 id 不一致；拒绝挂载`,
    );
  }
  // 工具 id 是授权键的组件：字符集在这里一次限死，运行时不靠转义兜底。
  for (const module of result.modules) {
    for (const tool of module.tools) {
      const problem = toolIdProblem(tool.id);
      if (problem !== undefined) return fail(`包 ${activePack} 的模块 ${module.id}：${problem}`);
    }
  }

  return {
    ok: true,
    pack: {
      dir: packDirReal,
      playbook: result.playbook,
      modules: result.modules,
      files: new Map(files.map((file) => [file.path, file.text] as const)),
    },
  };
}
